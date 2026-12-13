# owntracks-mcp

A self-hosted remote MCP server that receives live location updates from the [OwnTracks](https://owntracks.org/booklet/) mobile app over HTTP and exposes a single read-only `get_current_location` tool to authorized AI clients.

Because it handles live location data over the public internet, it is designed to fail closed with layered authentication, strict input validation, numeric-only storage (no location history), and redacted logging.

> **Note:** This repository ships **only** the MCP server, its `Dockerfile`, and `compose.yaml`. **Caddy (reverse proxy) and `cloudflared` are not included** and must be set up separately.

## Architecture & security highlights

- **Three isolated `node:http` listeners:**
  - **MCP listener (`POST /mcp`):** Protected by Cloudflare Access Managed OAuth. Verifies `Cf-Access-Jwt-Assertion` (RS256 against pinned team JWKS, issuer, AUD tag, expiry, and allowed email), enforces a strict JSON-RPC envelope and method allowlist, and exposes only `get_current_location`.
  - **Ingest listener (`POST /pub`):** Protected by a Cloudflare Access Service Token at the edge plus HTTP Basic auth loaded from Docker secret files (constant-time SHA-256 comparison) and OwnTracks identity checks (`X-Limit-U`, `X-Limit-D`, `topic`).
  - **Health listener (`GET /healthz`):** Bound to container loopback (`127.0.0.1`) only and never published.
- **No prompt injection from location payloads:** Only validated numeric fields (`lat`, `lon`, `tst`, and optional accuracy/altitude/speed/course/battery fields) are kept. All string fields (`SSID`, `BSSID`, `tid`, `poi`, `inregions`, etc.) are stripped and never stored or returned.
- **Latest location only:** Stores only the single most recent location point (atomic write to a dedicated volume) with no historical log. Always responds `[]` to OwnTracks so nothing can push commands or data back to your phone.
- **Redacted structured logs:** Logs never include coordinates, tokens, credentials, usernames, or raw request paths/headers.

## Quick start (self-hosted with Docker Compose)

For full verification checks, recovery steps, and security details, see [`docs/deployment.md`](docs/deployment.md), [`docs/security-design.md`](docs/security-design.md), and [`docs/runbook.md`](docs/runbook.md).

### 1. Prerequisites

- Docker Engine (28.0+ recommended) with the Docker Compose plugin
- A domain behind Cloudflare with **Cloudflare Tunnel (`cloudflared`)** and **Cloudflare Zero Trust Access** (configured separately — not included)
- Optional reverse proxy such as Caddy (configured separately — **Caddy is not included**; not required if `cloudflared` forwards directly to the container's loopback ports)
- The [OwnTracks](https://owntracks.org/) app (HTTP mode)

### 2. Clone and create ingest secret files

Generate high-entropy ingest credentials outside the repository, owned by container UID `1000` (`node`):

```sh
git clone https://github.com/bunyonline/pub-owntracks-mcp.git
cd pub-owntracks-mcp

umask 077
mkdir -p ~/owntracks-secrets
printf 'otm-%s' "$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')" > ~/owntracks-secrets/ingest_username
head -c 48 /dev/urandom | base64 | tr -d '\n/+=' | head -c 48 > ~/owntracks-secrets/ingest_password
# Copy both values into your password manager now, then lock down permissions:
sudo chown 1000:1000 ~/owntracks-secrets/ingest_username ~/owntracks-secrets/ingest_password
sudo chmod 0400 ~/owntracks-secrets/ingest_username ~/owntracks-secrets/ingest_password
```

### 3. Configure Cloudflare Access (before adding tunnel routes)

Create two **Self-hosted** applications in **Cloudflare Zero Trust → Access → Applications**:

1. **MCP app (`mcp.example.com`):**
   - **Policy:** **Allow** → Include Emails → your email address only.
   - **Login method:** Phishing-resistant IdP (e.g. GitHub with 2FA; disable One-time PIN).
   - **Managed OAuth:** Enabled; allowed redirect URI set to your MCP client's callback (for Claude: `https://claude.ai/api/mcp/auth_callback`); localhost/loopback clients off.
   - Copy the application's 64-character hex **AUD tag** (`OTM_ACCESS_AUD`) and your **team name** (`OTM_ACCESS_TEAM`, the part before `.cloudflareaccess.com`).
2. **Ingest app (`ingest.example.com`):**
   - Create a **Service Token** (`Zero Trust → Access → Service auth → Service tokens`) and save its Client ID and Client Secret in your password manager.
   - Add one **Service Auth** policy including that service token (no Allow policy). Unauthenticated requests must receive `403`, never `302`.

### 4. Configure `.env`

```sh
cp .env.example .env
chmod 600 .env
```

Fill in `.env` with your hostnames, ports, secret file paths, `OTM_DEVICE_NAME`, `OTM_OWNER_EMAIL`, `OTM_ACCESS_TEAM`, and `OTM_ACCESS_AUD` (see the table below). Keep `OTM_TRUSTED_PROXIES=127.0.0.1` temporarily until step 5.

### 5. Observe `OTM_TRUSTED_PROXIES` and start

The server trusts `CF-Connecting-IP` only from TCP peers listed in `OTM_TRUSTED_PROXIES`. Build the image and observe the actual peer IP seen inside the container (usually `OTM_GATEWAY`, e.g. `172.30.53.1`):

```sh
docker compose build
docker compose run --rm --service-ports owntracks-mcp node -e '
  const http = require("node:http");
  const server = http.createServer((req, res) => {
    console.log("peer:", req.socket.remoteAddress);
    res.writeHead(204, { Connection: "close" });
    res.end(() => server.close());
  });
  server.listen(Number(process.env.OTM_MCP_PORT), "0.0.0.0", () => console.log("probe listening"));
'
```

In another terminal on the host, send one request (`curl -sS http://127.0.0.1:8081/`), put the printed peer IP (strip any leading `::ffff:`) into `OTM_TRUSTED_PROXIES` in `.env`, then start:

```sh
docker compose up -d
docker compose ps     # STATUS becomes "(healthy)" within ~10–40 s
docker compose logs   # look for {"code":"server.start",...}
```

### 6. Route traffic, configure OwnTracks, and connect

1. **Cloudflare Tunnel routes (configured separately):**
   - `mcp.example.com` → `http://127.0.0.1:<OTM_MCP_PORT>`
   - `ingest.example.com` → `http://127.0.0.1:<OTM_INGEST_PORT>`
   - Never route `<OTM_HEALTH_PORT>`.
   - If you place a reverse proxy such as Caddy in front (not included), keep `Host` and `CF-Connecting-IP` intact, redact auth headers/bodies from logs, and never route `/healthz`.
2. **OwnTracks app:** Import a temporary `.otrc` JSON file (delete after importing) pointing to `https://ingest.example.com/pub` in HTTP mode (`"mode": 3`) with your ingest Basic auth credentials, `deviceId` matching `OTM_DEVICE_NAME`, and `httpHeaders` set to `CF-Access-Client-Id` and `CF-Access-Client-Secret`. See [`docs/deployment.md`](docs/deployment.md#8-configure-owntracks) for the exact template.
3. **MCP client:** Add `https://mcp.example.com/mcp` as a custom remote MCP connector, sign in via Cloudflare Access, and call `get_current_location`.

## The `get_current_location` tool

Takes no arguments and returns structured JSON (and matching text JSON):

- When a location has been reported (`status: "ok"`): `latitude`, `longitude`, `device_time` (ISO 8601), `received_at` (ISO 8601), `age_seconds`, plus any present optional numeric fields (`accuracy_m`, `altitude_m`, `vertical_accuracy_m`, `speed_kmh`, `course_deg`, `battery_pct`, `battery_status`).
- Before any location is reported: `{"status": "no_location"}`.

## Configuration

All variables are required by `compose.yaml`; see [`.env.example`](.env.example).

| Variable | Description |
| --- | --- |
| `OTM_MCP_HOSTNAME` | Public hostname for the MCP endpoint (e.g. `mcp.example.com`) |
| `OTM_INGEST_HOSTNAME` | Public hostname for the OwnTracks ingest endpoint (must differ from MCP hostname) |
| `OTM_MCP_PORT` | Host/container port for the MCP listener (published on `127.0.0.1` only) |
| `OTM_INGEST_PORT` | Host/container port for the ingest listener (published on `127.0.0.1` only) |
| `OTM_HEALTH_PORT` | Container-internal health port (never published) |
| `OTM_TRUSTED_PROXIES` | Comma-separated trusted proxy IP(s) from which `CF-Connecting-IP` is accepted |
| `OTM_SUBNET`, `OTM_GATEWAY` | Private bridge subnet and gateway for the Compose network |
| `OTM_INGEST_USERNAME_SECRET` | Host path to the mode `0400`, owner `1000:1000` ingest username secret file |
| `OTM_INGEST_PASSWORD_SECRET` | Host path to the mode `0400`, owner `1000:1000` ingest password secret file |
| `OTM_DEVICE_NAME` | Expected OwnTracks Device ID (`1–64` chars: `[A-Za-z0-9._-]`) |
| `OTM_OWNER_EMAIL` | Allowed email address in Cloudflare Access JWTs (compared lowercase) |
| `OTM_ACCESS_TEAM` | Cloudflare Zero Trust team name (prefix before `.cloudflareaccess.com`) |
| `OTM_ACCESS_AUD` | 64-character lowercase hex AUD tag of the MCP Cloudflare Access application |

## Local development

Requires Node.js 26 (TypeScript runs directly with no build step).

```sh
npm ci
npm run typecheck   # tsc --noEmit
npm test            # node --test
npm run lint        # biome check .
```

## Documentation

- [`docs/deployment.md`](docs/deployment.md) — full self-hosted deployment and verification guide
- [`docs/security-design.md`](docs/security-design.md) — security architecture, protocol allowlist, and threat model
- [`docs/runbook.md`](docs/runbook.md) — credential rotation, revocation, incident response, and periodic checks

## License

[MIT](LICENSE)
