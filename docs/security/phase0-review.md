# Phase 0 security review

This change implements the security floor and always-on behavior from the October 3, 2026 Hermes ↔ Cockpit handoff. It does not enable scoped access to existing chat/control routes. Deployment and live launchd installation remain the operator's review gate.

## Trust boundary

Tailscale Serve routes by TLS SNI and preserves the client-supplied Host, including a forged loopback Host (Claude's live probe, October 3, 2026). Neither Host nor the socket's remote address establishes locality. The primary listener (`127.0.0.1:3847`) is local-only; Serve must target the separate remote listener (`127.0.0.1:3848`). Local authorization requires `req.socket.localPort === PORT && isLoopbackHost(req)`. Non-loopback Hosts on the primary listener receive a plain-text local-only 403, even when allowlisted. Loopback Hosts on the remote listener also receive 403. Both listeners retain duplicate-Host rejection and hostname allowlisting.

Remote bootstrap/read access requires an active paired-device cookie. Every remote UI-token route also requires that cookie, so revocation immediately blocks a cached UI token. Local requests retain token-only control. Scoped bearer credentials remain limited to `/api/whoami`. UI-token rotation replaces `.token` at mode 0600; all four UI pages refresh their token once and retry a rejected token request.

See [pairing and Serve handover](../onboarding/PAIRING.md) for the deployment steps the operator/Claude must run. The Serve switch is required for any phone/tailnet access: after code deployment and before the switch, the ts.net URL returns the local-only 403 by design. Remove every Serve mapping to the primary listener.

## Previously unauthenticated GET routes

“Gate” means primary listener with loopback Host, or remote listener with active paired cookie, after Host validation. The same gate covers unsupported methods on these paths so another method cannot bypass it.

| Route | Decision | Reason |
| --- | --- | --- |
| `/api/token` | Gate | Returns the UI control credential. |
| `/api/sessions` | Gate | Session prompts, working directories, transcript paths. |
| `/api/events` | Gate | Event payloads, agents and tasks. |
| `/api/duplicates` | Gate | Session relationships and operational details. |
| `/api/notify` | Gate | Notification status and operational metadata. |
| `/api/usage` | Gate | Private provider/account usage. |
| `/api/models` | Gate | Provider catalog details; can trigger refresh. |
| `/api/providers/ollama/models` | Gate | Local installed model inventory. |
| `/api/watchers` | Gate | Watcher summaries and details may include private content. |
| `/api/workers` | Gate | Worker tasks and paths. |
| `/api/new-chat-defaults` | Gate | Saved workspace/default settings. |
| `/`, `/live`, `/m`, `/chat` | Gate | Dashboard entry points. |
| `/classic`, `/index.html` | Gate | Aliases of the classic dashboard. |
| `/help` | Keep public | Static help; no state or credentials. |
| `/md.js` | Keep public | Static markdown renderer; no state or credentials. |
| `/falaq-logo.png`, `/logo.svg` | Keep public | Static branding assets, including the pairing instructions page. |

Existing token-gated GET routes (`/api/chats` and its read actions, `/api/update`, `/api/autowrap`, `/api/dispatch`) require a UI token plus an active device cookie on the remote listener; locally the UI token suffices. A scoped bearer token grants no access to them.

New GET routes have explicit credentials: `GET /pair` renders a confirmation form without consuming the code; same-origin `POST /pair` consumes the one-time, expiring code. `/api/pair/devices` requires both the UI token and the primary local listener; `/api/whoami` accepts the UI token, an active scoped bearer token, or a paired cookie.

## Validation

Final test counts, acceptance evidence, commit IDs and limitations are recorded in the pull request and the handoff report. All verification runs use disposable state and test instances; no production deployment or launchd restart is part of this change.

## Pairing and token operations

Open `/live` on `localhost`, enter an optional device name, and click **Pair a device**. The page shows the one-time HTTPS link and a **Copy link** button. This version uses the approved copy-link fallback rather than a QR encoder. Open the link on the remote browser within ten minutes and press **Pair this browser**. Link-preview GET requests do not consume the code. Configure `pairHost` to choose the pairing hostname when multiple tailnet hosts are allowlisted; otherwise the first non-loopback allowed host is used. The laptop's device list can revoke that browser. Pairing secrets are 32 random bytes; only their SHA-256 hashes are stored in `paired-devices.json` (0600). The browser cookie is HttpOnly, Secure, SameSite=Strict and expires after one year.

Scoped credentials are administered locally from the repository:

```sh
COCKPIT_DIR=/path/to/state node scripts/ck-token.js mint --scope hermes --label 'Hermes mini'
COCKPIT_DIR=/path/to/state node scripts/ck-token.js list
COCKPIT_DIR=/path/to/state node scripts/ck-token.js revoke TOKEN_ID
COCKPIT_DIR=/path/to/state node scripts/ck-token.js rotate-ui
```

Omitting `COCKPIT_DIR` targets `~/.claude/agent-dashboard`. Mint prints the plaintext once to stdout and the token ID to stderr. Keep the plaintext outside source control. `tokens.json` stores hashes and metadata at mode 0600; list never returns hashes or plaintext. Phase 0 bearer credentials work only at `/api/whoami`, which returns the scope, ID and label. They do not authorize chat reads or mutations.

`audit.jsonl` records final statuses for credential-bearing token-gated mutations, plus successful pairing and CLI token administration events. Aborted responses are recorded once with status `aborted`. Requests without credentials increment an in-memory counter, summarized at most once per minute as `kind: unauth`, with a total and the top five paths. Bodies, query strings, prompts and credentials are excluded. Ordered asynchronous appends rotate at 5 MiB and retain `audit.jsonl.1` through `.5`.

See [always-on installation](../always-on.md) for startup configuration and the launchd review procedure.
