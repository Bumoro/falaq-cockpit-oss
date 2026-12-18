# First-prompt startup captures

Captured on 2026-10-06 from a disposable Cockpit, private tmux server and disposable HOME running Claude Code 2.1.291 with Haiku. These are ANSI captures, preserving terminal styling and screen padding.

- `first-prompt-startup-auto-v2.1.291.txt`: `repro-2-refusal-0.txt`, the exact internal before-paste refusal captured at 16:30:24.668 UTC. The dev chat had reached the settle loop's `← for agents` readiness marker but its `⏵⏵ auto mode on (shift+tab to cycle) · ← for agents` footer failed the stricter idle check. The input contains a dim startup suggestion, not an operator draft.
- `first-prompt-startup-manual-v2.1.291.txt`: `repro-2-pane.txt`, a subsequent capture from the same chat at 16:30:27.730 UTC, with the manual-mode shortcut footer. No manual prompt recovery was sent between captures.

Source evidence and run details: `phase4b-evidence/final-e2e3/reproduction-provenance.md` in the Codex Handoffs directory. The diagnostic run used the original guards, before the footer fix and bounded recheck. It completed four actual Hermes creates (two dev, two nondev); the refusing dev chat had an empty transcript and the other three returned READY.

The partial/unknown/running frame sequences in `chats-first-prompt-recheck.test.js` are explicitly synthetic adversarial cases. They do not claim that any unknown footer was observed in the real run. The approval-dialog and typed-draft cases use the separately captured `dialogs/railed-bash-v2.1.291.txt` and `dialogs/typed-draft-v2.1.29x.txt` fixtures.

The separate real-running case uses `running-after.txt`, captured on Claude Code 2.1.288. Its queued-message input is conservatively refused by the draft guard before the idle guard; the synthetic spinner cases isolate the running-footer guard and retry deadline.

The real railed approval dialog likewise fails closed at the draft guard because it has no parseable input box. A synthetic approval menu below a parseable empty box separately verifies the approval guard is rerun after a retry.

## Swallowed-Enter reproduction (2.1.294)

`first-prompt-stuck-v2.1.294.txt` is a byte-for-byte copy of `/tmp/phase5b-e2e4-evidence/item3/pane-observation-0.txt`, captured on 2026-10-08 in PR #9 E2E-4 item 3. The disposable peer-created nondev chat ran Claude Code 2.1.294 with Haiku 5.5. Its first prompt was `Run the Bash command pwd once, then reply done. This is a disposable permission E2E check.`

All seven source captures (`pane-observation-0.txt` through `pane-observation-6.txt`) are identical. The report records the prompt still in the composer 121.4 seconds after Cockpit recorded `firstPromptSentAt` and removed `pendingPrompt`, with only SessionStart hook evidence, no UserPromptSubmit or PreToolUse, and no transcript. No operator recovery, retry, or additional Enter was sent. A swallowed startup Enter is the suspected mechanism; the observed fact is that the prompt remained unsubmitted. The source report places `firstPromptSentAt` 488 ms before SessionStart.

The capture preserves its original nonbreaking space after the composer cursor, 220-column separators, disposable workspace path, and trailing terminal padding. `segment()` identifies the exact prompt as `composer.text`, an empty `status`, no dialog, and the footer `  ⏸ manual mode on`. Post-retry submitted frames and user-draft changes in the tests are synthetic transitions; they are not additional real captures from this failed run.
