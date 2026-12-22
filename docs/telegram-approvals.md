# Telegram approval buttons

Cockpit can run a separate approval bot on the **mini only**. The deterministic Cockpit handler sends buttons for Claude/Codex dev-session requests and Claude chat permission/question prompts on the mini and connected laptop. Hermes never receives the bot token or handles the buttons. Hermes policy remains `approvals.autonomous: readonly`, `operatorReply: off`; dev sessions still require one tap and Codex full-access rules remain unchanged.

The bot uses outbound HTTPS long polling; it opens no port. The phone can use Telegram without joining the tailnet. Every message includes the Cockpit fallback URL when `pairHost` is configured; that URL still needs access to Cockpit, normally through Tailscale.

## Configuration

Configure the mini `config.json` (replace example paths and IDs):

```json
{
  "hostId": "mini",
  "telegramApprovals": {
    "enabled": true,
    "botTokenFile": "/absolute/state/telegram-approvals.token",
    "chatId": 123456789,
    "userId": 123456789,
    "totpSecretFile": "/absolute/state/telegram-approvals.totp",
    "reauthHours": 12
  }
}
```

Use a new bot, separate from Hermes. Obtain its token and your private chat/user IDs during operator setup; never place credentials in source control, chat transcripts, logs, or Hermes configuration. Both files must be regular files owned by the Cockpit user, mode **0600**. Symlinks are refused. Configuration errors disable this integration without taking Cockpit down. Non-mini hosts do not run the bot.

Install the `qrencode` executable on the mini before enrolling. Run the following **in an interactive terminal, never redirected into a log**:

```sh
node scripts/telegram-approvals-setup.js --init-totp
```

The script reads `COCKPIT_DIR/config.json` (default: the Cockpit state directory), generates a 20-byte secret and prints only its `otpauth://` enrollment URI and terminal QR. Scan with your authenticator. It refuses to replace an existing secret; intentional replacement requires `--init-totp --rotate`. Rotation requires enrolling the replacement secret and invalidating the previous authenticator entry. Restart Cockpit after credential/configuration changes. Changing the bot token, TOTP secret, recipient, or host invalidates saved verification and outstanding buttons automatically. To force fresh verification without rotating credentials, stop Cockpit and remove `telegram-approvals-state.json` before restarting; outstanding requests remain available through Cockpit.

After setup, the operator may explicitly run:

```sh
node scripts/telegram-approvals-setup.js --check
```

This validates the configuration and private files, calls Telegram `getMe`, and sends one test message with an inert button. It prints only status codes. The test button cannot approve anything. Do not run this against production Telegram as part of automated testing.

## Laptop credential

On the laptop mint a dedicated credential:

```sh
node scripts/ck-token.js mint --scope approver --label telegram
```

Securely transfer the one-time plaintext to the mini state directory as `laptop-approver.token`, owner-only 0600. The laptop retains only its token hash. Add `approverTokenFile` to the laptop entry in the mini `peers` configuration; retain the existing peer URL and normal peer credential. The approver credential authorizes only individual approval/pending views and approval decisions, with prompt binding and freshness checks. It cannot read transcripts, send chat input, create chats, pair a device or obtain the UI token. Calls are audited and rate limited. Revoke this token with `ck-token.js revoke <id>` if compromised.

## Authentication and button behavior

Only the configured sender in the configured private chat is accepted. After 12 hours (configurable through `reauthHours`), tapping a button parks the action and asks for a six-digit authenticator code. Reply within five minutes. Codes use RFC 6238 SHA-1, 30-second steps and a ±1-step clock window. Used steps cannot be reused. Five failed attempts cause a 15-minute lockout. Cockpit deletes code messages on both success and failure; do not rely on deletion to erase notifications or other Telegram copies.

After authentication Cockpit rereads the pending request before applying the exact decision. Changed, resolved or expired requests are not applied. Chat approvals always carry the original `promptId` and offered option key; persistent “always allow”/“don’t ask again” options are excluded. Codex requests made by Hermes display “⚠️ Full access — no sandbox, no prompts”. Decision messages replace buttons, including decisions made elsewhere.

Callback tokens are random, single-use and expire after 24 hours. State in `telegram-approvals-state.json` is mode 0600 and includes callback mappings, polling offset, last verification, used TOTP step and lockout. Protect this directory like a credential store. Bot token, authenticator secret, submitted codes and callback tokens must never appear in logs. Content is redacted with Cockpit’s MCP output sanitizer and sent as plain text.

## Verification and troubleshooting

Automated tests use fake local Telegram HTTP servers and temporary state directories; they must never contact Telegram or the mini. Missing configuration/invalid file permissions leave Cockpit healthy with a clear integration error. Check `error.log` for safe error codes, confirm the mini host ID, exact file modes and IDs, and ensure clocks are synchronized. When a button expires or a prompt changes, use the Cockpit link to inspect the latest pending request.
