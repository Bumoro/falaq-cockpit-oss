# Dispatch MCP bridge

The cockpit server is plain Node and cannot call the Falaq_OS MCP directly. These detached, short-lived `claude -p` bridges perform only that boundary crossing.

## Intake

```sh
claude -p 'Read Client-OS tasks tagged `auto:eligible` via the Falaq_OS MCP. Keep only actionable tasks: not done, paused, blocked, or claimed. For each task resolve exactly `{id,title,status,tags,blockedBy,owner,repo,cwd,hasPlan}`. Read the cockpit token from `~/.claude/agent-dashboard/.token`, then POST `{"tasks":[…]}` to `http://127.0.0.1:3847/api/dispatch/run` with header `x-cockpit-token: <token>`. Do nothing else.'
```

## Report

```sh
claude -p 'Read `~/.claude/agent-dashboard/dispatch-state.json`. For each finished run, use the Falaq_OS MCP to file a Client-OS task titled `🔒 GATE: review dispatched PR — <title>`, put the PR link and review-provenance in the body, and assign it to Omar. Return one summary line per run. Do nothing else.'
```
