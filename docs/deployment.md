# Deploying owntracks-mcp

This guide walks through self-hosting `owntracks-mcp` with Docker Compose behind Cloudflare Tunnel and Cloudflare Access.

> **Note:** This repository ships **only** the MCP server, its `Dockerfile`, and `compose.yaml`. **Caddy (or any reverse proxy) and `cloudflared` are not included** and must be installed and configured separately on your host.

Placeholders used below: `<domain>` is your domain, `<team>` is your Cloudflare Zero Trust team name, and `<M>`, `<I>`, `<H>` are the MCP, ingest, and health ports you choose. Never commit real values; `.env` is gitignored.

See [`security-design.md`](security-design.md) for the security architecture and [`runbook.md`](runbook.md) for ongoing operations (rotation, revocation, incident response, and periodic checks).

## Architecture

```text
Cloudflare edge ──(Cloudflare Tunnel)──▶ host: cloudflared (not included)
                                            │  http://127.0.0.1:<M> and :<I>
                                            ▼
                                         (optional reverse proxy, e.g. Caddy — not included)
                                            │
                                            ▼
                                         Docker published ports (127.0.0.1 only)
                                            │
                                            ▼
                                         container owntracks-mcp:
                                           - MCP listener    :<M>
                                           - ingest listener :<I>
                                           - health listener 127.0.0.1:<H> (never published)
```

The listeners should never be reachable from your LAN or the internet except through Cloudflare Tunnel.

## 1. Prerequisites

1. **Docker Engine with the Compose plugin:**
   ```sh
   docker version --format '{{.Server.Version}}'
   docker compose version
   ```
   **Docker Engine 28.0 or later is recommended.** Earlier versions may allow neighboring hosts on the same network segment to route directly to a container's bridge address even when ports are published on `127.0.0.1`. Section 7 verifies network isolation either way.
2. **Reverse proxy (optional — not included):**
   No reverse proxy is required when `cloudflared` forwards directly to `127.0.0.1:<M>` and `127.0.0.1:<I>`. If you place a reverse proxy such as Caddy in the path, configure it **before** creating any tunnel routes:
   - redact auth headers (`Authorization`, `Cf-Access-Jwt-Assertion`, `CF-Access-Client-Secret`) and request bodies from its logs;
   - map `mcp.<domain>` strictly to `<M>` and `ingest.<domain>` strictly to `<I>`;
   - never route `/healthz`;
   - pass `Host` and `CF-Connecting-IP` through unchanged.
3. **Three distinct ports (`<M>`, `<I>`, `<H>`):**
   Verify `<M>` and `<I>` are free on the host:
   ```sh
   sudo ss -tlnp | grep -E ':(<M>|<I>)\b' || echo free
   ```
   `<H>` is used only inside the container and is never published.
4. **System clock sync (NTP):** Keep NTP enabled on the host. The server rejects location timestamps more than 5 minutes in the future and validates JWT expiry times.
5. **Outbound HTTPS:** The container requires DNS and outbound HTTPS to `https://<team>.cloudflareaccess.com` to fetch Cloudflare's JWT signing keys. If keys cannot be fetched at startup, the server fails closed and refuses to start.

## 2. Generate ingest secret files

Generate high-entropy HTTP Basic credentials **outside** the repository:

```sh
umask 077
mkdir -p ~/owntracks-secrets
printf 'otm-%s' "$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')" > ~/owntracks-secrets/ingest_username
head -c 48 /dev/urandom | base64 | tr -d '\n/+=' | head -c 48 > ~/owntracks-secrets/ingest_password
wc -c ~/owntracks-secrets/ingest_username ~/owntracks-secrets/ingest_password   # ~16 and 48
```

- Username: 1–64 characters from `[A-Za-z0-9._-]`, different from the password.
- Password: 32–256 printable ASCII characters.
- Save both in your password manager now (you will need them when configuring OwnTracks), then set permissions for container UID `1000` (`node`):

```sh
sudo chown 1000:1000 ~/owntracks-secrets/ingest_username ~/owntracks-secrets/ingest_password
sudo chmod 0400 ~/owntracks-secrets/ingest_username ~/owntracks-secrets/ingest_password
```

> This assumes standard rootful Docker without `userns-remap`. With rootless Docker or `userns-remap`, adjust host ownership to match container UID `1000`.

## 3. Configure Cloudflare Access (before creating tunnel routes)

Always create both Access applications **before** adding any Cloudflare Tunnel public hostname routes, so neither endpoint is ever reachable without Access.

### Access App A — MCP endpoint (`mcp.<domain>`)

1. **Zero Trust → Access → Applications → Add → Self-hosted**, domain `mcp.<domain>`.
2. Add one **Allow** policy: Include → **Emails** → your email address only. No other policy.
3. **Login methods:** A phishing-resistant IdP (for example, GitHub with 2FA). Disable One-time PIN.
4. **Managed OAuth:**
   - Enable Managed OAuth.
   - Allow dynamic client registration (DCR) only for your MCP client's exact callback URL (for Claude: `https://claude.ai/api/mcp/auth_callback`).
   - Disable localhost and loopback clients.
   - Access token lifetime: default (15 minutes).
   - Grant session duration: your preferred duration.
5. Set the app session duration and team-wide session duration to the shortest offered.
6. Save and copy the 64-character hex **AUD tag** from Application → Overview.

### Access App B — Ingest endpoint (`ingest.<domain>`)

1. **Zero Trust → Access → Service auth → Service tokens → Create.** Name it `owntracks-ingest`, choose an expiration duration, and save the **Client ID** and **Client Secret** in your password manager (shown once).
2. **Zero Trust → Access → Applications → Add → Self-hosted**, domain `ingest.<domain>`.
3. Add one **Service Auth** policy including the `owntracks-ingest` service token (no Allow policy, no identity providers).
4. Save. Unauthenticated requests must receive **403**, never a `302` redirect to a login page.

> **Fallback:** If your OwnTracks client cannot reliably send custom service-token headers in the background, you can alternatively configure App B as **Bypass** paired with a Cloudflare WAF rate-limit rule on `ingest.<domain>`. The server's own HTTP Basic auth and rate limiter still apply (see `security-design.md` §4.2 and `runbook.md` §0.3).

## 4. Configure `.env`

In the repository root next to `compose.yaml`:

```sh
cp .env.example .env
chmod 600 .env
```

Fill in `.env`:

| Variable | Value |
| --- | --- |
| `OTM_MCP_HOSTNAME` | `mcp.<domain>` |
| `OTM_INGEST_HOSTNAME` | `ingest.<domain>` (must differ from `OTM_MCP_HOSTNAME`) |
| `OTM_MCP_PORT`, `OTM_INGEST_PORT` | `<M>`, `<I>` |
| `OTM_HEALTH_PORT` | `<H>` |
| `OTM_SUBNET`, `OTM_GATEWAY` | Unused private Docker bridge subnet and gateway (e.g. `172.30.53.0/24` and `172.30.53.1`); verify no conflicts with `docker network ls` and `ip route` |
| `OTM_TRUSTED_PROXIES` | Temporarily `127.0.0.1` — step 5 replaces this with the observed proxy peer IP |
| `OTM_INGEST_USERNAME_SECRET` | Absolute path to `ingest_username` secret file |
| `OTM_INGEST_PASSWORD_SECRET` | Absolute path to `ingest_password` secret file |
| `OTM_DEVICE_NAME` | Your OwnTracks Device ID (e.g. `iphone`; 1–64 chars `[A-Za-z0-9._-]`) |
| `OTM_OWNER_EMAIL` | Email address in Access App A's Allow policy (printable ASCII; compared lowercase) |
| `OTM_ACCESS_TEAM` | Your Cloudflare Zero Trust team name (part before `.cloudflareaccess.com`) |
| `OTM_ACCESS_AUD` | Access App A's 64-character hex AUD tag |

Validate compose syntax:

```sh
docker compose config --quiet
```

The published host bind address is fixed at `127.0.0.1` in `compose.yaml`.

## 5. Observe `OTM_TRUSTED_PROXIES` and start

The server accepts `CF-Connecting-IP` only from TCP peer addresses listed in `OTM_TRUSTED_PROXIES`. Measure the exact peer address rather than guessing:

1. Build the image:
   ```sh
   docker compose build
   ```
2. Run a one-shot probe on the same Compose network and port:
   ```sh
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
3. In another terminal on the host (or through your reverse proxy if you use one), send one request:
   ```sh
   curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<M>/
   ```
   Expect `204`. The probe prints `peer: <address>` and exits.
4. Set `OTM_TRUSTED_PROXIES=<address>` in `.env` (usually your `OTM_GATEWAY`; strip any leading `::ffff:`, though the server normalizes both).
5. Start the container:
   ```sh
   docker compose up -d
   docker compose ps     # STATUS shows "(healthy)" after ~10–40 s
   docker compose logs   # look for {"code":"server.start",...}
   ```
   On `jwks.load_failed`, check `OTM_ACCESS_TEAM` and outbound DNS/HTTPS to `<team>.cloudflareaccess.com`. On `config.invalid`, check the logged key name.

## 6. Local and isolation checks (before adding tunnel routes)

### Verify listeners from the host

```sh
# Correct Host, missing CF-Connecting-IP → 400 (confirms peer is trusted)
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: mcp.<domain>' http://127.0.0.1:<M>/mcp

# With CF-Connecting-IP, no credentials → 401
# (Note: 10 failed auths in 10 minutes rate-limit that client IP with 429)
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: mcp.<domain>' -H 'CF-Connecting-IP: 192.0.2.1' http://127.0.0.1:<M>/mcp

# Wrong listener's Host → 421
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: ingest.<domain>' http://127.0.0.1:<M>/mcp
```

Repeat on `<I>` with `ingest.<domain>` and `/pub` (and `mcp.<domain>` for the `421` check). If the first command returns **403** instead of **400**, `OTM_TRUSTED_PROXIES` does not match — repeat section 5.

### Verify nothing else can reach the listeners

1. On the Docker host:
   ```sh
   sudo ss -tlnp | grep -E ':(<M>|<I>|<H>)\b'
   ```
   `<M>` and `<I>` must appear only on `127.0.0.1`; `<H>` must not appear at all.
2. From another machine on your LAN, verify both ports fail to connect:
   ```sh
   timeout 3 bash -c '</dev/tcp/<server-LAN-IP>/<M>' && echo REACHABLE || echo blocked
   timeout 3 bash -c '</dev/tcp/<server-LAN-IP>/<I>' && echo REACHABLE || echo blocked
   ```

## 7. Add Cloudflare Tunnel routes and verify from outside

In your `cloudflared` setup (outside this repository), add two public hostnames:
- `mcp.<domain>` → `http://127.0.0.1:<M>`
- `ingest.<domain>` → `http://127.0.0.1:<I>`

Never route `<H>`.

From a machine outside your network:

```sh
# 1. MCP without login: 401 from Cloudflare with WWW-Authenticate resource_metadata (never bare "Bearer" or 302)
curl -sS -i https://mcp.<domain>/mcp | sed -n '1p;/^[Ww][Ww][Ww]-[Aa]uthenticate/p'

# 2. DCR with an unauthorized redirect URI must be rejected (never 201)
curl -sS -w '\n%{http_code}\n' -X POST "https://<team>.cloudflareaccess.com/cdn-cgi/access/oauth/register" \
  -H 'Content-Type: application/json' \
  -d '{"client_name":"dcr-negative-check","redirect_uris":["https://example.com/callback"],"token_endpoint_auth_method":"none"}'

# 3. Ingest without service token: 403 from Cloudflare (never 302)
curl -sS -o /dev/null -w '%{http_code}\n' -d '' https://ingest.<domain>/pub
```

If check 1 returns a bare `WWW-Authenticate: Bearer` (without `resource_metadata`) or check 3 returns `401` instead of `403`, traffic reached the container without Access — remove the tunnel route immediately and fix the Access application.

To test authenticated ingest (prompting for secrets so they stay out of shell history):

```sh
printf 'Client ID: '; read -rs CF_ID; echo
printf 'Client Secret: '; read -rs CF_SECRET; echo
printf 'Ingest username: '; read -rs OTM_USER; echo
printf 'Ingest password: '; read -rs OTM_PASS; echo

# Service token, no Basic auth → 401
curl -sS -o /dev/null -w '%{http_code}\n' -d '' https://ingest.<domain>/pub \
  -H "CF-Access-Client-Id: $CF_ID" -H "CF-Access-Client-Secret: $CF_SECRET"

# Service token + Basic auth + empty body → 200 and []
curl -sS -w '\n%{http_code}\n' -d '' https://ingest.<domain>/pub \
  -H "CF-Access-Client-Id: $CF_ID" -H "CF-Access-Client-Secret: $CF_SECRET" \
  -u "$OTM_USER:$OTM_PASS" -H 'Content-Type: application/json'

unset CF_ID CF_SECRET OTM_USER OTM_PASS
```

## 8. Configure OwnTracks

Because custom `httpHeaders` are easiest to set via an OwnTracks configuration file, create a temporary `owntracks-ingest.otrc` file outside the repository and **delete it on all devices after importing**:

```json
{
  "_type": "configuration",
  "mode": 3,
  "url": "https://ingest.<domain>/pub",
  "auth": true,
  "username": "<ingest username>",
  "password": "<ingest password>",
  "deviceId": "<OTM_DEVICE_NAME>",
  "tid": "<two letters>",
  "httpHeaders": "CF-Access-Client-Id: <client id>\nCF-Access-Client-Secret: <client secret>"
}
```

- `\n` inside `httpHeaders` separates multiple headers.
- Transfer the `.otrc` file over a private channel (e.g. AirDrop or local transfer), import it into OwnTracks, verify the settings (HTTP mode, HTTPS URL, authentication enabled, Device ID matches `OTM_DEVICE_NAME`), and delete the file.
- Publish a manual location update from OwnTracks and verify:
  ```sh
  docker compose logs --since 5m | grep '"code":"ingest.'
  ```
  Expect `ingest.stored` with `"dropped":0`.
  - `ingest.identity_mismatch`: Device ID or username does not match.
  - `ingest.auth_failed`: Basic username or password mismatch.
  - No log line and an error in the app: Cloudflare returned `403` because service-token headers were missing or incorrect.

## 9. Connect your MCP client

1. Add `https://mcp.<domain>/mcp` as a custom remote MCP connector in your client (e.g. Claude → Settings → Connectors).
2. Sign in through Cloudflare Access and approve the OAuth prompt.
3. Sign out of Access and your IdP (e.g. GitHub) after connecting so no lingering browser session can silently re-authorize.
4. Verify `get_current_location` appears and returns your latest reported location, and check `docker compose logs --since 5m | grep '"code":"mcp.ok"'`.

## 10. Operations & recovery

| Task | Command |
| --- | --- |
| View logs | `docker compose logs --since 1h` (rotation capped at 10 MB × 3; never logs coordinates or secrets) |
| Check health | `docker compose ps` (`GET /healthz` returns `503` if cached JWKS is older than 48 h) |
| Stop | `docker compose stop` (keeps container and logs) |
| Update | `git pull && docker compose up -d --build` (review logs first; recreating clears container logs) |
| Full removal | `docker compose down -v` (deletes container, network, and latest-location volume) |

### Recovering from `state.invalid` or `state.future`

If the persisted state file is corrupted or has a timestamp more than 5 minutes ahead of the system clock, the container refuses to start. Verify NTP first, then clear the single-point state file:

```sh
docker compose stop
docker compose run --rm --no-deps --entrypoint rm owntracks-mcp -f /var/lib/owntracks-mcp/latest.json
docker compose up -d
```

The next location update from OwnTracks repopulates the file. Remember to exclude the Docker `state` volume from host backups/snapshots so backups do not accumulate a location history (see [`runbook.md`](runbook.md) §11).
