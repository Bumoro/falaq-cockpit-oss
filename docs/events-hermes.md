# Hermes event contract (Phase 5a + Phase 5b)

Stage 1 adds minimized event storage, approval state diffs, a peer-only source
route, pure peer merge, mobile approval anchors and opt-in push. Stage 2 registers
MCP delivery, mini peer polling, peer/queue sources and 4b privacy/onChange wiring.

## Storage and envelope

`STATE_DIR/events-hermes.jsonl` is private (0600), rotated before exceeding 5 MiB
to `.1`, `.2`, `.3`. Each line is `{v:1, seq, ts, host, type, chat?, owner?, origin?, data}`.
`seq` is a positive monotonically increasing safe integer local to this host;
`ts` is an ISO timestamp. Host is trusted server configuration, never chat text.
The durable state has a random log epoch; cursors include it. Future peer identity is `(host, epoch, seq)`; consumers must not compare sequences from
different hosts. Retention is finite; readers behind rotation receive an explicit
`gap` rather than a silent claim of lossless delivery.

`data` contains only selected fields, never complete session records, paths or
credentials. It is stored locally as untrusted text. At the delivery boundary,
Phase 4's shared redactor/untrusted wrapper MUST transform `data` (including
nested digest entries). Phase 5a accepts that implementation via `ctx.wrap` and
does not duplicate it. The pull tool fails closed without a wrapper. Push is opt-in on the mini and carries only a four-field wake-up hint.
MCP delivery is registered through 4b’s extraTools extension.

## Types and payloads

| Type | data | Source |
| --- | --- | --- |
| `chat.needs_you` | `title, pending:{kind, promptId, options:[{key,label}]}` | session waiting transition |
| `chat.finished` | `title, output, gap?` (last assistant text, ≤1500 characters; gap signals external completion-file truncation/replacement) | Stop closes an open prompt cycle |
| `chat.ended` | `title` | ended transition |
| `chat.prompt_undelivered` | `title` | chat registry false→true flag |
| `approval.pending` | `id, prompt, url?` | durable approval diff on the next sweep after a dirty notification; 30 s fallback |
| `approval.decided` | `id, decision` | durable approval diff on the next sweep after a dirty notification; 30 s fallback |
| `peer.offline`, `peer.online` | `peer, reason?, gap?` | durable normalized offline/online state diff, held >10 min by default; peer-log gaps also emit an online notice |
| `queue.delivered`, `queue.failed` | `id, title, reason?` | durable terminal-status diff of Hermes actor-scoped queue projections |
| `digest` | `events:[{ts,host,type,chat?,data}], count, overflow, overflowEvents, overflowUnavailable` | quiet/rate buffer flush |

## Emitter API

`new HermesEvents({stateDir, host='local', now=Date.now, policy?, maxBytes?})`.
`observe(sessions, chats=[])` observes existing hook/session and registry snapshots.
`emit(type, {chat?, owner?, data})` accepts the types above (digest is internal).
For chat types, callers supply registry-derived `owner`; omission means `other`,
never ownership inferred from the chat name.
`flush()` releases buffered events when quiet hours and the rate limit permit.
`read({since=0, limit=50, epoch?})` returns `{events, cursor, gap?}` in sequence order.
`epoch()` returns the durable log identity. `latestSeq()` returns the latest durable sequence. Readers do not advance any
delivery cursor. All writes are synchronous; one Cockpit writer owns a state dir.

Needs-you requires `permission_prompt` / `elicitation_dialog`, or a live parsed
prompt with options; `idle_prompt` is always ignored. Debounce identity is the
session plus `needsYou.at`. A fallback can upgrade to a parsed prompt. Further
announcements require a changed `promptId` (the shared hook-evidence-bound approval
identity for Claude, with transcript fallback; see `ck.md` for agreement and other-provider behavior); parser misses never downgrade an announced
prompt. Payloads carry that ID (null for fallback).

Hooks append `{id, at, lastAssistant}` to `sessions/<sid>.completions.jsonl` using
one `write()` on an `O_APPEND|O_CREAT` descriptor, mode 0600. Each encoded line,
including newline, is at most 3500 UTF-8 bytes; text is also limited to 1500
characters. Hooks never rewrite or rotate this file. A submission gets a unique
PID/hrtime turn ID recorded independently in `sessions/<sid>.prompts.jsonl`.
Stop reads the last marker with a bounded tail read; lost JSON counters or state
writes cannot suppress a finish. SessionStart appends a reset marker for reused
IDs. Repeated Stops skip an already finished ID when state agrees, otherwise
append that same ID and are deduplicated. The
observer assigns completion sequences in file order, independently of submission
counts. Interrupted submissions never imply missed completions.

Session JSON contains state fields, including the current turn ID, but no output
ring or completion sequence. Lifecycle state merges wait at most 2 seconds for the lock and reclaim dead-owner
locks after five seconds. Appends happen before acquiring that lock. Throttled
PostToolUse returns after reading stdin and session state, before any lock,
append-file, config or tmux access. Other tool/subagent writes never use the
lock or append files; lifecycle events handle legacy migration. Timeout writes and the final merge remain best-effort:
a stale state rename cannot erase an append. Submission merges reapply +1 to
the fresh counter. SessionEnd and SessionStart also append `{id, at, type}` with
type `ended` or `started` to the completion file. The observer persists the latest
lifecycle record and derives termination from it, independent of replaceable JSON;
a later start resets termination for a resumed ID. Lifecycle records do not count
as completions. The observer derives finishes from
the completion file even when session state regresses to running. Only permission/
elicitation notifications change state; all types record `lastNotification`.

The observer persists byte offsets, device/inode identity, observed size/mtime, IDs and
its completion sequence in the existing event/cursor transaction. It emits each
new ID once, leaves partial trailing lines pending, and skips malformed lines;
a complete append after a crashed partial write is recovered. External inode
replacement or size shrink emits one `gap:true` notice, without guessing a lost
completion count. Ordinary compaction and interrupted prompts produce no gap.
Legacy rings migrate with stable IDs; prior observer cursors suppress replay.
The next lifecycle hook removes the ring from session JSON. Counter/transition fallback
remains available for legacy snapshots without a durable session file.

Each sweep indexes one directory listing and skips unchanged log contents.
Completion logs over 200 lines are compacted under the session lock to a 100-line
tail plus the latest lifecycle record. Copied lifecycle records are checkpoints
that cannot override new lifecycle appends during copying. The server renames the old inode, then **appends** the copied tail to the
new pathname, never replacing a file a timeout writer may already have created.
A private writer lease registered before opening the log keeps retired inodes
readable while any hook could still append to them. The observer drains those
inodes and deletes them only after writers close (or die) and the event/cursor
transaction commits. Copied IDs cannot replay. This is a soft sweep cap: bursts
and paused writers can temporarily retain more lines. Files expire after 48 hours
of session inactivity. Deduplication retains IDs from the compacted tail onward,
including late observations from retired inodes and the latest lifecycle ID.
Older IDs are dropped only when writer leases permit retirement.

Prompt logs over 200 lines also compact, retaining the latest prompt plus nine
preceding records. A private temporary tail is linked into the current pathname
without replacing a concurrent submission. Checkpoint copies cannot override
new prompts; late retired prompts remain available to Stop and are preserved
before their closed generation is removed. A crash before publishing the tail
recovers from the retired prompt log.
SessionStart also prunes expired prompt/completion logs of removed sessions,
using rename plus writer-lease checks before unlinking. Lock and PID-named temp
files older than 48 hours are removed only when their owner is dead. Lock
acquisition also reclaims locks older than 30 seconds regardless of PID liveness,
so a reused PID cannot keep a crashed hook’s lock indefinitely.

The first observation baselines history without announcements. Restarts resume
the persisted offsets and episode state; episodes unseen for 48 hours are pruned.

Only live `ck-` panes are parsed, once per episode plus hook updates. Tmux capture
and live-session discovery use a 1500 ms timeout and explicit stdio. Failed
transactions recover their journal with exponential backoff (up to 60 seconds);
operational errors log once per distinct code. Malformed non-tail log lines are
quarantined privately and skipped, preserving readable records.

## Notification policy

Read `hermes-policy.json`'s `notify` object, defaulting to:
`{chats:"hermes",needsYou:"all",quietHours:{tz:"Asia/Kuwait",from:"00:30",to:"08:00"},maxPerHour:20,urgentPerHour:20,mode:"local"}`.
`chats` and `needsYou` accept `hermes`, `all`, `none`. `chats` controls finished,
ended and undelivered; `needsYou` independently controls waiting events.
`hermes` means registry ownership, with prefix fallback only for legacy rows.
Quiet hours include `from`, exclude `to`, and may cross midnight; null disables
them. `approval.pending` and Hermes-owned `chat.needs_you` bypass quiet hours
and the ordinary hourly rate, subject to a separate per-host urgent hourly cap.
Buffered urgents release individually as soon as capacity opens. Each flush
reapplies scope and title minimization to retained entries.
Non-urgent buffered events flush as one digest (one rate slot), at most once per one-hour
flush window (injectable `flushWindowMs`). A digest includes up to 50 eligible
entries. Further eligible entries and buffer-cap drops contribute to `overflow`.
Up to 200 omitted entries are retained in `overflowEvents`, using the same event
shape and shared pull wrapper, so a requested list can be read from the digest via
`cockpit_events`. Outputs in both digest lists are clipped to 200 characters.
The complete JSONL digest is capped at 64 KiB (including UTF-8 and escapes);
entries that exceed the byte budget are counted as unavailable.
`overflowUnavailable` counts omitted entries beyond those bounds
(or count-only drops from older state). Render retained entries as “+N more, ask
me for the list”; render unavailable entries separately as “+N more not shown;
ask me for current status”. No follow-up digests drain the overflow.
Quiet nonurgent entries remain buffered when urgent ones flush, including
retained overflow. Both buffers reapply scope on every flush. The primary buffer
is capped at 500 entries (injectable `maxBuffer`), with a separate 200-entry
pending overflow buffer. Retained digest text survives restart in the private
rotating event log; normal log retention gaps still apply. Save the cursor from
before the digest for explicit replay after ACK, or retain its wrapped data in
conversation context. Never promise a historical list after a retention gap.
A timer calls flush even without new events.

## Pull tool contract

Export `eventsTool({since?, ack?, limit?}, ctx)` from `src/events-tool.js`.
`ctx = {events, stateDir, tokenId, wrap}`: events implements the reader API above
plus `epoch()`; tokenId is the authenticated stable ID, NEVER the bearer secret.
`wrap(data, event)` receives the selected data and full stored envelope
(including nested digest entries) and returns redacted/untrusted content. Pull requires it; push has no text to wrap.

`limit` is an integer 1–50 (default 50); unknown keys are rejected. `since` and
`ack` are signed opaque cursors bound to the token and log epoch. Without `since`,
read after the last ACKED cursor, initially from the retained log start. A read
leases events without consuming them: lost responses are redelivered. Only an
explicit `ack` advances the durable cursor in `events-hermes-cursors.json` (0600).
Duplicate or older ACKs never regress it. Explicit `since` supports replay without
acknowledging. ACK is committed independently of wrapping the following lease.

Return `{events, cursor, gap?}`. A cursor from another log epoch returns an explicit
`gap.reason: "epoch_changed"` and restarts at the new retained log start. Rotation
also reports gaps. Calls serialize per state directory. Consumers send Telegram,
await successful delivery, then call with `ack` equal to the delivered cursor;
do not acknowledge any new events returned by that call until they are delivered.
At-least-once delivery allows duplicates after a lost ACK; exactly-once delivery
is not claimed.

Push posts only `{event_type:"cockpit.events", host, latest_seq, count}` and
persists the last pushed sequence plus epoch. It requires no wrapper and never
sends `data`, nested events or gap text. The webhook route prompt MUST be static:
no `{__raw__}`, `{events…}` or other body templates. Poll and push wake the same
lease/send/ack workflow. The cron artifact includes a sender adapter because
Hermes sends a cron agent's final answer after that agent has exited.

## Phase 5b obligations

Register in `/mcp` using the shared redactor/wrapper and authenticated token id;
wire approval/queue/peer sources, peer route and merge; implement
`/m#approval-<id>` and exact-route dev-approval isolation tests; verify live
Telegram and relock only at Claude's deployment gate.


## Phase 5b shared contracts (Stage 1 frozen before implementation)

This section supersedes Phase 5a policy/payload descriptions above where they
conflict. Stage 2 delivery contracts below are implemented.

`validateNotify(notify)` is exported by `events-hermes.js`; unknown keys fail.
Defaults: `{chats:"hermes",needsYou:"all",quietHours:{tz:"Asia/Kuwait",from:"00:30",to:"08:00"},maxPerHour:20,urgentPerHour:20,mode:"local"}`.
Scopes are `hermes|all|none`, rates are safe integers (`maxPerHour >= 0`,
`urgentPerHour >= 1`); quiet hours are null or a valid timezone and HH:MM pair.
Mode is `local|peer-source`. With `peerPolicy`, config.json `hermesEvents.mode`
beats notify.mode. Peer-source writes immediately with all scopes and no digest
or rate/quiet buffer. The mini applies delivery policy on merge.

`HermesEvents` accepts `hideOperatorPrompts` (boolean/function, default true), plus
trusted `peerOrigins` (alias to URL origin) for approval URL validation.
Chat events carry `owner:'hermes'|'other'`. A present registry `createdBy` is
authoritative: only scope hermes proves local ownership. A peer principal can
represent a forwarded UI create, so peer-source records are nonowned; the mini
uses its 4b ledger to establish ownership before merge. Absent registry ownership
retains the legacy ck-h- observation fallback. Scope/urgency for buffered or stored
records require explicit owner; ownerless ck-h- records get no privilege. Non-owned titles become the bare chat name unless
the injected privacy switch is false. Public `emit` never uses prefix fallback.
Local reads re-minimize stored titles, pending fields and labels, including digest
members, in one traversal while preserving prompt IDs and cursors. Peer titles
are minimized again on merge.
The mini ledger is authoritative even if a peer claims owner:hermes. Legacy
malformed data is normalized to empty selected fields while retaining sequence;
unreadable/unknown records increment skippedRecords and log a fixed code once.

Needs-you stores `pending:{promptId,kind,options:[{key,label}]}` with no dialog
title. Kind is permission, question or attention. Compute promptId from the full
route pending before shortening. Labels cut at the first backtick, slash, tilde,
backslash, newline or double quote. Cut labels and labels at least 80 characters
long retain at most 79 characters followed by ….
`reclipStored` accepts only already-stored selected fields, validates the 16-hex
promptId without recomputing it, and re-shortens labels. No new chat-text regexes.

Urgent approval.pending and Hermes-owned needs-you bypass quiet hours and the
ordinary rate cap, bounded per event host by urgentPerHour. Buffered urgent
entries release as soon as that host has capacity, ignoring the digest window.
Read uses a generation index with sparse byte offsets (every 256 records),
skips completed generations and stops after the requested bounded page.

`mergePeer(alias,{epoch,events,cursor,gap})` journals appends and
`state.peerCursors[alias]={epoch,seq}` together. Local merged records retain
`host:alias`, `origin:{epoch,seq}`, bare chat names and ownership. Reclip and
minimize every entry; expand legacy digests. Pages contain at most 50 source
records; each record has a shared 500-node expansion budget, rejected atomically
if exceeded. Multiple valid full digests can share one page. Approval URLs survive only when
exactly `<peerOrigins[alias]>/m#approval-<id>`. Epoch/retention gaps produce one
peer.online notice with gap:true; peer notices may include a fixed reason.

`GET /api/events-hermes` is peer-only; UI is 403 and Hermes denied. Query keys
are only since (safe integer >=0, default 0), epoch (1–64 alphanumeric/hyphen),
and limit (integer 1–50, default 50). Return `{epoch,events,cursor,gap?}` raw
selected records. Current-epoch cursor ahead returns 409
`{error:'cursor ahead',epoch,latestSeq}`; changed epochs reset through read().
Unavailable writer returns 503. Writers require CONFIG.hostId mini or laptop;
invalid/missing identity logs EVENTS_HOSTID_INVALID once and leaves other APIs
available. Construction and all timers stay behind a successful listener bind.

`EventSources({stateDir,approvals,events,pairHost,now})` exposes `sweep()` and
`markApprovalsDirty()`. Sweep diffs approvals.list only when dirty or every 30s.
The private atomic events-hermes-sources.json baselines first run, remembers
statuses, emits before saving (at least once), ignores approving, and keeps gone
IDs for 48h. Newly discovered terminal IDs after initialization emit only
`approval.decided`; no synthetic pending event is needed for a completed action.
Missing state (ENOENT) starts an empty first-run baseline.
Pending prompt is first line <=200 chars for proven local Hermes requests. With
hideOperatorPrompts enabled, UI/peer/unknown requests use “Dev approval requested”;
forwarded UI creates share the same target peer principal as Hermes requests.
New local Hermes approval events carry owner:hermes provenance; ownerless
legacy approval prompts and digest members are also minimized on read. Approval URLs use only a
validated non-loopback pairHost hostname, https, no port/path/userinfo.
The onChange subscription only marks dirty and does no I/O. Peer/queue event
callbacks also only mark dirty. Durable peer candidates survive restart; the
normalized offline/online state must hold for more than ten minutes before a
notice. Changing between offline, auth_error, version_mismatch and disabled
preserves the candidate start time; an offline notice labels the latest reason.
Queue enumeration
unions the actor-scoped projections for known Hermes token IDs; it never requests
the UI projection, and emits only chat names/kinds and error codes.

Stage 2 uses 3b's authoritative `SYSTEM_READ_ROUTES` request-only events row,
not a FORWARD_ROUTES addition: the newer sibling contract pre-registers it.
Call peers.request with no requestedBy, limit <=50 (3b allows <=100 but target
caps 50), timeoutMs:5000, and peers.touch per iteration. Forward and HTTP access
remain prohibited. Online pulls run every 15s, offline every 60s, with no requests
while auth_error/version_mismatch/disabled and at most one in flight per peer.
3b’s five-second fleet poll stays awake: healthy steady state is 24 fleet GETs
plus four events GETs/minute per peer; whoami adds initial/recovery requests.

Delivery calls ctx.wrap(data,event), preserving the one-argument wrapper seam.
Stage 2 adds chatId `<host>:<chat>` and dropped count. Structured wrapping table:

| Payload | Wrapped text | Validated structure |
| --- | --- | --- |
| needs_you | title, each shortened label | kind enum; keys 1–9; 16-hex promptId |
| finished | title, output | gap boolean, missed integer |
| ended / prompt_undelivered | title | chat identity from envelope |
| approval.pending | first-line prompt <=200 | UUID; exact host-specific trusted approval URL |
| approval.decided | none | UUID; approved/denied/expired/failed |
| peer.* | none | known alias, fixed reason, gap boolean |
| queue.* | title, reason | UUID |
| digest | recursively wrap both event arrays | bounded counts |

Unknown types/fields fail closed; dropped records increment dropped. Use shared
mcp-output wrappers only. Never flatten the data object into a single string.
The watcher is the sole ACKer; interactive agents and live relock checks peek
without ack. ACK only the cursor whose delivery is confirmed. Every needs-you
message ends `chat: <host>:<name> · prompt <first 8 promptId hex chars>`.
Numeric replies require fresh cockpit_status and matching prefix; use the full
16-hex ID and 4b basis, subject to operatorReply (shipped off). Otherwise the operator uses
/m. Artifacts must not promise default numeric relay succeeds.

## Stage 1 push scheduling

Only a mini with `config.json` `hermesPush:{target}` constructs a pusher. Targets
must be literal loopback URLs accepted by `loopbackTarget`; invalid targets log
`EVENTS_PUSH_TARGET_INVALID` once and stay disabled. After a sweep advances the
log, dispatch asynchronously at most once per five seconds. A 60-second safety
timer retries failures or remaining batches. All timers are unrefed and start
only after a successful bind. Missing secrets and failed sends log fixed codes
once per distinct code, never remote error text. Pull cursors are unaffected.
