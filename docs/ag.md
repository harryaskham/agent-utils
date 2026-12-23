# Durable agent artifacts and the `ag` CLI

The [ag guide](../ag/README.md) documents the producer storage contract, image provenance, speech migration, SSH fleet configuration, commands, MCP schemas, failure handling, tests and Nix delivery.

Source entrypoints:

- `extensions/lib/artifact-state.js`: shared durable state paths and agent/session identity.
- `extensions/lib/tts-feed.js`: request feed appends and non-destructive legacy migration.
- `extensions/shared-images.js`: explicit Pi tool/message sharing hooks.
- `extensions/lib/shared-images.js`: private atomic image copies and provenance sidecars.
- `extensions/audio-reel.js`, `extensions/audio-reel/`: explicit `audio_share`/`audio_reel` tools and the terminal player ([audio reel](audio-reel.md)).
- `extensions/lib/shared-audio.js`: audio sniffing, PCM→WAV and private atomic clip copies with sidecars.
- `ag/src/`: one Rust domain core consumed by CLI, MCP and SSH peer protocol.
- `ag/flake.nix`: independently buildable CLI; root `flake.nix` exports `ag` and adds it to the binary bundle.
- `ag/acceptance.json`: contract/test inventory.
- `scripts/benchmark-ag.mjs`: isolated end-to-end startup/history/image-list latency budgets (set `AG_TEST_BIN`).

Explicit `kitty_image_preview_show` calls also preserve the shown image, including an image restored from an older session. Hide/clear/status operations and background animation/stream ticks do not generate archive copies.

## Validation (2026-09-22, macOS ARM64)

- Rust: locked build, formatting, warning-free Clippy, and 9 integration tests; CLI/MCP parity, managed config symlinks, real peer subprocess framing, quoted paths, timeout isolation, reconnect/cursors, stdin EOF and Ctrl-C cleanup.
- Extensions: 39 focused tests passed, including a real JS-writer → Nix-built Rust-reader boundary check and concurrent legacy-feed migration.
- Both root `.#ag` and standalone `./ag#ag` built with tests. Linux ARM64/x86-64 derivations evaluated; Linux execution was not tested on this host.
- Nix binary approximately 3.9 MiB. Isolated 10-sample p50/p95: startup 17/694 ms, 100 speech records from 1000 17/19 ms, 100 images from 200 32/866 ms. Budgets: p95 1s/2s/5s respectively. This measures actual process/filesystem boundaries, not network latency.
- Full JS suite: 1705 passed, 5 failed, 1 cancelled, 4 skipped. The same five failures and cancellation reproduce from the pre-change commit: missing local `pi-mcp-adapter`, devshell environment/hint assumptions, old `session_end` graphics expectations, shell-setting environment assumptions, and an opaque TTS queue test's pending promise. These unrelated failures are not masked or changed here.

## SSH transport follow-up (2026-09-23)

`ag` 0.1.1 launches peers through the remote account's noninteractive login shell, rather than assuming SSH's command PATH includes user packages. Startup chatter is routed away from protocol stdout; JSON, binary image downloads and live streams retain exact argument quoting and stdin/EOF cleanup. The 11-test Rust integration suite includes login-only PATH, noisy profiles, missing binaries, downloads, reconnects and cancellation.

A read-only probe of `ms-mac` found that its SSH/login PATH already included the Nix profile locations, but `ag` was not installed there. Login initialization cannot deploy a missing executable: each target needs the updated Collective package installed, or an explicit `hosts[].command` pointing to an installed binary. Running `cltv-run ag` on the collector alone does not install its peers. The transport now reports that distinction explicitly and never builds or switches a remote system automatically.

## Fleet mail (ag 0.13)

The dash's new **Mail** tab and `ag mail` surface every active pi-daemon A2A mailbox across the fleet holding unread mail — especially idle agents sitting on non-waking (`deliver: "next-turn"`) messages that never trigger a turn on their own. Idle mailboxes with held mail sort to the top with an amber 2 px rail, every message displays whether it is **waking** or **non-waking**, truncated previews expand to the full message on demand, and operators can **Wake** a mailbox (starting a turn so pi-daemon delivers every held message) or **Cancel** held messages through `/mail cancel` without waking an idle agent.

![Mail](assets/ag/mail/mail-dark-1440x900.png)

| | |
| --- | --- |
| Mail | [light](assets/ag/mail/mail-light-1440x900.png), [expanded](assets/ag/mail/mail-expanded-dark-1440x900.png), [bulk selection](assets/ag/mail/mail-bulk-dark-1440x900.png) |
| Phone | [mailbox list](assets/ag/mail/mail-list-390x844.png), [mailbox detail](assets/ag/mail/mail-detail-390x844.png) |

For other clients the routes are additive: `GET /api/mail` (`?fresh=1`), `GET /api/mail/events` (SSE event `mail`), `GET /api/mail/message?session=&id=`, `POST /api/mail/act`; `mail` in `/api/state` and in the `/api/events` `summary` event. Captures come from `scripts/ag-dash-mail-qa.mjs` ([receipt](assets/ag/mail/receipt.json), [contract](../ag/mail-acceptance.json)) against fake pi-daemons, never the real fleet. Details: [fleet mail](../ag/README.md#fleet-mail-ag-mail).

## Sessions, and how agents sound (ag 0.12)

**All** includes every unarchived agent. **Recent** narrows the list to working agents and those active in the last day by default. Loops, Switchboard and Mail also check long-idle sessions, including paused goals and mailboxes with only settled messages. Images, audio and speech come from the node archives and feeds independently of session activity.

The dash's **Sessions** tab and `ag sessions` list what every pi-daemon session of the fleet runs on, and change it for one session or for many at once: the model and thinking level, the context limit (and compact now), visual thoughts and their style, and whether the session is a Cacophony agent. The same selection takes a message for its agents (steered into a working turn, or queued after it), and Stop, Kill jobs, Archive and Rename. Nothing is sent until **Apply**; what interrupts is pressed twice; what a session refused is listed by session and the change is kept.

The dash opens here since ag 0.19, on the agents that **stopped short**: a failed run with its reason, one stopped part-way, and one whose last reply asks you something in words only, each with its last words. **Continue** is one press, for one agent or for all that only need it; ag never sends it by itself. **Leave** takes an agent off the list until it next works. On the command line: `ag sessions stopped`, `continue` and `leave` ([how each is known](../ag/README.md#agents-that-stopped-short)).

![Sessions](assets/ag/sessions/sessions-dark-1440x900.png)

- **The filter takes rules**: `model:neon idle:>14d name:*(imported)` lists who they are and selects them all in one press. `ag sessions set --rule '…'` shows them, and changes them once `--expect` says how many. A changed model or thinking level, a new name and an archived session have an **Undo** ([terms](../ag/README.md#picking-sessions-by-rule)).
- **Every change is the session's own**: `conversation.configure` for the model and level, and its `/context`, `/thoughts` and `/caco-agent-register` commands, sent only where the session lists them, so nothing reaches an agent as a prompt by mistake. A message that starts with `!` or with one of pi-daemon's built-in commands is refused.
- **Loops** has a Stop on each row and Resume on a paused goal (`ag loops stop|resume`).
- **`/caco-agent-deregister`** is new in agent-utils: the operator's command (no tool) to remove a session's Cacophony visiting registration. The session then stays unregistered, whatever auto-registration says, until `/caco-agent-register`. [Details](cacophony-runtime.md#deregistering).
- **The Switchboard sets how agents sound**, not only where: the selection's **Speech** panel (and `ag switchboard set`) changes voice, speed, style, prefix and suffix, spoken questions, the [priority threshold](tts-narration.md#priority-filtering) (`--priority p1` admits P0 and P1; filtered lines stay in the TTS tab), the rewrite profile each line goes through (the profiles Pi's `agentUtils.tts.rewrite` names here; `--rewrite`), and narration's phases, speed, style and summaries, without changing whether an agent speaks. A row says what is the agent's own.

- **Change a default once, and every agent follows**: the Switchboard's **Defaults** lists each speech default with who follows it, who keeps a copy of it and who differs. Changing one there edits Pi's settings and pushes them, so every node has it within minutes, and **Bring back** has the others follow again (`ag switchboard defaults`, `set --default`, `follow`; [details](../ag/README.md#defaults-and-who-follows-them)).

![The speech defaults, and who follows them](assets/ag/switchboard/switchboard-defaults-dark-1440x900.png)

![Speech settings on the Switchboard](assets/ag/switchboard/switchboard-speech.png)

| | |
| --- | --- |
| Sessions | [list](assets/ag/sessions/sessions-dark-1440x900.png), [light](assets/ag/sessions/sessions-light-1440x900.png), [phone](assets/ag/sessions/sessions-phone-390x844.png), [phone, panel](assets/ag/sessions/sessions-phone-edit-390x844.png) |
| A rule | [every idle Fable agent, selected](assets/ag/sessions/sessions-rule-dark-1440x900.png) |
| A change | [several agents](assets/ag/sessions/sessions-edit-dark-1440x900.png), [refused in part](assets/ag/sessions/sessions-refused-dark-1440x900.png), [a message](assets/ag/sessions/sessions-message-dark-1440x900.png) |
| Loops | [Stop and Resume](assets/ag/sessions/loops-controls-dark-1440x900.png) |
| Speech | [phone](assets/ag/switchboard/switchboard-speech-390x844.png) |
| Defaults | [phone](assets/ag/switchboard/switchboard-defaults-390x844.png) |

For other clients the routes are additive: `GET /api/sessions` and `/api/sessions/events`, `POST /api/sessions/set`, `/api/sessions/act`, `/api/loops/send` and `/api/switchboard/set`; `sessions` in `/api/state` and in the `summary` event; `paused` on a goal; `speech` on a switchboard agent. The captures are from `scripts/ag-dash-sessions-qa.mjs` ([receipt](assets/ag/sessions/receipt.json), [contract](../ag/sessions-acceptance.json)) and `scripts/ag-dash-switchboard-qa.mjs`: fake pi-daemons, never the fleet. Details: [sessions](../ag/README.md#sessions-ag-sessions), [the switchboard](../ag/README.md#speech-switchboard-ag-switchboard).

## Speech under the session's current name (ag 0.11.1)

The dash's TTS view (and the Android app, which reads the same stream) listed a pi-daemon session's speech as `pi-daemon-<directory>`, the name its producer records, whatever the session was called. It now lists it under the session's current title, taken from each node's pi-daemon catalogue at the dash's regular read (five minutes by default). After `/name`, lines already listed and lines that follow take the new name at that read. [Details](../ag/README.md#streaming-speech-ag-05).

## The dash, redrawn (ag 0.11)

`ag dash` and the three viewers it frames (`ag image`, `ag audio`, `ag canvas`) now share one design layer: the same tokens, type (Atkinson Hyperlegible Next and Mono, embedded), icons and controls, composed into every page at build time. One theme, the system's until chosen, is shared by the dash and the viewers. A 2 px rail at the left edge carries state everywhere: amber for a question waiting, green for what is playing or selected, violet for a call.

- **One bar.** Views, freshness, refresh and theme in 48 px. On a phone the views are a bar of icons at the bottom edge and a question opens on its own screen.
- **Images are a wall.** Every image at its own shape in rows that fill the width, grouped by day, drawn only near what is on screen. The dash makes previews on first view and keeps them, so the wall loads a few dozen KiB an image where it loaded the originals.
- **A real preview.** Full window (the whole screen on a phone): wheel, pinch and keys zoom about the pointer, drag pans, a swipe or arrows browse, `i` shows provenance.
- **Syncs arrive in place.** No reload: new items appear at the top, or wait behind an **n new** pill when you are reading further down.
- **Health is a matrix** of nodes by checks on a wide screen and a list that opens per node on a phone. Loops, speech and the switchboard keep their behaviour in the new dress.
- **For other clients** (the Android app reads these): `index.json` manifests with image sizes, `/gallery/thumb/…`, `ETag` and `?part=` on `/api/state`, `version`, and `/api/events` (SSE: a summary and the open questions). Text responses are gzipped.

![Choices](assets/ag/fleet/choices-dark-1440x900.png)

![The image wall](assets/ag-gallery/desktop.png)

| | |
| --- | --- |
| Preview | [1440×900](assets/ag-gallery/preview.png), [phone](assets/ag/dash/preview-dark-390x844.png) |
| Wall | [light](assets/ag-gallery/light.png), [phone](assets/ag-gallery/mobile.png) |
| Health | [matrix](assets/ag/fleet/health-dark-1440x900.png), [phone](assets/ag/dash/health-dark-390x844.png) |
| A question on a phone | [390×844](assets/ag/dash/question-dark-390x844.png), [list, light](assets/ag/fleet/choices-light-390x844.png) |
| Loops, canvases | [loops](assets/ag/dash/loops-dark-1440x900.png), [canvases](assets/ag/dash/canvases-dark-1440x900.png) |

Every capture is from `scripts/ag-dash-polish-qa.mjs` ([receipt](assets/ag/dash/receipt.json), [contract](../ag/dash-acceptance.json)): a fake fleet with drawn images, never the real one. `node scripts/ag-dash-demo.mjs` serves the same fixture to look at by hand. Details: [the dash](../ag/README.md#live-dashboard-ag-dash), [the gallery](ag-gallery.md).

## Speech switchboard (ag 0.10)

`ag switchboard` and the dash's **Switchboard** tab show which agents speak through which Pulse sinks and which microphones reach which agents, across every node's pi-daemon sessions, and change it: select agents (click, cmd/ctrl-click, drag down the list) and drag on to a sink, a microphone or Off. Each change is the session's own `/tts`, `/narrate`, `/call`, `/stt` or `/ptt` command, submitted over the node's pi-daemon `/chord` (no SSH, no model turn), so it works from any node that can reach the others' daemons. A route the session never set is shown as assumed (dashed) until **Probe** asks it. Agents keep a stable numbered slot until **Repin**, which a key grid can address (`ag switchboard send -a 3 …`). See [the switchboard](../ag/README.md#speech-switchboard-ag-switchboard).

![ag dash switchboard](assets/ag/switchboard/switchboard-cable.png)

The screenshots are from `scripts/ag-dash-switchboard-qa.mjs`: fake pi-daemons and a fake `pactl`, never the fleet.

## Shared audio and merged sync (ag 0.6)

Agents can now share audio deliberately — songs, sound candidates, samples — with `audio_share` (file path, base64 bytes or raw PCM). Clips join a terminal [audio reel](audio-reel.md) (two-line now-playing widget; `/audio-reel` overlay with keyboard and mouse transport; `/audio-*` commands) that plays through Pulse by default with per-reel or per-play routing, and are archived beside shared images. `ag audio` syncs, lists, fetches and plays them; `ag sync` runs the image and audio pathways together; the dashboard's **Audio** tab follows the same five-minute media cadence and streams clips with HTTP ranges, never reloading under a playing clip. Speech audio is never part of this pathway. See [fleet audio and merged sync](ag-audio.md) and [`audio-acceptance.json`](../ag/audio-acceptance.json).

![ag dash audio](assets/ag/audio/audio-playing-dark-1440x900.png)

## Fleet choices, health and dashboard (ag 0.4)

`ag choices` answers pending agent questions from every node in one TUI, reading the AHP `inputNeeded` state of each node's pi-daemon (Durable sessions), pi-daemon bridge (TUI Pis) and, when it runs, Paratenic, and answering with `chat/inputCompleted`; none of the three depends on another. `ag doctor` checks SSH, pi-daemon, the bridge, Paratenic (optional), speech and media freshness per node, reporting down nodes quietly as offline. `ag dash` serves them together as one live local page (choices, health, streaming TTS, embedded gallery) with periodic refresh and image pulls while it runs. See the [ag guide](../ag/README.md#fleet-choices-ag-choices) and [`fleet-acceptance.json`](../ag/fleet-acceptance.json).

![ag choices TUI](assets/ag/fleet/tui-form-118x30.png)

### Persistent dashboard service (ag 0.4.1)

Port **7795** is the new default (7790 belongs to Petri). Both flakes export `homeManagerModules.ag-dash`, an opt-in Linux systemd user service with configurable `bindAddress`, `port`, `publicOrigin`, package/config/token/cache paths and five-minute refresh defaults. Helsinki enables it on its Tailscale IP at `http://helsinki.miku-owl.ts.net:7795`; a tailnet (or loopback) listener needs no token, since the tailnet is the boundary (`access`: `auto` by default, `token` to require one). Host pinning and same-origin checks on answers still apply. See [the service configuration and operator activation instructions](../ag/README.md#home-manager-service).

### Shared streaming TTS (ag 0.5)

The **TTS** tab streams the same request feed as `ag tts`: one collector inside the existing dashboard job, shared by all browsers through authenticated SSE. It continues with no viewers, reconnects with event IDs, and resets explicitly when bounded history expires. Filter by node/kind/text; scroll up to pause, then jump back to live. No browser audio or provider changes.

Default startup history is 20 lines per host; `dash.tts`, `dash.tts_lines`, `--no-tts`, `--tts-lines` and Home Manager `tts`/`ttsLines` are configurable. The buffer is bounded to 500 events / 2 MiB, with 16 KiB visible text per entry and no persisted duplicate transcript. See [streaming operation and diagnostics](../ag/README.md#streaming-speech-ag-05), [acceptance inventory](../ag/tts-dash-acceptance.json) and [visual review](assets/ag/tts/review.md).

![Streaming speech](assets/ag/tts/tts-dark-1440x900.png)

## Fleet image viewer (ag 0.3)

`ag image` now bulk-syncs selected/all enabled nodes and opens a local browser gallery. `ag image pull` fills the same incremental rsync cache without opening a browser, and `ag image --offline` reads cached images without network. The gallery indexes all validated registrations rather than the recent-list cap, with node/agent filtering, search and full-size previews. Failed nodes retain visibly cached data. See [the gallery guide and validation](ag-gallery.md).

## Runtime speech control (ag 0.2)

`ag tts mute`, `unmute`, and `status` now share a private atomic per-node policy with Agent Utils. All enabled nodes/all four speech types are the default; host/local and type flags narrow the operation. See [the control contract](speech-runtime-control.md) for names, epoch fencing, path overrides, partial-failure receipts and enforcement semantics.

Validation: 16 Rust integration tests, 133 focused JS tests, both Nix package entrypoints, and the Nix-built CLI → JS controller boundary passed. Twenty consecutive control/playback runs cover live mute, symlink updates, queue recovery and observer cleanup. Stress testing exposed dropped macOS filesystem events, so event watchers have an active-only 200 ms metadata reconciliation fallback; there is no idle polling or periodic state/lock writer. No production audio or node mute policy was changed during validation.

The archives are intentionally **not caches**. Session shutdown, preview cleanup and PCM queue maintenance never delete them. Archive retention/backups are operator-owned. No daemon or automatic remote upload is introduced; the explicit `ag` invocation reads selected configured nodes using existing SSH authentication.
