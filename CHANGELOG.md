# Changelog

## Unreleased

- **Core server & listeners:** TypeScript on Node.js 26 using bare `node:http` with three isolated listeners (MCP, OwnTracks ingest, and container-local health), strict duplicate-header checks from `rawHeaders`, `Host` validation, trusted-proxy `CF-Connecting-IP` resolution, sliding-window rate limiting, and structured redacted JSON-line logs with sampling.
- **OwnTracks ingest (`POST /pub`):** HTTP Basic authentication loaded from Docker secret files with constant-time SHA-256 comparison, identity validation (`X-Limit-U`, `X-Limit-D`, `topic`), strict JSON depth/key/size limits, numeric-only location schema (all string fields stripped to prevent prompt injection), monotonic timestamp validation, and coalesced atomic latest-location persistence (no location history).
- **MCP endpoint (`POST /mcp`):** Cloudflare Access RS256 JWT verification via pinned JWKS with single-flight hourly/on-demand refresh and 48 h staleness fail-closed protection, `Origin` and `MCP-Protocol-Version` checks, strict JSON-RPC envelope and method/params allowlist, and a single read-only `get_current_location` tool served via a stateless MCP SDK transport.
- **Docker Compose & operations docs:** Hardened `Dockerfile` and `compose.yaml` (digest-pinned Node 26 slim base image, non-root `node` user, read-only root filesystem, dropped capabilities, loopback-only port bindings, Docker secrets), plus `docs/deployment.md`, `docs/security-design.md`, and `docs/runbook.md`.
