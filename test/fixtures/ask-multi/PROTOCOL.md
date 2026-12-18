# Claude multi-question dialog: key protocol

Recorded 2026-12-06 against a real `claude` (Claude Code v2.1.337) in a throwaway tmux socket
(`tmux -L spike`, private `TMUX_TMPDIR`), 120x45 pane, scratch cwd. Frames are `tmux capture-pane -p`
after every key (1.5 s settle). The cwd path in the frames was rewritten to `/private/tmp/spike-cwd`.
`tool-inputs.json` holds the four `AskUserQuestion` tool_use blocks from the transcript.

Runs:
- `ask-*`: Color (single) / Pets (multiSelect) / Name (single, answered with free text).
- `b-*`: Tags (multiSelect + free text) / City (single, free text) / Size (single). Exploratory.
- `c-*`: Day (single) / Food (multiSelect, last question).
- `d-*`: one question, Pick (single, free text).

## Frame anatomy

```
──────────────────── (rule)
←  ☐ Color  ☐ Pets  ☐ Name  ✔ Submit  →      tab bar: ☐ unanswered, ☒ answered
                                             (one question: " ☐ Pick", no arrows, no Submit tab)
Which color?                                 question text

❯ 1. Red                                     options; ❯ marks the cursor
     Red                                     description (indented)
  2. Green
  ...
  4. Type something.                         free text (single-select)
──────────────────── (rule)
  5. Chat about this

Enter to select · Tab/Arrow keys to navigate · Esc to cancel
```

- multiSelect options render as `N. [ ] Label` / `N. [✔] Label`, the free-text row as
  `N. [ ] Type something`, followed by an indented `Next` row (`Submit` on the last question).
- Text mode (the free-text row focused) adds ` · ctrl+g to edit in Vim` to the footer.
- One-question dialogs use the footer `Enter to select · ↑/↓ to navigate · Esc to cancel`.
- Review frame (multi-question only): `Review your answers`, then per question ` ● <question>` and
  `   → <answer>` (multiSelect answers joined with `, ` in option order), then `❯ 1. Submit answers`,
  `  2. Cancel`, no footer.

## Steps

| Step | Key | Frame evidence that it landed | Fixture |
|---|---|---|---|
| Single-select question i (not last) | digit `k` | tab i turns ☒, question i+1 text shows, cursor on 1 | ask-00 → ask-01 |
| Single-select, last question | digit `k` | `Review your answers` | b-10 → b-11 |
| multiSelect toggle | digit `k` (cursor stays on row 1) | row k shows `[✔]`, same question | ask-01 → ask-02 → ask-03 |
| multiSelect advance | `Tab` (cursor on an option row) | next question text, or `Review your answers` if last | ask-03 → ask-04, c-01 → c-02 |
| Free text, select row | digit of `Type something.` | cursor `❯` on that row, footer gains `ctrl+g to edit in Vim` | ask-04 → ask-05 |
| Free text, type | literal text (`send-keys -l`) | the cursor row's label becomes the text | ask-05 → ask-06 |
| Free text, commit | `Enter` | next question, or `Review your answers` if last | ask-06 → ask-07, b-09 → b-10 |
| Submit (multi-question) | `1` on the review frame | dialog gone, transcript shows `Answered Claude's questions:` | ask-07 → ask-08 |
| One question, free text | digit, text, `Enter` | Enter submits directly (no review frame) | d-00 → d-03 |

Transcript result for run `ask`: `"Which color?"="Green", "Which pets?"="Cat, Fish", "Which name?"="Gamma zeta"`.

## Not supported from the phone (fall back to the screen)

- **Free text on a multiSelect question.** Its digit only toggles the `[ ] Type something` checkbox
  (b-01 → b-02); text input needs the cursor moved onto the row with arrows (b-04), and after typing,
  `Tab` moves the cursor to `Next` instead of advancing (b-06). Phone projection sets
  `allowsFreeText: false` for multiSelect questions.
- **A one-question multiSelect dialog** was not recorded, so it is not projected.
- Any frame whose tabs, question text or options do not match the bound tool input exactly
  (clipped pane, truncated headers, different wording) is not projected.
