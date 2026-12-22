# Real Claude Code permission dialogs

Captured 2026-10-03 with Claude Code **2.1.288**, Haiku 4.5, from a disposable
interactive tmux session, 160 columns × 50 rows. Files are verbatim
`tmux capture-pane -p -J -e` output (ANSI and trailing spaces retained).
`captures.json` contains the corresponding real transcript tool inputs.

Isolation: `/tmp/ck-fixup4-dialogs/nondev` was the working directory, separate
from `COCKPIT_DIR=/tmp/ck-fixup4-dialogs/state`. Both `TMUX` and `TMUX_PANE` were
unset; `TMUX_TMPDIR=/tmp/ck-fixup4-dialogs/tmux` selected a private server.
`CLAUDE_CONFIG_DIR` was disposable, with existing authentication reused locally.
No hooks, plugins, user/project settings, or MCP servers were enabled. Settings
asked for Bash/Read/Grep permissions; permission mode was `manual`.

Bash was requested once with a description and once with the description field
omitted. Read and Grep targeted a disposable file/directory outside the working
root. Every permission dialog was cancelled after capture; no tool was approved.
The private tmux server and temporary authentication/configuration were removed.

This version places Bash descriptions **above** a dashed command block; absence
of the field renders `Run shell command`. Read renders `Read(path)`, while Grep
renders `Search(pattern: "…", path: "…")` under the same `Read file` heading.
The final boundary is `Esc to cancel · Tab to amend`, not a bottom border.
The parser also retains support for the earlier bordered format and its trailing
Bash description, with exact checks on every command-region line.

## Phase 4b captures (2026-10-04)

Five additional verbatim 160×50 captures use **Claude Code 2.1.289 / Haiku 4.5**:
`dev-wc`, `dev-cat`, `dev-ls`, `dev-read`, and `nondev-wc-ask`.
The workspace was `/private/tmp/ck-phase4b-dialogs/workspace`, containing a
non-secret two-line `README.md`. HOME, Claude configuration, state and tmux
socket directories were all disposable siblings outside that workspace.
`TMUX`/`TMUX_PANE` were unset, hooks/plugins disabled, setting sources empty,
MCP config empty and strict, permission mode manual. Existing authentication
was reused only inside the private tmux server's environment.

Dev captures explicitly asked for `Bash` and `Read` permissions, as in the
4a capture procedure. `dev-read` includes a persistent accept-edits option;
it remains ineligible for Hermes even though its single-use Yes is eligible.
Every captured dialog was cancelled, never approved.

**Version behavior:** with the unmodified nondev profile, `wc -l README.md`
ran without a permission dialog in 2.1.289, returning two lines. Therefore
`nondev-wc-ask` transparently adds `permissions.ask: ["Bash"]` to the
actual nondev profile to obtain a real dialog. It is a forced-ask fixture,
not evidence that the shipped nondev profile always prompts for `wc`.
The inputs in `captures.json` are from the real transcript; no synthetic
screen or edited command text was used. Temporary sessions/authentication
were removed after capture and verification.

`bash-v2.1.289.txt` is a byte-for-byte copy of
`phase4b-evidence/final/run2-readonly-dialog.txt`, the real Haiku 2.1.289
nondev chat stopped during final verification. Its Bash description and command
are fenced, followed directly by the question (no explicit ask-rule explanation).
Option 2 grants reading from the displayed directory **from this project** and is
persistent; Hermes refuses it under both approval bases. `captures.json` records
the unmatched transcript input. The fixture retains the original disposable path;
classification tests relocate it to their own temporary workspace.

`bash-no-description-v2.1.289.txt` is the real run3 Haiku nondev Bash
capture with the optional tool description omitted. Claude displays the fallback
“Run shell command” and the explicit Bash ask-rule explanation. The original
initial `phase4b-evidence/final/run3-readonly-dialog.txt` serialized the capture
as a Node Buffer JSON object; this fixture decoded its `data` bytes without
changing the ANSI-preserving pane content. Before that evidence path was replaced
by the final-runtime replay, the original capture was preserved verbatim as
`phase4b-evidence/final/run3-readonly-initial-dialog.txt` (the manifest source). Run3's disposable profile used ask rules for
Bash, Read, and Grep. This dialog's one-time Yes succeeded in the real E2E.

`read-v2.1.289.txt` is the byte-for-byte ANSI-preserving run3 dev-profile
Read capture from `phase4b-evidence/final/run3-read-tool-dialog.txt`, with the
transcript input confirmed as the single `file_path` in the manifest. The Read
path uses an OSC hyperlink; option 2 switches to persistent accept-edits mode.
A real 2.1.289 Grep-tool dialog was attempted, but Claude reported that tool was
unavailable and produced no pending dialog, so no Grep 2.1.289 fixture is claimed.
The committed real 2.1.288 Grep fixture remains regression coverage.

`footer-after-padding.txt` is a **synthetic** layout regression fixture, not a
live capture. It puts blank padding between the final option and the navigation
footer. Parser tests also substitute the known cancel/amend and confirm footer
variants, and verify that unknown trailing text still fails closed.

`bash-first-v2.1.289.txt` and `bash-second-v2.1.289.txt` are verbatim dialog-only
excerpts from the real phase 3b final E2E stale-approval reproduction, respectively
`final4/17-binding-before-pane.txt` and `final4/17-stale-before-pane.txt`. Surrounding
conversation and blank terminal padding are omitted. They have identical titles
and options, but approve different Python commands and destination files.

`clipped-bash-v2.1.291.txt` is the real 40-column × 20-row capture from the
2026-10-06 disposable acceptance run. Its 12 repeated synthetic sentinel tokens
exercise soft wrapping across token boundaries after a verified full dialog is
resized. The missing header requires a previously verified UI tool kind.

The #16 `ck-hook289-real.txt` and `ck-hook291-real.txt` fixtures capture Python
file writes with hook evidence; they verify approval binding, not read-only
eligibility. Their `readonlyRejection` manifest field records the exact expected
`shell syntax not allowed` rejection, so the classification test keeps both the
negative eligibility assertion and a specific rejection reason. These commands
must never receive Hermes autonomous approval. `ck-read291-real.txt` supplies
the corresponding real Read binding capture outside the test workspace.

## Suggested prompts (Claude Code 2.1.291)

`suggestion-ghost-v2.1.29x.txt` and
`typed-draft-v2.1.29x.txt` are verbatim input-box/footer excerpts of
`tmux capture-pane -e -p` from the 2026-10-06 disposable Haiku session,
220 columns × 200 rows. Full captures and request/transcript evidence are in
`/tmp/ck-ghost-evidence/`. The first fixture contains the generated suggestion
`Write THIRD into third.txt with Bash.`; the second captures typing its matching
first character `W`, without Enter.

The suggestion row is `ESC[39m❯ NBSP ESC[2m…ESC[0m`: SGR 2 (dim), reset by
SGR 0. The typed `W` follows SGR 39 (default foreground) with no dim attribute.
An explicit `NO_COLOR=1` real-TUI comparison suppresses SGR 2 entirely, even with
`capture-pane -e`, and reproduces HTTP 409 `draft present`. Unstyled text cannot
safely be distinguished from a typed draft. Controlled Claude launches/resumes
therefore preserve styling; unknown or unavailable styling remains fail-closed.
No suggestion-content heuristic is used.

`full-pane-placeholder-color.txt`, `full-pane-race-stall-pane.txt`, and
`full-pane-ck-fixup5-file-color-pane.txt` are complete, byte-identical captures
from `~/Falaq/Codex Handoffs/phase1-fixup5-evidence/` (the filenames there omit
the `full-pane-` prefix). They retain transcript foreground/background SGR,
including submitted prompt backgrounds closed by SGR 49 without SGR 0.
The parser tests preserve those full transcripts and replace only the input
contents to exercise dim ghosts, typed text, typed-over suggestions, and unknown
styles. The placeholder capture is tested unchanged.

The real-prose-ghost-before.txt, real-long-paste-chip.txt and real-codex-idle.txt
fixtures are unmodified full capture-pane -e evidence from the 2026-10-06
PR17 fix-up disposable HOME and isolated tmux server. Claude Code 2.1.291
(Haiku 4.5) produced a prose-only reply followed by the dim generated suggestion
! echo GHOST-OK; the collapsed paste chip uses SGR 39, without dim.
Codex 0.153.4 is idle after directory trust. Its default-effort status footer
was returned as draft text on master; PR #10 fix-up 3 now recognizes it as
status rather than input so the first prompt can be delivered.
Both NO_COLOR and FORCE_COLOR were absent for these captures: native TTY
styling preserves the required SGR without forcing ANSI into tool subprocesses.
Full request/transcript evidence lives in
~/Falaq/Codex Handoffs/pr17-fixup1-evidence/.


PR #10 fix-up 3, 2026-10-06: `real-codex-ready.txt`,
`real-codex-post-paste.txt`, `real-codex-running.txt`, and
`real-codex-trust.txt` are unmodified current-screen `capture-pane -p -e`
frames from Codex 0.153.4 (gpt-6-astra), 160x60, isolated tmux socket
`ck-pr10-fix3`, disposable HOME `/tmp/ck-pr10-codex/home`. A fresh auth copy
was used without refresh. After accepting disposable-directory trust, the
prompt `Reply only READY. Do not use tools.` was bracket-pasted, captured,
and submitted once. The running capture was taken 300 ms after Enter; the
turn subsequently replied READY. The private server and auth copy were removed.
The running marker is above the unboxed composer even though the model footer
still looks idle. These frames replace Claude-shaped Codex test cases.

Re-capture the Codex 0.153.4 fixtures after a Codex upgrade; composer, activity,
and model-footer structure are version-sensitive readiness boundaries.

PR #10 structural segmenter, 2026-10-06: `real-claude-trust-v2.1.291.txt`
is an untouched Claude Code 2.1.291 startup trust frame from a disposable
HOME, untrusted disposable working directory, and private tmux server.
Only the disposable root path was normalized to `/private/tmp/segmenter-fixture`.
No prompt or trust-selection key was sent. Its unnumbered No/Yes selector is
structural dialog evidence, not a digit-answerable menu. Reproduction and
cleanup evidence: `~/Falaq/Codex Handoffs/phase4b-evidence/segmenter/REAL-TUI.md`.

Claude Code 2.1.341, 2026-12-10 (cockpit step 1 fix-ups): `*-v2.1.341.txt` are
`capture-pane -p -e` frames, 220x200, Haiku 5.5, private tmux socket, scratch
working folders. Trailing blanks were trimmed and the scratch path normalized to
`/private/tmp/ck-probe` (home folder: `/Users/u`). `trust-home-v2.1.341.txt` came
from the operator's laptop (home folder, adds the session-only note); `trust-v2.1.341.txt`
and `trust-yes-v2.1.341.txt` are a never-trusted folder before and after one
Down. The permission and question frames ran with `--setting-sources project
--permission-mode default`. 2.1.341 lower-cases every footer, reorders the
permission footer (`tab to amend · ctrl+x r to report unwanted prompt · esc to
cancel`) and redraws AskUserQuestion: `  Ask · <header>` instead of a checkbox
tab, `Type something else` instead of `Type something.` + `Chat about this`, and
a tabbed multi-question bar (`  Ask  Color   Pets   Submit`, `←/→ to switch`).
