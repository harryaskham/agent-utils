# ag — agent feeds

A Rust CLI for agent speech, shared images, explicitly shared audio, Cursive canvases, pending agent questions, node health, each session's runtime settings (model, thinking, context, visual thoughts, Cacophony agent) and the speech switchboard (who speaks through which sink, who listens on which microphone) across a configured fleet. `ag image` opens a local browser gallery, `ag audio` a local audio player and `ag canvas` a wall of every node's canvases; `ag sync` refreshes images and audio; `ag dash` serves one live local page for all of it. No background daemon or automatic telemetry: `ag dash` listens only while it runs.

```sh
ag tts tail                           # all configured nodes, live until Ctrl-C
ag tts tail --no-follow -n 10         # finite recent history per node
ag --host ms-mac --host sgu24 tts tail
ag --local tts list -n 100 --json
ag tts mute                          # all four types, all enabled nodes
ag tts unmute                        # clear all four on all enabled nodes
ag --host ms-mac tts mute --narrate --choices
ag --local tts unmute --read --tts
ag tts status
ag image                             # sync all enabled nodes, open the gallery
ag image pull                        # incremental bulk cache, no browser
ag image --offline                   # view cached images, no network
ag --host ms-mac --host sgu24 image
ag image --no-open --json             # write gallery and return its receipt
ag image pull --checksum              # repair corrupt same-size/mtime cached files
ag image list --limit 50
ag image list --agent my-agent --json
ag --host ms-mac image info 'my-agent/img-<id>.png'
ag --host ms-mac image get 'my-agent/img-<id>.png' -o screenshot.png
ag audio                             # sync all enabled nodes, open the audio player
ag audio pull                        # incremental audio cache, no browser
ag audio list --limit 20
ag audio play 'chirp-agent/aud-<id>.mp3' --sink studio
ag sync                              # every media pathway: images + audio
ag canvas                            # what every node's Cursive canvases show
ag canvas pull                       # list nodes, export only changed canvases
ag canvas list parity                # cached canvases whose id or text matches
ag --host helsinki canvas get plan -o plan.svg
ag sync --audio --offline            # one pathway, cache only
ag hosts
ag choices                           # answer pending agent questions (TUI)
ag choices list                      # print them; --all adds unanswerable ones
ag choices answer --node ms-dev --session ahp-session:/… --request choice-1 --option 2
ag doctor                            # per-node SSH, pi-daemon, bridge, Paratenic, speech, media
ag mail                              # idle & active mailboxes holding unread A2A mail
ag mail --all                        # include idle and working agents with only settled mail
ag mail show planner a94f1c02        # full message body by unique title/key and task prefix
ag mail wake -a planner              # wake an idle agent so held mail enters its next turn
ag mail wake --all-idle              # wake every idle agent holding unread mail
ag mail cancel -a reviewer --task 8e4a6b11  # cancel one held message without waking
ag loops                             # every live /loop, /after, /cron and /goal
ag loops stop vega/chord-1a2b 3      # stop one; `resume` nudges a paused goal again
ag sessions                          # each session's model, thinking, context, visual thoughts, Cacophony agent
ag sessions set -a planner --model github-copilot/claude-opus-5.5 --thinking high
ag sessions set --all --context 400k --thoughts off
ag sessions send -a planner -a builder wrap up and commit
ag sessions stop -a planner          # also kill-jobs, archive, rename
ag sessions stopped                  # who stopped short, why, and their last words
ag sessions continue --all           # those that only need a push
ag switchboard                       # who speaks through which sink, who listens on which microphone
ag switchboard send -a 3 -a ms-mac/yoneda tts sink=vsink_focus
ag switchboard send -a harbour --exclusive --source source.bluetooth call bt
ag switchboard set -a 3 --voice en-GB-SoniaNeural --speed 1.2 --narrate-phases both
ag switchboard defaults              # each speech default, and how many agents follow it
ag switchboard probe                 # ask the sessions whose routes are assumed
ag switchboard repin                 # renumber the slots: the agents live now
ag keys                              # the agents on a lit keyboard, a key each
ag dash                              # live web view: choices, health, mail, sessions, loops, TTS, switchboard, images, audio, canvases
```

## Fleet choices (`ag choices`)

Every pending agent elicitation — blocking `interactive_choice`, non-blocking `async_choice`, pi-daemon's `ask_user` and RPC dialogs — is read from each node's **AHP hosts** (`SessionState.inputNeeded`): its **pi-daemon** (Durable sessions), its **pi-daemon bridge** (the node's TUI Pis) and, when it runs, **Paratenic**. Each is independent; none needs another, so Paratenic can be disabled or absent. `ag` keeps no choices database and adds no Pi-side server.

`ag choices` is a TUI. The left rail groups questions by node and agent; the right pane is the selected question.

| Key | Action |
| --- | --- |
| `j`/`k`, `↑`/`↓` | Move between questions (rail) or options (question pane) |
| `J`/`K`, PgUp/PgDn | Move between questions from either pane |
| `Tab`/`l`, `Shift-Tab`/`h` | Switch pane (narrow terminals show one pane at a time) |
| `1`–`9`, `Enter` | Answer with that option / the highlighted option |
| `Space` | Toggle a multi-select option |
| `i` | Reply in your own words (when the question allows it) |
| `d` `d` | Decline (press twice) |
| `r` | Refresh now (otherwise every `--interval` seconds, default 60) |
| `q`, `Esc`, `Ctrl-C` | Quit and restore the terminal |

Mouse: click a question; click an option once to highlight, again to answer; the wheel scrolls either pane. Multi-question forms step through every question; Enter on an empty optional text field skips it.

`ag choices list [--all] [--json]` prints the same data. Each entry shows the exact `--node/--session/--request/--revision` for `ag choices answer`, which accepts `--option` (id, label or 1-based index), `--text`, `--answers '{"question-id": …}'` for forms, and `--response decline|cancel`.

What an agent shows with a question or an option (pictures, links, diffs) is in its `attachments`; save a picture with `ag choices media --node … --session … --uri … -o FILE`. A question that has `files` takes files with its answer: `--file PATH`, repeatable, alone or beside `--option` or `--text`. They go over pi-daemon's `/chord`, and only the command line names them (not the dash, nor MCP).

A question that is a form an agent put up has `form: {name, url, words?}`: `url` is its session on that pi-daemon's web page, under the host's configured (tailnet) name, where the form can be filled in; `words` is what the form says, as text. The dash links to it. Answering in words works as for any text question.

Answers use the standard `chat/inputCompleted` action. Before dispatch, `ag` re-reads the authoritative session and refuses:

- **gone** — already answered elsewhere or withdrawn;
- **changed** — the request differs from the listed `--revision`;
- **unavailable** — stale catalogue, read-only chat, or backend/input authority offline (the same rules Culture applies).

Answers are validated locally exactly as Paratenic validates them (required questions, option ids, freeform permission, number/boolean kinds). The result is the host's echo of our exact client id and sequence: **accepted** or **rejected** (with reason). No echo before `paratenic.answer_timeout_seconds` is **indeterminate**: it may still apply, so re-list instead of retrying. Nothing is retried automatically. Exit status is 0 only for accepted.

Tool confirmations, client tool execution and authentication requests are listed with `--all` but must be handled in Culture.

### Endpoints

With no extra configuration, each node uses the Culture host with the same id from `~/.config/culture/config.yaml` (`$XDG_CONFIG_HOME` honored): URL, bearer token file and plaintext policy. Override per node:

```yaml
paratenic:
  enabled: true                                # false: no Paratenic; pi-daemon is unaffected
  # culture_config: ~/.config/culture/config.yaml
  # token_file: ~/.config/paratenic/token     # default when neither node nor Culture names one
  request_timeout_seconds: 15                  # every AHP endpoint (Paratenic, pi-daemon, bridge)
  answer_timeout_seconds: 30
  parallelism: 8                               # session snapshots per node
pi_daemon:
  enabled: true                                # each node's pi-daemon /ahp (Durable sessions)
  bridge: true                                 # each node's bridge /ahp (TUI Pis)
  # settings: ~/.pi/agent/settings.json        # pi-client's client.hosts
hosts:
  - name: ms-dev
    address: ms-dev
    paratenic:
      url: ws://ms-dev.example.ts.net:7788/ahp
      token_file: ~/.config/paratenic/token
      allow_plaintext_non_loopback: true       # ws:// off-loopback, e.g. inside a tailnet
      # culture_host: other-id                 # when the Culture id differs
      # enabled: false                         # skip this node's Paratenic only
    # pi_daemon: { enabled: false, bridge: false }   # skip this node's daemon / bridge
```

`paratenic.pi_daemon: false` (fleet) and `hosts[].paratenic.pi_daemon: false` (one node) still turn
pi-daemon and its bridge off, as before; `paratenic.pi_settings` still names the Pi settings file.

**pi-daemon agents.** Each node's pi-daemon serves AHP, and `ag choices`, `ag dash`,
`ag doctor` and `ag_choices_answer` query it whether or not Paratenic is enabled. `ag` speaks AHP 1.0 and offers 0.8.0 as well,
so it reaches Paratenic and pi-daemons not yet on 1.0:

- **Durable sessions** (`ask_user`): the daemon's `/ahp` (`client.hosts[].url`, port 7463).
- **TUI Pis**: the node bridge's `/ahp` (`client.hosts[].bridge`, port 7464; pi-daemon 1.11).
  A bridge without it (older pi-daemon) is listed as `unsupported`, not as a failure.
- **Where from:** pi-client's host list, `client.hosts[]` in `~/.pi/agent/settings.json`
  (`$PI_CODING_AGENT_DIR`; `pi_daemon.settings` overrides), with `/ahp` added to each URL.
  The bearer is the host's `tokenFile`, else `client.tokenFile`. Without a Pi client entry,
  Culture's `<node>-pi-daemon` and `<node>-pi` hosts are used for the daemon and the bridge.
- **Shown as:** groups under the node, `ms-dev · pi-daemon` and `ms-dev · pi-bridge`, each agent
  marked `daemon` or `tui`. Answer with `--node ms-dev-pi-daemon` or `--node ms-dev-pi-bridge`.
  JSON rows carry `node` and `source` (`paratenic`, `pi-daemon` or `pi-bridge`).
- **Duplicates:** a TUI Pi's question seen through both Paratenic and pi-daemon has one request
  id (agent-utils choice ids are unique across processes); pi-daemon's copy is kept.
- **Off:** `pi_daemon.enabled` / `pi_daemon.bridge`, fleet-wide or on one host.
- Speech and media stay per node: pi-daemon sessions (with Agent Utils' Durable `tts.mjs` and
  `media.mjs`) and the bridge's TUI Pis write the same node speech feed and image/audio
  archives that `ag tts`, `ag image`, `ag audio` and the dash read.

pi-daemon's `ask_user` exists only in profiles that load a module re-exporting
`InputExtension` (pi-daemon's docs/profiles); without it a session cannot ask.

TUI Pis publish `interactive_choice` and `async_choice` questions to pi-daemon's
`pi-durable-adaptor` on Pi's event bus as well as to Paratenic:
`pi-durable:question` `{ id, question, choices?, answer(text), cancel() }` when a question is
pending, and `pi-durable:question-done` `{ id }` when it settles. The first answer from any
surface wins.

`ws://` away from loopback requires `allow_plaintext_non_loopback`, matching Culture. Token files may be managed symlinks; they are read per connection and never logged. `--local` resolves this machine's Culture host by hostname.

Nodes that are down are reported quietly as **offline** (`not listening`, `timed out`, `unknown host`, `unreachable`) and never hide healthy nodes or change the exit status. Real failures — a refused bearer token, a protocol error — are errors (exit 3).

`ag` uses a small pool of stable logical client ids per host (flock-leased under `$XDG_STATE_HOME/ag/paratenic`) so repeated runs do not grow the host's client table; each id's `clientSeq` is persisted monotonically so a reused id never collides with an earlier dispatch.

## Fleet health (`ag doctor`)

One concurrent, bounded, read-only pass per node:

| Check | What it reads |
| --- | --- |
| `ssh` / `local` | `ag` reachability over SSH (or this machine) |
| `pi-daemon` | The daemon's `/ahp` session catalogue (sessions, waiting) and its unauthenticated `/readyz` (version, draining) |
| `pi-bridge` | The bridge's `/ahp` (TUI Pis, waiting) and `/readyz`; a bridge without `/ahp` (pi-daemon < 1.11) is a warning naming the fix |
| `paratenic` | Optional. AHP connect + session catalogue (sessions, live and stale input-needed, backends offline) and the plaintext `/status` probe when available (uptime, providers, lock contention); omitted when disabled or not configured |
| `speech` | Most recent durable speech request and any muted kinds |
| `images` | Last successful gallery sync from the local cache (no network) |
| `audio` | Last successful shared-audio sync from the local cache (no network) |

A node that answers neither SSH nor any AHP host collapses to one `offline` line. A node reachable over AHP but not SSH is a warning, as is a configured pi-daemon or bridge that is not answering on a reachable node. Paratenic is optional: when it is not running but pi-daemon serves the node it is shown as `○ … optional`, not a warning. "Sessions waiting" counts the daemon's waiting sessions plus the larger of the bridge's and Paratenic's live ones (a TUI Pi's question can show through both); stale Paratenic sessions whose backend is gone are counted apart. A node that never archived audio or images is synced and empty, not "not pulled yet". Exit 3 only for real errors; offline and warnings exit 0. `--json` and the `ag_doctor` MCP tool return the full report.

## Fleet mail (`ag mail`)

Every pi-daemon session has a durable A2A mailbox (`pi-daemon.a2a` session document). Messages sent with `deliver: "now"` wake an idle recipient, whereas messages sent with `deliver: "next-turn"` are **held** while the agent is idle and wake nobody — so critical messages can sit unread until someone notices or the mailbox hits pi-daemon's 64-message held limit. A held `soon` message with `wake_at_ms` has a scheduled wake (Unix milliseconds); without it the message waits for another turn, just like `next-turn`. A scheduled turn takes all held mail together.

`ag mail` lists every active, unarchived mailbox across the fleet holding unread mail (idle agents with unread mail first), showing each message's sender, delivery mode and any scheduled wake, age, expiry and preview. Pass `--all` to include mailboxes with only settled messages, even when idle. Every unarchived mailbox is checked, including those with no pending count in the catalogue.

- `ag mail show <session> <task-id>` prints the full, untruncated text of one message (`<session>` accepts a `HOST/SESSION` key, `HOST/TITLE` or unique title; `<task-id>` accepts an exact ID or unique prefix).
- `ag mail wake -a <session> [--task <id>] [--note <text>]` (or `--all-idle`) re-reads the mailbox, refuses cleanly if no non-expired held mail remains, and submits a prompt (`conversation.submit`, `whenBusy: steer`) so pi-daemon's `watchMail` delivers every held message into that turn.
- `ag mail cancel -a <session> --task <id>` (or `--all-held`) cancels held mail through the session's own `/mail cancel <id>` command (`conversation.command`, verified against `session.commands`), so an idle agent is **never woken** and no text is submitted as a prompt.

`--json` and the MCP tools `ag_mail`, `ag_mail_show` and `ag_mail_act` (`confirmed=true` required) return the same typed snapshots and receipts.

### In the dash

The **Mail** tab (`#mail`) shows the mailbox ledger on the left (filters: **Unread**, **Idle**, **All**; sort: **Idle first**, **Oldest waiting**, **Most unread**, **By node**; search by agent, sender, node or text) and the selected mailbox's message stream on the right. Every held card carries an amber 2 px rail, delivery badge (next turn, no timer, scheduled time or overdue), on-demand full-message expansion (`GET /api/mail/message`), **Wake**, and two-press **Cancel**. Selecting multiple checkboxes opens a floating bulk bar (**Wake**, **Cancel held**; second-press confirmation above 8 mailboxes).

Routes: `GET /api/mail` (`?fresh=1`), `GET /api/mail/events` (SSE event `mail`, refreshed every 10 s while watched plus a background sweep for the tab badge), `GET /api/mail/message?session=&id=`, and `POST /api/mail/act` (same-origin + `x-ag-dash`, never logging message or note text). `--no-mail` (`mail.enabled: false`) hides the tab and returns `404` on `/api/mail*`.

## Fleet loops (`ag loops`)

`ag loops` lists the automation running inside each node's pi-daemon sessions: every live `/loop`, `/after`, `/cron` and `/goal` (agent-utils' `loop.mjs` keeps them in each session's `agent-utils.loops` Durable document). It reads each daemon over `/chord` (the same address and token as its `/ahp`): `sessions.list`, then `session.document` for unarchived or working sessions, so even monthly schedules and long-paused goals remain visible. `window_ms: 0` in JSON means there is no activity cutoff. Read-only, concurrent per node; unreachable nodes are listed quietly as offline.

```text
⟳ ms-mac  4 live · 41 sessions read
  cltv-switcher  /Users/harryaskham/collective
    #1   every 3h · next 1h9m  Check prebuild/autobuild health and disk capacity …
⟳ ms-dev-8  3 live · 22 sessions read
  culture-android  /home/harryaskham/.herdr/worktrees/paratenic/culture-improvements
    #9   every 30m · next 7s  Continue and get this working …
    #4   goal · 3/50 nudges  all Culture Android tests pass
```

`--json` and the `ag_loops_list` MCP tool return each node's sessions with their loops (`kind`, `prompt`, `interval_secs`, `cron`/`time_zone`, `next_at_ms`, a goal's `nudges`/`max_nudges`, and `paused` with the reason when a goal waits to be resumed).

`ag loops stop HOST/SESSION N` stops one, and `ag loops resume HOST/SESSION N` nudges a paused goal again (`HOST/SESSION` and `N` as the list gives them). Each is the session's own command (`/loop stop N`, `/after cancel N`, `/cron stop N`, `/goal stop N`, `/goal resume N`), chosen by the loop's kind after reading it, and sent only where the session lists the command. A loop that is not there, a goal that is not paused or a node without the command is refused and nothing is sent. The dash's Loops view has the same as a **Stop** button on each row (pressed twice) and **Resume** on a paused goal. MCP: `ag_loops_send` (`{agent, number, action}`, `confirmed=true`).

### Large catalogues

The dash always lists the catalogue, but limits worker reads on nodes above 128 sessions. Each refresh checks up to 32 sessions’ settings, 16 Switchboard agents, 96 mailboxes or 96 loop documents for the corresponding view. Changed rows, pending mail, live calls, known schedules and active work get priority. Remaining capacity rotates through the 256 most recently active sessions per node. A bounded batch alone would eventually open every session and start all its MCP servers. Older rows stay listed without automatic inspection unless signalled (for example by pending mail). Picking a single session row prioritizes it on the next normal refresh. No extra polling runs to fill the caches.

Reading a session opens its store, and pi-daemon closes a store only after five minutes without use. So a quiet session is left alone for six hours while its catalogue row stays as it was: `mailPending`, and `changedAt`, which moves with every run, command, setting and answer. Held mail is read again when its count changes or one of its messages expires or is due to wake its agent, and a session with a live loop, schedule or goal at each round. A working session is read at each refresh of the Sessions and Switchboard tabs, and at most once a minute for Loops and Mail, which are read for as long as any page is open.

A pi-daemon whose rows have no `changedAt` does not say that a command or a setting changed an idle session. There the Sessions and Switchboard tabs read a quiet session again after five minutes (on a node of up to 16 sessions, at each refresh), and Loops and Mail after six hours, or after five minutes when you press Refresh.

`settings_pending` on a session or Switchboard agent means the settings are not yet known; `unchecked` on a Mail or Loops node counts documents not yet checked, separately from failed reads. While those counts are nonzero the totals are partial. The one-shot `ag loops`, `ag mail` and `ag switchboard` still do complete reads. Restrict these to the node you need.

## Sessions (`ag sessions`)

What each pi-daemon session runs on, across the fleet, and the changes an operator makes to one session or to many at once. `ag sessions` prints them; the dash's **Sessions** tab is the same list, live, with a panel that changes whatever is selected.

```text
vega  4 sessions
  ● gallery    github-copilot/claude-fable-5.2  xhigh   412k of 500k              on · ink and wash  gallery · visiting-7c1e52d09ab4
    notes      github-copilot/gpt-6-luna        medium  32k of 240k               off
    planner    github-copilot/claude-opus-5.5   high    96k of 400k · own limit   auto               planning · visiting-03fa91b6c2de
  ● vega-ctrl  github-copilot/claude-opus-5.5   high    188k of 500k              auto               fleet · managed
4 sessions · 2 working
```

What is read, over each node's pi-daemon `/chord` (as `ag loops`; reading sends no command):

- **Model and thinking level**: the catalogue (`sessions.list`), and once per profile the models it can run with their thinking levels and windows (`session.models`).
- **Context**: `session.usage`: the tokens it holds now, the model's window and where it compacts; the session's own `/context` limit from the `context-limit` module state. The dash and default list measure at most four counts per read on nodes over 32 sessions, otherwise up to 16. An ellipsis (`context_pending: true`) marks outstanding counts. Use `ag --host vega sessions --full` (MCP: `full: true`) for an expensive, exhaustive snapshot. Actions such as archive resolve against the plain catalogue without measuring or opening other workers.
- **Visual thoughts**: the `visual-thoughts` module state: on, off or auto, and the session's own style. Other per-session overrides are listed by name (`own`), not changed here.
- **Cacophony**: the `cacophony` module state: the visiting agent the session registered as (its id and project), the managed agent it is, or that the operator deregistered it. An older pi-daemon says nothing of a managed agent; its checkout directory does.

The default **All** view lists every unarchived session. **Recent** narrows this to working sessions and those active within `sessions.window_minutes` (a day by default; `recent` in JSON). Filtering removes hidden sessions from the selection. CLI `--all` and MCP `all=true` include long-idle sessions. Changes run in order on each node, up to 10,000 targets per request. A node that cannot be read is reported and the others are still listed.

### Agents that stopped short

`ag sessions stopped` lists the agents that stopped when they shouldn't have, each with the reason and its last words, and the dash's Sessions tab opens on the same list:

```text
✗ lyra/renderer  It couldn't renew its sign-in  41m
    “The tests pass. I'll open the pull request.”
■ juno/scheduler  It was stopped part-way  9m
    “Halfway through the rename: 14 of 31 files are done.”
? vega/tidy  It asked you, but only in words  4h
    “Shall I go ahead with 1, 3 and 5?”
3 stopped short · 2 only need a push
```

```sh
ag sessions continue -a renderer    # or --all: every one that only needs a push
ag sessions leave -a tidy           # fine as it is: not listed until it next works
```

| `kind` | Known from |
| --- | --- |
| `failed` | pi-daemon's `failed` mark, at any age. The reason is the run's error in plain words (`error` keeps the provider's). |
| `cut` | Its last run was stopped, in the last three days. Workers of a Cacophony flow are left out: their runner stops them. |
| `asked` | Its last reply ends on a question to the operator, in the last three days. One asked with a question card is in **Choices** instead, and one in reply to another agent is for that agent. |

`next` says what it needs: `continue`, `model` (its own isn't available: choose another) or `reply`. An agent that finished, that ended its turn with `end_quietly`, or that will go on when something happens, is not listed.

ag never sends "continue" by itself. A press sends it with `whenBusy: reject`, so an agent that is already working gets nothing more. **Leave** is pi-daemon's read mark (`session.mark`), which the agent's next run clears.

Where the catalogue row says how the run ended (`ended`), nothing else is read. Otherwise ag reads the agent's last turn (`conversation.history`) once each time it stops: failed runs first, up to six a node on each of the dash's reads, and only while a browser shows the tab. `endings_pending` counts those still to read.

### Picking sessions by rule

`ag sessions --rule '…'`, the dash's filter box and MCP's `rule` take the same rules:

```sh
ag sessions --rule 'model:neon idle:>14d name:*(imported)'
ag sessions set --rule 'model:neon idle:>14d' --model github-copilot/claude-opus-5.6              # shows who
ag sessions set --rule 'model:neon idle:>14d' --model github-copilot/claude-opus-5.6 --expect 12  # does it
```

| Term | Picks |
| --- | --- |
| `model:neon`, `model:gpt-6*` | The model, with or without its provider; any part of it unless there is a `*` |
| `name:planner`, `name:*(imported)` | The title, likewise |
| `node:ms-dev-*`, `project:agent-utils` | The node; the project (`owner/repo`, the repository or the directory). Named whole |
| `idle:>14d`, `idle:<1h` | Time since it last worked (`m`, `h`, `d`, `w`); never one that is working |
| `context:>200k` | What it holds now |
| `state:working` | `working`, `idle`, `stopped`, `failed` or `asked` |
| `thinking:high`, `profile:personal` | The thinking level; the pi-daemon profile |
| `thoughts:on,off` | Its own choice of visual thoughts; `auto`: it follows the default |
| `planner`, `"two words"` | Text in its title, node, id, directory, project or model |

Every term has to hold. `-` before one excludes, and a comma gives alternatives (`model:neon,astra`). A mistyped term is refused.

A change by rule is shown first and made only once `expect` says how many sessions there are, so what appeared or changed since is never caught by surprise. `rename` takes no rule.

The catalogue knows no session's model or context: its worker does, and asking starts it. ag asks only those the rest of the rule leaves open, up to 48 a node at a time, so `model:neon idle:>14d` asks nobody who worked this week. `untold` counts those that could not be asked. In the dash, **Ask N** does it.

### Undo

A changed model or thinking level, a new name and an archived session can be put back: **Undo** in the dash, `ag sessions undo` for the last, or `ag sessions undo ID` with the id its receipt gave. The last 20 changes are kept for a week in `~/.local/state/ag/sessions-undo.json`, shared by the dash and the command line. A session that has changed again since is left as it is.

### Settings and actions

**Settings** (`ag sessions set`) change one or more of these for each named session, each part with its own receipt:

```sh
ag sessions set -a vega/planner --model github-copilot/claude-opus-5.5 --thinking high
ag sessions set -a planner -a builder --context 400k --compact
ag sessions set --host lyra --all --thoughts off
ag sessions set -a notes --thoughts-style "blueprint lines" --cacophony register
```

| Option | Does | Sent as |
| --- | --- | --- |
| `--model P/M`, `--thinking LEVEL` | The model and thinking level of the session's next turn. The model must be one its profile lists, the level one the model has. | `conversation.configure` |
| `--context 500k` / `off` | The session's own context limit, under its model's window; `off` removes it. | `/context N` |
| `--compact` | Compacts the conversation now. | `conversation.compact` |
| `--thoughts on\|off\|auto`, `--thoughts-style TEXT` | Visual thoughts, and the session's style (`""` or `none` for none). | `/thoughts …` |
| `--cacophony register\|deregister` | Registers the session as a Cacophony visiting agent, in the project its checkout's git remotes match; or removes that registration, after which the session [stays unregistered](../docs/cacophony-runtime.md#deregistering). Managed agents are left alone. | `/caco-agent-register`, `/caco-agent-deregister` |

**Actions** address the same sessions:

```sh
ag sessions send -a planner -a builder wrap up and commit   # --queue: after its turn, not at its next step
ag sessions send --all "/loop 30m check your inbox"         # a session's own command runs there
ag sessions stop -a planner                                 # end the turn in progress
ag sessions kill-jobs -a planner                            # /jobs kill all
ag sessions rename vega/planner release planner
ag sessions archive -a notes
```

A session is `HOST/SESSION`, `HOST/TITLE`, or a title only one listed session has; `--all` is every listed session of the selected nodes (`--host` narrows; not for `archive` or `rename`). Only sessions listed at the last read are addressed.

What is never sent:

- A module command (`/context`, `/thoughts`, `/caco-agent-…`) to a session that does not list it: pi-daemon would hand the text to the agent as a prompt. The receipt says the session has no such command.
- A message that starts with `!`, with one of pi-daemon's built-in commands (`/compact`, `/model`, `/new` …) or with a `/name` the session does not have. A message that starts with a module command, a skill or a prompt template of the session runs it there, as typing it in the session's chat does, and the receipt carries what it answered.
- A model the profile lacks, a thinking level the model lacks, a limit of less than 20k. Each is that part's failed receipt; the other parts still apply.

A Cacophony agent's model changes in its runtime only: Cacophony keeps its own record (`caco agent set-model`), and the receipt says so. `--json` and the MCP tools `ag_sessions`, `ag_sessions_set` and `ag_sessions_act` (both `confirmed=true`) return the same list and receipts; a failed receipt is exit 3.

### In the dash

The [agents that stopped short](#agents-that-stopped-short) come first: a red line for a failed run, amber for one stopped part-way, then those that asked. **Continue** sends "continue" at once (**Continue N** to all that only need it; over eight takes a second press), **Reply** and **Choose model** open the panel on that field, and **Leave** takes the agent off the list.

Then one row a session: title (a dot while it works), model, thinking level, what the context holds against where it compacts (the limit is bright when it is the session's own; the bar turns amber from 85%), visual thoughts and the Cacophony agent. On a phone a session is two lines and the panel opens over the list.

- **Select** with a click (that row alone), its box or cmd/ctrl-click (add or remove), shift-click (a range), a node's box (all of its sessions) or the header's (all shown). The filter matches titles, nodes, models and agents; nothing hidden is selected by **all**.
- **Change** the selection in the panel: a model from those every selected session's node lists, a thinking level the model has (the current one is underlined), a context limit or **No limit**, **Compact now**, visual thoughts and style, **Register** or **Deregister**. The rows show what each will become. Nothing is sent until **Apply**; for more than eight sessions Apply is pressed twice.
- **Message** the selection from the same panel: **Steer** (a working agent reads it at its next step) or **Queue** (after its turn), then **Send**.
- **Stop**, **Kill jobs** and **Archive** are pressed twice. The pencil beside a single session's title renames it.
- What was refused is listed under the buttons, by session, and the change is kept so it can be corrected and applied again.

The dash reads the fleet for this view only while a browser shows it (every 10 s over kept `/chord` connections) and pushes the list over SSE when what it says changes. `GET /api/sessions` returns it (`?fresh=1` reads now) and `GET /api/sessions/events` streams it (`sessions` events; `?for=keys`, there and on `/api/switchboard/events`, is the short form `ag keys` follows, sent only when a key would change). `POST /api/sessions/set` (`{sessions, model?, thinking?, context?, compact?, thoughts?, thoughts_style?, cacophony?}`), `POST /api/sessions/act` (`{sessions, action: message|stop|jobs|archive|rename, text?, when_busy?, title?}`) and `POST /api/loops/send` (`{agent, number, action: stop|resume}`) change things; each answers with receipts (and the list read after it), needs the dash's custom header and a same-origin `Origin`, and is logged to the service journal without what a message said. `--no-sessions` (`sessions.enabled`) serves none of it.

```yaml
sessions:
  enabled: true
  window_minutes: 1440       # Recent filter only
```

## Speech switchboard (`ag switchboard`)

Which agents speak through which Pulse sinks, which microphones reach which agents, and the commands that change it, across every node's pi-daemon sessions. `ag switchboard` prints the board; the dash's **Switchboard** tab is the same board, live, with drag-to-route.

```text
sinks  4 of 24
  vsink_agent_tts      running  52 routed · 2 live  tts choices
  vsink_agent_narrate  running  51 routed · 4 live  narrate
  vsink_focus          running  2 routed · 0 live  focus
  vsink_agent_call     suspended  0 routed · 0 live  call:bt call:phone
microphones  2 of 4
  source.bluetooth  suspended  0 routed · 0 live  call:bt
  source.phone      running  1 routed · 1 live  default call:phone
agents  53 routed · 1 on a call
   #1 ● ms-dev-8  harbour        tts→vsink_agent_tts  narrate→vsink_agent_narrate  call listening←source.phone
   #2 ● ms-dev-6  suplex-android tts→vsink_agent_tts?  narrate→vsink_agent_narrate?
   #3   ms-mac    yoneda         tts→vsink_focus  narrate off
? assumed from the fleet's defaults: ag switchboard probe asks the sessions
```

What is read, and from where:

- **Agents**: each node's pi-daemon over `/chord` (as `ag loops`): the catalogue, each live session's saved `/tts` and `/narrate` settings (agent-utils' `tts` module state) and its `agent-utils.voice` document (a live `/call`, `/stt` or `/ptt`: its microphone, phase and own speech output). Every unarchived session is listed, regardless of its last activity.
- **Sinks and microphones**: `pactl` here, against each Pulse server the settings or a session name (`agentUtils.tts.server`): its sinks, sources and client streams. Agent streams are named `/tts:NAME`, `/narrate:NAME`, `/call:NAME`, so a stream says who is speaking or listening right now (`live`). Sinks the settings give a role (`tts`, `narrate`, `choices`, `focus`, a voice alias's `call:ALIAS`) or that an agent uses come first; the server's others are listed after them. A server that cannot be read is reported and the routes are still listed.
- **Defaults**: this machine's Pi settings (`agentUtils.tts.device`, `agentUtils.narrate.sink`, `agentUtils.choice.sink`, `agentUtils.voice.aliases`), with the `switchboard` section where they name nothing.

Each route says how it is known (`basis`): `reported` (the session's own `/tts status`), `set` (its saved settings), `call` (its live call's output carries its speech) or **`assumed`**. A session that never ran `/tts` or `/narrate` has nothing saved and follows its own node's settings, which this machine cannot read: it is assumed to do what the fleet's defaults say (on, to the default sinks; sessions of the `cacophony` profile off) and marked `?` (dashed in the dash) until it is asked. `ag switchboard probe` (the dash's **Probe**) sends those sessions `/tts status` and `/narrate status`; each shows as a notice in that session's clients.

The **roster** gives every agent a slot (`#1`, `#2`, …): the live agents when it was pinned (on a call, then working, then most recently active), then whoever joined since, in arrival order. All present agents keep their slots alongside up to 512 departed entries (one whose node does not answer has not departed), until `ag switchboard repin` (the dash's **Repin**) pins it again to the agents live then. It is kept in `~/.local/state/ag/switchboard-roster.json` (`$AG_STATE_DIR`), shared by the CLI and the dash, so a slot number means the same agent everywhere (a key grid can address them).

Changes are the sessions' own commands, submitted over `/chord` as any client does (`conversation.submit`; a module command runs without a model turn): only `/tts`, `/narrate`, `/call`, `/stt` and `/ptt`, with one line of arguments.

```sh
ag switchboard send -a 3 tts off                       # a slot
ag switchboard send -a harbour -a ms-mac/yoneda narrate sink=vsink_focus
ag switchboard send -a harbour --exclusive --source source.bluetooth call bt
ag switchboard send -a harbour call hangup
```

**How an agent sounds** is set the same way, without changing whether it speaks:

```sh
ag switchboard set -a harbour --voice en-GB-SoniaNeural --speed 1.2 --style auto
ag switchboard set -a 3 -a 4 --prefix 'Build agent: ' --choices off
ag switchboard set -a harbour --rewrite summary
ag switchboard set -a harbour --priority p1
ag switchboard set -a harbour --narrate-phases both --narrate-speed 2 --reasoning-summaries off
```

| Option | Sets | Sent as |
| --- | --- | --- |
| `--voice NAME` | The voice (`none`: the provider's own). | `/tts voice=NAME` |
| `--speed N`, `--style NAME` | Speed (0.25 to 4) and speaking style: a style's name, `auto` (a classifier picks each line's) or `none`. | `/tts speed=N style=NAME` |
| `--prefix TEXT`, `--suffix TEXT` | What is said before and after each message (`""` for none). | `/tts prefix='TEXT'` |
| `--priority p0…p3` | Speak through this tier: P0 urgent/direct requests, P1 also final answers and decisions, P2 also intermediate findings, P3 all including routine checks. `default` follows settings; independent of sink. | `/tts priority=p1` |
| `--rewrite NAME` | The rewrite profile each `/tts` and `/narrate` line goes through before it is spoken: `off`, `tts-friendly` or one Pi's `agentUtils.tts.rewrite.profiles` names (`default`: settings'). | `/tts rewrite=NAME` |
| `--choices on\|off` | Whether the agent's questions are spoken. | `/tts choices=on` |
| `--narrate-phases before\|after\|both` | When narration speaks of a tool batch. | `/narrate phases=both` |
| `--narrate-speed`, `--narrate-style`, `--narrate-prefix`, `--narrate-suffix` | The same for narration (unset, narration speaks as `/tts` does). | `/narrate speed=N …` |
| `--reasoning-summaries on\|off` | Whether the model's reasoning summaries are preferred as narration's lines. | `/narrate reasoning_summaries=off` |

A `/tts` setting switches `/tts` on, so a silent agent gets `/tts off` straight after it; `/narrate` is told `enabled=` as it was. Where the board only assumes whether an agent speaks, the agent is asked first (`/tts status`) and left alone if it does not say. The commands go only to a session that lists them. A voice or style is a name (letters, digits, `-_.:()`) and a prefix or suffix has no `$`: a session reads `$NAME` from its own environment, and would say it aloud. The board lists what is a session's own (`Sonia · 1.2× · prefix · narrate both`). In JSON each agent's `speech.tts` and `speech.narrate` are its saved settings, which carry its node's defaults with them, and `speech_defaults` is what this machine's Pi settings say those defaults are: a row leaves out what equals them. A session that never chose follows its node's settings, and its voice comes from the pool (`voices`), by its id.

### Defaults, and who follows them

Pi's `settings.json` says how an agent speaks that keeps nothing of its own, and a changed default reaches each of those at its next event. An agent that keeps its own value isn't reached, and one that keeps a **copy** of today's default isn't either: until December 2026 changing any one speech setting on an agent saved that day's others with it.

```sh
ag switchboard defaults                                # each default: how many follow it, keep a copy, differ
ag switchboard set --default --priority p1             # change one, for every agent that follows it
ag switchboard set --default --sink vsink_agent_tts_p2 # where speech plays (--narrate-sink: narration)
ag switchboard follow "tts priority"                   # how many keep their own; sends nothing
ag switchboard follow "tts priority" --expect 7        # those seven follow it again
```

`set --default` takes the options above. It edits one value of the settings file and leaves the rest as written. Where that file is in a git checkout with an upstream, as the fleet's is, the change is also committed and pushed: every other node reads its own checkout and has the change once it pulls. It refuses while the checkout has another change to that file, or commits not yet pushed, so it never carries someone else's work along. `switchboard.share_defaults: false` keeps changes on this machine.

A voice is the exception: unless Pi's settings give one voice for everyone, each agent speaks in its own, one of agent-utils' 41 or of the list in `agentUtils.tts.voices`, and the row says `one of 41` (in JSON, `own`). `set --default --voice NAME` has every agent that follows speak in that one, and `--voice own` gives each its own again. A list someone wrote in the settings is changed there. An agent's `voice` in JSON is the one it speaks in either way.

`follow` sends each agent `/tts default NAME` or `/narrate default NAME`, which let go of what it saved. `-a` narrows it to named agents. A session running agent-utils from before those commands refuses, and says so in its receipt. In JSON the board's `defaults` has a row per default (`{setting, label, value, follow, copies, differ}`), and an agent's `own_sinks` the sinks it saved. Visual thoughts have no row, since a session saves only its own choice there: the Sessions rule `thoughts:on,off` lists who chose.

An agent is a slot, `HOST/SESSION`, `HOST/TITLE`, or a title only one live agent has. `--exclusive` first ends the other listed agents' voice input on `--source` (any microphone without it), so one agent listens at a time. Each receipt carries what the session answered; a refusal (`/tts: unexpected argument …`) or a node whose agent-utils lacks the command is a failed receipt and exit 3. `--json` and the MCP tools `ag_switchboard`, `ag_switchboard_send` and `ag_switchboard_set` (both `confirmed=true`) return the same board and receipts.

### In the dash

Microphones on the left, agents in roster order in the middle, sinks on the right, a wire per route: green for `/tts`, amber for `/narrate`, violet for voice input; dashed when assumed, bright while a stream is open. Hovering an agent or a port brings its wires forward.

- **Select** agents with a click, cmd/ctrl-click, shift-click, or by dragging down the list; clicking a sink or a microphone selects whoever is routed to it. Filtering the list narrows the selection with it: nothing hidden is ever addressed.
- **Route** by dragging: carry on out of the list to the right and drop on a sink (`/tts sink=NAME` and `/narrate sink=NAME` for the selection), or to the left onto a microphone. An agent's **T**, **N** and **M** jacks drag one channel (for the selection when that agent is in it). A sink or microphone can be dragged onto an agent as well.
- **Cancel** by dropping on **Off** (`/tts off`, `/narrate off`) or **Hang up**; a cable dropped anywhere else does nothing. Clicking a jack switches that channel on or off; the **M** jack starts voice input from the toolbar's microphone and kind (`call`, `stt`, `ptt`) or hangs up. A row on a call has **mute** (and **talk** in push-to-talk).
- **One at a time** (on by default): plugging a microphone into an agent hangs up whoever else was on it.
- The selection's bar has the same as menus (**TTS…**, **Narrate…**, **Voice…**, including `/tts focus` and `solo`), for touch and keyboards.
- **Speech** (the selection's bar) opens voice, speed, style, prefix and suffix, spoken questions, and narration's phases, speed, style and summaries for the selection, with what the agents have now beside each (the fleet's default where an agent set nothing; `mixed` where they differ). Only what is filled in changes; the cross beside a prefix drops it. Nothing is sent until **Apply** (pressed twice for more than eight agents), and what was refused stays in the panel. A row says what is the agent's own (`Sonia · 1.2× · narrate both`).
- **Defaults** (the toolbar) lists each default with who follows it, who keeps a copy and who differs. Click a value to change the default, a count to see who and what they keep, and **Bring back** to have them follow again (pressed twice for more than eight). Undo works for both: it sets the default back, or gives back the values that differed.
- **Undo** puts the agents of the last gesture back as they were (their sinks, then off for the silent ones). A gesture that addresses more than eight agents is held until **Send**; Esc lets it go.

The dash reads the fleet for the board only while a browser shows the tab (every 3 s over kept `/chord` connections, one `pactl` listing per read), and pushes it to browsers over SSE when what it says changes. `GET /api/switchboard` returns the board (`?fresh=1` reads now), `GET /api/switchboard/events` streams it, and `POST /api/switchboard/send` (`{agents, command, args, exclusive?, source?}`), `/set` (`{agents, tts?: {voice, speed, style, prefix, suffix, choices}, narrate?: {phases, speed, style, prefix, suffix, reasoning_summaries}}`), `/follow` (`{settings, agents?, expect}`), `/default` (`{tts?, narrate?, sinks?: {tts, narrate}}`), `/probe` (`{agents}`) and `/repin` change it; they need the dash's custom header and a same-origin `Origin`, as answers do. Every command is logged to the service journal as `ag dash: switchboard <agent> <command>: ok`.

```yaml
switchboard:
  enabled: true
  pactl: pactl               # "" never reads Pulse: routes without live streams
  # server: sgu24:4713       # when Pi's settings (agentUtils.tts.server) name none
  # tts_sink: vsink_agent_tts
  # narrate_sink: vsink_agent_narrate
  # assume: { tts: true, narrate: true }     # a session that never set them
  profiles:
    cacophony: { tts: false, narrate: false }  # the same per pi-daemon profile
  share_defaults: true       # commit and push a changed default, where Pi's settings are in a git checkout
```

## Agents on the keyboard (`ag keys`)

Each agent has a key of its own on a keyboard with a light under every key, a Keychron C100 opened by
[Keygrid](https://github.com/harryaskham/tools/tree/main/keygrid). The keys follow the Switchboard's slots, from the
top left: `#1` to `#60` are the upper six rows, and the rows below them stay free to type on.

```sh
ag keys --dash http://helsinki.miku-owl.ts.net:7795   # until Ctrl-C; the board's own lighting comes back
ag keys --list                                        # who sits where and what each key shows, without the board
```

| Colour | The agent |
|---|---|
| Blue | works |
| Amber | waits for you: a question, or one it asked in words |
| Red | stopped short: its run failed or was cut off |
| Magenta | hears the microphone |
| Green | is being read out |
| Dark | has nothing to say. On a board that can't darken one key alone, these are white |

| Key | Does |
|---|---|
| Press | Says its name and its last words, in its own voice: the question it waits on, or why it stopped. Press again later to hush it. |
| Press twice | Tells it to go on. One that works, that waits for an answer or whose model is gone says so instead. |
| Hold | Talks to it (`/ptt`): the key turns magenta once the microphone is open, and letting go sends what you said. Any other agent's voice input on that microphone ends first. One on a hands-free call hears you anyway, so holding its key does nothing. |

It reads and changes the fleet through the dash alone, so the slots are the ones seen there. One program holds the
board at a time: while another has it, `ag keys` waits. In the config:

```yaml
keys:
  dash: http://helsinki.miku-owl.ts.net:7795
  mic: bt                                  # a voice alias; empty: each session's own microphone
  board: [keygrid, --device, c100, io]     # or over SSH: [ssh, board-host, keygrid, --device, c100, io]
  speak: [tts, --name, ag keys]            # given --voice VOICE -- TEXT; empty: nothing is said
```

Keygrid refuses the board while its upper keys still type: `keygrid --device c100 keymap apply
--profile deck60-type40 --backup FILE` makes them silent, and keeps the keys as they were in FILE.
As a systemd unit it needs `KillMode=mixed`, so that `ag` is told to stop and gives the board back itself.

## Live dashboard (`ag dash`)

`ag dash` serves one page with **Choices**, **Health**, **Mail**, **Sessions**, **Loops**, **TTS**, **Switchboard**, **Images**, **Audio** and **Canvases** tabs and opens it in the browser (`--no-open` prints the URL; `--json` prints `{url, address}`). It is a live server, not a generated file:

- choices are re-read from each node's pi-daemon, bridge and Paratenic whenever the page is open and the cached view is older than 20 s, after every answer (that node only), and every `dash.refresh_seconds` (default 300);
- health runs every `dash.refresh_seconds` and after each image pull;
- while no page is open, the rounds in this list that are due wait for the next :00, :15, :30 or :45 UTC, or for a page to open;
- **phones and tablets** (`username: nix-on-droid`) sleep while a page stays open elsewhere: they are read as somebody opens the page, on **Refresh**, after an answer and at those four times, and shown as last read in between. The Sessions, Switchboard and Mail tabs follow the same rule, and read a phone again when you tell an agent on it something. A program that asks for one of them over and over (`GET /api/sessions`, `/api/switchboard`, `/api/mail`) gets it as last read, and each request has the computers read once more for the next; it wakes no phone. A read that has begun goes on when whoever asked gives up;
- [fleet mail](#fleet-mail-ag-mail) is read on the status tick (for the Mail tab's held badge) and every 10 s while a browser watches `#mail`, pushed over SSE as it changes; `--no-mail` (`mail.enabled`) turns the view off;
- loops (as `ag loops`) are read on the same tick but at most every two minutes, a rough overview; the Loops tab's **Refresh** (or `r` there) reads them now, and its countdowns tick between reads;
- the [sessions' settings](#sessions-ag-sessions) are read only while a browser shows their tab, every 10 s, and pushed over SSE as they change; `--no-sessions` (`sessions.enabled`) turns the view off;
- the [switchboard](#speech-switchboard-ag-switchboard) is read only while a browser shows its tab, and pushed over SSE as it changes; `--no-switchboard` (`switchboard.enabled`) turns it off;
- TTS starts **one shared collector per dashboard process**, reusing `ag tts`'s local file readers and remote SSH cursor/reconnect path. It starts with 20 recent lines per selected host and follows continuously, even with no browser open. Each browser reads the shared stream over authenticated SSE—not another set of SSH tails. This is the **speech-request text feed**, not an audio player or proof that a request played;
- the merged media sync (`ag sync`: images and shared audio) runs in the background every `dash.image_refresh_seconds` (default 300) while the dash is running; `--no-images` / `--no-audio` (`dash.audio`) serve that pathway's existing cache only. The Images and Audio tabs embed the same viewers as `ag image` / `ag audio`; `/audio/*` streams with HTTP ranges so clips can seek, and a sync never reloads the player while a clip is playing. See [fleet audio](../docs/ag-audio.md);
- canvases (as `ag canvas pull`) **follow the gateway's change stream** (`/v1/fleet/stream`): a burst of edits anywhere in the fleet (until 3 s pass quietly, at most 15 s) becomes one pull that exports only what changed, so boards update within seconds. `dash.canvas_refresh_seconds` (default 300) remains a backstop; the stream reconnects with backoff, and its state shows in the status line (`live`) and `/api/state` (`canvases.live`). The open viewer is updated in place (filters, scroll and an open board keep their place). `--no-canvases` (`dash.canvases`) serves the existing cache; **Pull now** lists immediately.

The dash opens on **Sessions**, whose first rows are the [agents that stopped short](#agents-that-stopped-short) (on Choices with `sessions.enabled` off). Each view has a bookmarkable link: `#choices`, `#health`, `#mail`, `#sessions`, `#loops`, `#tts`, `#switchboard`, `#images`, `#audio`, `#canvases`, and `#choices/<host>/<request id>` for one question (selected once it is listed; clicking or `j`/`k` updates it). Tab switches add browser history, so Back returns to the previous view.

The page answers questions through the same path as the TUI and CLI. Keys: `j`/`k` move, `1`–`9` answer, `i` reply, `d` decline (twice), `r` refresh. Every answer's outcome (including endpoint or connection failures) is kept in `/api/state`'s `receipts` and logged to the service journal as `ag dash: answer <host> <session> <request>: <state>` — never the answer itself.

**The page.** One bar holds the views and how fresh the fleet's state is. Below about 900 px (a phone, a narrow window) the views move to a bar of icons at the bottom edge, each view keeps one row of tools, and below 700 px a question opens on its own screen. The theme follows the system until one is chosen with the sun/moon button; the choice is kept in the browser and shared by the viewers the dash frames and by the `ag image`, `ag audio` and `ag canvas` pages. Type (Atkinson Hyperlegible Next and Mono, OFL: `fonts/LICENSE.txt`) and icons are embedded in every page, so nothing is fetched from elsewhere and the generated pages still open from a file.

**Images** is a wall: rows that fill the width with every image at its own shape, grouped by day, and drawn only near what is on screen (at 6,159 images, fewer than 300 tiles exist at once). S/M/L sets the row height. The dash makes a preview of a large image the first time it is shown (`/gallery/thumb/<path>`: fit to 1440×480, JPEG, or PNG when it has transparency), keeps it under `thumbs/` in the image cache and makes at most three at once; an image that already fits, or is lighter than its preview would be, is shown as it is. Click an image for the full-window preview: wheel, pinch or `+`/`−` zoom, drag pans, `0` fits, `1` is 1:1, arrows or a swipe browse, `i` shows where it came from (node, agent, time, pixel size, id, SHA-256), Escape closes. On a phone the preview takes the whole screen.

**Audio** lists clips by day over a docked player (seek, volume, auto-advance, download); **Canvases** is a wall of boards, opened the same way as an image. In all three a newer sync arrives without a reload: at the top of the list the new items appear; further down they wait behind an **n new** pill and nothing moves. The pause button beside "synced …" holds newer syncs back until it is pressed again, and the arrow beside it pulls now. The sync status of each node is behind the node button (a dot marks a node whose last sync failed). Search and the node/agent filters survive all of it.

**For other clients.** Everything the page shows is plain HTTP on the same origin and under the same access rule:

| Route | Gives |
| --- | --- |
| `GET /api/state` | The whole state as JSON, with `version` (ag's). It carries an `ETag`; `If-None-Match` answers `304` while nothing changed. `?part=choices,images` (any top-level keys) returns only those, plus `version`. |
| `GET /api/events` | Server-sent events: `summary` (counts and times: `{version, actionable, choices_ms, doctor, loops, images, audio, canvases, switchboard, sessions, mail}`) and `choices` (`{choices:[{node, host, source, agent, choice}]}`, the open questions), each at connect and whenever it changes. At most 32 watchers (`503` with `Retry-After` beyond). |
| `GET /gallery/index.json`, `/audio/index.json`, `/canvases/index.json` | The viewer's manifest (the JSON embedded in `index.html`). An image has `width` and `height` when its header could be read (not SVG). |
| `GET /gallery/thumb/<src>` | The preview of the image at `/gallery/<src>`, or a `307` to the original when none is needed or it cannot be decoded. `Cache-Control: immutable`. |

HTML, JSON, scripts and SVG are gzipped for clients that accept it. Changes (`POST`) still need the dash's custom header and a same-origin `Origin`.

```yaml
dash:
  bind: 127.0.0.1:7795        # --bind overrides; wildcard binds are allowed
  access: auto                # --access auto|open|token (see Access below)
  # public_origin: http://helsinki.miku-owl.ts.net:7795  # --public-origin
  # token_file: ~/.local/state/ag/dash/token            # --token-file (token access only)
  refresh_seconds: 300        # --refresh
  image_refresh_seconds: 300  # --image-refresh; images and audio share this cadence
  audio: true                 # --no-audio disables audio pulls
  tts: true                  # --no-tts disables collection
  tts_lines: 20              # --tts-lines; 0–1000 per host on startup
  canvases: true             # --no-canvases serves the cached canvases only
  canvas_refresh_seconds: 300  # --canvas-refresh; one listing per node, changed exports only
```

Access: `dash.access` / `--access` chooses the token policy. **`auto`** (the default) needs **no token** when the listener is a loopback or Tailscale address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`): only this machine or the tailnet can reach it, and the network is the boundary. On a wildcard or LAN bind `auto` requires a token. `open` never asks for one (a wildcard bind then prints a warning); `token` always does. Whatever the mode, a bound address pins the `Host` header to its address, this machine's names (`helsinki`, `helsinki.<tailnet>.ts.net`) and the public origin, so DNS rebinding cannot reach it, and answers and refreshes still need the custom header and a same-origin `Origin`. An old `?token=` link to an open dashboard just redirects to `/`.

With a token, the printed URL carries a random per-run token that is exchanged once for an `HttpOnly; SameSite=Strict` cookie. `--token-file` / `dash.token_file` instead reads a persistent token, privately creating one if absent; existing managed symlinks are supported, while dangling links and group/world-readable files fail closed. In this mode stdout contains only the bare public URL and token-file path, **never the token**. Append `?token=<file contents>` for the first visit; the browser is redirected to the clean URL. `--public-origin` / `dash.public_origin` accepts a public HTTP(S) origin independently of the bind IP, advertises that URL and permits its hostname in the Host check. HTTPS public origins also mark the cookie Secure. In token mode every route requires it. Answers and refreshes also require a custom request header and a same-origin `Origin`, so other sites cannot submit forms. The gallery route serves only the generated index and verified archive files inside the cache (no traversal or symlink escape); images are served `nosniff` with a sandboxing CSP. Ctrl-C or service SIGTERM shuts down the HTTP listener. The Home Manager service supervises the entire process group, including image-pull/SSH children.

### In Suplex: each tab a pane

[`suplex/ag.mjs`](suplex/ag.mjs) is a Suplex server plugin: on the node the dash runs on, the dash's tabs are things in every Suplex client's lists (`ag@NODE`: Choices, Health, Mail, Sessions, Loops, TTS, Switchboard, Images, Audio, Canvases; not Mail, Sessions or Switchboard where the dash hides them), and a pane of one is the dash's page at that tab (`/#health`). A pane stays on its tab. The page still shows the dash's own bar of tabs: it has no pane's mode yet.

It serves nothing and writes nothing. It reads `/api/state` once, as it begins, for which tabs the dash shows, and nothing after.

`AG_MARKS=1` also puts what a tab's badge says after its thing (`2 waiting` after Choices, which then waits for a person; `1 error` after Health), from `/api/events`. **Off unless asked for, because it is not free:** a dash whose event stream is open is a watched one, and re-reads the fleet's questions every 20 s for as long as it is watched. The plugin would watch it day and night.

```sh
node ag/suplex/ag.mjs                      # with Suplex's `suplex-sdk` where Node finds it
node --test ag/suplex/ag.test.mjs
```

| Variable | Meaning |
| --- | --- |
| `AG_URL` | Where the dash is, as the plugin reaches it. Default `http://127.0.0.1:7795` |
| `AG_PAGES` | Where the fleet's clients reach it. Default: the name the node's Suplex daemon says it is reached by, at `AG_URL`'s port; with no such name, `AG_URL` |
| `AG_NAME` | The backend's name. Default `ag` |
| `AG_MARKS` | `1`: badges after the tabs, as above |

The tests run against a Suplex daemon of their own and a dash of their own making (a server that says what `ag dash` says of itself); where there is no Suplex (`SUPLEX_BIN`, `SUPLEX_SDK`) they are skipped and say so, and what needs none is still tested. In a node's config it is one of Suplex's plugins (`services.suplex.plugins.ag`), handed the SDK by a two-line shim, as yoneda's is.

### On the Mac

[`macos/`](macos/README.md) is ag as a native Mac app on this dashboard: a window, a menu bar item that answers questions in place, notifications, Shortcuts and a switchboard with cables to drag. `nix build .#ag-app` on Apple silicon.

### Streaming speech (ag 0.5)

The **TTS** tab filters by node, speech kind and text/agent. Metadata sits above the message, matching the terminal feed. Scrolling up or **Pause** freezes the rendered history while collection continues; **Live · N new** returns to the tail. Tab switches preserve filters and scroll state. Hidden/background tabs disconnect their EventSource and resume from the last event ID on return. No audio is played, and no microphone or speech-provider settings are changed.

- `GET /api/tts` returns a bounded version-1 snapshot, node connection states, collector/subscriber counts, retained bytes and eviction counts.
- `GET /api/tts/events` sends `snapshot` and `feed` events with process-epoch-qualified IDs. `Last-Event-ID` (or `?after=<event-id>` on a new EventSource) resumes within retained history. `snapshot.reason` reports `initial`, `expired`, `restarted` or `invalid` when a complete replacement is necessary; no gap is silently presented as continuous history.
- The dashboard's access mode (cookie in token mode) and Host checks protect both endpoints. Cross-origin SSE is refused; keep-alives run every 15 seconds, reconnect retry is 2 seconds, responses are `no-store` / `X-Accel-Buffering: no`. A reverse proxy must pass streaming bodies without buffering. Tokens never enter SSE URLs.
- The in-memory journal keeps at most **500 events / 2 MiB of encoded entries** (whichever fills first), plus bounded node state; text is capped at **16 KiB per entry**, visibly marked when shortened. The original feed remains on its node; the dashboard writes no second transcript. The frontend retains at most 500 entries, batches renders at 100 ms, and keeps paused content stable. There are at most 32 simultaneous SSE connections; surplus requests receive 503 with retry guidance.
- Offline nodes remain quiet in the node summary; authentication/protocol errors stay visible in its expandable details. Slow readers never block the collector; falling outside retained history produces an explicit reset. Ctrl-C/SIGTERM cancels and reaps owned tails, closes streams, and bounds HTTP draining to four seconds even when a browser has stopped reading.

**Names.** A record names its agent as its producer did when it spoke, and a pi-daemon session speaks as `pi-daemon-<directory>` whatever it is called. The dash lists each session's speech under the session's **current title** instead: the title comes from the node's pi-daemon catalogue (the session list the loops read already fetches, every `dash.refresh_seconds`, five minutes by default, and on the Loops tab's refresh), matched by the record's session id. After `/name`, speech already listed and speech that follows both take the new name at that next read; the stream tells connected clients with a `feed` entry of `type: "renamed"` (`{node, names: {<session id>: <title>}}`), and the page relabels its rows in place. Speech of a session the catalogue does not list (a terminal Pi, a node without pi-daemon, a session with no title) keeps the recorded name. `ag tts` on the command line prints the recorded name.

The TTS collector follows the same top-level `--local` / `--host` selection as the rest of dash. `--tts-lines 0` starts with new appends only. The finite CLI/MCP read remains `ag tts list` / `ag_tts_list`; SSE is a dashboard transport, not a new feed authority.

### Answering aloud (ag 0.16, an experiment)

Agents speak, and you talk back. With `ag dash --answers FILE` the TTS tab gets a row, **Answering aloud**, that works out which agent each thing you say was meant for. It is off until **Watch** is pressed there, and hears nothing while it is off. Watching writes down one pick per thing said near an agent's speech **and sends nothing**, so you can see how often it would have been right; **Right** and **Wrong** on a pick keep the score. A dash set up for it can then go on to **Send** (below).

How it picks:

1. Words that open with an agent's name go to that agent: "Harbour, …", "tell Harbour …", or a name of several words ("Harbour orbs how's yours going"). A name is a session's title, or the part of it before a ` · ` or a dash. Of several agents with one name, the one that has just spoken.
2. "No, Harbour" moves what was said before, and counts the pick before as wrong.
3. Otherwise the words answer an agent that stopped speaking at most 30 seconds before. The `judge`, a small language model, is asked which of the last eight it was, or none. Without a judge, or when it does not answer within 5 seconds, it is the last speaker, or nobody if another agent spoke within 8 seconds of the words as well.
4. What is for nobody stays where it is today, in Dispatch.

Who spoke last comes from the player, not from the feed of requests: Pulse says when each agent's stream (`/tts:NAME`) opens and closes (`pactl subscribe`, one connection per server, no polling), and the feed says which session and words it was. If no Pulse server can be read, times are estimated from the feed and the pick says so (`played: false`).

Left alone, and only counted: an agent's own voice in the microphone, words while a session is on a `/call`, `/stt` or `/ptt`, words a Lifetail hook took (`hook:NAME` marks), and words inside any marked stretch in Lifetail (`NAME start` … `NAME end`): push to talk, a meeting, or `telepath:ID` for what Telepath took. A mark that comes up to two minutes late still takes its words out of the picks.

**Send** (ag 0.18) is there only when the file has a `send` section, and can be switched on only after you have judged 20 picks. A pick that has an agent, by name or by the judge's choice, then goes to that agent:

- It waits two seconds, and longer while you are speaking. "No", "stop" or "never mind" in that time drops it, and so does **Stop** on the pick. "No, Harbour" sends it to Harbour; if it had already gone, the first agent is told to leave it.
- Dispatch's receipts are claimed first (`POST /__playground/dispatch`), so nothing goes both from here and from Dispatch. What isn't sent stays in Dispatch as before.
- Nothing is sent when the judge did not answer, when no Pulse server can be read, or when a session is on a call. If the agent's node doesn't confirm in time, the pick says so and is not sent again.
- The agent gets your words and one line saying that they were spoken and may be misheard.

**Before you add `send`:** something else that takes your speech, such as Telepath, has to mark what it took (`telepath:ID start` and `end`, within about five seconds), or both will act on it.

A pick is kept for 30 days in `answers.json` in ag's state: when, Lifetail's record numbers, how many words, the agents and the verdict, **never the words**. A message that waits is held in memory only, and is dropped when the dash stops. The page reads the words from Lifetail when it shows a pick, for the dash's own page only.

#### Answer by colour (ag 0.22)

With a `keys` section, the row gets a second switch, **Answer by colour**, off until you press **On**. It has nothing to do with Watch and Send: it listens to nobody, and works with both off.

When an agent's question is about to be read aloud, its voice asks the dash first. If the switch is on and the keyboard is free, the voice names a colour for each choice instead of "Option 1", and that key lights as it does. **Press it to answer.** The key stays lit alone for two seconds, and any press in that time takes the answer back. Then it is sent as an answer from the Choices tab is.

- The keyboard is a Keychron C100 driven by [Keygrid](https://github.com/harryaskham/tools/tree/main/keygrid), through its pipe. Only the top 60 keys are heard, and they must not type as well: silence them once with `keygrid keymap`, or the voice reads as usual and the row says why.
- The board is taken when a question is about to be read, and given back, with its own lighting, as soon as it is answered here or elsewhere, withdrawn or not heard, and after two minutes at most. The question then still waits in Choices.
- If another program has the board, or it doesn't answer within two seconds, or there are more than six choices, nothing lights and the question is read as usual.
- A keyboard on another machine is reached over `ssh`, which can take a second just to connect. Keep one link open for it, with `ControlMaster=auto`, `ControlPersist=yes` and a `ControlPath` of its own: the keys then light in about half a second. After that link has dropped, the first question may be read as usual.
- Unused keys are dark where the board can do that (`dark_keys` in `keygrid probe`), and white otherwise, for at most four choices.
- One question at a time: a second one that comes meanwhile is read as usual.

Each machine whose agents speak needs the dash's address, `agentUtils.choice.keys` in Pi's settings ([choices](../docs/choice.md#answer-by-colour)). Without it a voice asks nobody.

```yaml
# FILE, or services.ag-dash.answers in Home Manager
lifetail: http://127.0.0.1:8402
lifetail_token_file: ~/.config/lifetail/token
# pulse: [sgu24:4713]            # default: agentUtils.tts.server in Pi's settings
judge:                           # optional; OpenAI-compatible, plain http
  url: http://127.0.0.1:4000/v1
  model: gpt-6-luna
  token_file: ~/.config/litellm/key
# send:                          # offers Send; needs a judge
#   dispatch: http://127.0.0.1:8765   # the Playground that serves Dispatch
#   after: 20                    # picks to judge first
# keys:                          # offers Answer by colour
#   board: [ssh, desk, keygrid, --device, c100, io]   # default: keygrid --device c100 io, on this machine
```

| Route | Does |
| --- | --- |
| `GET /api/answers`, `/api/answers/events` | The mode, connections, score and the latest 100 picks; the second streams them as they change |
| `POST /api/answers/set` | `{"mode": "off"\|"watch"\|"send"}`, `{"pick": ID, "verdict": "right"\|"wrong"\|null}`, or `{"pick": ID, "stop": true}` for a message that still waits |
| `POST /api/answers/words` | `{"pick": ID}`: what was said |
| `POST /api/answers/set` | `{"keys": true\|false}`: Answer by colour |
| `POST /api/answers/ask` | From a voice: `{"host", "session", "choices": [LABEL…]}`. Answers `{"id", "colours": ["Green", …]}`, or `{"colours": null}`: read it as usual |
| `POST /api/answers/telling` | From that voice: `{"id", "at": [MS…]}`, when it names each colour, or `{"id", "stop": true}` when it won't be heard |

### Home Manager service

Both the root flake and `./ag` export `homeManagerModules.ag-dash` (also `default`). The module adds an opt-in Linux user service; it does not rewrite the existing ag/Culture configs, start Paratenic, open firewall ports, or install Tailscale Serve/Funnel routes.

```nix
{
  imports = [ inputs.agent-utils.homeManagerModules.ag-dash ];
  services.ag-dash = {
    enable = true;
    # package = pkgs.ag;                       # configured pkgs.ag, or the flake package
    bindAddress = "100.83.90.42";              # configurable IP; IPv6/wildcards supported
    port = 7795;
    publicOrigin = "http://helsinki.miku-owl.ts.net:7795";
    # access = "auto";                         # tailnet IP: no token; "token" to require one
    # configFile = "${config.xdg.configHome}/ag/config.yaml";
    # refreshSeconds = 300;
    # imageRefreshSeconds = 300;
    # tts = true;                             # same job; no extra service
    # ttsLines = 20;                           # startup history per host
    # images = true;
    # audio = true;                            # --no-audio when false
    # audioCacheDirectory = null;
    # canvases = true;                         # --no-canvases when false
    # sessions = true;                         # --no-sessions when false
    # answers = null;                          # --answers: see Answering aloud
    # canvasRefreshSeconds = 300;
    # canvasCacheDirectory = null;
    # environment.SSH_AUTH_SOCK = "/run/user/1000/ssh-agent";
  };
}
```

The service uses an immutable executable, runs without opening a browser, starts under `default.target`, and retries after five seconds if the configured IP is not yet available. User lingering must already be enabled to run while logged out. State defaults to `$XDG_STATE_HOME/ag`. With `access = "token"` (or `auto` on a non-tailnet address) the token is `$XDG_STATE_HOME/ag/dash/token`; `stateDirectory`, `tokenFile`, and `cacheDirectory` are configurable. Tokens stay outside the Nix store and journal. Do not put secret contents in `environment`.

After the operator activates Home Manager:

```sh
systemctl --user status ag-dash
journalctl --user -u ag-dash -n 30
# A tailnet bind needs no token: open http://helsinki.miku-owl.ts.net:7795/
# (with access = "token": cat ~/.local/state/ag/dash/token, then /?token=<token>)
```

The scoped service and runtime checks are `nix build .#checks.<system>.ag-dash-module` and `cargo test --test dash_service`; they cover defaults, disabled mode, IPv6/wildcard/custom listeners, argument quoting, persistent tokens and managed symlinks, named Host admission, and SIGTERM cleanup. Enabling the service is declarative: builds and pin updates do not start it; apply it with your usual Home Manager/system switch.

Human speech output is ordered by arrival when following (not a globally synchronized clock). Finite speech snapshots/images are sorted by producer timestamps. Each speech entry has a metadata header, a message body on the next logical line, and one blank line between entries:

```text
2026-10-07T08:09:09.894Z [ms-dev-2] [narrate] android-improvements
I started a recurring check for the Android release’s Play internal promotion status.

2026-10-07T08:09:16.270Z [ms-dev-2] [tts] android-improvements
I’ll check the release tags and latest Android workflow run.
```

`tts tail`, `tts tail --no-follow`, and `tts list` share this layout. Timestamps are dim, hosts cyan, speech types color-coded, and agent names bold, using your terminal palette; bodies use the normal foreground. Paragraph breaks (LF/CRLF) fold into spaces so each body stays on one logical line; long entries wrap naturally without truncation. Other terminal controls remain escaped. Text is otherwise preserved, including any prefixes already in the recorded message.

Color is automatic on stdout terminals, disabled on pipes or with nonempty `NO_COLOR` or `TERM=dumb`. `--color always` forces it (e.g. `ag tts tail --color always | less -R`); `--color never` disables it. These explicit choices override the environment. JSON, MCP, and peer records retain their original text and never include presentation styling.

Host errors go to stderr in human mode and remain structured in JSON. Healthy nodes continue independently while offline tails retry with bounded backoff. `--json` follow emits JSONL envelopes; it does not mix progress prose into stdout.

## Fleet-wide image gallery

**`ag image` without a subcommand opens the viewer.** It uses incremental rsync-over-SSH to pull every selected archive into `~/.cache/ag/images` (`XDG_CACHE_HOME` honored), validates registered image/sidecar pairs and SHA-256 checksums, then opens a private local `index.html` (and writes the same manifest beside it as `index.json`). It scans all registrations, not the recent `image list` limit of 100/1000. The viewer is a wall of rows that fill the width, each image at its own shape (the manifest records every image's pixel size), grouped by day and drawn only near what is on screen, so every item remains reachable without putting the whole fleet in the DOM.

Filter by node or agent, search labels/IDs, set the row height (S/M/L), and click an image for a full-window preview. Arrow keys or a swipe browse; the wheel, a pinch, `+`/`−`, `0` (fit) and `1` (1:1) control zoom; dragging pans; `i` shows provenance; Escape closes. Dark/light themes and phone layouts are included. Opened from a file the wall shows the originals; served by `ag dash` it shows [previews](#live-dashboard-ag-dash). Browser-unsupported formats or decode failures have visible placeholders and original metadata, rather than disappearing from the catalog. Standard PNG/JPEG/GIF/WebP/SVG previews work; HEIC/TIFF support depends on the browser.

`ag image pull` performs the same sync/index operation without launching a browser. `--offline` uses only the cache; `--json` never launches a browser. `--cache-dir PATH` overrides local storage. `--host NAME` is repeatable, `--local` selects this machine, and no host flag selects all enabled configured nodes. A changed selection regenerates the gallery for that selection; other cached files remain intact.

Remote machines need **rsync**, not a newer `ag`, for the gallery/pull path. SSH uses the same configured executable, username, port, strict host-key verification and remote login environment as other `ag` operations. Configured image paths and per-node producer environment defaults resolve on the remote node. No remote install, service, archive mutation or deletion is performed. Raw get/info/list commands still require a remote `ag`.

The first pull transfers archive contents, so allow enough local disk space. Later pulls transfer only changed data; `--checksum` asks rsync to repair content mismatches even when size/mtime match. Transfers skip symlinks, devices/special files, deep descendants and files over 64 MiB. Only verified registered image/sidecar pairs enter the gallery. Invalid records and node errors are reported per host (CLI exit 3), while healthy/cached images remain usable. The cache is **additive**, retaining earlier registrations even if the source later removes them. Node sync times/states distinguish a collected snapshot from live fleet state. No background refresh or automatic eviction runs.

The generated page embeds only local metadata and image paths; it loads no CDN assets, analytics, network scripts or remote image URLs, and makes no network requests itself. Its content-security policy and text-only DOM construction prevent archive metadata from becoming active HTML. It is a private local artifact, not a published website. Root cache symlinks are supported; owned child directories may not be symlinks. UI index size is bounded to 64 MiB with an explicit error, never silent truncation. A per-cache advisory lock prevents overlapping writers. `gallery-acceptance.json` records the contract and tests.

## Fleet audio (`ag audio`, `ag sync`)

`ag audio` mirrors `ag image` for clips agents deliberately shared with the Pi `audio_share` tool or operators added with `/audio-add` ([audio reel](../docs/audio-reel.md)); TTS/narration/read/choices speech is never part of it. It rsyncs each node's audio archive into `~/.cache/ag/audio` (`gallery.audio_cache_dir`, `--cache-dir`), validates sidecars, SHA-256 and `audio/*` types, and writes a private CSP-locked player (filters, search, keyboard, auto-advance, unsupported-format fallbacks). `list`, `info`, `get` and `play` work like their image counterparts; `ag audio play` prefers a verified cached copy, otherwise fetches from one `--host`, and plays through Pulse (default, honouring `PULSE_SERVER`/`PULSE_SINK` or `PI_AUDIO_*`), sox or ffplay with `--backend/--server/--sink/--volume/--start`. It needs `ffmpeg` on PATH and is CLI-only.

`ag sync` pulls every media pathway at once under one `gallery.parallelism` budget; `--images`/`--audio` narrow it. A pathway that fails (for example a cache locked by another pull) is reported without hiding the other; exit 3 marks partial results. Details, configuration and visual evidence: [docs/ag-audio.md](../docs/ag-audio.md).

## Fleet canvases (`ag canvas`)

`ag canvas` shows what every node's [Cursive](https://github.com/harryaskham/tools/tree/main/cli/cursive) boards show. **A Cursive daemon that knows the fleet does the work over HTTP** (the gateway, `canvases.gateway`; by default this machine's own daemon on `127.0.0.1:7685`, which Helsinki runs):

1. `GET /v1/info` and one `GET /v1/fleet/canvases` per pull: every fleet node's canvases with their revisions, including nodes `ag` is not configured for (the gateway knows Collective's fleet). When that listing may be truncated (200 rows), each node is paged instead.
2. `GET /v1/hosts/NODE/canvases/ID/export?format=svg` **only for canvases whose revision changed** (or whose render is missing or failed, or the theme changed; `--force` re-exports all).
3. the renders, a manifest per node and one private viewer in `~/.cache/ag/canvases`.

The node's own Cursive renders, so `ag` never interprets canvas objects and every board looks as Cursive draws it. `/export` is Cursive **0.7.0**; a daemon from 0.6 answers through its `cursive_export` tool, which carries SVG up to 3 MiB.

**SSH is the fallback, not the transport.** A configured node (`hosts[]`) that the gateway cannot reach, or whose old daemon cannot carry an export, is tried with this machine's `cursive --remote` over SSH (`canvases.ssh_fallback`, default on). Nodes known only from the fleet never use SSH; a sleeping one (a phone) is reported quietly as `offline`. When the gateway itself is unreachable, or `canvases.gateway: ""`, every configured node goes over SSH as before (a node whose Cursive predates SVG export renders PNG; SVG is re-probed after six hours). An unreachable configured node keeps its cached renders and is reported as `unavailable` (CLI exit 3). A failed export keeps the previous render, shown with the revision it drew, and is retried on the next pull. The receipt and the viewer say how each node was reached (`daemon`, `ssh`, `local`, `cache`).

The viewer is a wall of boards at their true aspect, newest first: node and id, `r<revision> · objects · age`, and the text drawn on the board. A thin accent edge marks boards changed in the last pull, a warning edge stale renders. Search covers node, id, Cursive's cached OCR preview and the text on each canvas (from the SVG). Click a board for a full-viewport viewer: wheel zooms around the pointer, drag pans, `0` fits, `1` is actual size, ←/→ browse, **Live ↗** opens the board in the gateway's live, editable Cursive web view (`#/NODE/ID`), and the footer shows the command to open it in a terminal. The page is private and static, like the gallery: strict CSP, escaped embedded manifest, text-only DOM, no network.

```sh
ag canvas                      # pull changed canvases, open the viewer
ag canvas pull --json          # the receipt: gateway, per-node state and transport
ag canvas --offline            # rebuild the viewer from the cache
ag canvas list 'culture parity' -n 20
ag --host helsinki canvas get yoneda-goal-yoneda-core -o board.svg
ag --host pocket4 canvas get hipfire -o hipfire.svg   # a fleet-only node, by fleet name
```

```yaml
canvases:
  enabled: true
  gateway: http://127.0.0.1:7685   # a Cursive >= 0.6 daemon with the fleet; "" for SSH only
  # web_url: http://helsinki.miku-owl.ts.net:7685   # browser base for Live links
  ssh_fallback: true        # configured nodes the gateway cannot serve
  program: cursive          # this machine's cursive, for SSH
  format: svg               # svg (PNG fallback on old nodes over SSH) or png
  # theme: nord             # nord, charcoal, paper, terminal; unset: each node's theme
  include_notes: false      # also handwriting notes
  # cache_dir: ~/.cache/ag/canvases
  timeout_seconds: 60       # one request or cursive call
  parallelism: 4            # concurrent exports
  max_per_host: 200
hosts:
  - name: ms-mac
    address: ms-mac
    username: harryaskham
    cursive:
      # remote: mac         # SSH: a Cursive remote.hosts alias (other program/data dir)
      # enabled: false      # skip this node's canvases
```

`web_url` defaults to the gateway; for a loopback gateway the viewer served by `ag dash` uses its own host name on the gateway's port, so links work from other tailnet machines. The daemon has no authentication: keep it (and `gateway`) on loopback and the tailnet, as Cursive's Home Manager module does. HTTP calls are plain HTTP/1.0, bounded (4 MiB listing, 80 MiB render) with a deadline. For SSH, the default destination is `[username@]address`, or `ssh://[username@]address:port` off port 22. `canvas-acceptance.json` maps the contract to tests.

## Runtime speech mute

`ag tts mute` / `unmute` control node-wide audio policy, independently of individual sessions' on/off settings. With no type switches they affect **all** of `read`, `tts`, `narrate`, and `choices`; switches select only their union and leave the other types unchanged. With no `--host` they attempt every enabled configured node. Use `--host NAME` (repeatable) or `--local` to narrow the target.

Policy lives at `~/.local/state/agent-utils/tts/mute.json` (XDG state rules apply), independently of the PCM cache. `paths.tts_mute`, `--mute-state PATH`, and producer `PI_TTS_MUTE_PATH` support overrides; producers and `ag` must point to the same node-local file. Missing state means unmuted. The mute persists until explicitly changed, including across agent restarts.

Updated Agent Utils sessions suppress synthesis, stop active playback, and discard queued/in-flight speech of muted types. Per-type epochs prevent muted backlog from replaying after unmute. New speech is allowed immediately when unmuted; disabled session features stay disabled. Text feeds and narration text continue. Unrelated apps, realtime audio, and other clients of a remote Pulse server are not muted.

No daemon or polling writer is added. `ag` uses a private atomic write under a short-lived OS advisory lock; speech holds event-driven watches only while in flight (file-inode watches on macOS to avoid blocking directory-FSEvents teardown; directory watches elsewhere). A shared 200 ms **active-only metadata stat** covers missing files and dropped notifications, rebinding after atomic inode replacement; unchanged files are not reopened, and all watchers/timers close when the last utterance settles or aborts. There is no idle polling or queue-lock churn. Invalid/unreadable existing policy fails closed and should be inspected/repaired. New files are owner-only. Managed symlinks are preserved.

A successful receipt acknowledges the **policy write**, not synchronous audio-quiescence proof from every agent. A failed remote write can be unconfirmed (the reply may have been lost after application); `ag tts status` reconciles it. Mutations are not automatically retried. Targets need `ag` 0.2+ and updated Agent Utils; older running extensions cannot enforce the file. See [the control contract](https://github.com/harryaskham/agent-utils/blob/main/docs/speech-runtime-control.md).

## Durable producer data

Agent Utils writes to:

- `$XDG_STATE_HOME/agent-utils/tts/speech.jsonl` (default `~/.local/state/agent-utils/tts/speech.jsonl`).
- `$XDG_STATE_HOME/agent-utils/images/<agent-name>/img-<share-id>.<ext>`, with `<image>.json` provenance sidecars.
- `$XDG_STATE_HOME/agent-utils/audio/<agent-name>/aud-<share-id>.<ext>`, with `<clip>.json` sidecars adding optional `title`, `description`, `durationMs`, `sampleRate` and `channels`. Only explicit `audio_share` / `/audio-add` shares are archived.

`PI_AGENT_UTILS_STATE_DIR` overrides the common producer root. `PI_TTS_FEED_PATH`, `PI_SHARED_IMAGES_DIR` and `PI_SHARED_AUDIO_DIR` override individual producer destinations. Configure matching `paths` in `ag` if the sources are customized; artifact reads never rewrite another node's producer configuration, and mute commands change only the runtime policy file.

The speech feed records requests, not playback success. In the TTS tab, **Priority** shows how many of the matching recent requests with a recorded decision were filtered. Expand it for the P0–P3 mix, filtered and passed counts per tier, and the number of requests excluded because they have no decision. Unknown classifications that passed still count as passes. The figures follow the node, kind and search filters and pause with the visible rows; they cover the current feed window, not all history.

When [priority filtering](../docs/tts-narration.md#priority-filtering) is configured, even filtered text is retained: `P2 · filtered at P1` means a routine update was not sent for synthesis. Look for `priority`, `threshold` and `filtered` in JSON; search for `filtered` in the TTS tab. New-format entries include identity, timestamp, host, cwd, kind and full text; legacy entries remain readable. On first write to a missing durable feed, the old queue-adjacent `speech.jsonl` is atomically copied once, without deleting the original. Reload old Pi sessions so they stop appending to the old cache location. Late writes by still-old processes are not silently merged. Archives and feeds are intentionally retained indefinitely; queue cleanup, session teardown and preview clearing do not delete them. Protect/back up this private project data accordingly.

Producers can opt out with `PI_TTS_FEED_ENABLED=0`, `PI_SHARED_IMAGES_ENABLED=0` and `PI_SHARED_AUDIO_ENABLED=0`. `PI_INCOGNITO=1` always suppresses all three, bypasses the shared speech queue and disables automatic Cacophony/AHP publishing. It does not delete old archives or sandbox explicitly configured model/audio/profile endpoints.

Images are copied for tool-result image blocks (including MCP images and image reads), explicit Kitty gallery additions/captures/samples, and assistant/custom image messages and local Markdown image references. Original bytes are preserved; PNG/JPEG/GIF/WebP and other declared image formats retain their extensions. Sidecars record SHA-256, MIME type, size, agent/session/host/cwd, originating tool/event/path/label and optional dimensions. Safe directory names retain the original name in metadata. Replay of the same event/image is idempotent. Files are private (`0600`) and atomically published; metadata is the commit marker.

Private user uploads, arbitrary image URLs and background UI-only live-preview frames are not implicitly copied. Use an explicit capture/sample to preserve a live frame. No network fetch is performed to scrape images from prose. Logging/copy errors warn without breaking the original speech/share. Archiving begins when the updated extension is loaded; it does not retroactively scrape old sessions.

## Configuration

`~/.config/ag/config.yaml`, with `--config` > `$AG_CONFIG` > `$XDG_CONFIG_HOME/ag/config.yaml` > the home default. Symlinked Collective-managed YAML is supported and edits preserve the symlink target.

```yaml
version: 1
paths:
  # Omit to use XDG_STATE_HOME and producer environment defaults on each node.
  tts_feed: ~/.local/state/agent-utils/tts/speech.jsonl
  image_dir: ~/.local/state/agent-utils/images
  audio_dir: ~/.local/state/agent-utils/audio
  tts_mute: ~/.local/state/agent-utils/tts/mute.json
hosts:
  - name: local
    local: true
  - name: ms-mac
    address: ms-mac
    username: harryaskham
    port: 22
  - name: sgu24
    address: sgu24
    username: nix-on-droid
    port: 8022
    # Optional per-node paths and installed executable:
    # command: /absolute/path/to/ag
    # paths:
    #   tts_feed: ~/different/speech.jsonl
gallery:
  # cache_dir: ~/.cache/ag/images
  # audio_cache_dir: ~/.cache/ag/audio
  rsync_command: rsync
  parallelism: 4
  sync_timeout_seconds: 300
connect_timeout_seconds: 10
command_timeout_seconds: 20
reconnect_seconds: 3
poll_ms: 500
```

`poll_ms` is how often a follower rereads a TTS feed it cannot watch. On Linux a follower watches the feed's directory with inotify instead and sleeps until the feed changes, rereading it at most every 30 s as a backstop. `ag dash` sends each node follower a heartbeat on stdin every 15 s, and a follower that has had heartbeats ends after 60 s without one, so one whose collector has gone does not keep running even while the ssh session holds its stdin open.

A phone or tablet (a host whose `username` is `nix-on-droid`) is left alone while nothing is said, so its mobile radio can sleep. It sends each line as it is written. `ag` sends no heartbeat and no ssh keepalive, only one byte at :00, :15, :30 and :45 UTC, when everything else that is regular goes to a phone too; a phone that stops answering is tried a few times and then at those times. If one restarted without closing the connection, its feed is picked up again within 15 minutes, from where it had got to.

Without a config, only the local machine is selected. With one, all enabled nodes are selected unless `--host NAME` is supplied. `--local` bypasses SSH/fleet selection. `--tts-feed` / `--image-dir` / `--audio-dir` override selected reader paths. `~/` resolves on the **target** machine, never on the collector. A remote node must have `ag` installed (or set its absolute `command`). SSH initializes the **remote account's login shell** (`$SHELL -lc`) before resolving that executable; the collector's PATH is never copied onto another node. Login-profile output is diverted to bounded SSH stderr so JSON and binary stdout stay clean. PATH configured only in interactive shell files should be moved to the login environment, or use an absolute `command`.

Running `cltv-run ag` or `nix run .#ag` on the collector does **not** install `ag` on remote nodes. If it is still unavailable after login initialization, apply each node's updated Collective configuration (operator-run switch) or point `hosts[].command` at an already installed executable. The transport reports this explicitly and never runs a remote build/install or system switch on your behalf.

SSH uses existing keys/agent/config, configured usernames and ports, batch mode, strict host-key verification, connection deadlines and keepalives. No passwords, keys, remote shell snippets, credential copying, or new services are configured by `ag`.

```sh
ag config path
ag config status
ag config show
ag config init
ag config validate
ag config schema
ag config export
ag config import reviewed.yaml --force
ag completions zsh
```

## MCP and JSON

`ag_image_pull` provides the same gallery/cache operation over MCP/`ag call`, requires `confirmed=true`, and never opens a browser. Its `offline` option reindexes the local cache without network. It returns gallery path, counts and per-node status/warnings rather than dumping all images into model context.

`ag_audio_pull` and `ag_sync` (all pathways, `kinds` narrows) work the same way and also require `confirmed=true`; neither plays or returns audio bytes.

`ag_canvas_pull` (requires `confirmed=true`; `offline`, `force`) runs the canvas pull and returns per-node state, counts and the viewer path; `ag_canvas_list` reads the cache only (`query` matches ids and canvas text) and returns each canvas's revision, render path, OCR preview and bounded text.

`ag_switchboard` returns the speech switchboard (sinks, microphones, each live agent's routes and how each is known); `ag_switchboard_send` sends agents one speech command (`tts`, `narrate`, `call`, `stt`, `ptt` and its arguments; `exclusive`, `source`) and `ag_switchboard_set` changes how they sound (`tts` and `narrate` settings, as `ag switchboard set`), or brings them back to a default (`follow`, `expect`); both require `confirmed=true` and return what each session answered.

`ag_sessions` returns every live session's model, thinking level, context, visual thoughts and Cacophony agent (`stopped=true`: only the agents that stopped short); `ag_sessions_set` changes them and `ag_sessions_act` sends a message, continues or leaves an agent that stopped, stops a turn, stops background jobs, archives or renames (both require `confirmed=true`, and return a receipt per session and part). `ag_mail` returns active mailboxes with unread held mail, delivery mode and any scheduled wake, `ag_mail_show` reads one full message, and `ag_mail_act` wakes or cancels held mail (`confirmed=true`). `ag_loops_send` stops a loop or resumes a paused goal (`confirmed=true`).

`ag mcp stdio` exposes `ag_hosts_list`, `ag_tts_list`, `ag_tts_status`, `ag_image_list`, `ag_image_info`, `ag_audio_list`, `ag_audio_info`, `ag_choices_list`, `ag_loops_list`, `ag_mail`, `ag_mail_show`, `ag_sessions`, `ag_switchboard`, `ag_doctor`, plus `ag_tts_mute` / `ag_tts_unmute` / `ag_choices_answer` / `ag_loops_send` / `ag_mail_act` / `ag_sessions_set` / `ag_sessions_act` / `ag_switchboard_send` / `ag_switchboard_set` (require `confirmed=true` after operator approval) and house `config_status`, `config_validate`, `config_schema`, and confirmation-gated `config_init` tools. `ag tools` lists schemas; `ag call TOOL '{...}'` invokes the exact same typed handler. Unending tails and binary downloads are CLI-only. Read operations never mutate archives. Remote peers use a private typed `ag node ...` protocol that ignores fleet config, preventing recursion. Speech-control writes use the same policy implementation as the local CLI and MCP.

Exit codes: `0` success/normal Ctrl-C or closed pipe; `1` command/config/I/O failure; `2` clap usage error; `3` finite fleet result with one or more failed nodes (healthy data is still returned), or an answer that was not accepted. Offline nodes in `choices`/`doctor` are reported but do not set 3. Configured paths/errors are local private diagnostic data. Human output escapes terminal control characters. Limits: 128 nodes, 1000 records per node/request, 8 MiB per speech line, 64 MiB image/response, 256 MiB audio clip, 64 KiB sidecar and a 200000-file archive scan. Incomplete appended lines are held until newline; malformed/oversized records are reported, not interpreted as commands. Images are checksum-verified before download; downloads refuse traversal, symlink escapes and overwrite of existing destinations.

Live feeds retain byte cursors in memory across reconnects, detect inode replacement and observed truncation, and resume without replaying already delivered records. Stopping and restarting `ag` intentionally starts a new last-N view. Ctrl-C cancels and reaps local SSH children; remote peers stop on stdin EOF. Reads poll at the configured interval but do not touch queue locks or rewrite feeds. A stalled node cannot block other tail producers.

## Build and delivery

```sh
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo fmt --check
nix build .#ag --no-link            # from ag/
nix build .#ag --no-link            # from repository root
nix run .#ag -- --help
```

Root `agent-utils` packages/bundle include `bin/ag`; the root overlay exposes `pkgs.ag`. Collective owns permanent installation. After its input pin is updated, `cltv-run ag -- --help` tests the configured package before the next operator-run switch. Do not install a competing Cargo/profile binary. This Nix-only lane deliberately has no self-updater that could overwrite immutable store files, and no feedback submission of private transcripts/images. `mcp-cli-core` and `configurable-cli` provide the shared typed contracts.

`acceptance.json`, `fleet-acceptance.json`, `tts-dash-acceptance.json`, `audio-acceptance.json`, `canvas-acceptance.json`, `switchboard-acceptance.json`, `sessions-acceptance.json`, `mail-acceptance.json` and `dash-acceptance.json` map contracts to tests. `node ../scripts/ag-dash-demo.mjs` serves the whole dash over a fake fleet it builds in a temporary directory (drawn images of mixed shapes, ffmpeg clips, a fake `cursive`, `pactl` and `ssh`, the fake pi-daemons): the way to look at the page without the fleet (`AG_DEMO_BIND`, `AG_DEMO_ROOT` to keep the fixture). `node ../scripts/ag-dash-polish-qa.mjs` (`AG_DASH_QA_OUT`) drives that dash in real Chromium at 1440×900 and 390×844: the routes above, the wall's shapes, rows and previews, the full-window preview (wheel, keys, pinch, swipe), syncs arriving in place, the shared theme, and the phone layout with no page scrolling in any view. `cargo test --test switchboard` runs the binary (CLI and dash) against a fake pi-daemon that answers the speech commands as agent-utils does, and a fake `pactl`. `node ../scripts/ag-dash-switchboard-qa.mjs` (Playwright; `cargo build --example fake_paratenic` first; optional `PLAYWRIGHT_MODULE`, `PLAYWRIGHT_CHROMIUM`, `AG_SWITCHBOARD_QA_OUT`) drives the Switchboard tab in real Chromium against three such daemons: selection, cables to sinks, microphones and Off, undo, the hold on large gestures and narrow layouts. Like the other QA scripts it knows only its fixture's daemons, and fails if a command would address anything else: **never drive the tab's gestures against the live fleet to test it**, a selection there is real agents. `cargo test --test canvas` runs the canvas pull against a fake `cursive` speaking the real CLI contract. `node ../scripts/ag-dash-audio-qa.mjs` (ffmpeg + Playwright; optional `PLAYWRIGHT_CHROMIUM`, `AG_AUDIO_QA_OUT`) validates the Audio tab in real Chromium with synthetic clips, including ranged seeking and playback surviving a background sync. `cargo test --test dash_tts` exercises real HTTP/SSE, multi-browser fan-out, replay/reset, rotation, slow consumers, auth, limits and shutdown with isolated real peer processes. `node ../scripts/ag-dash-tts-qa.mjs` (from `ag/`, Playwright installed; optional `AG_TEST_BIN`, `PLAYWRIGHT_MODULE`, `AG_TTS_QA_OUT`) validates actual Chromium rendering, filters, pause, tab/offline reconnect, plain-text safety, keyboard/narrow layouts and event-to-visible latency. It never visits live fleet data. `tests/fleet.rs` runs the real binary against an in-process fake Paratenic AHP host (`tests/support/fake_ahp.rs`) for listing, answering, rejection/staleness fences, offline nodes, the dash's auth/CSRF/gallery rules and a real pseudo-terminal TUI session. `cargo run --example fake_paratenic -- 2` starts demo hosts for visual QA. The process-boundary suite uses isolated state and a fake SSH executable to run real peer processes, test disconnection/cursor recovery, and prove child cleanup; it never connects to the operator's fleet. The current optional AHP bridge exposes input providers only, not attachment/resource registration; this package does not advertise unsupported AHP capabilities.
