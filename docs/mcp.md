# Hermes MCP — core Phase 4b

`POST /mcp` exposes 14 strict tools using stateless Streamable HTTP and Node built-ins. Local mutations call the same guarded in-process actions as the UI and peer routes. Core 4b includes the target-side peer projection route, but ships a `not_configured` laptop gateway. The separate 4b-laptop PR must wait for merged 3b and successful two-server acceptance. No live configuration is installed by this change.

## Authentication and transport

Tailscale Serve must point at the remote listener (3848), as described in [pairing](onboarding/PAIRING.md). `/mcp` alone accepts an unpaired `Authorization: Bearer <scope:hermes token>` there. Host validation runs before MCP; UI credentials, peer tokens and cookies cannot authorize MCP. Existing remote UI routes still require pairing. The primary listener is loopback-only and the remote listener rejects loopback Hosts.

An Origin, if supplied, must be an exact allowed origin: HTTP loopback with the primary port locally, or HTTPS on a configured non-loopback Host remotely. The body limit is 256 KiB. Responses contain no session ID or SSE stream; GET/DELETE return 405 with `Allow: POST`. Notifications return 202 with an empty body and never invoke tools. `initialize`, `ping`, `tools/list`, and `tools/call` are supported. Protocol versions are 2025-06-18 and 2025-03-26, with unsupported initialization proposals falling back to 2025-06-18; unsupported `MCP-Protocol-Version` headers return 400. `serverInfo.version` comes from the deployed `package.json`.

The [2025-06-18 transport specification](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) was verified in 4a. JSON-only responses, omitted sessions, and GET/DELETE 405s are permitted. Compatibility limits: batches are rejected even for negotiated 2025-03-26; legacy HTTP+SSE is absent. Clients may omit the recommended Accept combination, but JSON Content-Type is required. Authorization uses provisioned bearer tokens, without OAuth discovery/registration. Unknown tools and invalid arguments return JSON-RPC `-32602`; execution failures return `isError:true` and a concise message.

## Policy and deployment gates

Copy `hermes-policy.json.template` to `STATE_DIR/hermes-policy.json` at mode 0600 during an authorized deployment. Workspace aliases resolve locally on mini; laptop aliases name peer workspaces rather than paths. Models must be both allowlisted and available. `dispatch` requires `branch`; other profiles reject it. The loader checks file identity on each call, validates the schema, and retains the last good policy on deletion or invalid edits. **Token revocation is the kill switch.** Without any good policy, tools fail closed; discovery remains available.

The four decided defaults are:

```json
{
  "approvals": {"autonomous": "readonly", "operatorReply": "off"},
  "privacy": {"hideOperatorPrompts": true},
  "prompting": {"operatorDevChats": "refuse"}
}
```

| Switch | Behavior |
| --- | --- |
| `approvals.autonomous` | `readonly` permits only exact, workspace-confined, classified inspection; `never` refuses every autonomous answer. |
| `approvals.operatorReply` | `off` refuses every claimed relayed answer; the operator answers in `/live` or `/m`. `single_use` allows any offered non-persistent choice, including a write command, under either autonomous setting. |
| `privacy.hideOperatorPrompts` | `true` hides user turns not matched to a ledger hash of a delivered Hermes prompt, including the operator's turns in an owned chat. `false` exposes them sanitized. |
| `prompting.operatorDevChats` | `refuse` blocks prompting a non-owned dev chat (missing profile also means dev). `allow` permits it for Claude; Codex always requires ownership. Approved, owned dev chats remain promptable. |

Persistent options are forbidden for Hermes under every setting and basis. Under `single_use`, `operator_reply` is **attributable, not verified**: Cockpit cannot prove the operator actually sent a reply. A future one-time code delivered only to the operator could make this verifiable; it is not part of 4b. `notify` is accepted as a plain object; the events module validates its contents. Do not install a policy containing `notify` before this validator support is deployed.

**Mini deployment requires the Phase 5b relock first:** Telegram terminal and delegation must be disabled and verified before minting/installing a real Hermes MCP token. Those channels can fetch the UI token over loopback or read state files and bypass MCP restrictions, including dev approvals. Core code may be reviewed and merged under the deployment process, but these token/profile gates remain. Token revocation, not policy deletion, disables MCP access.

## Tools and results

Every schema has `additionalProperties:false`. Chat IDs are `host:ck-name`; a bare name means mini. Approval/queue IDs use `host:uuid`; a bare UUID means mini. Tool results contain text JSON, except the wrapped prose read. Error results use `isError:true`.

| Tool | Input | Result / restrictions |
| --- | --- | --- |
| `cockpit_hosts` | `{}` | Hosts, workspace aliases, create count/cap, weekly usage and `policy:{autonomous,operatorReply,hideOperatorPrompts,operatorDevChats}`. Laptop status comes from the gateway. |
| `cockpit_list` | `{host?,state?,mine?,limit?}` | Without `host`, returns `{chats, hostsUnavailable}` for both hosts; explicit `host` returns an array. `limit` is 1–50 (default 20); `needs_you` rows may exceed it for combined and laptop lists. `needsYou` includes verified pending fields. |
| `cockpit_status` | `{chat}` | State, sanitized title/model/latest user turn, pending choices, `pendingPrompt` and `promptUndelivered`. |
| `cockpit_read` | `{chat,last?}` | Last 3 turns by default, at most 10; prose and tool-name markers, capped by `readMaxChars`. No screen argument. |
| `cockpit_create` | `{prompt,workspace,provider?,title?,model?,effort?,profile?,branch?}` | `{status:'started',chat}` or `{status:'pending_approval',approvalId,host}`; future gateway may return `{status:'queued',queueId,host}`. |
| `cockpit_say` | `{chat,text}` | `{status:'sent'}`; future gateway may return `queued`. Idle-only, no queue/force flags; owned Codex chats require rollout idle and the idle footer. |
| `cockpit_approve` | `{chat,choice,promptId,basis}` | Offered key only; `promptId` is 16 lowercase hex; `basis` is `autonomous` or `operator_reply`. |
| `cockpit_wait` | `{chat,timeoutSec?,until?}` | `{state,done,pending?}`; at most 25 seconds per call even if timeoutSec is up to 240. Loop on `done:false`. |
| `cockpit_wrap` | `{chat}` | Owned chat only, with fresh idle and before-Enter checks. Peer wrap also refuses idle, draft and dialog conflicts; UI wrap behavior stays unchanged. |
| `cockpit_resume` | `{chat}` | Owned dev Claude chat with a dead pane only; intentionally killed (closed), nondev and dispatch chats cannot be resumed. |
| `cockpit_kill` | `{chat}` | Owned chat only; preserves transcript-path capture. |
| `cockpit_approval_status` | `{approvalId}` | Own requests only, `{status,chat?}` with host-qualified approved chat. |
| `cockpit_queue` | `{host?}` | Hermes-requested items only; core mini never queues and laptop is not configured. |

`cockpit_list` orders rows by most recent activity. Laptop listing considers at most the 50 most recently active open candidates, reads their live state before applying `state`, `mine` and `limit`, then obtains full status for selected rows. Closed/dead laptop chats are excluded, so `host:'laptop', state:'ended'` returns `[]`. In the no-host envelope, `hostsUnavailable` is empty when both hosts succeed. A failed individual laptop projection is skipped while successful rows remain available, with `{host:'laptop', status:'partial'}` in `hostsUnavailable`; an explicit laptop request still returns an array of successful rows. Gateway/status/fleet failures report the host as `unavailable` (or its reported offline/not-configured status), without raw error text.

Hermes resume recovers an owned dev Claude chat whose pane died while its registry record remains open. Kill closes the record and ends ledger accounting, so it cannot be followed by resume.

Input state is checked before typing and again before Enter. Every non-UI input preflight refuses an existing draft with 409 `draft present`, including short text and wrap. Hermes text rejects all C0 controls except newline/tab, plus DEL and C1 U+0080–U+009F (including bare Escape and escape sequences); CRLF is normalized to LF while bare CR stays rejected, with 400 before sending or creating a chat. Busy → wait, draft → leave intact, pending permission → relay or approve instead of saying. If state changes after paste, the text stays in the input box and no Enter is sent. No Hermes path sends C-c, Escape, raw terminal keys, or accesses files/uploads/update/dispatch control routes or the dev-approval decision endpoint.

Create reservations serialize cap checks and launches: daily creates, live Hermes chats and weekly usage stop are enforced together. Registry counts remain a migration lower bound. Weekly usage reuses `usage.weekTileMode`, including estimates. A shared rolling minute window enforces `callsPerMinute` across Hermes credentials. A prompt over 32 KiB is refused before creating a chat. Claude multiline or over-1000-character prompts create an empty chat, wait up to 60 seconds for guarded readiness, then paste. Codex first prompts use its guarded settle delivery, including multiline prompts. A failed delivery returns an MCP error with the started `chat` ID and guidance to use `cockpit_say` on that chat after the draft is cleared; do NOT create again. Inline first prompts retain the existing pending/undelivered markers. A server restart during pending inline delivery loses the in-memory candidate hash, so privacy remains hidden until a later successfully recorded Hermes prompt; ownership alone never reconstructs a prompt hash.

Dev creation creates an approval on the execution host. The UI decision re-resolves the alias, rechecks current model/caps/weekly usage while retaining its reserved slot, and stamps `createdBy:{scope:'hermes',id}` with `ck-h-` naming. Hermes cannot approve that request itself. `/live` labels these cards `Requested by Hermes`; 5b owns the equivalent `/m` expression update. ApprovalsStore provides `onChange` for 5b; core 4b does not emit approval events or register `cockpit_events`.

## Permission approvals

Pending commands require one unmatched structured transcript tool call and independent agreement with the complete strict screen dialog and per-tool input keys. Ambiguous, forged, unsupported or incomplete evidence is `unparsed`. Hard-wrapped long commands are always `unparsed` (fail-closed); the verifier does not reconstruct commands across physical lines. The strict joined capture supplies evidence and prompt identity in `pendingFor`; the approve action rechecks that identity with fresh captures. This is the shared `prompt-reader.promptId` implementation, not a second hash.

A token must have received the `(chat,promptId)` pair through status/wait/list within the last 30 minutes (bounded to 500 remembered pairs). The selected key must still exist. Persistent labels containing don't-ask, always, all, allow, this project, working director, session, remember or auto are refused. Served evidence also binds the tool name, a canonical hash of input and execution cwd, session and episode. Immediately before sending the key, the shared approve action reloads the session and current unmatched transcript tool call and rejects changed evidence with 409 `prompt changed`. It then takes a fresh strict joined capture and reuses the projection’s screen/transcript agreement check, comparing complete option labels with the projected options. Any mismatch or final capture failure returns 409 `prompt changed` without a key. It rechecks the prompt and liveness, suppresses repeat sends for 5 seconds, and records the answer bound to session, episode and prompt ID. Existing UI response shapes remain unchanged. Stale errors include sanitized/wrapped current options.

`pending.autonomous:{eligible,reason}` reports server authority. Autonomous approval additionally requires option key `1` with label exactly `Yes`, `readonly` policy, `commandExact:true`, and the classifier's approval. Claimed `operator_reply` never bypasses the configured off switch, served binding, prompt binding or persistent-option ban.

The launch cwd must canonicalize inside an allowlisted policy workspace, or a cockpit-owned nondev `ws-*` / dispatch worktree. That workspace is the confinement boundary; a home-directory dev chat is ineligible. Relative operands use only the `cwd` on the assistant transcript entry containing the unmatched tool call, and that directory must canonicalize inside the workspace boundary. A missing, empty or non-string assistant `message.id` discards the cwd. If that tool call shares its assistant `message.id` with any other tool call, its cwd is discarded: sibling blocks are stamped before any tools run, and an earlier sibling may have changed the shell directory. Missing, invalid or outside cwd refuses relative operands; launch/session cwd and earlier `cd` commands never substitute. Absolute operands can still qualify. Every operand must exist and canonicalize inside the boundary. Paths outside the real workspace, parent-directory (`..`) segments, dangling symlinks, shell expansions/operators, unknown commands/flags and credential paths fail closed. Recursive searches and `ls -R` / long listings must prove the traversed tree is safe within a 1,000-entry scan; symlinks, protected files or an incomplete scan refuse autonomy. Read deny rules from `nondev-profile.json` plus `.git-credentials`, `.codex/`, `.docker/config.json`, `.kube/config`, `.pgpass`, `.slack-webhook`, `.git/config`, browser `Library/Application Support/*/Cookies`, and case-insensitive `id_*` and additional secret/key/token names also protect credential files inside a repository. Bash accepts only explicit flag subsets for `ls`, `cat`, `head`, `tail`, `wc`, `pwd`, and `grep`; this excludes preload, decompression, follow and unlisted executable flags. The grep parser follows the trusted Claude shell wrapper’s restricted flag contract. Only the listed command flags are accepted. Short flags combine only when none takes a value. Explicit grep patterns use separate `-e PAT` arguments; `-f`, `--file`, `--regexp` and attached value forms are refused. All remaining operands must pass path checks. Credential denies apply to both requested paths and canonical targets. A hard link inside the workspace to an outside secret cannot be detected by realpath; this is an accepted confinement limit.

**Git is never autonomously eligible.** Even `git status` or `git diff` can execute repository-configured programs through fsmonitor, external diff, pager or textconv; argv checks cannot prove safety. Running tests executes mutable repository code and also requires the operator.

In nondev chats, Read/Grep/Glob, `ls`, `pwd` and `git status` are profile-allowed and normally show no dialog; `cat`/`head`/`tail`/`grep`/`rg` and git diff/show/log are profile-denied and also show no dialog. Most real nondev permission dialogs are therefore outside-workspace reads, which must go to the operator. Autonomy mainly covers `wc` and workspace reads that prompt for another reason. In dev chats it also covers the allowed workspace inspection commands. This narrow scope is intentional.

## Projection and privacy

Claude reads expose assistant prose, user prompts allowed by privacy, and `[tool: Bash]`-style name-only markers. Claude tool input/output, file payloads, thinking and raw screens never enter reads; paths do not enter Claude tool markers. Codex additionally exposes bounded command summaries as described below. Assistant prose and pending commands can still contain paths. A user turn is Hermes' own only when its normalized hash matches a successfully delivered prompt recorded for that token and chat. Name/registry ownership alone never reveals the operator's text. With hiding enabled, other turns become `[the operator's prompt, N chars]`; titles and latest-user previews use the same rule. Pending input values stay key-only when the latest user turn is not Hermes-matched, including when hiding is off.

Redaction is a best-effort secondary layer. The primary protections are the reduced surface and two-source approval verification. Assume anything a chat writes in prose could reach Hermes. All chat-derived text uses the existing sanitizer and untrusted wrapper; sanitize before clipping. Logical text blocks are joined before scanning; reads retain the newest complete tail. The scanner bounds input to 16,000 characters (or twice the output cap), drops incomplete boundary lines/orphan quote tails, neutralizes marker lookalikes and controls, and masks credential-like values. It cannot guarantee arbitrary prose is secret-free. No second sanitizer or chat-text regex pipeline is introduced.

The shared projection preserves the hardened real Claude Code dialog matching. Bash descriptions verify only in the captured position before the fenced command with exact framing; option-shaped descriptions and uncaptured trailing descriptions fail closed. Read and Grep retain their captured `Read(path)` and `Search(...)` layouts.

The peer-only target route is:

```
GET /api/chats/:name/mcp?view=status|read|state&last=N&owned=0|1&hide=0|1&sent=h1,h2
```

It returns sanitized, unwrapped projection data on the execution host, never raw screen or tool output. `sent` accepts at most 50 comma-separated 16-hex hashes. Missing privacy parameters fail closed (`owned=0,hide=1,sent=[]`); malformed parameters fail. Privacy/ownership comes from these mini-ledger parameters, never a target Hermes policy or peer-created registry stamp. The target classifies paths against its trusted local peer workspace allowlist; the mini applies its policy before approving. `view=state` returns only state for cheap wait polling. Read snapshots share transcript/path-list reads and projected pending results within one call; a later call or approval gets fresh evidence. Real mini gateway forwarding and offline queue delivery remain the separate laptop PR. Offline permission approvals must never be queued.

## Ledger, audit, and activity

`STATE_DIR/hermes-ledger.jsonl` is append-only, mode 0600, rotated at 2 MiB with two retained segments. Rows contain `{v:1,ts,actorId,host,kind,chat?,approvalId?,queueId?,promptHash?,status}` plus reservation/snapshot accounting. Kinds are create, approval, queued, first_prompt, prompt and owned_snapshot. Prompt text is never recorded. `promptHash` is the first 16 hex characters of SHA-256 after CRLF→LF and trimming trailing whitespace per line and at the end.

Each new segment starts with ownership snapshots for not-ended owned chats, carrying at most 50 recent prompt hashes. Live ownership and privacy survive repeated rotations. Every retained local owned chat is reconciled against liveness, including entries previously marked ended, so recovered panes count toward the live cap again. Approval polling writes a ledger entry only when status changes. Ended chats that rotate out lose ownership; lifecycle actions refuse and user turns become hidden (fail closed). Retained daily accounting prevents rotation from resetting today's cap. Registry ownership must still match for local lifecycle actions; another Hermes token cannot manage a chat.

Every recognizable tool call, including notifications and invalid arguments, is rate-checked before audit. Registered extension names use the same strict schema validation and auditing. `extraTools` entries are `{definition,call(args,ctx)}`; names match `^cockpit_[a-z_]{1,40}$` and cannot shadow built-ins. Transport normalizes unregistered names to `unknown`. Audit contains `{ts,scope:'hermes',actorId,tool,chat?,host?,status,ms,basis?,choice?}`, where choice is a numeric offered key, never a label. No prompts or credentials are logged. Excess calls use a bounded summary. Audit storage errors are logged rather than making audit persistence a transactional send condition.

`GET /api/hermes/activity` requires both `x-cockpit-token` and a local or paired device, and rejects scoped bearer callers. It returns `{configured,policy,weeklyUsagePct,todayCreates,calls,liveChats,approvals,queue}`; policy includes all four switches and caps. Calls are the last 50 approved metadata records read from at most 256 KiB of the audit tail. Live rows are `{id,state}`. No prompt/output is added to this route. The `/live` Hermes panel is hidden without a configured policy, polls every 10 seconds while visible, renders with `textContent`, and shows switch states, creates/cap, usage, owned live chats and calls. Existing session/chat/UI response shapes remain unchanged.

## Verification and artifacts

`scripts/cockpit-mcp-check <test-url> <test-token-file>` checks authenticated ping, initialize, all 14 schemas and hosts, ending `RESULT: PASS|FAIL`; it never prints the token or follows redirects. Acceptance uses disposable state, HOME and tmux namespaces, then real Claude HTTP MCP calls and `/live` screenshots. The handoff report records actual checks and anything not verified; fixtures alone are not real-TUI acceptance.

Hermes deployment artifacts are unapplied patch files under `~/hermes-profile/`: `cockpit-skill-4b.patch` and `cockpit-mcp-4b.patch`. Apply only during an authorized deployment after the relock gate. Keep falaq-os/falaq-memory registrations, the env-referenced `Bearer ${MCP_COCKPIT_API_KEY}`, and the 14-tool list. Core 4b does not edit the live mini profile, mint a production token, deploy, or merge.


Settle delivery for newly created or resumed Claude/Codex chats checks the composer before typing. A draft leaves `pendingPrompt` intact with `promptUndelivered` and reason `draft present`; stored prompts are validated again. Claude settle delivery, including UI-created chats, also requires a fresh idle footer before paste. A pane with no recognizable composer is treated as an unresolved draft (HTTP 409 `draft present` on input). Antigravity and other providers without Claude/Codex segmentation retain their original first-prompt delivery path.

With `autoWrap.autoRestart:true`, Hermes continuations retain the parent's actor through the regular serialized creation path: `ck-h-` names, ledger reservations, daily/live caps, workspace/model policy, and dev approval requirements all apply. Nondev continuations receive a fresh isolated workspace. Refusals stop that restart attempt and appear as `cockpit_auto_restart` activity with a reason. UI continuations retain their existing creation path.

Hermes autonomy assumes the workspace's own Claude configuration (`.claude/settings*.json` env/hooks and `CLAUDE_ENV_FILE` hooks) and the user's `~/.claude/settings.json` are trusted. Workspaces are allowlisted, the operator-owned repositories for this reason. Settings/hook-injected execution-time environment is outside the trust boundary; launch scrubbing cannot prove that environment safe.

As a cheap guard, each classification checks the workspace boundary and chat launch workspace's `.claude/settings.json` and `.claude/settings.local.json`. An `env` key named `BASH_ENV`, `ENV`, `RIPGREP_CONFIG_PATH`, `GREP_OPTIONS`, `CLAUDE_CODE_SHELL_PREFIX`, `CLAUDE_CODE_SHELL`, `ZDOTDIR`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, `SHELL`, `PATH`, or any `*_OPTIONS` refuses autonomy for the chat with `workspace settings modify the shell environment`. Invalid/unreadable settings also fail closed. This is not a comprehensive audit of hooks or inherited configuration.

Bash `rg` is never autonomous: ripgrep reads `RIPGREP_CONFIG_PATH`, so `rg` dialogs go to the operator (`rg requires operator approval`), stricter than the handoff allowlist. Relay its numbered options to the operator. `grep` remains autonomous within its existing flag/path grammar. The local shell wrapper's BSD-grep fallback triggers are refused in every argument position, including literal patterns; regression tests pin these triggers. This assumes the trusted Claude installation and embedded executable remain available.

The built-in `Grep` tool uses Claude's embedded ripgrep, which reads `RIPGREP_CONFIG_PATH`. It stays autonomous within its existing path contract and relies on the launch scrub and settings guard under the trusted-configuration assumption, not the Bash `rg requires operator approval` rule.

Cockpit create/resume removes `RIPGREP_CONFIG_PATH`, `GREP_OPTIONS`, `BASH_ENV`, `ENV`, `CLAUDE_CODE_SHELL_PREFIX`, `CLAUDE_CODE_SHELL`, `ZDOTDIR`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH` from childEnv and unsets them in the pane command, reducing exposure to inherited environment values. This does not clear or prove the absence of values retained by the tmux server, nor prevent trusted shell startup files or hooks from setting them again. `SHELL` is guarded in workspace settings but preserved at launch. The persisted `envScrubbed` marker is defense in depth only and is never used as evidence for autonomous eligibility.

Hermes resume uses the same serialized launch capacity gate as create, including pending create reservations. It refuses at the live-chat cap; a failed resume releases the slot. Auto-restarts require an active parent token and consume the shared `callsPerMinute` window, including revoked-token attempts. A manual wrap cannot reset an in-flight restart. If the continuation exists but delivery fails, it remains counted and is labelled "started, first prompt not delivered".

Persisted auto-wrap `restarting` entries expire after ten minutes into `restart-refused`; inspect for an existing continuation before manually wrapping again. Inline and multiline first-prompt failures both propagate the started chat ID so auto-wrap records "started, first prompt not delivered". Settle-capture failures persist only `pane unavailable`.

A soft-window first-prompt delay returns `{status: "started", chat, firstPrompt: "pending"}` while settle delivery continues. Reconciliation records the prompt as sent after delivery proof; auto-wrap records a successful restart without a not-delivered label. Only an explicit delivery failure or a missing, closed, or dead chat reports not-delivered.

Interrupted create reservations recover on ledger load and reconciliation. A persisted chat with the matching `createdBy.reservationId` retains its live and daily accounting; an unstarted reservation from a prior process without a pending approval is released immediately. Same-process orphans retain the ten-minute fallback. Active launches retain their reservation. Registry read failures hold capacity rather than treating unreadable state as an absent chat. Successful manual first-prompt recovery strictly newer than the ledger failure clears MCP’s undelivered status without storing or attributing the operator’s text as a Hermes prompt. Internal latest-submit timing preserves this recovery even when the first submit preceded the failure; the original first-submit timestamp and public chat response shapes remain unchanged.

Follow-up for the laptop gateway: laptop-host reservations are correlated only against the local registry. A laptop reservation whose remote chat started is therefore released immediately after a restart, otherwise after the TTL. This is benign while the laptop gateway remains unconfigured.

Draft refusals are recoverable: clear the draft (or wait for a transient redraw to finish), then retry `cockpit_say` on the same chat. Hermes records prompt hashes only after successful delivery, so a refused prompt does not block that retry. Peer clients retry with a **new Idempotency-Key**; the old key correctly replays its recorded 409. Existing HTTP tests verify refusal with zero input mutations, then successful delivery after clearing the draft, with one Enter. A failed first prompt retains the chat identity; recover with say rather than creating another chat.

## Codex sessions

`cockpit_create({provider:"codex", workspace:"cockpit", prompt:"…"})` defaults to `profile:"dev"`; `nondev` and `dispatch` are refused. Provider defaults to `claude`, preserving Claude defaults and branch semantics. Codex creation requires the existing one-tap dev approval at `/m#approval-<id>` on the execution host. Hermes cannot approve this request. Laptop aliases use the same peer gateway and target-host dev approval.

`allowCodexModels` defaults in the template to `["gpt-6-astra", "gpt-6.1-sol"]`, with `defaults.codexModel:"gpt-6-astra"` and `defaults.codexEffort:"medium"`. Codex creates without an explicit effort use `defaults.codexEffort` (or `medium` when omitted), independently of the Claude effort default. The model must also be supported by the Codex registry. Codex effort accepts `low`, `medium`, `high`, or `xhigh`, subject to that model's registry. `codex.access:"full"` is required; any other value refuses Hermes Codex creation. Peer creates also require the execution host’s policy to allow full Codex access and the requested model/effort; the target rechecks this when the operator approves. Approved Hermes-owned Codex sessions launch with `--dangerously-bypass-approvals-and-sandbox`: full access without permission prompts. UI-created Codex sessions keep their existing launch command.

Use create → approval tap → wait → read → say → kill. `cockpit_wait` and status derive activity from the correlated Codex rollout: `task_started` means running until its matching completion; missing, partial, or unknown evidence never establishes idle. A dead tmux chat is ended. Follow-up input requires both rollout state `idle` and a fresh Codex idle footer, with the existing draft/dialog checks before paste and Enter. Hermes may prompt only Codex chats it owns; queue and force-append overrides remain unavailable. Claude's `operatorDevChats` policy is unchanged.

Reads use only the rollout already correlated by the chat's unique run directory, jailed under `(CK_CODEX_DIR || ~/.codex)/sessions/**/rollout-*.jsonl` (the existing `CK_CODEX_DIR` override may also point directly to `sessions`); callers cannot supply a path. Reads include user and assistant text with duplicate assistant events removed, and one-line `ran: <command>` tool summaries limited to the first 120 command characters. Reasoning and full tool outputs are excluded. All text passes through the shared sanitizer and untrusted wrapper. With `privacy.hideOperatorPrompts:true`, a user turn without a matching delivered Hermes prompt hash remains hidden, even in a Hermes-owned chat.

A rollout user-message echo after the first Enter counts as submission evidence; the existing single guarded retry and `unconfirmed` outcome remain. Completed Hermes-owned turns emit `chat.finished` with the last assistant text through the existing minimized events path.

Codex permission approvals are unsupported: `cockpit_approve` returns `approvals are not supported for codex chats`. An unexpected dialog is `needs_you`, with `pending.kind:"attention"` and no options; the operator answers in Cockpit. `cockpit_resume` and `cockpit_wrap` return `unsupported for codex chats`. `cockpit_kill` works and removes the managed run directory. The MCP tool set remains the same 14 tools; only schemas and provider behavior change.

Telegram approval buttons are handled by a separate deterministic Cockpit bot,
not Hermes or MCP. Its laptop `approver` bearer cannot call `/mcp`; it has only
specific pending-view and decision routes. Hermes' autonomous read-only policy,
`operatorReply: off`, and Codex full-access approval requirements remain in force.
Human Telegram decisions use a fresh UI-bound prompt ID, exclude persistent
options, and require periodic authenticator verification. See
[Telegram approvals](telegram-approvals.md).
