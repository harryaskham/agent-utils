# Multi-input spoken choices

Agent Utils provides a generic interactive choice surface plus independent input
adapters:

- [`extensions/choice.js`](../extensions/choice.js) owns question/choice state,
  timeout, TTS, terminal controls, the visible widget, and the
  `interactive_choice` tool / `/choice` command.
- [`extensions/ring-input.js`](../extensions/ring-input.js) is an optional Finger
  One adapter. It reads the already-daemonised ring event source with bounded
  `ring get`; it never starts `ring daemon`, scans BLE, enables a ring, or owns a
  hardware connection.

The split uses Pi's built-in inter-extension event bus (`pi.events`). Future input
modules can participate without importing either implementation.

Set `agentUtils.choice.enabled=false` or `PI_CHOICE_ENABLED=0` to start with choices disabled. The `/choice` and `/force-choice` controls remain available, but no `interactive_choice` tool, speech controller, or AHP provider is activated until choices are enabled. Dynamic settings forms such as `{ "$boolCommand": "[[ -z \"${PANOPTICON:-}\" ]]" }` are resolved before this startup default is read.

## Runtime enablement

```text
/choice off
/choice on
/choice status
```

`/choice off` removes `interactive_choice` from **this agent session's active tool set**, so the model cannot normally issue a blocking choice call. Already-admitted/stale calls return a cancelled/disabled result immediately. A currently open choice is cancelled, its UI/timers/speech/cache are released, and its Cacophony/AHP request is settled normally. No answer is invented. Other agents and unrelated tools are untouched.

Enablement is independent of `/force-choice`: turning choices off **suspends** force-at-end prompting but preserves its on/off preference. `/choice on` restores the tool and permits the saved force behavior at the next ordinary `agent_end`; it does not itself start a model turn. `/force-choice on` cannot re-enable choices. Startup settings and local presentation preferences are not rewritten, and reload/restart restores startup enablement.

After initial registration the optional AHP provider stays registered across off/on toggles, with an empty pending-request snapshot while disabled. This avoids bridge registration churn. Deferred old completions remain tied to their original request IDs and cannot resolve a newer choice. A runtime without active-tool APIs still has the execution guard and cannot block on disabled choices.

## Generic input event contract

Input adapters emit `agent-utils:input-action` with one semantic action. The
bus is deliberately generic rather than ring- or choice-owned, so future Pi
controls can consume the same input modules:

| Action | Meaning |
| --- | --- |
| `select-prev` | Highlight the previous option. |
| `select-next` | Highlight the next option. |
| `choose-current` | Confirm the highlighted option. |
| `choose-index` | Confirm zero-based `index` directly inside local adapters. |
| `choose-id` | Confirm the stable `choiceId`; intended for distributed/remote adapters. |
| `cancel` | Cancel without selecting. |
| `freeform-enter` | Enter choice-owned text or PTT reply mode (`mode: text|ptt`). |
| `freeform-update` | Update the choice-owned PTT transcript preview without touching the main editor. |
| `freeform-submit` | Resolve with a non-empty text reply. |
| `freeform-cancel` | Leave text/PTT reply mode and return to the choice list. |
| `freeform-ptt-commit` | Finish choice-owned PTT and request its final transcription. |

Payloads may include `source`, `raw`, and the active `sessionId`. A mismatched
`sessionId` is ignored. A distributed response may also carry an opaque
`commandId`, which is preserved in the terminal choice-session event for
exactly-once reconciliation.

The choice extension emits `agent-utils:choice-capability` on `session_start`.
A bridge that loads later can emit `agent-utils:choice-sync-request`; Agent Utils replies with the current capability and, when one exists, a complete `updated` snapshot of the active choice.
This request/replay handshake makes integration independent of extension registration and `session_start` handler order.
Its versioned payload advertises supported question kinds, freeform and draft
support, and bounded question/option counts. It emits
`agent-utils:choice-session` with `status: started|updated|ended`:

- `started` and `updated` contain stable request/question/option IDs, complete
  labels and descriptions, the recommended option, freeform support, revision,
  and optional deadline;
- `updated` is a complete replacement, used for transitions such as Stop
  confirmation rather than an ambiguous partial patch; and
- `ended` carries the runtime-authoritative result, source, and optional remote
  command correlation.

This is a generic adapter contract, not a Paratenic dependency. When Paratenic
exposes its optional package-neutral `Symbol.for("paratenic.pi.ahp-bridge.v1")`
bridge, Agent Utils feature-detects it and registers a version-1 input provider.
The provider publishes complete authoritative snapshots for the active request,
preserves opaque request/question/option/command IDs, admits only exact pending
completions, and publishes the eventual runtime-authoritative `resolved`
settlement separately. Backend selections and freeform replies enter the same
local arbitration path as keyboard, Omni, ring, Cacophony, timeout, and abort.

Load order is irrelevant: Agent Utils reads the symbol, listens for
`paratenic:ahp-bridge-available`, and emits
`paratenic:ahp-bridge-discovery` when loaded first. It disposes only its own
provider on session shutdown and never owns Paratenic transport or registration.
If the bridge is absent, choice behavior is unchanged. `PI_DISABLE_AHP=1`
disables provider registration; `PI_DISABLE_ACP=1` remains a migration alias.

## RPC and Pi Daemon input

In `ctx.mode === "rpc"`, Agent Utils uses Pi's typed SDK UI protocol rather than terminal hooks or widgets. `ctx.ui.select(question, options, { signal })` emits an `extension_ui_request`; the authorized RPC controller returns the selected option. Appended freeform controls continue through `ctx.ui.input`. Cancellation, timeout, abort, Cacophony resolution, duplicate responses, and late responses settle the exact pending tool at most once.

If an RPC host does not implement typed `ctx.ui.select`, `interactive_choice` fails immediately with a clear tool error. It never installs a terminal-input widget in RPC mode, because RPC terminal input is intentionally unavailable and would leave the tool waiting forever.

## Wrapped choice view

The TUI opens as a **bottom dock**, leaving the transcript visible above it. It uses at most half the terminal height (capped at 18 rows), and short choices use less. **Expanded text is on by default**: questions, option headlines, full labels (when distinct), and descriptions wrap at terminal-cell boundaries. Each text area grows to five lines where space permits, then scrolls independently. The options viewport follows deliberate selection changes.

Fullscreen is optional, not the default; text expansion and screen placement are separate preferences.

- **v** — toggle expanded/compact text. The choice remains pending.
- **f** — toggle bottom/fullscreen placement. The choice and speech state remain unchanged.
- **PgUp / PgDn** or **[ / ]** — scroll the selected option's text, without selecting a different option.
- **Shift+PgUp / Shift+PgDn** or **{ / }** — scroll the question independently.
- **Ctrl+PgUp / Ctrl+PgDn** or **< / >** — scroll the options viewport without changing selection.
- **Tab** — switch text focus between question and choices. With question focus, arrows/j/k and PgUp/PgDn scroll the question; **Home/End** reaches either text area's beginning/end.
- **Mouse wheel** — scroll the text under the pointer. Over a long option, it scrolls that option's text; over the list gutter/short rows it scrolls the list. **Click an option** to choose it; click the header to toggle view.
- **?** — show/hide the compact key guide. Native terminal text selection can use the terminal's mouse-bypass modifier (usually Shift).

These view actions do not speak, reset deadlines, or submit model input. Freeform text/PTT keeps exclusive ownership of its keys. The bottom dock covers the suspended editor, not the transcript; the opt-in fullscreen layout uses the whole viewport. Both restore terminal mouse modes on dismissal. RPC/AHP clients still receive complete text and own their own rendering.

```text
/choice view expanded
/choice view compact
/choice view bottom
/choice view fullscreen
/choice view toggle
/choice view reset
/choice view status
```

The view toggles persist only boolean presentation preferences in `~/.local/state/agent-utils/choice/ui.json` (XDG/`PI_AGENT_UTILS_STATE_DIR` rules apply; `PI_CHOICE_UI_STATE_PATH` can override). Writes are asynchronous, private and atomic, and preserve managed symlinks. It contains no question, choice, or speech text. Shared `settings.json` is untouched. `agentUtils.choice.expanded` supplies the default (true); `PI_CHOICE_EXPANDED` overrides the saved text preference at startup. `agentUtils.choice.fullscreen` defaults to false; `PI_CHOICE_FULLSCREEN` overrides the saved placement at startup. Existing expanded-only preference files migrate naturally to bottom placement. `reset` returns both to their startup defaults. In incognito, view preferences remain session-memory-only.

See [the acceptance inventory](choice-layout-acceptance.json) and [visual evidence](choice-layout-review.md).

## Keyboard input

While a choice is visible:

- **Up** or **k** — previous
- **Down** or **j** — next
- **Enter** — choose the highlighted option
- **1–9** — choose that one-indexed option directly
- **Escape**, **q**, or **Ctrl-C** — cancel

Navigation wraps by default; `wrap: false` clamps at the ends. Choices are capped
at nine so direct numeric selection is unambiguous. Immutable startup defaults
live under `agentUtils.choice`:

```json
{
  "agentUtils": {
    "choice": {
      "timeoutMs": 30000,
      "wrap": true,
      "maxChoices": 9,
      "speechEnabled": true,
      "descriptionOnNavigate": true,
      "prefix": "",
      "suffix": "",
      "repeat": {
        "interval": 300,
        "limit": null
      },
      "append": [
        {
          "title": "Generate more options",
          "description": "Present a different set of choices for the same question",
          "tts": false,
          "cacophonyAction": "freeformReply"
        },
        {
          "title": "Stop Choices",
          "description": "Stop here without choosing an item",
          "terminal": true,
          "tts": false,
          "cacophonyAction": "discard"
        }
      ],
      "forceAtAgentEnd": true
    }
  }
}
```

`settings.json` is startup policy and is never rewritten by `/choice`,
`/force-choice`, or `/ring-input`. Their speech/behavior setters affect only the
current session; edit the JSON explicitly to change the next startup. The display-only
`/choice view` preference is the exception: it is saved to the separate local UI
state file described above, not to the shared settings.

`agentUtils.choice.append` adds the same configured control rows after every
agent-provided choice list without mutating that list or shifting its indices.
Each row requires `title` and a supported `cacophonyAction` (`freeformReply` or
`discard`); `description` is optional visible detail. `tts:false` keeps the row
visible while excluding it from the initial announcement, repeats, and
navigation speech. Selecting a non-terminal appended row returns a distinct
`status: action` tool result with its `cacophonyAction`, rather than pretending
it was an ordinary answer. `terminal:true` ends the choice with a terminating
non-selection result; a terminal `discard` also disables runtime force-choice
for the current session. Appended action metadata is copied into the mirrored
Cacophony choice, and local/mobile races still settle the exact durable choice
only once. Invalid append rows are ignored. The combined visible list remains
subject to `maxChoices` (and the numeric-selection maximum of nine).

Pending choices re-read the complete spoken introduction every
`repeat.interval` seconds (default `300`). `repeat.limit` is the maximum number
of re-reads after the initial announcement; its default `null` is unlimited and
`0` disables repeats. `/choice settings repeat.interval=60 repeat.limit=3`
overrides them for the current session; `repeat.limit=null` restores unlimited
runtime repeats. Environment overrides are `PI_CHOICE_REPEAT_INTERVAL` and
`PI_CHOICE_REPEAT_LIMIT`.

The configured `timeoutMs` is authoritative and supports values through seven
days. For example, 24 hours is `86400000`. Model-generated per-call values such
as `timeoutMs: 30000` cannot silently replace it. Set startup `timeoutMs` to `0`
(or run `/choice settings timeout=0` for this session) to disable automatic
choice timeout entirely. Escape, explicit cancellation, session shutdown, or a
selection still terminates the choice normally. The ring adapter
keeps listening indefinitely by renewing its bounded `ring get` smart client
every five minutes while that no-timeout choice remains active; navigation can
continue for any number of gestures before selection.

By default, moving the highlight speaks both the option headline and its
`summary` description. Set `/choice settings descriptions=false`,
`agentUtils.choice.descriptionOnNavigate=false`, or
`PI_CHOICE_DESCRIPTION_ON_NAVIGATE=0` to restore headline-only navigation; the
initial spoken option list still includes descriptions in either mode.

Choice speech resolves the same `agentUtils.tts` voice, embedding, language,
speed, style, endpoint, backend, server, and device used by `/read` and `/tts`. `agentUtils.choice.prefix` and `suffix` wrap only the initial
question; option headlines and navigation speech remain unmodified. Set them with
`/choice settings prefix="$AGENT_ID: " suffix=" please"`, override them per
`interactive_choice` call with `prefix`/`suffix`, or use `PI_CHOICE_PREFIX` and
`PI_CHOICE_SUFFIX`. Safe `$VAR`/`${VAR}` expansion is supported without command
substitution. `PI_CHOICE_*` / `PI_TTS_*` / Pulse env overrides still win.

### Per-choice audio cache

Completed native PCM speech is cached **in memory for the open choice only**. Returning to an option, repeating its description, or repeating the introduction replays the cached clip. Rapidly revisiting an option reuses its in-flight synthesis; navigation interrupts stale playback/waiters without restarting that same synthesis. Voice/style/speed and the runtime mute epoch qualify cache entries.

Selection, cancellation, timeout, supersession, UI dismissal and session shutdown release the cache and abort its outstanding synthesis. The cache never spills to disk and is bounded to 16 MiB/32 clips with eviction; oversized clips are played but not retained. Master mute still cancels cache fills/playback. Opaque `provider=command` playback (for example `termux-tts-speak`) returns no audio bytes, so it remains uncached; no recording or shared spool is introduced to fake a cache.

### Local/private spoken choices

Choice audio uses the Pulse client/stream name `/choices` (the user command is still `/choice`). `ag tts mute --choices` suppresses/stops choice speech across the selected nodes without closing prompts or disabling keyboard/ring input. Unmuting permits future speech and does not replay muted introductions. See [runtime speech control](speech-runtime-control.md).

Choice speech also inherits `PI_TTS_PROVIDER=command` and `PI_TTS_COMMAND`
(or `agentUtils.tts.provider`/`command`). It passes the question/options as a
literal positional argument and exports effective TTS variables just like `/tts`.
The local engine keeps its configured voice instead of receiving an assigned
Azure voice. No Azure synthesis or PCM player is invoked. These are startup
settings; later `/tts` runtime changes do not reconfigure choice speech.

For local commands and no outbound choice publishing:

```sh
export PI_INCOGNITO=1
export PI_TTS_PROVIDER=command
export PI_TTS_COMMAND='termux-tts-speak -r "$PI_TTS_SPEED" "$@"'
export PI_CHOICE_SPEECH_ENABLED=true
export DISABLE_PI_CACO=1
export PI_CHOICE_CACO_ENABLED=false
export PI_DISABLE_AHP=1
```

`PI_INCOGNITO=1` also suppresses Agent Utils' shared TTS queue, speech-feed logging, image archiving and automatic Cacophony/AHP mirroring—even if their individual enabled flags are set. Playback bypasses another logical session's already-present global queue. Ordinary sessions can opt out individually with `PI_TTS_QUEUE_ENABLED=0`, `PI_TTS_FEED_ENABLED=0`, and `PI_SHARED_IMAGES_ENABLED=0`.

This is not a network sandbox or a promise that the selected model/TTS provider is local. Explicit model endpoints, audio routes, profile mounts/sync, user-requested tools and other extensions retain their configured behavior. Existing archives are not deleted. Collective's `pincognito` launcher sets the guard but still intentionally uses its pocket4 profile and configured audio endpoint.

Load `choice.js` directly with `--no-extensions`; optionally load `omni-input.js`
and `ring-input.js` for input events. No queue artifacts are created unless the
queue extension is also loaded. The configured command owns playback and should
block until done; choice cancellation interrupts its process group. These flags
do not sandbox the command, its TTS engine, or other loaded extensions.

## Answer by colour

A pi-daemon session's spoken `ask_user` question can be answered on a lit keyboard. Set the
address of the dash that has it (`ag dash` with a `keys` section, see
[its guide](../ag/README.md#answer-by-colour-ag-022)):

```json
{ "agentUtils": { "choice": { "keys": "http://dash-host:7795" } } }
```

`PI_CHOICE_KEYS` overrides it. Before it speaks, the voice asks that dash for up to 2.3 seconds.
Given colours, it says "Green: the loop fix. Blue: ask me tomorrow." and tells the dash when each
is named. Otherwise it reads "Option 1: …" as always; a dash that can't be reached is left alone
for a minute. The dash's own switch turns this on, and it is off by default.

## Freeform text and push-to-talk replies

A choice is not limited to its numbered rows:

- Press **i** while the choice modal is focused to open its single-line reply
  field. Type normally, use Backspace to edit, and press Enter to submit.
- Press **Escape** in the reply field to return to the unchanged choice list.
  The draft is discarded, the choice remains pending, and no key leaks into the
  main Pi editor.
- Press **Space** from the choice list to start a local-VAD push-to-talk reply.
  Speak, then press Enter or Space to finish. Escape or Ctrl-C cancels the
  capture and returns to the choice. While a choice is active it exclusively
  owns those modal keys, and the final transcript resolves the choice rather
  than queuing a normal user message behind the waiting tool.

Text and successful PTT transcription resolve `interactive_choice` with
`status: "freeform"`, the exact non-empty `text`, and its source. PTT partials
render inside the choice flow; they do not populate or submit the main editor.
Empty, cancelled, or failed captures return to the choice list without inventing
an answer. The choice timeout and spoken-repeat timers pause while text or PTT
entry owns the modal and resume if entry is cancelled.

Outside a choice, use `/ptt` or `/stt` explicitly from the normal editor. Pi's
raw terminal input API does not expose which component currently has focus, so
binding bare Space there would steal toggles from MCP dialogs, settings panels,
and overlays. A bare editor-only Space shortcut can return only after Pi exposes
a focus-scoped shortcut/input API.

These transitions use the generic `agent-utils:input-action` bus:
`freeform-enter`, `freeform-update`, `freeform-submit`, `freeform-cancel`, and
`freeform-ptt-commit`. Realtime owns microphone capture and transcription; the
choice extension owns modal state and final resolution.

## Cacophony/mobile mirroring

Managed and auto-registered visiting agents automatically mirror every Pi
`interactive_choice` into Cacophony. Explicit identity recognizes `CACO_AGENT_ID`,
`CACOPHONY_AGENT_ID`, or legacy `CACOPHONY_AGENT`, paired with `CACO_PROJECT` or
`CACOPHONY_PROJECT`; visiting identity comes from the shared Agent Utils runtime.
`DISABLE_PI_CACO=1` disables mirroring regardless of either identity. Pi remains
the modal and speech owner; the
Cacophony copy uses `notifyMode: direct-message`, so it is visible to durable
mobile/operator surfaces without speaking the question a second time.

Resolution is bidirectional:

- a mobile/Cacophony selection resolves the open Pi modal at the same index;
- a Cacophony `freeform_text` resolution returns the identical text to the local
  pending choice;
- a local text or PTT reply resolves the exact durable choice with
  `--freeform-text`;
- a Pi keyboard, ring, or adapter selection resolves the durable Cacophony copy;
- Pi cancellation, timeout, supersession, abort, or shutdown discards the durable
  copy rather than leaving a stale operator choice.

The bridge presents asynchronously and polls only its exact choice ID with
bounded non-overlapping calls, so a missing/backpressured daemon never blocks the
Pi choice. Presentation and resolution races are idempotent. Startup policy lives
under `agentUtils.choice.cacophony`:

```json
{
  "enabled": true,
  "pollMs": 2000,
  "notifyMode": "direct-message"
}
```

`PI_CHOICE_CACO_ENABLED`, `PI_CHOICE_CACO_POLL_MS`, and
`PI_CHOICE_CACO_NOTIFY_MODE` override these values for the process. Setting
`enabled: false` opts a managed agent out.

## Continuous control with `/force-choice`

```text
/force-choice on
/force-choice status
/force-choice off
```

When enabled, the extension waits for Pi's `agent_end` event—the point after all
tools and the final assistant message, where the agent would otherwise stop—and
injects one tagged custom control message with `deliverAs: followUp` and
`triggerTurn: true`. It requires the next run to call `interactive_choice` with
2–5 concrete next actions, allowing continuous keyboard/ring control.

The request is deduplicated: if the next run fails to present a choice, the
extension warns and does not inject repeatedly. Presenting a real choice satisfies
and rearms it for the next agent end. If presentation fails because no controller
client/UI is attached, force mode disables itself for the current session and
emits one bounded warning; it never turns an impossible modal into an agent-end
retry loop. On extension/session reload, the newest forced-choice request and
its first tool result are inspected: a retained unavailable-UI tail disables
force mode before `agent_end`, so sessions created by an older livelocking
extension recover without transcript editing or one more paid model turn. A
newer successful forced choice supersedes historical failures. A durable
Cacophony discard has the same stand-down semantics. `/force-choice on` can
re-arm intentionally after a controller attaches.

Selecting an option labelled exactly `Stop continuous choices` (also simple
`stop`, `idle`, `pause`, or `finish`) first opens a `Yes — stop` / `No — keep
choosing` confirmation, defaulting to No. The confirmation uses the same semantic
input bus as the original choice, so keyboard, Omni, and direct-ring navigation
and selection all work. Confirming Yes disables the mode for the current session;
No returns to the original choices with the Stop row highlighted. Durable configuration
is `agentUtils.choice.forceAtAgentEnd` or `PI_FORCE_CHOICE` (env wins), and
defines startup behavior only. Runtime `/force-choice on|off`, `/choice settings
force=...`, Stop selections, and Escape never rewrite that startup policy.

The TUI implementation is a true `ctx.ui.custom` modal, not a below-editor
widget: it owns focus, captures arrow sequences before the editor, and swallows
unmapped typing. Bracketed paste is always consumed as non-choice input, including
the legacy injector's following Enter, so pasted messages cannot activate `i`,
`j`/`k`, numeric shortcuts, or the selected row. Numbers and the selected item use accent styling, while summaries,
controls, timeout state, and the border use distinct theme colors.

Under `/force-choice`, **q**, **Q**, and Escape are hard stops: they disable force
mode for the current session without changing its startup setting, resolve the
choice immediately, and return a terminating final tool result so Pi skips the
automatic follow-up model call and the agent actually ends. `q`/`Q` are the
reliable terminal fallback when Escape is intercepted or encoded by the active
terminal protocol; common Kitty CSI-u Escape and q encodings are recognized too.
Outside force mode, Escape is the freeform escape hatch: it invalidates the visible choice, consumes
only the Escape key, leaves the editor untouched, stops input adapters/TTS, and
removes terminal interception. Crucially, Escape alone does **not** resolve the
pending tool or resume the agent. The choice waits silently until the user submits
the next ordinary freeform editor message; that input stays on Pi's normal path,
then the old choice resolves as cancelled.

## Omni and direct-ring input adapters

`agentUtils.choice.inputSource` selects `"auto"` (default), `"omni"`, or
`"ring"`. In auto mode, [`extensions/omni-input.js`](../extensions/omni-input.js)
runs `omni listen --daemon 127.0.0.1:8766` as a subscriber to the always-on
local Omni daemon only while a choice is active. The daemon exclusively owns the
single Helsinki relay registration, local injection, and fan-out to unlimited
app subscribers; Agent Utils starts no daemon, listener, or relay registration. Semantic cast events and generic
Omni `InjectionCommand` key/scroll events map onto the same
`agent-utils:input-action` bus as keyboard input. If `omni tail` is unavailable
or exits, the direct ring adapter becomes the fallback for that choice; when
Omni is listening, no `ring get` process runs, avoiding its idle CPU cost.

Startup configuration:

```json
{
  "agentUtils": {
    "choice": { "inputSource": "auto" },
    "omniInput": {
      "enabled": true,
      "command": "omni",
      "daemon": "127.0.0.1:8766"
    }
  }
}
```

The optional local-daemon token remains in `OMNI_RELAY_TOKEN`; it is inherited
by the smart client and never placed in argv or settings. Use
`PI_CHOICE_INPUT_SOURCE=omni|ring|auto`, `PI_OMNI_CHOICE_ENABLED`,
`PI_OMNI_DAEMON`, or `PI_OMNI_COMMAND` for process overrides. `/omni-input status` reports the active
subscription. The direct ring adapter remains available as an explicit source
or auto fallback.

The direct adapter maintains **at most one** smart-client child per Pi process
while any direct-ring choices are active:

```text
ring get --events <configured-events> --count 100000 \
  --timeout-ms 300000 --after now --format json
```

Choice sessions are multiplexed in memory and routed by session ID and optional
ring name. Starting a replacement or simultaneous choice reuses the existing
child instead of multiplying polling clients. `--after now` prevents historical
gestures selecting a fresh question. The bounded five-minute transport renews
only while a routed choice remains; ending the final choice terminates it.
Teardown is idempotent and escalates from `SIGTERM` to `SIGKILL` after a short
grace period, so a wedged CLI cannot survive selection, cancellation, timeout,
or session shutdown. The external daemon and ring connection remain untouched.
A disconnected ring therefore causes no special lifecycle work: keyboard input
remains available and the bounded client quietly times out or is stopped when
the choice ends.

Default semantic mappings:

| Choice action | Ring events |
| --- | --- |
| `select-prev` | `EVENT_RING_CCW`, `scroll-up`, `previous`, `prev`, `left` |
| `select-next` | `EVENT_RING_CW`, `scroll-down`, `next`, `right` |
| `choose-current` | `EVENT_RING_SELECT`, `yes`, `select`, `confirm` |
| `cancel` | `EVENT_RING_CANCEL`, `no`, `cancel`, `back` |

Event names are normalized case-insensitively with `_` and `-` treated alike.
Override comma-separated mappings with:

- `PI_RING_CHOICE_PREVIOUS_EVENTS`
- `PI_RING_CHOICE_NEXT_EVENTS`
- `PI_RING_CHOICE_SELECT_EVENTS`
- `PI_RING_CHOICE_CANCEL_EVENTS`

Durable defaults live under `agentUtils.ringInput`:

```json
{
  "agentUtils": {
    "ringInput": {
      "enabled": true,
      "command": "ring",
      "previousEvents": ["EVENT_RING_CCW", "scroll-up", "previous", "prev", "left"],
      "nextEvents": ["EVENT_RING_CW", "scroll-down", "next", "right"],
      "selectEvents": ["EVENT_RING_SELECT", "yes", "select", "confirm"],
      "cancelEvents": ["EVENT_RING_CANCEL", "no", "cancel", "back"]
    }
  }
}
```

Optional `ring` filters one configured ring. Environment variables
`PI_RING_CHOICE_ENABLED`, `PI_RING_CHOICE_RING`, `PI_RING_COMMAND`, and the
`PI_RING_CHOICE_*_EVENTS` mapping variables override settings.

Use `/ring-input status`, `/ring-input mappings`, `/ring-input on`,
`/ring-input off`, or `/ring-input settings key=value` for runtime-only
inspection/control. Status includes active connection and routed-session counts,
which should never report more than one direct connection in a Pi process.
Commands never rewrite `agentUtils.ringInput`; edit the file explicitly to
change startup behavior.

## Calling choices

Agents use the `interactive_choice` tool with a question and two to nine
`{label, headline?, summary?, value?}` rows. The question and numbered options are
spoken through the shared direct TTS library; navigating speaks the newly
highlighted headline. TTS failures are warnings only and never break keyboard or
adapter input.

For a manual smoke test:

```text
/choice Pick a mode | Fast | Thorough | Cancel
```

## Async choices (`async_choice`)

`interactive_choice` blocks the agent until the operator answers. `async_choice`
is the non-blocking sibling: the agent posts questions, receives their IDs
immediately and keeps working. Many questions can wait at once.

| Tool | Purpose |
| --- | --- |
| `async_choice` | Post one `question` + `choices`, or a `questions` batch (up to 16). Optional `context` (shown under the question), `key` (caller correlation, echoed back) and `initialIndex` (recommended option). |
| `async_choice_status` | Non-blocking status by ID or key (`ids`), optionally `pendingOnly`. |
| `async_choice_cancel` | Withdraw obsolete questions by ID/key or `all`. Withdrawn questions are settled on every surface and no answer is injected. |

Each question keeps the `interactive_choice` option shape (two to nine
`{id?, label, headline?, summary?, value?}` rows), appended control rows from
`agentUtils.choice.append`, freeform replies, speech, and the generic input bus.

### Answering in Pi

Posting shows a notification and a one-line widget above the editor,
`◆ N questions waiting for you · ctrl+alt+q or /choices to answer`. Open the
view with the shortcut or `/choices`; it never opens on its own, so posting
does not steal focus from the editor.

![Async choices view](assets/choices/async/async-sidebar.png)

The left sidebar lists pending questions; the main panel is the same wrapped
choice view as `interactive_choice`. Terminals narrower than 64 columns collapse
the sidebar into a `‹ 2/5 ›` strip.

| Key | Action |
| --- | --- |
| `↑`/`↓`, `j`/`k`, `Enter`, `1`–`9` | Navigate and answer the focused question |
| `←`/`→`, `h`/`l`, click a sidebar row | Switch question |
| `i` / `Space` | Freeform text / push-to-talk reply |
| `x` twice, `Delete` twice | Dismiss without answering (the agent is told) |
| `Esc`, `q`, `Ctrl-C` | Close the view; questions stay pending |
| `v`, `f`, `Tab`, `PgUp`/`PgDn`, wheel | Same view controls as `interactive_choice` |

Answering advances to the next pending question; the view closes when none
remain. A blocking `interactive_choice` always takes the screen: it closes an
open async view, and `/choices` refuses to open while one is active. While the
view is open, force-choice does not interrupt it.

Omni, ring and choice-owned PTT work unchanged. The view publishes one
`agent-utils:choice-session` with `sessionId: "async-choices"` and
`kind: "async"` (`started` on open, `updated` when focus changes, `ended` on
close). Adapters emit `agent-utils:input-action` with that session ID and the
focused question receives it; a device `cancel` closes the view.

Without the TUI, `/choices` uses the typed RPC `select`/`input` dialogs, one
question at a time with reply, skip and dismiss rows. UI-less modes list
questions and accept `/choices answer <id|key> <option-number|text>` and
`/choices dismiss <id|key>`. `/choices list` summarises the session.

### Delivery to the agent

Each settlement (answer, freeform reply, dismissal, remote decline, expiry or
`/choice off`) is injected as an `agent-utils-async-choice` custom message with
`deliverAs: "steer"` and `triggerTurn: true`: it arrives after the current
tool calls when the agent is busy, and starts a turn when it is idle. Answers
settled within 250 ms are batched into one message. The message names the ID,
key, question and outcome, and `details.results` carries the structured
`async_choice_status` shape. Agent withdrawals are never echoed back.

Top-level statuses are `pending`, `answered`, `dismissed`, `withdrawn` and
`expired`; `answer.status` keeps the precise `selected`/`freeform`/`action`/
`cancelled`/`timeout` detail and the answering `source`.

### Session durability

Posts, Cacophony decision IDs and settlements are recorded as non-context
`agent-utils-async-choice-state` entries on the current branch. After reload,
restart or resume, pending questions are re-published to AHP and re-attached to
their Cacophony decisions without refiling; an answer that was recorded but
never reached the agent is delivered again. Shutdown stops polling but leaves
Cacophony decisions pending, so an operator answer given while Pi is down still
arrives in the next session. A question that ended here while its decision stayed
open is settled there after a restart: one `caco decision list` finds those.

### AHP

Paratenic's v1 bridge already supports many pending requests per input provider
(bounded at 256). Agent Utils keeps **one** provider for both kinds of choice:
its snapshot lists the active blocking choice plus every pending async
question, each with its own opaque request ID (`choice-N` or `ac-…`), and
completions route to exactly that record. An AHP `accept` answers; `decline` is
reported to the agent as declined; settlement is published with the original
command ID.

This requires host-side lifecycle support, not just bridge registration.
Older Paratenic hosts tied inputs to the active transcript turn and rebuilt
catalogue status from chat activity alone. A request could reach
`session.inputNeeded` but lose the catalogue's `InputNeeded` flag after a
native source snapshot; Culture then correctly refused it with
`session is absent from the fresh input-needed catalogue`. Idle replay and
completion after later turns also failed. This affects blocking choices as
well as async ones.

The Paratenic fix ([PR #343](https://github.com/harryaskham/paratenic/pull/343),
**bd-05a533**) keeps unbound provider requests in
the independent session queue until explicit resolution or authoritative
snapshot removal, preserves input-needed catalogue status, and routes replies
by the exact request ID even at idle. Updating Agent Utils alone cannot fix an
older running host. The earlier claim that no Paratenic changes were needed
covered the JavaScript bridge's multi-request API, not its host lifecycle.

### Cacophony decisions

`caco choices` allows one active choice per agent, so async questions mirror to
the async operator decision queue (`caco decision`) instead:

- each question is filed with its option labels, the recommended option,
  and a context block carrying the agent context, option summaries and the
  async ID; appended Pi control rows are not filed;
- one bounded `caco decision list --status active --filer <agent>` per tick
  finds settled decisions, which are then read with `show` (falling back to
  per-ID reads if the daemon normalises the filer differently);
- an operator resolution or freeform reply in Cacophony answers the Pi question
  and settles AHP; a Cacophony discard is delivered to the agent as dismissed;
- a Pi or AHP answer resolves the decision with `--selected-index` or
  `--freeform-text`; withdrawal or dismissal uses `caco decision discard`;
- that counts as done only when Cacophony says the decision has ended. Otherwise
  it is tried again after 5 seconds, then three times as long each time, at most
  5 minutes, until it is; the agent has its answer meanwhile. The first failure
  is said once, and each is kept in the session with its decision and reason.

Decision discard and the `--notify-filer false` opt-out (which stops the daemon
sending a second, answer-less wake DM when Pi already delivers the answer) are
added by Cacophony bd-e1f306. With an older caco, Pi warns once and leaves a
withdrawn decision pending rather than inventing an answer, and the agent may
also receive the daemon's `decision_resolution` DM.

### Settings

```json
{
  "agentUtils": {
    "choice": {
      "async": {
        "enabled": true,
        "shortcut": "ctrl+alt+q",
        "indicator": "widget",
        "notifyOnPost": true,
        "speakOnPost": false,
        "timeoutMs": 0,
        "maxPending": 32,
        "cacophony": { "enabled": true, "pollMs": 3000, "maxPollMs": 60000, "notifyFiler": false }
      }
    }
  }
}
```

`indicator` is `widget`, `status`, `both` or `none`. `timeoutMs: 0` (the
default) keeps questions until answered or withdrawn. `cacophony.enabled`
defaults to the `interactive_choice` mirror setting. Environment overrides:
`PI_ASYNC_CHOICE_ENABLED`, `PI_ASYNC_CHOICE_SHORTCUT`,
`PI_ASYNC_CHOICE_INDICATOR`, `PI_ASYNC_CHOICE_NOTIFY`,
`PI_ASYNC_CHOICE_SPEAK_ON_POST`, `PI_ASYNC_CHOICE_TIMEOUT_MS`,
`PI_ASYNC_CHOICE_MAX_PENDING`, `PI_ASYNC_CHOICE_CACO_ENABLED`,
`PI_ASYNC_CHOICE_CACO_POLL_MS`, `PI_ASYNC_CHOICE_CACO_MAX_POLL_MS` and
`PI_ASYNC_CHOICE_CACO_NOTIFY_FILER`.

The Cacophony mirror reads the project's active decisions with one
`caco decision list` per poll and matches them by id. An answer given in Pi
settles at once; the poll only finds answers given on Cacophony's surfaces. A
question is read every `pollMs` for its first minute, then about a tenth as
often as it has waited (12 s at 2 minutes, 30 s at 5), at most every
`maxPollMs`. A decision gone from the list is read once with `decision show`,
which finds its answer. When the list fails, it is retried after a minute,
doubling to 5 minutes, and each decision is read on its own at most every 5
minutes; a decision `show` cannot find three times is no longer read, with a
warning, and an answer given here is still sent to it.
`/choice off` withdraws pending async questions (telling the agent) and hides
all choice tools; `/choice on` restores them.

Pi does not expose extension mouse hooks for the editor or widgets, and
fullscreen Pi consumes clicks for transcript selection, so the waiting
indicator itself is not clickable; inside the open view, clicks work.
