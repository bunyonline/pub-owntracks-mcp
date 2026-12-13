import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

function buildServer(): McpServer {
  const server = new McpServer({ name: "verify", version: "0.0.0" });
  server.registerTool(
    "echo_number",
    {
      description: "Returns the number it was given.",
      inputSchema: { n: z.number().int() },
    },
    async ({ n }) => ({ content: [{ type: "text", text: String(n) }] }),
  );
  return server;
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

let httpServer: http.Server;
let port = 0;
let created = 0;

before(async () => {
  // A fresh McpServer and transport per request: the pattern the stateless
  // transport requires (see the first-run notes in the work record).
  httpServer = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    created++;
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  port = (httpServer.address() as AddressInfo).port;
});
after(async () => {
  httpServer.closeAllConnections();
  await new Promise<void>((r) => httpServer.close(() => r()));
});

async function post(body: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  return { res, text: await res.text() };
}

describe("SDK scaffold verification", () => {
  it("serves initialize, initialized, tools/list and tools/call as JSON", async () => {
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    assert.equal(init.res.status, 200);
    assert.match(
      init.res.headers.get("content-type") ?? "",
      /^application\/json/,
    );
    assert.equal(JSON.parse(init.text).result.protocolVersion, "2025-06-18");

    const notif = await post({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(notif.res.status, 202);
    assert.equal(notif.text, "");

    const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(list.res.status, 200);
    assert.match(
      list.res.headers.get("content-type") ?? "",
      /^application\/json/,
    );
    const tools = JSON.parse(list.text).result.tools;
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "echo_number");
    assert.equal(tools[0].inputSchema.type, "object");
    assert.equal(tools[0].inputSchema.properties.n.type, "integer");

    const call = await post({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "echo_number", arguments: { n: 7 } },
    });
    assert.equal(call.res.status, 200);
    assert.match(
      call.res.headers.get("content-type") ?? "",
      /^application\/json/,
    );
    assert.equal(JSON.parse(call.text).result.content[0].text, "7");
    assert.ok(created >= 4);
  });

  it("supports exactly the expected protocol versions", () => {
    assert.deepEqual(
      [...SUPPORTED_PROTOCOL_VERSIONS].sort(),
      [
        "2025-11-25",
        "2025-06-18",
        "2025-03-26",
        "2024-11-05",
        "2024-10-07",
      ].sort(),
    );
  });
});
