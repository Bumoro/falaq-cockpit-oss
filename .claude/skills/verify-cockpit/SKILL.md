---
name: verify-cockpit
description: Prove a Falaq Cockpit change in a real browser against an ISOLATED Cockpit instance started from this checkout (own port, scratch state dir, throwaway tmux socket, scratch HOME). Use before calling any Cockpit change done, for QA of / (the one-page Cockpit), /live (cards, chat panel, terminal typing, approvals, Wrap), /chat and /m, or whenever you need screenshots of the Cockpit UI. Never drives the live Cockpit on ports 3847/3848.
---

# verify-cockpit

Cockpit is a Node HTTP server (`src/server.js`) that drives Claude Code / Codex chats in tmux and serves `/` (the one-page Cockpit), `/live` (desktop mission control), `/chat` (chat UI), `/m` (mobile) and `/home` (links to the older pages). This skill starts a private copy of it, drives it with headless Chromium (Playwright), saves evidence, and tears it down.

## Hard rules

- Never touch the live Cockpit: ports 3847/3848, `~/.claude/agent-dashboard`, the main `~/falaq-cockpit` checkout, the default tmux server, or the Mac mini. `ckv` picks a free port and refuses 3847/3848.
- Never read `.env*` or token files. `ckv launch` refuses to start if any `.env*` exists within two levels of the checkout.
- Kill only what you started. `ckv cleanup` kills the server only if its pid still has the start time and command recorded at launch, and kills only the `ckv` tmux server on the run's own socket dir. It only accepts a run dir matching `/tmp/ckv.<id>` or `/private/tmp/ckv.<id>`. `run.env` is read as `KEY=value` data, never sourced.
- Chats in the isolated instance run `/bin/cat` (override with `CKV_CHAT_CMD`), never a real `claude`.

## Launch

From the checkout root:

```bash
.claude/skills/verify-cockpit/scripts/ckv launch            # or: ckv launch --evidence /some/dir
```

It prints three lines; keep them:

```
RUN=/private/tmp/ckv.XXXXXX        # scratch: app copy, state, HOME, tmux socket, server.log
URL=http://127.0.0.1:<port>
EVIDENCE=$TMPDIR/ck-verify-evidence/<timestamp>-<pid>   # survives cleanup
```

What launch does, in order: creates the evidence folder first; makes `RUN` under `/tmp` (short path, tmux sockets cap at ~104 bytes, resolved to `/private/tmp` because the server compares cwds against its realpath'd HOME); copies `src/` to `$RUN/app` (so pid files and logs never land in the checkout); writes a minimal `config.json` (alwaysOn, updater/notify/dispatch off); starts `node $RUN/app/server.js` under `env -i` with only an allowlist of variables (PATH, scratch HOME/TMPDIR/TMUX_TMPDIR, `COCKPIT_DIR`, the port, `CK_TMUX_BIN` = a wrapper for `tmux -L ckv`, a `launchctl` stub, `CK_TEST_CMD`, and the test switches that stop ccusage/local-llm/model refresh). Ready means `GET /api/token` answers with header `X-Cockpit-Pid` equal to the pid it started. If anything fails, launch copies `server.log` (when there is one) into the evidence folder, removes everything else it created, deletes the evidence folder if it is still empty, and exits 1.

## Doctor

```bash
.claude/skills/verify-cockpit/scripts/ckv doctor "$RUN"
```

Read-only. Passes only if the recorded pid is still the same process, `URL` is served by that pid, and `/live` returns 200. It also lists the tmux sessions on the throwaway socket. Run it first whenever something looks off.

## Drive

Scripted journey (Feature `live-panel` in `features/`):

```bash
.claude/skills/verify-cockpit/scripts/ckv drive "$RUN" "my chat title"
```

It opens `/live`, waits for the page token, clicks `+ New Chat`, fills `#mTitle`, clicks `#mCreate` (Start chat), waits for `#panel.open`, clicks the terminal `#screen`, types a unique string, waits until the panel shows it, then re-reads the pane through `GET /api/chats/<name>/screen` (second view of the side effect), closes the panel and waits for the card `.card[data-chat="<name>"]`. Exit 0 and `"ok": true` in `result.json` mean every step passed.

For other journeys write a Playwright snippet in the same style (`NODE_PATH="$(npm root -g)" node your.js`; Playwright and Chromium are installed globally). Use the selectors in the feature files. The page token is the global `TOKEN` in `/live` and `/m`; API calls from the page use header `x-cockpit-token`.

## Evidence

Everything goes to `$EVIDENCE`: numbered screenshots per step (`01-live.png` … `05-card.png`), `result.json` (chat name, HTTP status of the create, whether the pane holds the typed text, any error), and `run.env`. Proof standards:

- Exercise the real user path (buttons and keys in the page), not internal setters or direct API writes. API reads are fine as a second view.
- Capture the action and the resulting state, not only the final screen.
- Check side effects (pane content, `$RUN/state/chats.json`, tmux sessions) as well as what is visible.
- The chat command is a stand-in (`cat`), so Claude-specific behaviour (startup dialogs, footer parsing, permission prompts) needs seeded panes; see each feature's Gotchas. Say so when you report.

## Cleanup

```bash
.claude/skills/verify-cockpit/scripts/ckv cleanup "$RUN"
```

Stops the server (identity-checked SIGTERM, then SIGKILL after 5 s, with a warning if it survives), kills the `ckv` tmux server on `$RUN/tmux`, deletes `$RUN`. The evidence folder stays. Confirm with `ps -axo pid,command | grep -F "$RUN" | grep -v grep` (no output) and `ls "$EVIDENCE"`.

## Helpers

- `scripts/ckv` (bash 3.2): `launch [--evidence DIR]`, `doctor RUN`, `drive RUN [title]`, `cleanup RUN`.
- `scripts/drive-live.js`: the `/live` journey `ckv drive` runs.
- `scripts/drive-new.js`: the `/new` shell and `/api/stream` journey (`features/new.md`).
- `scripts/seed-new.js`, `scripts/drive-new-b.js`, with stand-ins `scripts/new-chat.sh` (chat command), `scripts/ask-sim.js` (recorded 3-question dialog) and `scripts/stub-peer.js` (a second Mac): the full `/new` journey (`features/new.md`).
- `scripts/drive-phone-laptop.js` with the stand-in `scripts/claude-sim.js` (`claude-sim.sh` as chat command): two real instances as peers, launched with `CKV_PEER_RUN` (`features/phone-laptop.md`).
- `scripts/drive-pairing.js`: `/`, `/new`, `/home` and pairing on two https `ts.net` names, Chromium and WebKit (`features/phone-laptop.md`).
- `scripts/seed-chat-files.js` and `scripts/drive-chat-files.js`: the chat-files fixture and journey (`features/chat-files.md`).
- `scripts/seed-chat-outputs.js` and `scripts/drive-chat-outputs.js`: chat outputs on `/new` (Bash, ffmpeg video with Range, artifacts, uploads), file contrast and Cmd+Ctrl+N (`features/chat-files.md`).

None of these files is named `*.test.js`: `run-tests.sh` only collects `test/*.test.js`, and nothing under `.claude/` may become a test. Keep it that way.

## Feature map

`features/README.md` indexes one file per user-facing feature. Read the matching file before driving; update it in the same PR when a change adds or alters a user-facing surface (pstack `maintain-verification-skill`).
