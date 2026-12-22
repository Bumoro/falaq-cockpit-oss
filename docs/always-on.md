# Always-on Cockpit

Set `"alwaysOn": true` in the running mirror's `config.json` before the next approved restart.
The setting is read at startup. The default (`false`, shown in `config.json.template`) retains
the existing exit after 30 minutes without requests or fresh session files.

Review the launchd change from the repository:

```sh
./scripts/install-launchd.sh --dry-run
```

This prints a unified diff against the existing plist, validates the rendered XML with
`plutil -lint`, and makes no LaunchAgents changes or launchctl calls. A temporary HOME can
be used to review a first installation without accessing the real LaunchAgents directory:

```sh
HOME="$(mktemp -d)" ./scripts/install-launchd.sh --dry-run
```

After the operator approves deployment and restart, run `./scripts/install-launchd.sh`. It backs up
any existing plist alongside the original, installs the template, and runs launchctl
bootout/bootstrap for the current user's GUI domain. The mirror must already contain the
updated server and start scripts. This installer does not deploy application files.

The template preserves the existing `/opt/homebrew/bin/node` and mirror `start.js` arguments
and `launchagent.log` paths. It sets an explicit PATH (launchd does not expand shell variables),
RunAtLoad, KeepAlive on unsuccessful exits or crashes, and a 10-second restart throttle.
`CK_LAUNCHD=1` makes `start.js` run the server in its own process, so launchd observes server
crashes. SessionStart hooks first probe the port. If it is free and the launchd job is loaded
but idle, the hook runs `launchctl kickstart gui/$UID/com.falaq.cockpit` and verifies `/live`.
If kickstart fails, it records the failure in `error.log` and refuses to spawn a detached server.
The job probe allows ten seconds. A timeout or uncertain failure is logged and treated as a
present job; only a definite job-not-found result allows a detached launch. A running job that is
still starting is given time to serve `/live` without spawning another process.

Deploys preserve supervision: when `launchctl print gui/$UID/com.falaq.cockpit` succeeds,
`deploy.sh` uses `launchctl kickstart -k gui/$UID/com.falaq.cockpit`, then performs its normal
health and PID checks. Before kickstart it SIGTERMs any listener that is not the job PID and
waits for that listener to exit. Afterwards the listener must match the current launchd job PID.
A failed kickstart or ownership check reports failure with the existing backup/restore hint.
Only deployments without a loaded job use the detached `start.js` path.

A competing server that loses the bind probes loopback `/api/whoami` for the Cockpit identity
header, with a five-second deadline. A healthy Cockpit already owning the primary port causes a clean exit 0, avoiding a KeepAlive
restart loop; another listener or an unhealthy response causes exit 1. The losing process
does not remove the winner's PID file. An already running hook-launched server can keep the
port when launchd starts; it must be stopped during the approved handover for launchd to
become its supervisor.

**Required Serve handover:** after deploying the code, switch Tailscale Serve from 3847 to 3848
using the [pairing deployment steps](onboarding/PAIRING.md). Until the switch, the ts.net URL
returns the local-only 403 by design; phone/tailnet access cannot work on the primary port.

For a first installation, stop the old server during the approved handover before loading
the job. A pre-Phase-0 Cockpit has no `X-Cockpit-Pid` identity header; while it holds the port,
the job treats it as an unknown listener and retries every ten seconds until it exits.
Bind losers do not initialize token or device state, reconcile chats, or start background
refreshes and notifications. These operations begin only after the primary listener binds.

Tests can shorten idle shutdown with `CK_IDLE_TIMEOUT_MS` and `CK_IDLE_CHECK_MS`; production
defaults remain 30 minutes and one minute. No live launchd restart is part of the test suite.
`CK_LAUNCHCTL` overrides the launchctl executable for fixture tests; `run-tests.sh` defaults
it to a temporary job-not-found stub so tests never inspect or restart the live job.
