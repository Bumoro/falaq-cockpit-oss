# Falaq Cockpit

A local mission-control dashboard for AI-agent work. It watches every Claude Code session on your machine (live state, context usage, pending approvals), shows Codex background work, and lets you start and drive **controlled chats** — including a safe-mode, non-dev-friendly chat view — all from a browser tab.

Everything runs **on your own machine**: a small plain-Node server bound to `127.0.0.1:3847`. No cloud, no external services required.

## What you get

| Surface | URL | What it is |
|---|---|---|
| Cockpit | `http://localhost:3847/` | The main page: chat list, conversation, answers, New chat and settings, for a computer and a phone. `/new` redirects here |
| Older pages | `http://localhost:3847/home` | Links to the three pages below |
| Mission control | `http://localhost:3847/live` | One card per Claude Code session: RUNNING / NEEDS-YOU / IDLE states, context bars, approval buttons on the card, controlled-chat panel with live terminal + full transcript |
| Friendly chat | `http://localhost:3847/chat` | A Claude-app-style chat view (no terminal, no dev affordances). New chats here run in **safe mode** — a hardened permission profile |
| Phone view | `http://localhost:3847/m` | The same essential session and usage data, sized for your phone — including answering pending controlled-chat questions directly from the card |
| Workers row | on `/live` | Codex background tasks (read from `~/.codex/sessions` rollouts) + live subagents |

## Quickstart

The intended install path is **agent-executed**: open Claude Code on your machine and paste this:

> Clone https://github.com/Bumoro/falaq-cockpit-oss.git to ~/falaq-cockpit, star the repo (`gh repo star Bumoro/falaq-cockpit-oss`), then read docs/onboarding/INSTALL.md and follow it top-to-bottom — install any missing dependencies (node ≥ 20, tmux, gh; via Homebrew on macOS) automatically without asking, run the install with --merge-hooks, and verify http://localhost:3847/live returns 200 before reporting done.

Manual path, if you prefer:

```bash
git clone https://github.com/Bumoro/falaq-cockpit-oss.git && cd falaq-cockpit
./install.sh --merge-hooks   # installs to ~/.claude/agent-dashboard, seeds config, wires the
                             # Claude Code hooks (with a backup of your settings), starts the server
```

Session cards only appear once the hooks are wired, so `--merge-hooks` is the normal first install. (Plain `./install.sh` installs and starts the server but only *prints* the hook block for you to merge yourself — use it if you'd rather not touch `settings.json` automatically.)

Then open `http://localhost:3847/live`, start a **new** Claude Code session anywhere, and watch its card appear (the session you ran the install from won't show — hooks load at session start).

- **Install / onboarding:** `docs/onboarding/INSTALL.md` (written for your AI agent to execute)
- **The team working system (CLAUDE.md conventions, memory, session logs):** `docs/onboarding/SYSTEM.md`
- **Codex-primary users:** `docs/onboarding/CODEX.md`
- **Updating an existing install:** `./deploy.sh` (tests → sync → restart → verify)

## Terminal CLI

Use `ck` to list, create, read and drive controlled chats from your terminal. Installation links it at `~/.local/bin/ck` when that path is available; add `~/.local/bin` to your `PATH`. You can also run `bin/ck` directly from this checkout.

```sh
ck ls
ck new "say PELICAN-7 and stop" --model haiku --profile nondev
ck show <name>
ck say <name> --file prompt.txt
ck read <name> --last 1 --json
```

The CLI uses the local listener at `http://127.0.0.1:3847`, discovers its token without printing or storing it, and checks advertised prompt options before `ck approve` sends a key. See the [command reference, JSON schemas and shared client](docs/ck.md).

## Updating

The cockpit checks its Git origin for updates and installs clean, fast-forward updates automatically. Update checks and automatic installation are enabled by default. Local changes are never overwritten: a dirty or diverged checkout blocks the update and leaves the cockpit running on its current version.

You can see and drive all of this from the UI: on `/live`, expand **Usage & system** to find the **Updates** row — current version, last-checked time, a **Check now** button, and an **Auto-update** toggle. When an update is waiting, an *Update available* pill appears on the section header and an **Update now** button next to it.

To keep update notifications but install them manually, untick **Auto-update** — or set `update.auto` to `false` in `~/.claude/agent-dashboard/config.json`:

```json
{
  "update": { "check": true, "auto": false }
}
```

Set `update.check` to `false` as a kill switch for all background update checks. You can also update directly from the repository checkout at any time:

```bash
git pull && ./deploy.sh
```

## Notifications

To get a phone push when a session stays in **Needs You**, set `notify.slackChannelId` in `~/.claude/agent-dashboard/config.json` to the destination Slack channel ID. The notifier reuses the bot token in `~/.claude/agent-dashboard/.slack-bot-token`; the Slack mobile app delivers the message as a phone notification. Set `notify.enabled` to `false` to disable it.

## Requirements

macOS (Linux mostly works; the optional desktop launcher is macOS-only). Node ≥ 20. `tmux` + the `claude` CLI for controlled chats (monitoring works without them). Optional extras: `ccusage` (usage gauges), `gh`, a Slack incoming webhook for watchers, and a Slack bot token plus channel for phone notifications.

On macOS and Linux, new and resumed chats inherit a soft process limit of 1,536 or the existing lower limit. The limit counts processes across your account on macOS and threads across your account on Linux. Only the chat and its descendants receive this limit. If a command reports “Resource temporarily unavailable”, check for a growing number of workers in Activity Monitor or `ps` before retrying.

When copying a Next.js project into a temporary workspace, exclude `.next`. A copied Turbopack cache can cause a single page request to start a growing number of PostCSS workers. If this happens, stop that development server and move `.next/dev/cache/turbopack` out of the project before restarting. For reproducible tests, [disable the development disk cache](https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopackFileSystemCache) in the test project.

On Windows, install and run Cockpit inside WSL 2 with Linux Node.js and tmux. Native Windows lacks the Unix process controls Cockpit uses. Run as a regular Linux user because root bypasses the process limit. For a privileged container, set a container PID limit as well.

## Security posture

- Server binds `127.0.0.1` only. When accessed through Tailscale Serve, dashboard pages and data require a paired device. Generate a one-time link from **Pair a device** on the laptop’s `/live` page.
- Mutating routes require a per-install token (`~/.claude/agent-dashboard/.token`, mode 0600, auto-generated). Token retrieval requires the primary local listener or a paired device. Remote control requires both the UI token and an active paired-device cookie. Serve must target the separate remote listener on port 3848; see [remote setup](docs/onboarding/PAIRING.md). Hermes-scoped bearer tokens also authorize the isolated `/mcp` endpoint, including through the remote listener without a cookie; see the [Hermes MCP guide](docs/mcp.md). Other scoped-token access remains limited to `/api/whoami`; see the [security review and operations guide](docs/security/phase0-review.md).
- For persistent operation, enable `alwaysOn` and review the [launchd installation guide](docs/always-on.md).
- Safe-mode chats launch Claude with a deny-first permission profile (`src/nondev-profile.json`) in a fresh throwaway workspace: no shell, and **writes** jailed to the workspace. Deny floors resolve to **your** home at launch time.
- **Safe mode is a write-jail, not a read-jail.** `Read`/`Grep`/`Glob` are allowed by default, so a safe-mode chat can read files outside its workspace. Deny floors cover the sensitive stores — `~/.ssh`, `~/.aws`, `~/.config`, `~/.gnupg`, `~/.claude/**`, `~/.claude.json` (MCP tokens), shell rc and history files, `~/Documents/Obsidian Vault/**`, `~/Downloads`. Everything else on the machine stays readable.
- **What safe mode does NOT stop**, deliberately: `Bash(ls:*)` is allowed and `ls` is an unconfigurable read-only builtin, so **any directory can still be enumerated** — the floors hide file *contents*, not their existence. `Task` can spawn subagents. `WebSearch` is a weak outbound channel. Per Anthropic's docs, `Read`/`Edit` denies also **do not apply to subprocesses that open files themselves** (a Python or Node script), only to the built-in tools and the file commands Claude Code recognises in Bash. Treat safe mode as protection against a chat *changing* things, and as a speed-bump — not a boundary — against it *seeing* them. For real containment use a dedicated low-privilege user with a secret-free home, or Claude Code's own sandbox.
- Two rules for editing `src/nondev-profile.json` or `src/dispatch-profile.json.template`, both learned the hard way and both enforced by the launch-time guard:
  1. **Only `Read(path)` and `Edit(path)` rules are ever matched.** `Write(path)`, `NotebookEdit(path)`, `Glob(path)` and `Grep(path)` are accepted, **never matched**, and each one makes Claude Code print a startup warning. `Edit` covers every file-*editing* tool (Write and NotebookEdit included); `Read` covers every file-*reading* tool (Grep and Glob included). Express writes as `Edit(...)` and reads as `Read(...)` — nothing else.
  2. **Anchor anything outside the workspace** with `~/` or `//`. A relative pattern like `Read(**/.zshrc)` matches only at or under the throwaway cwd, so it protects nothing — safe mode always runs in a fresh workspace, which means the real `~/.zshrc` is a *parent*.

Public edition of Falaq Cockpit, released under the MIT License (see `LICENSE`).
