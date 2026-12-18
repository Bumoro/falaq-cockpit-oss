# Cockpit verification map

The maintained source for verifying Falaq Cockpit's user-facing behaviour. Read this index, then the matching feature file.

## Baseline preconditions

- An instance from `ckv launch` (see `../SKILL.md`), never the live Cockpit on 3847/3848.
- `ckv doctor "$RUN"` passes.
- Chats run `CKV_CHAT_CMD` (default `/bin/cat`); a seeded pane script stands in for Claude where a feature needs a dialog or footer.
- `$RUN/state` is the Cockpit state dir (`chats.json`, `sessions/*.json`, `config.json`); `$RUN/home` is the scratch HOME.

## Driving conventions

- Playwright, headless Chromium, `NODE_PATH="$(npm root -g)"`. Prefer the ids, `data-action` attributes and button names listed here.
- Wait for the page token (`typeof TOKEN === 'string' && TOKEN.length > 0`) before acting on `/live` or `/m`.
- Mutations go through the page; reads may use the API with header `x-cockpit-token: <TOKEN>` as a second view.

## Proof and skip reporting

- Screenshot each step into `$EVIDENCE` with a numbered name; record the chat name and HTTP status in a JSON file.
- A journey that cannot run (missing seed, no stand-in for a Claude-only behaviour) is reported as not verified with the reason. Never report it as verified through another entry point.

## Features

| File | Page | Scripted |
| --- | --- | --- |
| `live-panel.md` | `/live` cards, New Chat, chat panel, terminal typing | yes: `ckv drive` |
| `live-approvals.md` | `/live` permission-prompt answers on a card | recipe only |
| `wrap.md` | Wrap & Save (`/live` panel) and Wrap up (`/m`, fleet cards) | recipe only |
| `chat-page.md` | `/chat` | recipe only |
| `chat-files.md` | `/chat` file cards + Files list, `/live` panel Files, shared preview | yes: `seed-chat-files.js` + `drive-chat-files.js` |
| `mobile.md` | `/m` | recipe only |
| `phone-laptop.md` | `/` and `/m` for a chat on another Mac: links to its own page, New chat there, startup questions, agents running, pairing | yes: `drive-phone-laptop.js`, `drive-pairing.js` |
| `new.md` | `/` (was `/new`): list, conversation, cards, message box, terminal and chat menu, New chat, More, `/api/stream`, `CkStore` | yes: `drive-new.js` (shell + stream), `seed-new.js` + `drive-new-b.js` (V1–V10) |

## One chat list (2026-12-07)

`/chat-list.js` (`ckList`) builds the cards, names and sections for `/m`, `/chat` and `/live`: Needs you (any live session), Active (by topic on /m and /chat, by device and agent on /live), Not started from Cockpit (view only), Ended. `/chat` adds Closed chats. Proof: the set of (Mac, title, section) read from the DOM is equal on all three, with and without a peer. `up.sh`, `drive.js`, `sweep.js` and `down.sh` in `~/Falaq/Audits/falaq-cockpit-2026-12-07-tabs-typing/scripts/` seed, run and tear down that check with a stub peer that logs every POST.

## Feature entry contract

Each file: an H1 and one paragraph, then `Sub-features`, `How to get to it (user POV)`, `Driving it with Playwright` (starting with `Preconditions:`), `Gotchas`.
