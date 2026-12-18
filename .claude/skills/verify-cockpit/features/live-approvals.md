# /live permission-prompt answers

When a chat waits on a Claude Code permission dialog, its card shows the question and one button per option; clicking one answers it.

## Sub-features

- `card-question` shows `.approve .q` with the title and command.
- `card-answer` sends the chosen key via `POST /api/chats/<name>/approve` with the bound `promptId`.
- `prompt-changed` refuses a stale answer (`Prompt changed — refreshed`).

## How to get to it (user POV)

- `/live` → Needs you strip or the card → option button (`.approve-btn[data-action="answer-card"]`).

## Driving it with Playwright

Preconditions:

- Launch with a pane that prints a dialog and then waits, e.g. `CKV_CHAT_CMD='/bin/sh -c "printf \"Bash command\n  printf fixture\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n\"; cat"' ckv launch`.
- After creating the chat, write `$RUN/state/sessions/<id>.json` with `{"sessionId":"<id>","chatName":"<name>","provider":"claude","state":"needs_you","lastActivityAt":<now>}`.

- **See the question.** Wait for `.card[data-chat="<name>"] .approve .q`. Screenshot.
- **Answer.** Click the `.approve-btn` whose `data-key` is `2` (No). Proof: the pane received the key (`GET /api/chats/<name>/screen`) and `$RUN/state/chats.json` records the answer.

## Gotchas

- Not yet proven by a run of this skill. Report it as recipe-only until a run passes.
- The pane text must match what `prompt-reader.js` parses; copy the shape from `test/server-chats-input.test.js`.
