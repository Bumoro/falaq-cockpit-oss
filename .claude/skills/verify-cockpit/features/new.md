# / (the one-page Cockpit, first built at /new)

The main page. `/new` answers 302 to `/` and the browser keeps the `#/chats/...` part; the old chooser is at `/home` (More > Older pages); `/m`, `/chat`, `/live` and `/classic` stay: a fixed nav (Chats, More, New chat), the chat list, and a main pane with the open chat, New chat or More. It is kept current by `/api/stream` (Server-Sent Events naming a changed topic) with 5 s polling while the stream is down. Modules: `ck-util.js` (`Ck`), `ck-store.js` (`CkStore`), `ck-router.js`, `ck-list.js`, `ck-conversation.js`, `ck-composer.js`, `ck-cards.js`, `ck-terminal.js`, `ck-newchat.js`, `ck-more.js`, `ck-app.js`; styles `ck-theme.css` + `ck-ui.css`.

## Sub-features

- `colours`: every list row (`.row`) and the open chat header (`.th`) carry a 4 px left stripe `--chat: var(--hue-0..11)`, picked by a hash of the chat's full folder path (the chat name when the folder is HOME or missing), so chats in one folder share a colour on every device. Tokens in `ck-theme.css`, each ≥ 3:1 against the list background in both themes.
- `nav`: `#ck-nav` holds `#/chats`, `#/more`, the New chat button (`data-href="#/new"`, title "New chat (⌘⌃N)"; Cmd+Ctrl+N opens `#/new` from any route, a capture-phase listener so the terminal never sees it; plain Cmd+N and Ctrl+N pass through) and, on desktop, `#ck-theme-btn`. Desktop (> 820 px): a left rail. Phone: a bar fixed to the bottom, also while a chat is open. Same coordinates in every route and theme.
- `routes`: `#/chats`, `#/chats/<key>`, `#/chats/<key>/terminal`, `#/chats/<key>/files`, `#/new`, `#/more`. A key is the chat name on this Mac, `name@mac` on another Mac, `s-<sessionId>` for a session started outside Cockpit, `req-<id>` for a request to start a chat.
- `list` (`#ck-list`, rows `#ck-rows a.row[data-key]`): a chat at a startup question it could not answer (`chat.startupQuestion`, set by the settle loop) is a Needs you row "Waiting at a question in the terminal"; before its first prompt a chat is "Starting" or "Waiting for you", never "Working". Needs you first (badge = open questions + approvals per chat, total in `#ck-nav-badge` and the tab title), Active by topic, then folds `details.fold[data-fold=external|ended|closed]`. Other Macs' rows carry the Mac name, "read only" and `data-readonly`. Chips `.chips [data-filter]` appear with two or more Macs. A Hermes start-a-chat request is a Needs you row `req-<id>`. A "Duplicate work found" row links to More when `/api/duplicates` has pairs.
- `conversation` (`#ck-main .thread`, parts `[data-part=title|sub|banner|scroll|col|endbar|composer|term|files|details|menu]`): one `.msg` bubble per update, tool steps folded in `details.steps`, code blocks `.md-code-block` with a Copy button (`[data-copy]`), file cards from `files-view.js`, the working indicator `.working-now` (role status, three `.dots`, "<agent> is working", elapsed time in `time[data-since]` filled every second, static under reduced motion; only while the chat's session is `running` after its first prompt), "Starting <agent>…" (`p.note`) while the first prompt waits, a `.ask` "Waiting at a question in the terminal" card with "Open the terminal to answer" while `chat.startupQuestion` is set, a `.ask[role=alert]` "First message not sent" card with the message to copy when `chat.promptUndelivered`, banners (offline Mac, view only, read only, signed out), the Ended bar with `data-ck="resume"` when `ckList.canResume`. The newest 200 updates; scrolling to the top (or `[data-older]`) shows 200 more.
- `cards` (`.ask`): approval card with the full command, the Mac, exactly **Allow once** / **Don't allow** (`data-ck="answer"`); without a bound, visible, uncut command only "Open the terminal to answer". Single question: one `.opt` per choice. Several questions: one form, `data-ck="pick|other"`, `.ask-text`, `data-ck="send-answers"` → `POST /answers` once. Request card: `data-ck="request"` → `POST /api/approvals/<id>/approve|deny`.
- `composer` (`[data-part=composer]`): textarea (spellcheck on), `.send` (aria-label "Queue it" while the chat works → `POST /input {text, queue:true}`), `[data-attach]` + `[data-file]` and paste → `POST /upload`, chips `.filechip`, notes in `[data-error]` (with a Queue it button after a busy refusal). Draft key `ck-draft:<page host>:<chat>` in localStorage, cleared only after a 2xx.
- `menu` (`[data-part=menu]`, items `[data-act]`): Open the terminal, Files from this chat, Chat details, Wrap up, Wrap & save, Resume chat, End this chat (confirm → `DELETE`). `[data-act=chat]` returns.
- `terminal` (`[data-part=term]`): the screen (`GET /screen` every second; rows wrap, trailing blanks dropped, full-width rule rows drawn as `span.rule`, so `pre.scrollWidth <= clientWidth` at any width), keys to `POST /term` one at a time; Backspace `BSpace`, Option/Ctrl+Backspace `M-BSpace`, Cmd+Backspace `C-u`; keys row `[data-term-key]` (Esc, Tab, ↑, ↓, ←, →, ⏎, ⌫, Space, Ctrl-C, 1–9; on a phone two rows that scroll sideways under the box) and a typing box.
- `newchat` (`#/new`): Mac (this Mac; another Mac links to its own form, see `phone-laptop.md`), prompt, agent, folder, Advanced (title, model, effort, safe mode, ultra). The model opens on the registry default, `opus` for Claude and the highest listed `gpt-<version>-astra` for Codex, on `/live`, `/m` and `/chat` too; a picked Claude or Codex model is used for that chat only. The agent and effort are remembered, and so is an Ollama or Antigravity model. Body as `/m` sends; a first message over 4,096 bytes is refused before sending; success goes to `#/chats/<name>`.
- `more` (`#/more`): Macs and usage · Tasks · Chats (auto-wrap, auto-restart, Resume all) · Appearance (theme, Developer view) · Phones and browsers (pairing only on the Mac itself) · Alerts · This Cockpit (update, help). Developer view adds Queue, Duplicates, Automation. Theme and Developer view repaint at once (they no longer wait for every More read; `/api/usage` can take seconds), then the reads refresh the page.
- `status`: `#ck-status` (a pill at the top centre, every view) reads "Connecting…" until the first `hello` and after a hidden tab is shown again, "Reconnecting…" while the stream is down, and is empty while live.
- `store`: `CkStore` (`/ck-store.js`): `status()` is `connecting`, `live`, `reconnecting` or `polling`; a failed topic read retries on its own from 3 s up to 30 s; `get(topic)` for `chats`, `sessions`, `approvals`, `fleet`, `chat:<name>`.
- `stream`: `GET /api/stream[?chat=<name>]` sends `hello` `{v, mac}`, then `change` `{topic, v}` within 500 ms of a change, and `: ping` every 15 s. Same access as `/m`; 21st open stream gets 503.

## How to get to it (user POV)

- Open `/`. Pick a chat in the list; the ⋯ menu at the top right of a chat has the terminal, files, details, wrap and end. New chat and More are in the nav.

## Driving it with Playwright

Preconditions:

- Shell and stream only: any instance from `ckv launch`.
- Full journey: a stub peer and seeded chats:
  ```bash
  S=.claude/skills/verify-cockpit/scripts
  node $S/stub-peer.js <free port> &              # the second Mac ("mini"); stop it afterwards
  CKV_PEER_URL=http://127.0.0.1:<that port> CKV_CHAT_CMD=$PWD/$S/new-chat.sh $S/ckv launch
  node $S/seed-new.js "$RUN" "$URL"               # writes $RUN/seed.json
  NODE_PATH="$(npm root -g)" node $S/drive-new-b.js "$RUN"   # writes $EVIDENCE/new-b-result.json
  ```
- **Scripted.** `drive-new.js` (shell, nav, stream latency) and `drive-new-b.js` (V1 nav coordinates in five routes, two themes, 1440 and 390 px; V2 list; V3 live update and stream drop; V4 conversation; V5 message box; V6 cards; V7 terminal and menu; V8 New chat; V9 More; V10 old pages). Each check is in `new-b-result.json` with its proof.
- **Ready.** `page.waitForFunction(() => CkStore.status() === 'live')`, then `#ck-rows a.row`.
- **Proof of keys.** Seeded chats with `.keylog` log every byte that reaches the pane to `<chat dir>/.keys` (e.g. `61627f1b7f1b7f151b09` = a b ⌫ ⌥⌫ ⌃⌫ ⌘⌫ Esc Tab).

## Gotchas

- Chats run stand-ins, not Claude: a `cat` pane has no Claude composer, so a send answers 409 "unsent text in that chat's input box" (correct refusal) and Wrap up answers 409 `draft present`. A chat started with a first message waits ~90 s for a composer that never comes; start with a title only.
- Ctrl-C on a `.keylog` pane stops it (the pane dies), so the journey taps Tab instead; the mapping is covered by `test/ck-terminal.test.js`.
- A chat ended with End chat is closed: it shows in the Closed fold and its Ended bar has no Resume (the server has no resume for closed chats). Resume shows for a chat whose terminal stopped by itself; the journey kills that pane on the ckv tmux socket (`TMUX_TMPDIR=$RUN/tmux $RUN/bin/tmux kill-session`).
- The Hermes request is stubbed with `page.route` (approvals are only read at server start); its row, card and single POST are real page behaviour.
- Dropping the stream: the journey routes `/api/stream` to fail and flips `document.hidden` (hide, show) so the page closes and reopens its stream, like a tab coming back.
- A session started outside Cockpit (`s-<id>`) is read through `/api/chats/ck-<session id>/messages?path=<its transcript>`: the route serves any transcript this Mac tracks, and the name only has to be well formed.
- The seeded approval carries a long unbroken path; V1 checks every `#ck-main .scroll` and `.page` for sideways overflow at 390 px.
- Each open tab holds one HTTP/1.1 connection on localhost; a hidden tab closes its stream and reopens it when shown.
- Real CLIs (startup dialogs, the working indicator, approval and question cards): `ckv` runs `cat`, so prefer the recorded panes in `test/fixtures/` (`dialogs/*-v2.1.341.txt`, `codex-0.175.0-*.txt`) fed through a stub tmux. If a real CLI run is unavoidable, never point it at the operator's real home: give the instance a scratch `HOME`, `CODEX_HOME` and `CLAUDE_CONFIG_DIR` (sign in there once), reach the CLIs through shims on the instance's PATH (children get `/opt/homebrew/bin` before PATH, so set `CODEX_HOME` on the server too), run Claude with `--setting-sources project`, and put Cockpit's hooks (`src/hooks.template.json` filled with `$RUN/app`) in each chat folder's `.claude/settings.json`, so nothing reaches the live dashboard or the real config. Drivers used for step 1: `~/Falaq/Codex Handoffs/2026-12-10-cockpit-step1-fixes-evidence/scripts/`.
