# Chat files

The files a chat produced, shown with the chat: inline cards in the `/chat` timeline, a Files list on `/chat` and in the `/live` chat panel, and a shared full-screen preview. One served module (`/files-view.js` + `/files-view.css`) renders all three, so `/m` can mount it in phase 2.

## Sub-features

- `sources`: files the chat Write/Edit/MultiEdit/NotebookEdit'ed (kind `created` / `edited`); absolute, `~/` or markdown-link paths named in its replies (`mentioned`); paths in Bash commands (absolute, or a bare `out.mp4` / `--out=x.pdf` against the cwd), in MCP tool inputs (a whole string value such as publish_files `files[].path`) and in Bash/MCP tool results (`command`, "Made by a command", listed only if the file changed since the oldest transcript event, so `cat README.md` or `ls /etc` add no rows); files in `<state>/uploads/<chat>/` (`uploaded`); `https://claude.ai/` URLs in a claude-artifacts publish/edit result (`artifact`, type `link`, an `<a target=_blank rel="noopener noreferrer">` row, never fetched by the server). Newest first, capped at 200.
- `roots`: readable only inside the chat cwd, the chat's own uploads folder (a direct child there is judged by name only, although it sits under `.claude`) or `config.files.extraRoots` (default `~/Falaq/Audits`, `~/Falaq/Codex Handoffs`, `~/Documents/Obsidian Vault`, `~/Downloads`, `~/Desktop`, `~/Movies`). A cwd of HOME, `/` or an ancestor of HOME is not a root. A symlink whose name and target types differ (`report.pdf -> evil.html`) is download-only. Written files outside the roots are listed as "Outside the folders Cockpit can show"; secrets (`.env*`, keys, `*token*` and similar) are omitted entirely; mentions that are missing or outside are omitted.
- `icloud`: a dataless (evicted) file is listed as "Not downloaded on this Mac" and never opened; the file route answers 409.
- `video`: `.mp4 .m4v .mov .webm` play in `<video controls>`. The player fetches a ticket (`GET …/ticket?…` with the token, only for a listed file) and then streams `…/file?…&t=<ticket>` with HTTP Range (206, `Accept-Ranges: bytes`, 416 past the end), up to 1 GB, never buffered. A ticket lives 10 min, opens one file of one chat, needs a local or paired device and never opens the list. `.svg`, audio and `.heic` are download-only (an SVG can carry script).
- `contrast` (`/new`): `ck-theme.css` maps the old token names `files-view.css` uses (`--surface`, `--ink-3`, `--blue` …) to the theme; every file surface is ≥ 4.5:1 in light and dark.
- `preview`: markdown rendered with `md.js`, code with line numbers, images and PDFs inline (blob URL), HTML in `<iframe sandbox="">` with a CSP meta; the file route serves HTML with `Content-Security-Policy: sandbox; ...`. Download and Copy path on every file. Esc closes and returns focus.
- `/chat`: `#filesButton` (count in `#filesCount`, 44×44 minimum) opens `#filesPanel` (`#filesList .ckf-row`); cards are `.ckf-card` under the tool use (created/edited) or the reply (mentioned).
- `/live`: `#pFilesBtn` in the chat panel header toggles `#pFiles` (the panel gets class `files`).

## How to get to it (user POV)

- `/chat?name=<chat>`: tap a "Created report.md" card, or Files in the header.
- `/live`: open a chat's panel, then Files.

## Driving it with Playwright

Preconditions:

- `ckv launch`, then create a chat through `/live` or `POST /api/chats` (a `cat` chat; note its name).
- Seed it: `node scripts/seed-chat-files.js "$RUN" <chat> > "$RUN/seed.json"`. This writes a transcript under `$RUN/home/.claude/projects/seed/`, a session file binding it to the chat with cwd `$RUN/home/work`, and the fixture files: `report.md` (written), `src/a.js` (edited), `REPORT.pdf`, `index.html` (with `<script>` and `<img onerror>`), `chart.png` in `$RUN/home/Falaq/Audits/x` (mentioned), plus `.env`, `id_ed25519`, `tokens.json`, `link -> /etc/hosts` and a file under `/private/tmp` (written, must not be readable). Add a number as a third argument for a bulk chat (half written, half mentioned) for the event-loop probe.
- Run the journey: `NODE_PATH="$(npm root -g)" node scripts/drive-chat-files.js "$RUN" <chat>`. Exit 0 and `"ok": true` in `$EVIDENCE/chat-files-result.json` mean every check passed; screenshots `10-…` to `33-…` land in `$EVIDENCE`.
- Second view: `curl` the `files` and `file` routes with `x-cockpit-token` (see `chat-files-result.json` for paths); secrets, the symlink and the outside file answer 404.
- Event loop: seed with `200`, keep `/chat`'s Files panel open in a browser, and run an elprobe against `$URL/api/models`; expect no sample above 50 ms.

- Outputs journey on `/new`: `node scripts/seed-chat-outputs.js "$RUN"` (creates a chat; Bash PDF on `~/Desktop`, a 16 MB ffmpeg `out.mp4`, `ls /etc`, an artifact publish plus a look-alike URL, a reply naming `~/.claude/settings.json`), then `NODE_PATH="$(npm root -g)" node scripts/drive-chat-outputs.js "$RUN"`. It measures contrast at 1440 and 390 px in both themes, plays and seeks the video (206 responses), uploads from the composer and presses Cmd+Ctrl+N from the list, the composer, Files and the terminal, checks chat colours (V14/V15) and the Developer view switch with `/api/usage` held 8 s (V16). `chat-outputs-after.json` holds every check. Add `before` to only measure and screenshot (for a checkout without the change).

## Gotchas

- The terminal check compares the pane before and after Cmd+Ctrl+N; with the `cat` stand-in the pane is empty, so it proves only that nothing appeared.
- An upload whose name matches the secret rule (`*token*`, `*password*` …) is not listed, like any other file.

- Known limit: after a click inside an HTML or PDF preview, keys go to the frame (an empty sandbox cannot forward them), so Esc does nothing until the user taps the dialog chrome (focus returns to Close on pointerup) or ✕. The header shows "Esc or ✕ to close"; the frames are `tabindex=-1` so keyboard users never land in them.
- Known limit: a sparse file (`truncate -s 1M x.md`) also has size > 0 and no allocated blocks, so it is shown as "Not downloaded on this Mac".
- The list keeps the newest 200 files; past that the route sends `X-Files-Total` and the list ends "Showing the newest 200 of N files". Case variants of one path share a row.
- Links and forms in an HTML preview are inert: `href` moves to the tooltip, `action`/`formaction` and `<base>` are removed.
- Use `chromium.launch({ channel: 'chromium' })`: the default headless shell has no PDF viewer and shows a blank frame.
- The sandboxed frame logs "Blocked script execution in 'about:srcdoc'" and CSP image errors on purpose; that is the proof, not a page error.
- Read the HTML frame's `#out` text, not `body.textContent`, which also contains the script source.
- `ckv` copies `src/` at launch: after changing `files-view.*` either relaunch or copy the file into `$RUN/app/`.
- The server reads `files.extraRoots` against the scratch HOME, so the default roots are `$RUN/home/Falaq/...`.
