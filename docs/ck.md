# `ck`: Cockpit from the terminal

`ck` drives the local Cockpit listener through the same HTTP routes as the pages. It requires Node ≥ 20 and has no package dependencies. Start Cockpit first, then run `bin/ck` from the checkout or `ck` after installation.

`install.sh` and `deploy.sh` install the executable and shared client into the mirror and link `~/.local/bin/ck` to the mirror's `bin/ck`. Add `~/.local/bin` to your `PATH`. An existing foreign file, directory or symlink at that path is preserved with a warning; an existing link to this mirror is retained. Installation never stores a token in the CLI or its config.

## Commands

```sh
ck ls [--all] [--host H] [--json]
ck show <name> [--json]
ck new "<prompt>" [--cwd D] [--model M] [--effort E]
       [--profile nondev|dev|dispatch] [--branch B] [--title T]
       [--ultracode] [--provider P] [--file F]
ck say <name> "<text>" [--queue]
ck say <name> --file F [--force-append]
ck say <name> -                        # read standard input
ck read <name> [--last N] [--screen] [--json]
ck wait <name> [--startup-grace 120s] [--timeout 30m] [--until idle,needs_you] [--json]
ck approve <name> <key|label> [--prompt ID]
ck keys <name> <enter|esc|up|down|tab|y|n|1-9>
ck wrap <name>
ck resume <name>
ck kill <name> --yes
ck hosts [--json]
```

`--host H` selects a host for any command. Names accept `ck-example` or `example`. `approve`, `kill`, `wrap` and `resume` require those exact names; other commands also accept unique prefixes of open chat names. Ambiguous prefixes print the candidates and exit 2. `ls` puts chats needing attention first; `--all` includes closed chats. Human output uses one line per chat with its name, state, model, working-directory basename, age and pending title. Color is enabled only on a terminal when `NO_COLOR` is unset.

`read` returns transcript turns by default. `--last N` keeps the final N turns; with `--screen` it keeps the final N pane lines and strips ANSI escapes. `wrap` asks the agent to save its work. `resume` creates the continuation through the existing resume route. `kill` closes a chat; it asks for confirmation on a terminal unless `--yes` is supplied. Noninteractive callers must supply `--yes`.

Provider behavior follows the server API. Claude supports transcript reads and hook-driven state transitions. Managed Codex sessions are correlated by their unique launch directory; status and wait derive running/idle from their jailed rollout and report ended when tmux is gone. Hermes MCP reads expose sanitized Codex turns and bounded command summaries; the Claude transcript HTTP route remains separate. Use `read --screen` for raw Codex terminal output. Automated Codex input requires rollout state `idle` plus a fresh Codex idle footer, with draft/dialog checks before input and Enter. Scoped Hermes input also requires chat ownership; queue/force overrides remain refused. Human UI `queue:true` input remains dialog-guarded.

Hermes creates Codex with `cockpit_create({provider:"codex",workspace:"cockpit",prompt:"…"})`, optionally choosing an allowlisted Codex model and `low|medium|high|xhigh` effort supported by its registry. Codex defaults to dev and requires the operator's existing one-tap dev approval, including on a peer host. With `codex.access:"full"`, Hermes-owned Codex launches use `--dangerously-bypass-approvals-and-sandbox` (full access, no prompts); another access value refuses creation. UI-created launches are unchanged. MCP wait/read/say/kill work; approve/resume/wrap are unsupported. Unexpected dialogs are attention-only and must be answered by the operator in Cockpit.

### Sending long or multiline prompts

`say` uses bracketed paste for `--file`, `--force-append`, text containing newlines, or text exceeding 1,000 characters. Paste never sends Ctrl-C or clears a draft. Before inserting text, default idle-only input and paste both read the bottom input box and refuse a nonempty draft with HTTP 409 `draft present` (exit 6). Styled suggestions are not drafts. Both modes have an inherent time-of-check/time-of-use (TOCTOU) gap between reading the draft and pasting: text typed during that interval can still receive the paste. `--force-append` explicitly appends in paste mode only. Explicit UI `queue:true` keeps default-mode queueing semantics; paste retains its draft guard unless `--force-append` is used. For Claude, `say` defaults to idle-only: both input modes and unforced `/keys` require a fresh hook record and an idle footer as the final nonempty pane rows, with no dialog, menu, or running indicators below the input. Ready states are `idle`, the exact idle reminder in `needs_you`, or a fresh `running` SessionStart with no submitted prompt or tool activity. PR #7 stops the idle reminder from changing the hook state; both paths then agree. Otherwise they return HTTP 409 `{error:"busy",state}`; `ck say` exits 6 with `busy; use ck wait first, or --queue`. `--queue` opts a human into running-turn input by sending `queue:true`. **Risk: a dialog appearing during a queued send can be approved by the input.** The pages send `queue:true` to preserve human queueing. Scoped peer/hermes callers cannot override the idle gate, even with `queue:true`. Before the final Enter, both modes freshly recheck pending dialogs and readiness (idle is required unless the UI caller explicitly queues). A rejected final check leaves text in place without Enter and includes `detail:"left in input box"` in the 409 body and CLI error. **Hermes/MCP must call wait → say for Claude and Codex chats; never queue.** `--queue` appends to Claude’s queue; queued messages are concatenated, so add your own newline separator. Paste preserves line breaks and tabs in the tmux buffer (the TUI may expand tabs), strips ESC, C0 controls except LF/TAB, DEL and C1 controls, submits once, and accepts at most 32 KiB of UTF-8 text. It is available for Claude and Codex chats. The server's default input mode retains its existing newline-to-space conversion and 4,000-character limit.

`new --file prompt.txt` creates the chat without a prompt, polls the same server input-readiness policy for up to 120 seconds, then sends the file in paste mode. On readiness or delivery failure it kills the orphan chat and exits 6 with the reason (or reports a cleanup failure if the server cannot be reached). A positional prompt goes through the existing startup settle loop instead.

```sh
ck new "say PELICAN-7 and stop" --model haiku --profile nondev --title pelican
ck wait pelican --timeout 2m
ck read pelican --last 1
ck say pelican --file followup.txt
```

Use the actual name printed by `new`, or a unique prefix of it.

### Approvals and waiting

`approve` without `--prompt` fetches the current session and requires `state: "needs_you"` with a nonempty `pending.options` array. It resolves an exact key first, then an exact case-insensitive label, then a unique case-insensitive label prefix. The client posts the selected key and `promptId` to `/approve`; the server rereads the prompt before sending the key. A changed prompt or a duplicate approval within five seconds returns a conflict and exits 6 with the server's reason. An absent prompt, unknown choice or ambiguous label raises `ApprovalError`, lists the available options and exits 6. Use `show` to inspect the prompt first. `say` in either input mode and `keys` freshly check the pane and refuse open dialogs with HTTP 409 `approval pending` and the pending prompt (including its ID). `say` exits 6 and directs callers to `ck approve`. Human UI controls may use `force:true` on `/keys`; input has no dialog override.

Claude approvals require one unmatched Cockpit `PreToolUse` hook entry and agreement with the visible tool kind and command. Hook evidence is append-only; `PostToolUse` and `PostToolUseFailure` match entries even when activity updates are throttled. The transcript's single unmatched `tool_use` is a fallback only when hook evidence is absent. When both sources have pending evidence their tool IDs must agree.

For a complete dialog, whitespace-compacted visible command text must equal the canonical command. A clipped Bash dialog requires a sufficiently long matching suffix and is answerable only by the local or paired UI, whose card displays the full canonical command. If clipping removes the header, the UI may reuse the tool kind from a previously verified complete dialog only for identical session, permission-episode, and complete tool evidence; a new or conflicting header invalidates that proof. Peer and Hermes callers cannot approve clipped dialogs. Unknown tool kinds, unexpected input keys, missing, ambiguous, or disagreeing evidence fail closed. AskUserQuestion, ExitPlanMode, WebFetch, MultiEdit, NotebookEdit, MCP tools, and Edit/Write renderings that cannot agree show “Open the chat to answer this one”.

The ID hashes title, option key/label pairs, tool ID, tool name, SHA-256 of the complete canonical input (sorted object keys), and available session/permission-episode scope. Screen text never enters the Claude hash. Unbindable prompts have `promptId: null`; `/approve` retains its existing `409` “prompt not bindable” response. Stale bound approvals return `409` “prompt changed”, followed by a silent UI refresh and short toast. Late evidence refreshes cached prompts.

Other providers retain a weaker best-effort binding: title/options, screen body, and available session/episode scope. Their IDs can change with screen layout or scrollback and do not provide Claude's tool identity guarantee.

To bind an answer to exactly the prompt you reviewed, capture `pending.promptId` from `show --json` and supply it explicitly:

```sh
ck show pelican --json
ck approve pelican 1 --prompt "$PROMPT_ID"  # set to the pending.promptId you reviewed
```

`--prompt` sends the supplied ID and choice unchanged without fetching a newer ID. A stale ID exits 6; inspect the new prompt before deciding again. The shared client equivalent is `client.approve(name, choice, {promptId})`.

`wait` polls sessions every 2 seconds, backing off to 5 seconds, with a default timeout of 30 minutes. It returns when the state is in `idle,needs_you,ended` (or `--until`) after it has observed `running` during this call. An already-pending chat returns immediately with `done: true`; a dead or ended session returns `state: "ended"`. With no session, it checks `/api/chats`: an existing, open, alive chat is still starting. It waits up to 120 seconds for a session, configurable with `--startup-grace` or client `startupGraceMs`, before returning ended. Missing, closed or dead chat records return ended immediately. A completed chat also qualifies if `lastActivityAt` advances beyond that session's value from the first poll. An already-idle chat with no new activity does not immediately satisfy the wait. Poll requests retain the normal request timeout; after the overall deadline, the result is a wait timeout (exit 6), even if the final poll failed.

## Hosts and tokens

With no configuration, the local host is `http://127.0.0.1:3847`. Optional config lives at `~/.config/ck/hosts.json`; `CK_CONFIG` selects another file. Keep a manually created config at mode 0600:

```json
{
  "default": "local",
  "hosts": {
    "local": { "url": "http://127.0.0.1:3847" }
  }
}
```

Selection order is `--host`, `CK_HOST`, then the configured default. Entries can contain `url` and `tokenFile`. Config supports arbitrary HTTP(S) URLs, but remote cookie/peer authentication is outside Phase 1. Point this CLI at the **local listener** with a loopback hostname. A URL using `127.0.0.1` naturally sends the required loopback Host header; the remote listener on 3848 has separate pairing rules. See [pairing](onboarding/PAIRING.md).

Token resolution order is:

1. The explicit `resolveToken` option.
2. `CK_TOKEN`, only for loopback hosts or the single selected host name exactly matching `CK_TOKEN_HOST` (the exact URL when selecting by URL).
3. The selected host's `tokenFile`.
4. For loopback hosts, `$COCKPIT_DIR/.token`, defaulting to `~/.claude/agent-dashboard/.token`.
5. For loopback hosts, `GET /api/token`.

The client never prints or writes a token. Non-loopback hosts do not fall back to this machine's token file or token endpoint. `hosts` reports reachability without including tokens or token-file contents, and never sends `CK_TOKEN` to remote hosts, including a host named by `CK_TOKEN_HOST`. Remote hosts otherwise require their configured `tokenFile` or an explicit client token; missing credentials exit 3.

For an isolated test server, set `CK_CONFIG` to a temporary config containing its temporary port and set `COCKPIT_DIR` to its temporary state directory. Never repoint your normal config just to run a test.

## JSON contract

Every read command supports `--json`. Successful output is one JSON value on stdout with a trailing newline, without color or progress messages. Errors go to stderr and use the exit codes below. Server record fields are passed through; consumers should tolerate additional fields.

| Command | JSON value |
|---|---|
| `ls` | Array of merged chat records, ordered with `needs_you` first. |
| `show` | One merged chat record. |
| `read` | Array of transcript turns, each `{ "role": "you" \| "claude", "ts": string, "blocks": [...] }`. Blocks use the server's transcript representation: `{ "type": "text", "text": string }` or `{ "type": "tool", "name": string, "label": string, "status": "running" \| "done" \| "error" }`. |
| `read --screen` | A JSON string containing ANSI-stripped pane text. |
| `wait` | `{ "done": true, "state": string, "pending": object \| null, "waitedMs": number }`. |
| `hosts` | Array of `{ "name": string, "url": string, "default": boolean, "reachable": boolean, "error": string \| null }`; error is a client error code. |

`wait` success always includes `done: true`, whether it stops at idle, a pending dialog, or ended. A timeout is an error (exit 6), not a successful JSON result.

A merged chat record contains the original chat properties (`name`, `provider`, `model`, `cwd`, timestamps and other server fields), the newest session matching `chatName` as `session` (or `null`), and flattened session properties such as `state`, `needsYou`, `pending`, `sessionId`, `lastPrompt`, `transcriptPath` and `context` when available. `pending` carries `{kind,title,options:[{label,key}],promptId}` when the server recognizes an interactive prompt. For five seconds after an approval, `answered: {promptId, at}` lets a new CLI process retrieve the server's duplicate-approval reason even after the pending options are suppressed. The chat also persists `answeredAt`, `answeredKind` (`deny` or `accept`), and `permissionAnswer: {sessionId, episodeAt, promptId, answeredAt, kind}` bound to the answered session and its exact `needsYou.at` episode. If a permission hook stays `needs_you` after that answer, input can recover once two fresh captures at least 300 ms apart both show no dialog, an idle footer, and an empty draft. Every authorization capture reads hooks before and after capture; a change in session id, state, or `needsYou.at` returns busy. A session or episode mismatch clears the stored answer when observed, and a subsequent submitted prompt invalidates that recovery.

| Exit | Meaning |
|---|---|
| 0 | Success |
| 1 | Other failure |
| 2 | Usage error or ambiguous name |
| 3 | Authentication failure |
| 4 | Chat not found |
| 5 | Offline: connection refused, DNS failure or request timeout |
| 6 | Conflict or not ready, including rejected approval |
| 7 | Accepted into the peer offline queue; not yet delivered |

## Shared client

```js
const { createClient, resolveToken, CockpitError, ApprovalError } = require('./src/client');
const host = { url: 'http://127.0.0.1:3847' };
const token = await resolveToken(host);
const client = createClient({ baseUrl: host.url, token, timeoutMs: 15000 });
const chats = await client.chats({ closed: false });
const detail = await client.chat(chats[0].name);
```

Methods: `sessions()`, `chats({closed})`, `chat(name)`, `create(opts)`, `say(name,text,{paste,forceAppend,queue})`, `inputReady(name,{timeoutMs})`, `screen(name,{lines})`, `messages(name,{last})`, `keys(name,key)`, `approve(name,choice,{promptId})`, `wrap(name)`, `resume(name)`, `kill(name)` and `wait(name,opts)`. The client uses full chat names; CLI prefix matching is a separate convenience. `messages` resolves the transcript path from the chat/session before reading turns. `wait` options include `until` (array of states), `timeoutMs`, `pollMs` and `startupGraceMs` (default 120000).

`CockpitError` exposes `code`, `status` and `message`; codes are `offline`, `auth`, `not_found`, `bad_request`, `conflict` and `server`. `ApprovalError` is the option-checking failure. `create` forwards existing create options and may include `namePrefix: "ck-"` (default) or `"ck-h-"`; all other prefixes are rejected.

## API sources

The client uses the routes in [`src/server.js`](../src/server.js): `/api/token`, `/api/sessions`, `/api/chats`, and the chat `input`, `approve`, `keys`, `screen`, `messages`, `wrap`, `resume` and DELETE handlers. `/api/chats` routes require `x-cockpit-token`; session merging, transcript-path resolution and presentation happen in the client. Existing chat creation, list and default input behavior come from `createChat`, `listChats` and `sendInput` in [`src/chats.js`](../src/chats.js). Structured turns are defined by [`src/transcript.js`](../src/transcript.js). Local authority and pairing are enforced by [`src/pairing.js`](../src/pairing.js), [`src/security.js`](../src/security.js) and the server's listener checks. `ck` does not use terminal-stream or upload routes.

## Fleet and offline queue

Host selection first uses a `hosts.json` entry with a URL (direct connection). Otherwise an alias listed by the default Cockpit's `GET /api/peers` routes through that Cockpit, using its local UI credential. An unknown alias is a usage error. The peer credential stays on the server. A bare chat name uses the default host; `CK_HOST` and `--host` retain their overrides. An explicit `--host` conflicting with a prefix is rejected.

```sh
ck say laptop:ck-h-foo "hello"
ck show laptop:ck-h-foo
ck new --cwd laptop:example-app
ck --host laptop new --cwd example-app
ck ls --all-hosts                 # host column; --json includes host fields
ck hosts                         # peers show “via local” and their status
ck queue --host laptop
ck queue cancel <id>
ck queue release <id>             # release an input held after an earlier failure
```

Prefixes work for every chat-ref command. Peer forwarding does not support `keys`, `--queue`, or `--force-append`. `--queue` is the separate local running-turn input option, not the durable offline queue. Peer creates and input are queued automatically when offline, returning exit 7 and `queued <id> on <host> (<reason>)` (or the queued object with `--json`). Full `ck-` chat names let `say` enqueue without a live name lookup; abbreviated names require an online peer. Approvals are never queued: an offline peer produces exit 5 and `peer offline; approvals are never queued`.

`ls --all-hosts` reads the default host's fleet, merging sessions only with chats on the same host. With no peers, it behaves like `ls`. Queue listing and cancellation/release always use the default Cockpit. `hosts --json` adds peer rows with `name`, `via: "local"`, `status`, `reachable`, `default`, and `error`; direct rows retain their existing shape.

For the default/local host, a bare `--cwd example-app` that is not an existing directory is rejected: `workspace aliases are resolved only on peers; pass a path for the local host or use <peer>:<alias>`. Existing relative directories and explicit paths pass through. Peer workspace aliases are resolved on the target.

Peer body-limit errors return exit 2 with the server's message. For a first prompt larger than 4 KB, create without a prompt, then send the file after creation:

```sh
ck new --host laptop --cwd example-app
ck say laptop:ck-h-returned-name --file prompt.txt
```

A queued create has no chat name yet. Wait for delivery before sending its file; if `new --file` queues the create, the file has not been sent. The CLI reports that fact on stderr.

An online peer dev create returns a pending approval instead of a chat name. `ck new` prints `pending approval <id> on <host>` with exit 0; `--json` preserves `{ "pendingApproval": "<id>" }`. Approve the request on the target first. With `--file`, the CLI explicitly reports that the file was not sent; after approval and creation, use `ck say <peer>:<chat> --file F`.
