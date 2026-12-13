import { loadConfig } from "./config.ts";
import { createListeners, ListenError, listenAll } from "./http/listeners.ts";
import { createLimiter } from "./limiter.ts";
import { createLogger, writeLifecycle } from "./log.ts";
import { buildIssuer, buildJwksUrl } from "./mcp/auth.ts";
import { createKeyStore } from "./mcp/jwks.ts";
import { createStore } from "./store.ts";

function exitAfterFlush(code: number): void {
  // Let pending stdout writes finish before exiting.
  try {
    process.stdout.write("", () => process.exit(code));
  } catch {
    process.exit(code);
  }
  setTimeout(() => process.exit(code), 1000).unref();
}

function safeName(reason: unknown): string {
  const name = reason instanceof Error ? reason.name : "";
  return /^[A-Za-z]{1,64}$/.test(name) ? name : "Error";
}

let fatalSeen = false;

function onFatal(reason: unknown): void {
  if (fatalSeen) return;
  fatalSeen = true;
  try {
    writeLifecycle("process.uncaught", "fatal", { name: safeName(reason) });
  } catch {
    // a failing log write must not escape the handler
  }
  exitAfterFlush(1);
}

process.on("uncaughtException", onFatal);
process.on("unhandledRejection", onFatal);

const result = loadConfig(process.env);
if (!result.ok) {
  writeLifecycle("config.invalid", "fatal", { key: result.key });
  exitAfterFlush(1);
} else {
  await run(result.config);
}

async function run(config: import("./config.ts").Config): Promise<void> {
  const logger = createLogger();
  const store = createStore({
    stateDir: config.stateDir,
    now: Date.now,
    onLifecycle: (code) => writeLifecycle(code, "error", {}),
  });
  try {
    await store.load();
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    writeLifecycle(
      code === "state.future" ? "state.future" : "state.invalid",
      "fatal",
      {},
    );
    exitAfterFlush(1);
    return;
  }
  const keyStore = createKeyStore({
    url: buildJwksUrl(config.accessTeam),
    now: Date.now,
    onLifecycle: (code) =>
      writeLifecycle(
        code,
        code === "jwks.refresh_failed"
          ? "warn"
          : code === "jwks.stale"
            ? "error"
            : "info",
        {},
      ),
  });
  try {
    await keyStore.load();
  } catch {
    writeLifecycle("jwks.load_failed", "fatal", {});
    exitAfterFlush(1);
    return;
  }
  keyStore.start();
  const limiter = createLimiter({ now: Date.now });
  const failLimiter = createLimiter({ now: Date.now });
  const keyStateLimiter = createLimiter({ now: Date.now });
  const listeners = createListeners(config, {
    logger,
    now: Date.now,
    ingest: { store, limiter },
    mcp: {
      store,
      keyStore,
      failLimiter,
      keyStateLimiter,
      issuer: buildIssuer(config.accessTeam),
      audience: config.accessAud,
      ownerEmail: config.ownerEmail,
    },
  });
  const servers = [listeners.mcp, listeners.ingest, listeners.health];

  try {
    await listenAll(listeners, config);
  } catch (e) {
    const listener = e instanceof ListenError ? e.listener : "mcp";
    writeLifecycle("server.listen_failed", "fatal", { listener });
    exitAfterFlush(1);
    return;
  }
  writeLifecycle("server.start", "info", {
    ports: {
      mcp: config.mcpPort,
      ingest: config.ingestPort,
      health: config.healthPort,
    },
  });

  const attempt = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // shutdown must reach the exit; nothing here may reject
    }
  };
  const finish = async (): Promise<void> => {
    try {
      await store.flush();
    } catch {
      // the rejection carries nothing worth logging beyond the fixed line
      attempt(() => writeLifecycle("store.write_failed", "error", {}));
    }
    attempt(() => store.close());
    attempt(() => writeLifecycle("server.stop", "info", {}));
    exitAfterFlush(0);
  };

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    attempt(() => keyStore.stop());
    let remaining = servers.length;
    const fallback = setTimeout(() => {
      for (const s of servers) s.closeAllConnections();
    }, 5000);
    fallback.unref();
    for (const s of servers) {
      s.close(() => {
        remaining--;
        if (remaining === 0) {
          clearTimeout(fallback);
          void finish();
        }
      });
      s.closeIdleConnections();
    }
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
