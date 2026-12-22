# /live cards and chat panel

The operator starts a chat from `/live`, sees it as a card, opens its side panel, and types straight into the live terminal.

## Sub-features

- `new-chat` opens the New Chat modal and starts a chat.
- `card` shows each controlled chat as `.card[data-chat="<name>"]` under Sessions.
- `panel-open` opens `#panel` (class `open`) with the chat title in `#pTitle`.
- `terminal-type` sends keystrokes typed into `#screen` to the tmux pane.
- `message-box`: `#pComposer` (`#pInput` + `#pSend`). Focused on open with a fine pointer; Enter sends `/input` `{queue:true}`, Shift+Enter makes a new line; a failed send keeps the text; drafts survive polls and closing the panel.
- `ended`: `#pNote` "This chat has ended." with Resume when possible and a link to the conversation; no message box.
- `peer-panel`: clicking another Mac's card (`.card[data-host][data-name]`) opens `#fleetPanel.panel` with `#fleetInput`; a busy peer offers "Queue it"; a peer permission prompt offers only refusals.
- `panel-close` closes the panel with its `Close` button.

## How to get to it (user POV)

- `/live` → `+ New Chat` → optional title → `Start chat` opens the panel directly.
- `/live` → click a card → the panel opens.
- In the panel, click the terminal (status line reads `LIVE — keystrokes go to the terminal`) and type.

## Driving it with Playwright

Preconditions:

- A launched instance; no chat with the same title.

- **Scripted.** `ckv drive "$RUN" "<title>"` runs the whole journey and writes `01-live.png` … `05-card.png` and `result.json`.
- **New chat.** `page.getByRole('button', { name: '+ New Chat' })`, `#mTitle`, `#mCreate`. The POST `/api/chats` answers 201 with `name`; `#panel.open` appears.
- **Type.** Click `#screen`, `page.keyboard.type(text)`. Proof: `#screen` text contains it, and `GET /api/chats/<name>/screen` contains it.
- **Card.** Close with `#panel` → button `Close`; `.card[data-chat="<name>"]` is visible.

## Gotchas

- The scratch HOME must be the realpath (`/private/tmp/...`): a dev chat's cwd must be under HOME and the server compares realpaths. `ckv` already does this.
- With `cat` as the chat command the card shows `Working`, not a Claude state; footer-dependent behaviour (input guard, idle state) needs a seeded pane.
- An Ollama card may appear: the server probes a local Ollama. It is read-only and unrelated to the journey.
