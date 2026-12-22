# Dispatch MCP bridge

The cockpit server is plain Node and cannot call your task tracker's MCP directly. These detached, short-lived `claude -p` bridges perform only that boundary crossing.

## Intake

```sh
claude -p 'Read tasks tagged `auto:eligible` from your task tracker via its MCP. Keep only actionable tasks: not done, paused, blocked, or claimed. For each task resolve exactly `{id,title,status,tags,blockedBy,owner,repo,cwd,hasPlan}`. Read the cockpit token from `~/.claude/agent-dashboard/.token`, then POST `{"tasks":[…]}` to `http://127.0.0.1:3847/api/dispatch/run` with header `x-cockpit-token: <token>`. Do nothing else.'
```

## Report

```sh
claude -p 'Read `~/.claude/agent-dashboard/dispatch-state.json`. For each finished run, use the MCP of your task tracker to file a task titled `<lock emoji U+1F512> GATE: review dispatched PR — <title>`, put the PR link and review-provenance in the body, and assign it to the operator. Return one summary line per run. Do nothing else.'
```
