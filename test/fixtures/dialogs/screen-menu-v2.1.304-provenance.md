# Screen-menu fixture provenance

These are **faithful synthesized TUI fixtures, not live captures**. The handoff
explicitly permits current-TUI synthesis. `claude --version` returned
`2.1.304 (Claude Code)` on 2026-10-20. The installed binary was read locally to
verify current strings and rendering branches; no live chat was modified.

The single question retains the numbered choices, indented descriptions,
`Type something.`, separately numbered `Chat about this`, rules, and navigation
footer from the existing verbatim AskUserQuestion capture in
`test/prompt-reader-real.test.js`. Current 2.1.304 rendering source confirms
`Type something.` for single-select, `Type something` for multi-select,
`Chat about this`, and `Tab/Arrow keys to navigate` only when more than one
question is present. Question labels, descriptions, paths, and tool names are
synthetic. Checkbox/tab spacing and width are representative.

The installed binary also contains `Yes, auto-accept edits`,
` and auto-accept edits`, `Yes, manually approve edits`, `No, keep planning`,
and `Yes, and don't ask again for `; the plan and MCP/WebFetch permission
fixtures use these current phrases and the standard permission frame.
These fixtures validate the parser's safety checks, not pixel-perfect rendering.
Full device acceptance remains a separate review-stage step.

2026-11-03 Telegram binding regression: the live laptop state/logs retained no
pane captures for the reported waiting episodes. The existing real Bash and Edit
captures are reused. MCP, WebFetch, Write and ExitPlanMode fixtures are synthesized.

`claude --version` now reports **2.1.317**. The installed native CLI embeds readable
JS. Its permission rendering was inspected read-only on 2026-11-03:

- `sOr` / `kEe` render MCP `<userFacingName> Tool: (MCP)` and `don` renders
  `key: JSON-value` inline arguments from `XBn`. String values call the shared
  `_` helper, verified to be `JSON.stringify`. The new 2.1.317 fixture preserves
  string/number/boolean types. A complete canonical JSON argument object remains
  supported for the older synthetic fixture. The hash of reconstructed arguments
  must equal the full canonical input hash from singleton PreToolUse evidence.
- `PEe` renders a Fetch description, `url: `, `prompt: ` and
  `Do you want to allow Claude to fetch this content?`. WebFetch compares its exact
  visible URL with the minimized hook URL; the private fetch prompt is not stored.
- `rbt` renders `Ready to code?`, the plan body, then a second horizontal rule and
  `Claude has written up a plan and is ready to execute. Would you like to proceed?`.
  `GHe` / `ZSt` supply `Yes, auto-accept edits`, `Yes, manually approve edits`,
  `No, keep planning`, and optional clear-context / auto / bypass variants.

These fixtures verify source-observed branches, not terminal pixels. MCP nested
JavaScript object/block parameters, timestamp annotations, transformed parameter
names, scroll/clipping indicators and unrecognized footers remain fail closed;
add rendering support after a real current pane capture. Plan binding requires
singleton ExitPlanMode hook identity plus a complete unambiguous permission frame.
No plan body, command, URL, fetch prompt or MCP input enters Hermes events.
