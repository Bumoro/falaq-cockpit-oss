# Remote pairing and Phase 0 deployment handover

The local UI runs at `http://localhost:3847/live`. Remote traffic must enter the separate loopback listener on port 3848. Local authority requires both the primary listener and a loopback Host (`127.0.0.1`, `localhost`, or `[::1]`, optionally with the listener port). The primary listener rejects every non-loopback Host, even an allowlisted tailnet name. The remote listener rejects loopback Hosts; other Hosts must be allowlisted.

In `config.json`, set `allowedHosts` to the approved tailnet hostname(s). `remotePort` defaults to 3848; `CK_REMOTE_PORT` overrides it, and 0 disables the remote listener. Set `pairHost` to this machine's tailnet hostname if the allowlist contains both laptop and mini names. Without `pairHost`, pairing uses the first non-loopback allowed host. A remote bind error is logged while the local UI stays available.

## Deploy notes — the operator/Claude run after review

1. Stop any pre-PR Cockpit before first launchd installation. A pre-PR process lacks `X-Cockpit-Pid`; a launchd bind loser treats it as unknown and retries until it exits. Install the approved code and follow [always-on setup](../always-on.md).
2. **Required for phone/tailnet access:** confirm that both listeners are running, then switch Serve to the remote listener. After code deployment and before this switch, the ts.net URL returns HTTP 403 with “This port is local-only” by design. It stays blocked if this step is missed or Serve is reverted:

   ```sh
   tailscale serve --bg --https=443 http://127.0.0.1:3848
   ```

3. Inspect `tailscale serve status`, then remove the old mapping to `http://127.0.0.1:3847` if it remains under any port/path. The command above replaces the HTTPS 443 root mapping; do not remove that new mapping. Retain unrelated service mappings. No Serve target may point to the primary Cockpit listener.
4. Through the HTTPS endpoint, verify a forged `Host: 127.0.0.1` gets 403 from `/api/token` and pairing management. Open `/live` locally, create a pairing link, and complete **Pair this browser** remotely. Verify revocation blocks remote reads and control even with a previously cached UI token.

This handover was documented, not executed during development. Serve, production launchd and live Cockpit remain unchanged until the approved deployment.

## Daily use

In local `/live`, enter a device label and click **Pair a device**. Copy the HTTPS link and open it in the intended browser within ten minutes. Press **Pair this browser** to consume the code. Preview fetches and repeated GETs leave the code valid. Confirmation POSTs require a matching Host and Origin: HTTP on the primary listener, HTTPS on the remote listener behind Serve. A successful POST sets a Secure, HttpOnly, SameSite=Strict cookie.

Revoke devices from the local device panel. Remote control requires both an active cookie and the UI token. **Rotate UI token** in that panel, or `COCKPIT_DIR=/path/to/state node scripts/ck-token.js rotate-ui`, invalidates the previous UI token. Local pages automatically refetch once and retry after a 403.
