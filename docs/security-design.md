# Security design

Security specification for `owntracks-mcp`. `<domain>` and `<team>` stand for your domain and Cloudflare Zero Trust team name. Never write real hostnames, emails, AUD tags, or credentials into the repository.

## 1. Components

- **Runtime:** TypeScript on Node.js 26 LTS (base image pinned by SHA-256 digest in `Dockerfile`).
- **Direct runtime dependencies:** `@modelcontextprotocol/sdk`, `zod`, `jose`.
- **HTTP:** Bare `node:http` with three isolated listeners (MCP, ingest, health) and no external HTTP framework. Every request check runs before the body is parsed or passed to the MCP SDK transport.
- **Dev tooling:** `typescript`, `node:test`, and `biome`.

## 2. Topology

```text
MCP client (e.g. Claude) ──HTTPS──▶ Cloudflare edge: mcp.<domain>    [Access App A: Managed OAuth, single allowed email]
OwnTracks mobile app     ──HTTPS──▶ Cloudflare edge: ingest.<domain> [Access App B: Service Auth, or Bypass + WAF rate limit]
                                      │ Cloudflare Tunnel
                                      ▼
                       Self-hosted server: cloudflared (not included)
                                      │ (optional reverse proxy, e.g. Caddy — not included)
                                      ▼
                       Docker container: owntracks-mcp
                         - MCP listener    (port M, 127.0.0.1 only)
                         - ingest listener (port I, 127.0.0.1 only)
                         - health listener (127.0.0.1 only, never published)
```

- Public endpoints are served strictly over TLS terminated at Cloudflare. Enable **Always Use HTTPS** and **HSTS** on the zone, and configure `https://` URLs in both OwnTracks and your MCP client.
- Each hostname maps to its own listener through a tunnel route. No reverse proxy is required (and **Caddy is not included**). If you place a reverse proxy in front, configure it before adding tunnel routes: redact auth headers and bodies from its logs, enforce strict host-to-listener mapping, never route `/healthz`, and preserve `Host` and `CF-Connecting-IP`.
- Docker port bindings publish on loopback (`127.0.0.1`) only so listeners are never reachable from your LAN or the internet except through Cloudflare Tunnel.

## 3. MCP authentication (`POST /mcp`)

### 3.1 Access App A (`mcp.<domain>`)

- **Allow policy:** Include → Emails → your allowed email address only.
- **Login method:** Phishing-resistant IdP (for example, GitHub with 2FA); One-time PIN disabled.
- **Managed OAuth:** Enabled; dynamic client registration (DCR) restricted strictly to your MCP client's callback URL (for Claude: `https://claude.ai/api/mcp/auth_callback`); localhost and loopback clients disabled.
- **Token & session lifetimes:** Access token lifetime 15 minutes (default); shortest offered app and team-wide session durations (sign out of Access and your IdP after connecting).

### 3.2 In-app JWT verification

The server verifies every request on the MCP listener itself and never implicitly trusts tunnel traffic:

1. Exactly one `Cf-Access-Jwt-Assertion` header (from `rawHeaders`), at most 8 KiB. The `CF_Authorization` cookie is never read.
2. `jose` `jwtVerify` with `algorithms: ['RS256']` using keys only from the server's own JWKS cache (`jku`, `jwk`, `x5u`, `x5c` headers are ignored).
3. `iss` equals `https://<team>.cloudflareaccess.com` exactly.
4. `aud` contains Access App A's configured AUD tag (prevents cross-app token reuse within the same Cloudflare team).
5. `exp` is required; `exp` and `nbf` are checked with 30 s clock tolerance.
6. `email` is present, printable ASCII only (`0x21`–`0x7e`), and equals `OTM_OWNER_EMAIL` compared lowercase; `sub` is non-empty (rejects service-token JWTs).

### 3.3 Failure responses: `401` vs `503`

- Token faults return **`401`** with `WWW-Authenticate: Bearer` (no parameters), an empty body, and count in the failure rate-limit bucket (§7). Responses never reveal which check failed.
- Header and structural checks (three base64url segments, JSON header with `alg: "RS256"` and non-empty `kid`) run first and always return `401`, counted, regardless of key-cache state.
- Only a well-formed token that cannot be verified due to server-side key state returns **`503`** (empty body) so clients do not discard a valid OAuth grant during a key-fetch outage:
  - the cached key set is older than the 48 h staleness window;
  - the `kid` is unknown and the 60 s refresh cooldown is active with no fetch in flight;
  - the `kid` is unknown and the refresh fails or times out after 5 s.
- A `kid` still unknown after a successful refresh returns `401` (counted).
- Unknown-`kid` `503`s count in a dedicated key-state rate-limit bucket (§7); stale-set `503`s are not rate-limited so valid clients are not locked out after an outage.

### 3.4 JWKS cache

- Pinned URL: `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, built strictly from a validated team name (`^[a-z0-9-]{1,63}$`).
- Fetch: HTTPS only, `redirect: 'error'`, 5 s timeout, 64 KiB streaming cap.
- Keeps only RSA keys with a `kid` (and `use: "sig"` / `alg: "RS256"` when present). An empty resulting set fails the fetch.
- Loaded **before** binding listeners: if keys cannot be fetched at startup, the server fails closed and exits.
- Refreshes hourly and on unknown `kid` (single-flight, 60 s cooldown). Last good key set remains valid for at most 48 h after the last successful fetch; after that, MCP returns `503` and `/healthz` returns `503`.
- This fetch is the application's only outbound network request.

## 4. Ingest (`POST /pub`)

### 4.1 Credentials

- HTTP Basic auth with high-entropy username and password loaded from Docker secret files (`*_FILE` only, never plain env values):
  - **Username:** 1–64 chars from `[A-Za-z0-9._-]`, distinct from the password.
  - **Password:** 32–256 printable ASCII chars (`0x21`–`0x7e`).
  - One trailing `\r?\n` is trimmed; startup fails if either file violates the rules.
- Constant-time comparison on SHA-256 digests (`timingSafeEqual`) across both parts without short-circuiting.
- Strict header parsing from `rawHeaders`: single `Authorization` header (≤ 1 KiB), `Basic` scheme + single space, canonical base64, ASCII-only UTF-8, split on first `:`.

### 4.2 Edge layer (Access App B, `ingest.<domain>`)

- Preferred: Cloudflare Access **Service Auth** policy with a service token (`CF-Access-Client-Id` and `CF-Access-Client-Secret` via OwnTracks `httpHeaders`). Unauthenticated requests must receive **403**, never `302`.
- Fallback: Access App B set to **Bypass** plus a Cloudflare WAF rate-limit rule on `ingest.<domain>`. In-app HTTP Basic auth and rate limiting still protect the endpoint.
- The ingest listener does not validate Access JWTs, so location updates continue during a JWKS outage.

### 4.3 Handling order (`POST /pub`)

Each step returns immediately on failure:

1. Duplicate-header check (`400`, §8) and `Host` validation (missing `400`, mismatch `421`).
2. Client IP (§7): untrusted TCP peer → `403`; missing/malformed `CF-Connecting-IP` → `400`.
3. Rate-limit gate (§7): `429` with `Retry-After`.
4. Basic auth (§4.1) for all methods before body read: `401` with `WWW-Authenticate: Basic realm="ingest"`, counted.
5. Exact path `/pub` (`404`), method `POST` (`405` with `Allow: POST`).
6. Any `Content-Encoding` or non-JSON `Content-Type` (when present): `415`.
7. Stream-read body up to 16 KiB (`413`), never trusting `Content-Length`. Aborted reads store nothing (`ingest.aborted`).
8. Empty body (0 bytes): `200 []`.
9. Require JSON `Content-Type`: `415`.
10. Fatal UTF-8 decode + `JSON.parse` + top-level object check: `400`.
11. Iterative depth/key check (max depth 8, max 512 keys): `400`.
12. Envelope: missing/non-string `_type` → `400` (`ingest.envelope`); `_type !== "location"` → `200 []` (`ingest.ignored_type`).
13. Identity check (§4.4): mismatch → `200 []` (`ingest.identity_mismatch`).
14. Numeric-only location schema (Zod strip mode, §4.5): missing/invalid required field → `200 []` (`ingest.schema`, fixed field/issue enum only); invalid optional field is individually dropped.
15. Timestamp rules: `tst > now + 300 s` → `200 []` (`ingest.future`); `tst <= current.tst` → `200 []` (`ingest.stale`).
16. Store latest point (§6) and respond `200 []` (`ingest.stored` with `dropped` count `0–7`).

Returning `200 []` for ignored points prevents OwnTracks from endlessly retrying stale/non-location events.

### 4.4 Identity checks

- `X-Limit-U` (user), `X-Limit-D` (device), and payload `topic` (`owntracks/<user>/<device>`) are verified whenever present; at least one device indicator (`X-Limit-D` or `topic`) must be present.
- `X-Limit-U` and `X-Limit-D` are never used for authentication.

### 4.5 Accepted fields

Only validated numeric fields (plus server `received_at`) are kept; all string fields (`SSID`, `BSSID`, `tid`, `topic`, `inregions`, `tag`, `poi`, …) are dropped to eliminate prompt injection via location payloads:

| Field | Required | Range |
| --- | --- | --- |
| `lat` | Yes | −90..90 |
| `lon` | Yes | −180..180 |
| `tst` | Yes | integer, 1..4294967295 |
| `acc` | No | 0..100000 m |
| `alt` | No | −1000..100000 m |
| `vac` | No | 0..100000 m |
| `vel` | No | 0..2000 km/h |
| `cog` | No | 0..360 |
| `batt` | No | integer 0..100 |
| `bs` | No | integer 0..3 |

### 4.6 Response

Ingest always answers `[]` (or an empty error body) and never returns friends, cards, or `cmd` objects.

## 5. MCP endpoint (`POST /mcp`)

### 5.1 Handling order

1. Duplicate-header check (`400`, §8) and `Host` validation (missing `400`, mismatch `421`).
2. Client IP (§7): untrusted TCP peer → `403`; missing/malformed `CF-Connecting-IP` → `400`.
3. Any `Origin` header → `403`.
4. Rate-limit gate (§7, failure + key-state buckets): `429` with `Retry-After`.
5. JWT auth (§3) before reading body: `401` (counted) or `503`.
6. Exact path `/mcp` (`404`), method `POST` (`405` with `Allow: POST`).
7. Any `Content-Encoding` or missing/non-JSON `Content-Type`: `415`.
8. `MCP-Protocol-Version` header (from `rawHeaders`): duplicates or unsupported versions → `400` empty body (`mcp.protocol_version`).
9. Stream-read body up to 64 KiB (`413`).
10. `JSON.parse` + top-level object check (rejects JSON-RPC batches/arrays): `400`.
11. Iterative depth/key check (max depth 16, max 1,024 keys): `400`.
12. Envelope & method allowlist (§5.3); only stripped output reaches the SDK.
13. Stateless `WebStandardStreamableHTTPServerTransport` with JSON responses (256 KiB cap, only `Content-Type`, `MCP-Protocol-Version`, and `Accept` forwarded).

No CORS headers are emitted, and nothing on the MCP listener responds without authentication.

### 5.2 Tool `get_current_location`

- Takes no arguments. No other tools, resources, or prompts exist (strictly read-only).
- Returns structured JSON (and matching text JSON) with `status: "ok"`, `latitude`, `longitude`, `device_time` (ISO 8601), `received_at` (ISO 8601), `age_seconds` (non-negative integer), and present optional numeric fields (`accuracy_m`, `altitude_m`, `vertical_accuracy_m`, `speed_kmh`, `course_deg`, `battery_pct`, `battery_status` mapped from `bs`: `unknown` / `unplugged` / `charging` / `full`).
- When no point is stored yet: `{"status": "no_location"}` and `"No location has been reported yet."`.

### 5.3 Envelope and method allowlist

Covers `initialize`-era MCP protocol versions (up to `2025-11-25`). Unknown top-level fields and `_meta` are stripped before the SDK sees the request; `clientInfo` values are never logged or returned.

| Method | Kind | `params` | Kept fields |
| --- | --- | --- | --- |
| `initialize` | request | required | `protocolVersion` (1–32 chars), `clientInfo` (`name`, `version`, 1–128 chars each), `capabilities` forced to `{}` |
| `notifications/initialized` | notification | optional | none |
| `ping` | request | optional | none |
| `tools/list` | request | optional | none |
| `tools/call` | request | required | `name` (`"get_current_location"` only), `arguments` absent or strictly `{}` |

- Unlisted methods or wrong request/notification kinds never reach the SDK: requests receive JSON-RPC `-32601` (`Method not found`), notifications receive HTTP `202` empty body (`mcp.method`).
- Invalid `params` receive JSON-RPC `-32602` (`Invalid params`) for requests or HTTP `202` for notifications (`mcp.params`).
- State-changing methods and non-tool capabilities (`resources/*`, `prompts/*`, `logging/*`, `completion/*`, `sampling/*`, `elicitation/*`, `roots/*`) are never allowed.

## 6. Storage

- **Memory:** Holds only the latest accepted point; `get_current_location` reads from memory.
- **Disk:** Single atomic JSON file (`latest.json`) inside the dedicated `state` volume (`0700` dir, `0600` temp file, `fsync`, `rename`, directory `fsync`). Stale temp files are cleaned on boot.
- **Startup validation:** Missing file starts empty. Corrupt, schema-invalid, or future (`tst > now + 300 s`) files cause startup to fail closed without logging file contents.
- **Write coalescing:** At most one disk write every 5 s (leading + trailing edge), flushed on `SIGTERM`/`SIGINT`.
- **No history:** Exclude the Docker `state` volume from host backups and snapshots so historical locations are never retained.

## 7. Client IP and rate limiting

- **Trusted proxy:** Only TCP peers in `OTM_TRUSTED_PROXIES` are accepted (`403` otherwise). Trusted peers must provide a valid `CF-Connecting-IP` (`400` otherwise). IPv4-mapped IPv6 (`::ffff:a.b.c.d`) is normalized to IPv4.
- **Client key:** IPv4 address or canonical IPv6 `/64` prefix.
- **Failure bucket** (per listener + client key): 10 failures in a sliding 10-minute window return `429` with `Retry-After` before auth work. `429` responses do not extend the window; successes neither count nor reset the bucket.
- **Key-state bucket** (MCP listener only): same 10/10m limits for unknown-`kid` `503`s.
- **Per-socket auth serialization (MCP):** Serializes auth checks per TCP connection so pipelined requests observe prior failures immediately.
- **Bounded memory:** Max 10,000 LRU-evicted buckets per listener/kind; no permanent bans (safe for shared mobile CGNAT / Anthropic egress IPs).

## 8. Server hardening

- **`node:http` limits per listener:** `headersTimeout` 10 s, `requestTimeout` 15 s, `connectionsCheckingInterval` 1 s, `keepAliveTimeout` 120 s (above `cloudflared`'s ~90 s default), `maxHeaderSize` 16 KiB, `maxConnections` 64.
- **`Expect: 100-continue`:** Authenticated before `100 Continue` is sent; other `Expect` values get `417`.
- **Raw header deduplication:** Duplicate `Host`, `Authorization`, `Cf-Access-Jwt-Assertion`, `CF-Connecting-IP`, `Origin`, `Content-Type`, `Content-Encoding`, `X-Limit-U`, or `X-Limit-D` headers return `400`.
- **Strict paths & `Content-Type`:** Exact string match on path before `?`; `application/json` with optional unquoted `charset=utf-8`.
- **Empty error bodies:** All HTTP pipeline 4xx/5xx responses return empty bodies (no reflection of caller input).
- **Structured redacted logs:** Fixed route labels (`mcp`, `pub`, `healthz`, `other`), fixed event codes, per-boot HMAC-SHA256 truncated client IP tag (8 hex chars). Never logs coordinates, bodies, tokens, credentials, usernames, raw URLs, or header values (except validated `MCP-Protocol-Version`). Pre-auth rejections are sampled (max 1 line per client tag + code per minute, 10,000-entry LRU cap).
- **Health listener:** `127.0.0.1` only; `GET /healthz` returns `200` while JWKS is fresh and `503` when stale.

## 9. Packaging

- Non-root `node` user (UID 1000), `read_only: true` root filesystem, `/tmp` `noexec,nosuid,nodev` tmpfs, `cap_drop: [ALL]`, `no-new-privileges:true`, CPU/memory/PID limits, digest-pinned base image.
- Docker `json-file` log rotation (`10m` × 3).
- `restart: unless-stopped` (never restarts on unhealthy so a JWKS outage does not take ingest offline).

## 10. Threat model

Scope: unauthorized location reads, forged/replayed location writes, credential/location leaks, prompt injection into MCP clients, and denial of service against the self-hosted server.

| # | Threat | Control |
| --- | --- | --- |
| T1 | Unauthorized internet user reads location | Access App A (Managed OAuth, phishing-resistant MFA, single email) + in-app JWT verification (§3.2) |
| T2 | Token from another Access app used on MCP | `aud` checked against App A's AUD tag + `email` claim required |
| T3 | Requests bypassing Cloudflare Tunnel | Loopback-only Docker port bindings + untrusted peer → `403` + JWT check still enforced |
| T4 | Forged or tampered location posts | High-entropy HTTP Basic auth (constant-time SHA-256) + Access service token + numeric schema |
| T5 | Prompt injection into MCP client | All string fields stripped from OwnTracks payloads; fixed tool text |
| T6 | Replay or out-of-order posts regressing location | Monotonic `tst` requirement + 300 s future timestamp cap |
| T7 | Secrets or coordinates leaking in logs | Redacted structured logging (§8) + redaction in `cloudflared` and any reverse proxy |
| T8 | DoS against the self-hosted server | Cloudflare edge Access/WAF + strict timeouts, streaming body caps, JSON depth/key caps, bounded LRU maps, 5 s write coalescing |
| T9 | Commands or data pushed to phone | Ingest always responds `[]` or empty error body |
| T10 | JWKS fetch abuse or outage | Pinned URL, no redirects, 64 KiB cap, 60 s cooldown, single-flight refresh, 48 h fail-closed staleness |
| T11 | OAuth DCR consent phishing | Allowed redirect URIs restricted to client callback; localhost/loopback disabled |
| T12 | Cloudflare or IdP account compromise *(accepted residual risk)* | Phishing-resistant MFA (security key/passkey), no One-time PIN, tunnel-scoped credentials |
| T13 | MCP client provider custody of OAuth grant *(accepted residual risk)* | Read-only, numbers-only output; instant grant revocation in Cloudflare Access |
| T14 | Silent staleness (expired token, broken refresh) | `device_time`, `received_at`, `age_seconds` in every tool response; fail-closed auth |
| T15 | Backups creating a location history | Exclude Docker `state` volume from backups and snapshots |
| T16 | Third-party connector linking *(accepted residual risk)* | Access approval page, shortest app/team sessions, sign out after connecting, only approve self-initiated flows |
| T17 | Ingest lockout on shared mobile CGNAT *(accepted residual risk)* | 10-minute sliding window, no permanent bans; `age_seconds` exposes gaps |
| T18 | Clock drift rejecting valid points | Host NTP synchronization; fail-closed startup on stored future `tst` |
| T19 | Log growth filling disk | Docker `10m` × 3 log rotation + sampled pre-auth rejection logging |
| T20 | Unexpected MCP methods/fields reaching SDK | Strict JSON-RPC envelope, method/kind allowlist, strip-mode per-method `params` schemas |
