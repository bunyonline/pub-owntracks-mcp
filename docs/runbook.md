# Operations Runbook

Operational procedures for running `owntracks-mcp` safely in a self-hosted environment: credential rotation, revocation, incident response, monitoring, and periodic security reviews.

> **Note:** This repository ships only the MCP server, its `Dockerfile`, and `compose.yaml`. **`cloudflared` and any reverse proxy (such as Caddy) are not included** and are operated separately on your host.

See [`security-design.md`](security-design.md) for the security architecture and [`deployment.md`](deployment.md) for initial setup.

## Conventions

- **Placeholders:** `<domain>` is your domain, `<team>` is your Cloudflare Zero Trust team name, and `<M>`, `<I>`, `<H>` are your MCP, ingest, and health ports. Never write real values into this repository.
- **Entering secrets safely:** Read secrets interactively (`printf 'prompt: '; read -rs NAME; echo`) from your password manager and `unset` them immediately afterwards so they never enter shell history.
- **Shell:** Snippets assume `bash`. In `zsh`, start a `bash` subshell before running `read` and `curl` together.
- **Where commands run:** Run `docker compose …` from the repository directory on your Docker host; run outside checks from a machine outside your local network.

## 0. Standing rules

### 0.1 Route order

| Remove the tunnel route first, change, verify, then re-add last | Safe with the tunnel route live |
| --- | --- |
| Deleting or disabling an Access application | Creating a service token |
| Switching a policy to Bypass or changing a policy action | Adding or removing a service token inside App B's Service Auth policy |
| Widening an Include rule | Deleting a service token |
| Changing login methods or identity providers | Revoking a user's sessions or OAuth grants |

"The route" refers to the Cloudflare Tunnel public hostname (`mcp.<domain>` → `<M>`, `ingest.<domain>` → `<I>`).

### 0.2 Outside check (no credentials)

```sh
curl -sS -i https://ingest.<domain>/pub | sed -n '1p'
curl -sS -i https://mcp.<domain>/mcp | sed -n '1p;/^[Ww][Ww][Ww]-[Aa]uthenticate/p'
```

- `ingest.<domain>`: **`403`** from Cloudflare (Service Auth form).
- `mcp.<domain>`: **`401`** with a `WWW-Authenticate` header naming `resource_metadata`.
- A bare `WWW-Authenticate: Bearer` with no parameters means traffic reached the container without Access — **remove the tunnel route immediately**.

**Full form** (shows full headers, body, and Cloudflare `1xxx` error hints):

```sh
R=$(curl -sS -i https://ingest.<domain>/pub); printf '%s\n' "$R"
printf '%s' "$R" | grep -a -o -i -E '(error|code)[^0-9]{0,80}1[0-9]{3}' || echo 'no 1xxx error code found'
printf '%s\n' "$R" | sed -n '1p;/^[Ww][Ww][Ww]-[Aa]uthenticate/p'
R=$(curl -sS -i https://mcp.<domain>/mcp); printf '%s\n' "$R"
printf '%s' "$R" | grep -a -o -i -E '(error|code)[^0-9]{0,80}1[0-9]{3}' || echo 'no 1xxx error code found'
printf '%s\n' "$R" | sed -n '1p;/^[Ww][Ww][Ww]-[Aa]uthenticate/p'
unset R
```

Run this check after every Access change and after any service-token deletion (once routes are live).

### 0.3 Bypass fallback form for App B

If OwnTracks cannot reliably send custom service-token headers, App B may be configured as **Bypass** plus a Cloudflare WAF rate-limit rule on `ingest.<domain>` (`security-design.md` §4.2):
- No service token is used; omit service-token headers in the checks below.
- The outside check on `ingest.<domain>` expects the app's **`401`** (`WWW-Authenticate: Basic realm="ingest"`) rather than Cloudflare's `403`.
- In an incident (§6.5), use a local stop (§0.5) first and switch OwnTracks to manual mode before rotating Basic credentials.

### 0.4 Connecting an MCP client

- Connect or reconnect only from an OAuth flow you started yourself.
- Never approve an authorization prompt you did not initiate.
- Sign out of Cloudflare Access and your identity provider (e.g. GitHub) immediately after connecting.

### 0.5 Local stop

Works even if Cloudflare is untrusted or unreachable:

```sh
docker compose stop
```

The container remains stopped (`unless-stopped`) until `docker compose up -d` while preserving container logs for inspection.

### 0.6 Review logs before recreating

Recreating the container (for updates or credential rotation) discards its logs. Always run the §8 log checks before recreating.

## 1. Accounts and access (T12)

**When:** At initial setup and in every periodic review (§9).

- [ ] Phishing-resistant MFA (security key or passkey) enabled on your Cloudflare account.
- [ ] Phishing-resistant MFA enabled on your Access identity provider (e.g. GitHub).
- [ ] One-time PIN login disabled in your Cloudflare Access team.
- [ ] Cloudflare API tokens scoped to minimum required permissions.
- [ ] Cloudflare Tunnel credentials scoped only to this tunnel.
- [ ] No unused `cert.pem` origin certificate left on the host.

If MFA was missing or an account may be compromised, follow §7.5.

## 2. Access application review (T1, T11, T16)

**When:** After any Cloudflare change and in every periodic review (§9).

**App A (`mcp.<domain>`):**
- [ ] Single **Allow** policy for your email address only.
- [ ] Phishing-resistant login provider only (no One-time PIN).
- [ ] Managed OAuth enabled; DCR redirect URI set strictly to your MCP client's callback (e.g. `https://claude.ai/api/mcp/auth_callback`); localhost/loopback clients disabled.
- [ ] Access token lifetime: 15 minutes; shortest app and team-wide session durations.

**App B (`ingest.<domain>` — Service Auth form):**
- [ ] Single **Service Auth** policy containing only the current service token (no Allow policy).
- [ ] Shortest offered app session duration.

**App B (Bypass fallback form, if used):**
- [ ] Bypass policy paired with an active Cloudflare WAF rate-limit rule on `ingest.<domain>`.

**DCR negative check (T11):** Run the DCR check from `deployment.md` §7 — registering a foreign redirect URI must be rejected (never `201`).

**If a policy was wider than expected:** Remove the tunnel route first (§0.1), fix the policy, revoke sessions/grants on App A (and wait at least 16 minutes before re-enabling the route so any issued 15-minute JWT expires), review Access and container logs, re-add the route, verify with §0.2, and reconnect (§7.3). For App B, fix the policy, review logs, and rotate ingest credentials (§6.5).

## 3. Zone settings

**When:** At setup and in every periodic review (§9).

- **Zone-wide:** Enable **Always Use HTTPS** and **HSTS** (start with a short `max-age` such as 1 day before raising it).
- Verify OwnTracks uses `https://ingest.<domain>/pub` and your MCP client uses `https://mcp.<domain>/mcp` (clients do not honor HSTS before sending credentials on `http://`).
- Check HTTP → HTTPS redirect:
  ```sh
  curl -sS -I http://ingest.<domain>/pub | sed -n '1p;/^[Ll]ocation/p'
  ```
- If an `http://` URL was ever used, change it to `https://` and rotate ingest credentials (§6.5) or revoke MCP access (§7.1).

## 4. Logging outside the app (T7)

**When:** At setup and in every periodic review (§9).

- [ ] **`cloudflared`:** Confirm `loglevel` / `transport-loglevel` is not `debug`/`trace` and request bodies/headers are not logged. Avoid printing the full systemd unit or environment files (which may contain `TUNNEL_TOKEN`); inspect only log-level lines:
  ```sh
  systemctl cat cloudflared | grep -i -o -E "(transport-|TUNNEL_TRANSPORT_)?loglevel[=[:space:]]+[\"']?(trace|debug|info|warn|error|fatal|panic|disabled)" || echo 'default log level'
  ```
- [ ] **Reverse proxy (if used — not included):** Verify `Authorization`, `Cf-Access-Jwt-Assertion`, `CF-Access-Client-Secret`, and request bodies are redacted from proxy logs.
- [ ] **Cloudflare Logpush (if used):** Exclude auth headers and bodies.

If auth headers were ever logged, disable that logging, purge affected logs, and rotate ingest credentials (§6.5).

## 5. Keep-alive verification

The server keeps idle HTTP connections open for 120 s. Ensure `cloudflared`'s origin keep-alive timeout stays below 120 s (default is 90 s) to avoid 502 races on closing sockets.

- Check `keepAliveTimeout` in your `cloudflared` config or dashboard-managed tunnel settings.
- Confirm any 502s in `cloudflared` logs or Cloudflare analytics correlate with refused/rate-limited requests (`*.auth_failed` or `*.rate_limited`). If unexpected 502s occur, lower `cloudflared`'s origin keep-alive timeout.

## 6. Credential rotation

### 6.1 Access service token (App B), planned

**When:** Before expiry (set a calendar reminder 30 days ahead).

1. Create a new service token in Cloudflare Zero Trust and store its Client ID and Client Secret in your password manager.
2. Add the new token alongside the old one in App B's Service Auth policy (safe with route live, §0.1).
3. Test the new token from outside with no Basic auth (expect **`401`** from the app, not `403` from Cloudflare):
   ```sh
   unset CF_ID CF_SECRET
   printf 'Client ID: '; read -rs CF_ID; echo
   printf 'Client Secret: '; read -rs CF_SECRET; echo
   curl -sS -o /dev/null -w '%{http_code}\n' -d '' https://ingest.<domain>/pub \
     -H "CF-Access-Client-Id: $CF_ID" -H "CF-Access-Client-Secret: $CF_SECRET"
   unset CF_ID CF_SECRET
   ```
4. Import a complete new `.otrc` file (`deployment.md` §8) into OwnTracks with the new service-token headers and existing Basic credentials, then delete the `.otrc` file from all devices.
5. Remove the old token from App B's policy and verify the old token now gets **`403`**.
6. Wait one App B session duration, publish a location from OwnTracks, and confirm a new `ingest.stored` log line.
7. Delete the old service token and run the no-credential outside check (§0.2).

### 6.2 Access service token, leaked

Follow §6.5 to rotate both the service token and the ingest Basic credentials together.

### 6.3 Ingest Basic credentials, planned

**When:** Yearly (during periodic review, §9). For suspected leaks, use §6.5 instead.

1. Generate new secret files with a timestamp suffix (keeping old files temporarily for rollback):
   ```sh
   D=~/owntracks-secrets
   N=$(date -u +%Y%m%d%H%M)
   (
     umask 077
     set -o noclobber
     printf 'otm-%s' "$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')" > "$D/ingest_username.$N" &&
       head -c 48 /dev/urandom | base64 | tr -d '\n/+=' | head -c 48 > "$D/ingest_password.$N"
   ) && wc -c "$D/ingest_username.$N" "$D/ingest_password.$N"
   sudo chown 1000:1000 "$D/ingest_username.$N" "$D/ingest_password.$N"
   sudo chmod 0400 "$D/ingest_username.$N" "$D/ingest_password.$N"
   ```
   Save both values in your password manager.
2. Prepare a complete `.otrc` file with the new username/password and current service-token headers, ready on your phone.
3. Review logs (§0.6), update `OTM_INGEST_USERNAME_SECRET` and `OTM_INGEST_PASSWORD_SECRET` in `.env`, and recreate:
   ```sh
   docker compose up -d --force-recreate
   docker compose logs --since 2m | grep -E '"code":"(server.start|config.invalid|jwks.load_failed)"'
   ```
   Confirm a fresh `server.start` line.
4. Import the `.otrc` in OwnTracks immediately (keep failed posts under 10 to avoid the 10-minute rate limit), publish a location, and confirm `ingest.stored`.
5. Test the **old** Basic credentials from outside with the current service token and confirm **`401`**, then delete the old secret files, old password-manager entries, and `.otrc` files.

### 6.4 Access JWT signing keys

Rotated automatically by Cloudflare; the server refreshes JWKS hourly and on unknown `kid`. Watch for repeated `jwks.refresh_failed` or `jwks.stale` log lines (§8).

### 6.5 Both ingest credentials (incident order — no rollback)

1. **Delete the leaked service token immediately** (if Cloudflare refuses because the policy references it, stop the container locally, remove the `ingest.<domain>` tunnel route, remove the token from the policy, then delete the token). Verify the leaked token returns **`403`** once the route is live.
2. **Review logs** (§8 and App B Access logs) before recreating the container.
3. **Generate new Basic credential files** (§6.3 step 1), update `.env`, and run `docker compose up -d --force-recreate` (confirm `server.start`).
4. **Create a new service token**, attach it to App B's Service Auth policy, re-add the tunnel route if removed, verify the old token returns `403`, verify the new token without Basic auth returns `401`, and run §0.2.
5. **Import a fresh `.otrc`** with both new credentials into OwnTracks, delete `.otrc` on all devices, publish a location, and confirm `ingest.stored`.
6. **Confirm old Basic credentials return `401`** and delete old secret files and password-manager entries.

## 7. Revocation and incident response

### 7.1 Revoke MCP client access (T13)

1. Note the current UTC time. In Cloudflare Access, revoke App A's Managed OAuth grant and user sessions for your email. Run §0.2 on `mcp.<domain>`.
2. Wait at least **16 minutes** (an already-issued 15-minute access token plus 30 s clock tolerance can remain valid until expiry).
3. Verify the app is healthy (`docker compose ps`) and attempt a `get_current_location` call from the MCP client.
4. **Pass:** The call is refused (or prompts to re-authenticate) and no `mcp.ok` line appears after the noted time + 16 minutes:
   ```sh
   docker compose logs --since 3h | grep -E '"code":"mcp\.(ok|auth_failed)"'
   ```
5. **Fail:** Remove the `mcp.<domain>` tunnel route (or run `docker compose stop`) and investigate before reconnecting.
6. Remove the connector from your MCP client if revoking permanently.

### 7.2 Revocation drill

Run §7.1 once after initial deployment to verify the exact Cloudflare Access dashboard revocation path, then reconnect (§7.3) and record the outcome in §13.

### 7.3 Reconnect

1. Start the connector flow from your MCP client yourself.
2. Verify Cloudflare Access displays its approval page before approving.
3. Sign out of Access and your IdP immediately afterwards.
4. Confirm `get_current_location` succeeds.

### 7.4 Suspected phone or ingest credential leak

Run §6.5 immediately.

### 7.5 Suspected host or account compromise

Use Cloudflare/IdP dashboards and your password manager from a separate, trusted device.

1. **First:** Switch OwnTracks to manual mode (or quit it) and disable/remove the MCP connector so neither client sends credentials to a potentially repointed hostname.
2. **Stop & isolate:**
   - **Compromised Docker host:** Delete the Cloudflare Tunnel in the dashboard (revoking tunnel credentials) and power off/isolate the host.
   - **Compromised Cloudflare or IdP account:** Run `docker compose stop` on your server immediately, then recover the compromised account(s).
   - Run the full outside check (§0.2) to confirm the app is no longer answering and check for unexpected DNS/Worker repointing.
3. **Clean up accounts & rotate everything:**
   - Rotate/revoke all Cloudflare API tokens, `cert.pem`, unknown Access apps/policies/members/DNS records/Workers, and unknown IdP SSH keys/tokens/sessions. Review Cloudflare and IdP audit logs.
   - Revoke all App A sessions/grants and delete the old App B service token. Note the UTC time and wait at least 16 minutes (or longer if App A's token lifetime was widened; or recreate App A and update `OTM_ACCESS_AUD`).
4. **Recover on a clean host:**
   - Rebuild any compromised host, redeploy from a verified git commit with brand-new Basic credential files, create a new Cloudflare Tunnel, re-verify local/network isolation (`deployment.md` §6), re-add routes only after the wait period and Access checks pass, run §6.5 steps 4–6 for OwnTracks, verify revocation (§7.1), and reconnect (§7.3).

### 7.6 Emergency stop

Run `docker compose stop` on the host (and/or remove both Cloudflare Tunnel routes). Before restarting, resolve the root cause and verify with §0.2 and a fresh `ingest.stored` log line.

## 8. Monitoring

**Monthly, and before every container recreate (§0.6):**

- Review Cloudflare Access logs and active OAuth grants for App A and App B.
- Check for error codes (expected empty):
  ```sh
  docker compose logs --since 720h | grep -E '"code":"(config\.invalid|jwks\.(load_failed|stale)|store\.write_failed|internal\.error|process\.uncaught|state\.(invalid|future)|server\.listen_failed|mcp\.(sdk_error|tool_error))"'
  ```
- Inspect non-routine codes:
  ```sh
  docker compose logs --since 720h | grep -oE '"code":"[^"]+"' | sort | uniq -c \
    | grep -vE '"code":"(server\.(start|stop)|ingest\.(stored|stale|ignored_type|empty)|mcp\.ok|jwks\.refreshed)"'
  ```
  - `*.auth_failed`: request passed Cloudflare edge and failed in-app auth.
  - `ingest.identity_mismatch`: valid Basic auth from an unexpected device/user.
  - `peer.untrusted`: connection bypassed the expected proxy/tunnel path (investigate immediately via §10).
  - `jwks.refresh_failed` (repeated) or `jwks.stale`: check outbound DNS/HTTPS to Cloudflare.
- Check `docker compose ps` shows `(healthy)` and verify `age_seconds` in `get_current_location` responses is fresh.

## 9. Periodic review

**When:** Yearly (alongside §6.3 Basic rotation) and after any host, Docker, proxy, or Cloudflare change.

- [ ] §1 Accounts and access
- [ ] §2 Access app settings & DCR negative check
- [ ] §3 Zone settings (Always Use HTTPS, HSTS, HTTPS URLs)
- [ ] §4 Logging outside the app
- [ ] §5 Keep-alive timeout check
- [ ] Service-token expiry date & reminder (§6.1)
- [ ] §10 No path around the tunnel
- [ ] §11 Backups exclude the `state` volume
- [ ] Docker Engine 28.0+ (`docker version --format '{{.Server.Version}}'`)
- [ ] Host NTP active (`timedatectl` shows `System clock synchronized: yes`)
- [ ] Base image digest in `Dockerfile` checked for Node/Debian security updates

## 10. No path around the tunnel (T3)

**When:** After any host, firewall, reverse proxy, or Docker network change, and during periodic reviews (§9).

- [ ] Repeat `deployment.md` §6 (`ss -tlnp` confirms `<M>` and `<I>` listen only on `127.0.0.1`, `<H>` is not published, and LAN probes are blocked).
- [ ] Cloudflare Tunnel routes only `mcp.<domain>` → `<M>` and `ingest.<domain>` → `<I>` (never `<H>`).
- [ ] No `peer.untrusted` lines in logs:
  ```sh
  docker compose logs --since 720h | grep '"code":"peer.untrusted"' || echo none
  ```

If any check fails, stop the container (`docker compose stop`), close the unintended path, restart, and re-verify.

## 11. Backups (T15)

**When:** At setup and in every periodic review (§9).

The Docker `state` volume (`/var/lib/docker/volumes/<project>_state/_data`) stores `latest.json`. Including it in host backups or filesystem snapshots turns a single-point store into a historical location log.

- [ ] Exclude the `state` volume (or its volume path) from file-level backups and automated ZFS/btrfs/VM snapshots.

## 12. Log growth (T19)

**When:** Once after initial deployment and after any change to `compose.yaml`.

- [ ] Confirm Docker log rotation (`json-file`, `max-size: 10m`, `max-file: 3`):
  ```sh
  docker inspect -f '{{json .HostConfig.LogConfig}}' "$(docker compose ps -q owntracks-mcp)"
  ```
- [ ] Verify pre-auth log sampling (send 20 requests missing `CF-Connecting-IP` — returns `400`, not rate-limited — and verify `client_ip.missing` logs once per minute with a `suppressed` count on subsequent minutes).

## 13. Runbook log

Record dates and outcomes only (never secrets, tokens, AUD tags, emails, or coordinates).

| Date (UTC) | Procedure | Outcome | Notes |
| --- | --- | --- | --- |
