# Wrap

Wrap asks a chat to run its session-close protocol. `/live`'s panel has `Wrap & Save` (queued input), `/m` cards and `/live` fleet cards have `Wrap up` (`POST /api/chats/<name>/wrap`). Both must refuse while a permission dialog is pending, so Enter never picks the dialog's default `Yes`.

## Sub-features

- `wrap-save` (`/live` panel, `[data-action="wrap-save"]`, confirm dialog) types the close-out text with `queue: true`.
- `wrap-up` (`/m` `[data-action="wrap-chat"]`, fleet `[data-fleet-action="wrap"]`) types `WRAP_MSG` once and records `autowrap-state.json` for the session.
- `wrap-refused` answers 409 `approval pending` on a dialog pane and sends no keys.

## How to get to it (user POV)

- `/live` → open a chat → `Wrap & Save` → accept the confirm.
- `/m` → a chat card → `Wrap up` → accept the confirm.

## Driving it with Playwright

Preconditions:

- A Claude-shaped chat: the chat must have a session file in `$RUN/state/sessions/` and must not carry `pendingPrompt`/`promptUndelivered`.
- For `wrap-refused`, the dialog pane from `live-approvals.md`.

- **Accept confirms.** `page.on('dialog', d => d.accept())`.
- **Wrap up.** Click `Wrap up` on `/m`. Proof: the pane shows the wrap text once; `$RUN/state/autowrap-state.json` has the session with `phase: "wrapped"`.
- **Refused.** On the dialog pane, `Wrap up` shows an alert and the pane is unchanged; `$RUN/state/autowrap-state.json` is absent.

## Gotchas

- Not yet proven by a run of this skill; `test/server-wrap.test.js` covers the server side.
- `cat` has no Claude footer, so only the UI wrap (queue contract) delivers on it; automation wraps need an idle Claude footer pane.
