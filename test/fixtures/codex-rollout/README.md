These are complete redacted copies of two local Codex CLI 0.153.4 rollouts, captured on 2026-10-09 and 2026-10-03. Event order, keys, enum types, timestamps, numbers, booleans, and matching string identities are preserved. All prompt, output, reasoning, instruction, path, identifier, and arbitrary string values are replaced with deterministic redaction markers; JSON tool arguments are recursively redacted. They exercise observed event shapes rather than invented records. Synthetic parser edge cases are generated separately in tests.


## Multi-agent regression fixtures (2026-10-11)

- `rollout-real-multi-agent-1.jsonl`: derived from `rollout-2026-10-11T11-51-58-01a12a29-65f8-*.jsonl`; 280 records, one matching task completion.
- `rollout-real-multi-agent-2.jsonl`: derived from `rollout-2026-10-11T11-52-21-01a12a29-bdc8-*.jsonl`; 145 records, two matching task completions (also includes an inherited initial task start).

Every record remains in original order, preserving event types, payload shape, message roles, and consistent turn identifiers. All free-form string values, configuration values, commands, paths, identifiers, and message bodies are replaced with synthetic placeholders; tool output and reasoning are replaced with explicit private-content sentinels. Public assistant text is also synthetic. Timestamps and numeric/boolean structural values are retained. No original prompt, answer, tool output, credential, or email text is included.
