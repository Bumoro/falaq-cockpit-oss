# A phone on one Mac, a chat on another

The phone is paired with the mini's Cockpit and works on the laptop's chats. The mini's `/m` and `/` cannot answer everything for another Mac (peers never get the command, several questions or keys), so every dead end links to the laptop's own page, where the phone has full rights. `pageUrl` (the peer's configured origin) reaches only the human UI answers `/api/fleet` and `/api/peers`.

## Sub-features

- `link` on `/m`: `#threadPeer .peer-link` "Open on <mac>" in every open peer thread; `#fleetPending .peer-link` "Answer on <mac>" at a dead end; `#fleetNotice .peer-link` after a refused send, next to "Queue it". Target `<origin>/m#chat=/<chat>`.
- `link` on `/`: `.banner a` "Open on <mac>", `.ask a.btn` "Answer on <mac>". Target `<origin>/new#/chats/<chat>`: a Mac with this version redirects it to `/`, an older one serves it.
- `offline`: the link stays, with "<mac> is offline. It may be asleep." Without `pageUrl` the old words show and there is no link.
- `newchat`: "Which Mac should run it?" is first in both forms (`#mMacs a`, `.macs a.mac`) and opens `<origin>/m#new-chat` or `<origin>/new#/new`. `/m` hides it without peers.
- `startup question`: a create with a first message answers as soon as the chat waits at a startup question; both pages open the chat with a card that leads to the keys (`#fleetPending [data-free-text]`, `.ask a[href$="/terminal"]`).
- `unreadable`: a live `needs_you` chat without a card Cockpit can draw shows "Cockpit can't show what this chat is asking." with the same way to the keys.
- `hidden Yes` on `/m`: a card that cannot show what it approves (a plan) has no Yes and leads to the keys with `#fleetPending [data-free-text]`.
- `too long`: both message boxes refuse more than 4,000 characters before sending (`ckList.tooLong`) and keep the text. Local Ollama chats have no limit.
- `offline answer` on `/m`: a Send that ends in the offline answer says the Mac went offline, the text is kept and to check the chat first. There is no "Queue it": the message may have arrived.
- `agents`: a chat whose main turn ended while background agents work is `idle` (sendable), still listed as working on `/` (`liveAgents`) and shows "helpers are still working…" on `/m`.

- `prompts with agents`: hooks cannot tell whose prompt ended while agents run, so the server's `settlePrompts` reads the screen every 1.5 s, only for waiting chats with agents or a prompt a hook held back (`needsYou.held`): a dialog keeps the chat at `needs_you`, the input box on two looks in a row ends it.

## How to get to it (user POV)

- Open the mini's `/` or `/m` on the phone and tap a laptop chat, or New chat.

## Driving it with Playwright

Preconditions: two real instances, the second one peered with the first.

```bash
S=.claude/skills/verify-cockpit/scripts
CKV_CHAT_CMD=$PWD/$S/claude-sim.sh $S/ckv launch                      # the laptop -> RUN=<L>
CKV_CHAT_CMD=$PWD/$S/claude-sim.sh CKV_PEER_RUN=<L> $S/ckv launch     # the mini   -> RUN=<M>
NODE_PATH="$(npm root -g)" node $S/drive-phone-laptop.js <M> <L> <evidence dir>   # about 4 min; result.json + screenshots
$S/ckv cleanup <M>; $S/ckv cleanup <L>
```

- `claude-sim.js` draws Claude 2.1.346's composer, footer and agents list and runs the real `session-hook.js`. `.sim.json` in the chat folder sets the screen; `.sent` holds what the chat got, `.keys` what reached a dialog.
- **Pairing and the main page.** `drive-pairing.js` needs both instances launched with `CKV_REMOTE_HOST=laptop.example-net.ts.net` / `mini.example-net.ts.net`. It puts TLS and a local proxy in front of their remote listeners and checks, in Chromium and WebKit: the pairing page at `/`, pairing landing on `/`, `/new#/chats/<name>` landing on `/#/chats/<name>`, the older pages, and that a tap from the mini sends the laptop its `SameSite=Strict` cookie (a tap from another tailnet does not, and the unpaired page's "Open this page again" then gets a paired browser to its chat).
- Proof of delivery is `.sent` / `.keys`, never the page alone.

## Gotchas

- `drive-phone-laptop.js` runs on loopback, where no pairing is involved. On the tailnet the first visit to the other Mac shows "This device isn't paired"; after pairing, tap the link again. `drive-pairing.js` covers that part.
- The offline check stops the laptop server with SIGSTOP and resumes it; a run that is killed there leaves it stopped until `ckv cleanup`.
- The stand-in prints messages whole. After a few 4,000-character ones its frame is taller than the pane and the next send can be refused, so use a new chat for each.
- The stand-in redraws in place. Clearing the screen (`ESC[2J`) pushes old frames into tmux's scrollback, where a second composer makes every send answer `draft present`.
