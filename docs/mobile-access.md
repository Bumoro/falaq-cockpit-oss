# Mobile cockpit access

The main page is `/` (it fits a phone); the older mobile companion stays at `/m`. Local pages use `127.0.0.1:3847`;
Tailscale Serve must target the separate remote listener at `127.0.0.1:3848`.
Both listeners bind loopback. Tailnet access requires pairing the browser.

## One-time setup on the laptop

Connect Tailscale to the same tailnet as the phone. Configure the approved
hostname in Cockpit's `allowedHosts`, then follow the [deployment handover](onboarding/PAIRING.md):

```sh
tailscale serve --bg --https=443 http://127.0.0.1:3848
```

Remove any old Serve mapping to port 3847. The receiving listener establishes
locality; a loopback Host header on the remote listener grants no local authority.
Set `remotePort` or `CK_REMOTE_PORT` to change the remote port, or 0 to disable it.

## Open it on the phone

Connect Tailscale on the phone. Open `http://localhost:3847/live` on the laptop,
choose **Pair a device**, and copy its link to the phone browser. Press
**Pair this browser**, which redirects to `/`. Each Mac is paired once, at that Mac. The one-time link expires after
ten minutes; link previews do not consume it.

The laptop must be awake and Cockpit running. Revoke the browser from the local
device panel to remove its remote read and control access immediately. Keep
both listeners bound to loopback and expose only the remote listener through Serve.
