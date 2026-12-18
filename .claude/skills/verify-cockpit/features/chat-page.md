# /chat

The chat-style UI: a sidebar of chats, a message view and a composer.

## Sub-features

- `sidebar` lists chats in `#sidebarList`; `+` (`data-new`) opens `#newChatSheet`.
- `other Macs`: their cards carry `data-remote="<host>/<name>"` and open `/m#chat=<host>/<name>`; local cards keep `data-open`. View-only sessions have no Open.
- `messages` renders the transcript in `#messages`.
- `composer` sends `#input` with `#sendButton`.
- `files`: inline file cards and the Files panel; see `chat-files.md`.

## How to get to it (user POV)

- Open `/chat`, or `/chat?name=<chat>` for one chat.

## Driving it with Playwright

Preconditions:

- A chat created through `/live` (see `live-panel.md`).

- **Open.** `page.goto(URL + '/chat?name=' + name)`; `#heading` shows the chat.
- **Send.** Fill `#input`, click `#sendButton`. Proof: `GET /api/chats/<name>/screen` contains the text.

## Gotchas

- Messages come from Claude transcripts under `$RUN/home/.claude/projects`; a `cat` chat has none, so `#messages` stays empty.
