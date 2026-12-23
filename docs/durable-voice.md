# Voice input in pi-daemon sessions

[`extensions/durable/voice.mjs`](../extensions/durable/voice.mjs) gives pi-daemon sessions voice
input run by the daemon (bd-6ffaf9).

The daemon records the microphone, finds speech and transcribes it. It then submits each turn as
your message, by default as a steer: a busy agent gets it at its next step, not after its whole
turn (`send=`, below). It uses the same VAD, providers and settings as TUI `/stt`. The TUI's own
`/stt`, `/ptt`, `/rt` and `/cascade` stay local: they record the machine the TUI or pi-client runs
on and write into its editor. In pi-client, which loads `realtime-agent.js` as a client
extension, `/stt` and `/ptt` are those local ones, and `/call` is the daemon's.

List it in a pi-daemon profile's `extensions:` beside `tts.mjs`. A session's speech from
`tts.mjs` mutes its microphone while it plays; a press of push-to-talk stops the speech instead.

## Commands

| Command | What it does |
| --- | --- |
| `/call [vad\|ptt] [key=value …]` | Start a voice call, or change the live one. With settings and no verb, a live call takes them; with none live, one starts, as TUI `/stt key=value` does. |
| `/call ALIAS [key=value …]` | Start a call with an alias's settings (below), for this call only. On a live call, switch it to them. |
| `/call aliases` | The aliases from settings.json. |
| `/call settings` | Show this session’s preferences for the next call, without opening the microphone. |
| `/call settings thinking=low mute_sinks=music,radio` | Save either or both preferences. `thinking=inherit` keeps the normal level; `mute_sinks=off` selects no sinks. Use `default` for either value to follow the profile again. |
| `/call talk` | Push-to-talk: open the microphone (starting a call if none is live), then send what was said. Any client can press it. A press stops what the agent is saying, and hears from its first moment. |
| `/call send`, `/call cancel` | End a push-to-talk turn, sending it or dropping it. |
| `/call mute`, `/call unmute` | Drop the microphone's audio while the call stays up. |
| `/call hangup` (`end`, `stop`, `off`) | Hang up. Speech already heard is still sent. |
| `/call status` | The call, its device and server, provider, model, turns sent and VAD settings. |
| `/call devices` | The microphones (Pulse sources) the session's server has, the chosen one marked. `device=` completes from them. |
| `/stt [ALIAS] [on\|ptt\|off\|cancel\|status\|key=value]` | Dictation, the same as a call but it never hangs up on silence. |
| `/ptt [ALIAS] [on\|talk\|send\|cancel\|off\|status\|key=value]` | Push-to-talk dictation. |

The agent gets one tool, `end_call`. It hangs up the session's voice input when the conversation
is over, or when what it hears is not meant for it.

## Native music input

On an audio-capable Responses model (including `gpt-6.3-astra`), use **read**
on a WAV, MP3, Ogg/Opus, FLAC, M4A, WebA or raw `.pcm` file. The model
hears a snapshot immediately after the tool result, without a new turn, a
microphone or playback. Standalone Pi uses the realtime-agent extension;
pi-daemon needs its audio-aware read. Audio reads take the whole file, not
lines. Use a shorter excerpt if the original exceeds 64 MiB or it won't fit
in 2 MiB as Opus. Raw reads assume signed 16-bit little-endian mono at 24 kHz.

For live input, start up to four independent streams per session. The daemon
runs one Durable background task per stream. Here is a main mix you can hear
and a separate cue only the agent hears:

```text
/audio loop "renders/latest mix.ogg" id=main sink=vsink_music chunk=30s
/audio stream id=cue chunk=10s
/audio stream list
/audio stream set cue chunk=20s backlog=90s send=queue overflow=latest
/audio stream stop main
/audio stream resume main
/audio off all
```

* **Routes.** Route music to the printed temporary Pulse sink
  `vsink_agent_stream_<agent>_<id>`. Pi listens to its monitor. Nothing
  goes to your speakers unless you route it there or specify `sink=`.
  Multiple players on one sink mix before capture. To hear a cue separately
  **and** in the main mix, use the main stream's printed sink as the cue's
  `sink=`. Avoid feedback. To use an existing source directly instead:
  `/audio stream source=vsink_music.monitor chunk=30s`. Use `server=`
  to override the Pulse server. Only send sources you intend the model to hear.
* **Loops.** `/audio loop drum.pcm rate=48000 channels=2 format=f32le`
  reads raw samples just ahead of playback, with no whole-file cache. Edit
  in place or atomically replace a render. Raw `.pcm` and `.raw` default
  to `rate=24000 channels=1 format=s16le`. A temporary raw read failure
  repeats the last block. For WAV, Ogg and other encoded files Pi watches
  for changes and swaps decoded buffers without restarting playback. Failed
  decodes leave the previous loop playing. Decoded buffers must fit 64 MiB
  (about 5m49s at 48 kHz stereo); raw loops have no such limit.
* **Timing.** Each steer identifies the stream, approximate UTC start time
  and exact half-open frame range on the 48 kHz stereo capture clock, including
  gaps for silence and pauses. Loops add an estimated playhead at capture end,
  completed laps, the frame position through which samples are already written
  and Pulse's reported latency. For raw audio these are source frames (one
  sample per channel); edit beyond the write position. The clock is not a
  measurement of downstream speaker latency. Capture counters restart with
  the recorder.
* **Control.** `/audio stream stop ID` stops sending chunks. A loop or
  listening route keeps playing; use `/audio stream resume ID` to listen
  again. A capture-only stream ends. `/audio off ID` closes a stream and
  its player (`/audio loop stop ID` for a loop). Omit the ID for a single
  stream, or use `all` explicitly. Disconnect external writers first: Pi won't
  remove a busy or replaced sink. Closing pi-client does not stop daemon
  streams. Standalone Pi stops on shutdown. Requires Pulse (`pactl`, `pacat`)
  and ffmpeg with libopus; the TUI uses audio-providers and realtime-agent
  together. The daemon uses voice.mjs.
* **Delivery.** Each stream has one rolling PCM buffer. `chunk=30s` is the
  default minimum, not a timer. Short turns do not flush a partial buffer.
  A shorter explicit backlog lowers the default to match. At idle the stream sends as soon as it has enough.
  While busy, `send=steer` (default) sends the entire pending buffer after
  tools or at the final answer; `send=queue` waits for the final answer.
  For example, ten tool rounds within 30s produce no clips with `chunk=30s`
  until at least 30s has accumulated. If the next boundary is at 36s, you
  get one 36s clip. Digital silence is skipped. Non-silent audio can start
  turns **even when idle**. `/audio stream list` shows the buffered duration,
  elapsed time and count; `notice=off` silences display-only send receipts.
* **Overflow.** `backlog=120s` caps the buffer. Both durations support 1–300s,
  with backlog at least chunk. Change these options live with `stream set`.
  * `overflow=latest` (default) slides the window and reports lost frames.
  * `overflow=steering` submits each full buffer as a steer even with
    `send=queue`. These may accumulate in the inbox. Already submitted clips
    remain there after stopping.
  * `overflow=interrupt` aborts the active turn at capacity **including
    running tools**. If other input is already queued the stream submits
    normally instead of aborting. Neither overflow mode guarantees lossless
    recording: a stalled encoder, an abort that takes longer than the next
    buffer, or a worker restart can still lose audio. Use a recorder for archives.
* **Cost and history.** The agent gets stereo Ogg/Opus (48 kbps); the player
  uses the original PCM. History holds references, not base64. Reads, streams
  and voice share one request budget across the active history, including
  cached turns. Copilot Astra accepts 1,398.1 seconds (23:18.1) in total;
  each clip must be under 20 minutes. There is no default clip-count cap.
  Encoded files are limited to 10 MiB per request on Astra and 8 MiB otherwise. Ogg and PCM voice clips are timed directly. Other formats may
  need ffmpeg; an unknown duration uses the whole time budget. Older clips
  revert to references in batches, and a clip too long on its own stays a
  reference. If the provider still rejects the combined audio, send a text
  follow-up after the warning. Only the newest audio is tried again, or
  none of the rejected audio if it was a single clip. New clips still work. A
  compaction model sees text only; note important listening observations in
  the conversation before the clips leave the recent-token window.
* **Storage.** A continuous stream uses about 21 MiB/hour. On daemons with
  audio retention, compaction frees temporary voice, stream and `read` clips once
  no chat or inbox in the session needs them. At the 1 GiB or 16384-item
  limit, the daemon can also drop the oldest inactive `audio_share` copies
  with a verified archive digest. Those old inline players expire; the
  archive in `ag audio` stays. Ordinary uploads, unarchived shares, and old
  unmarked files are not subject to this policy.

## Watching video

```
/video watch "first cut.mp4" id=film
/video loop animation.webm id=motion chunk=10s
/video stream latest.mp4 id=live chunk=30s send=queue
/video list
/video stop film
/video resume film
/video off all
```

Use GPT-6.3 Astra, the model that takes video. `read` accepts MP4, MOV, M4V,
MKV, WebM, AVI and MPEG. For video, `offset` and `limit` are **seconds**,
defaulting to the first 300 seconds. For instance,
`read({path:"cut.mp4",offset:45,limit:8})` looks at 45–53s. Source files can be
up to 512 MiB. No player opens. An agent on another model can ask Astra with
[`video_describe`](durable-media.md#video_describe).

- **watch** sends successive windows of a file once. **loop** starts over
  at the end. **stream** follows a filename: publish complete playable
  segments by atomic rename over that path. Start it before the first
  segment arrives if needed. A fast producer can supersede intermediate
  segments; this is not a recorder. No camera, desktop, network URL or
  microphone is opened. Audio comes from the first embedded sound track.
- **Delivery.** The first window is ready as soon as it decodes, then
  file time paces the next windows. `chunk=30s` by default (1–300 whole
  seconds). Only one window waits for the agent. `send=steer` can deliver
  after tools or an answer; `send=queue` waits for an answer. Either can
  **start a turn while idle**. Slow agents slow file playback. `notice=off`
  suppresses send receipts. Up to four named watches, independent of audio
  streams. Stop pauses; off ends the task. A daemon watch survives client
  disconnects. Standalone Pi stops on exit.
- **Fidelity and cost.** Astra gets the frames with their times, and stereo AAC
  sound, through the API's own `video_read`. A window is up to 160 frames and
  some 16,000 tokens. A shorter one has more frames a second (up to 24, or the
  video's own rate) and then larger frames, up to 1280x720: a 30s chunk is 5 a
  second at 480x270, and 5s is 24 at about 560x310. A request holds up to 8 MiB
  of frames; older windows drop out of it in batches. Sound shares the existing
  audio budget. Stored text references replay the same snapshot, never a re-read
  of an edited source file. The first video in a conversation resends its prompt
  once, because the API wants the tool declared.
- **Older clips.** Clips from before native video stay the 3×3 contact sheets
  they were sent as. `/video` needs a pi-daemon that hands over native video,
  and says so when it is older.
- **Retention.** Derived frames and sound are temporary, including silent
  clips with no sound track. Compaction sweeps past windows outside active
  branches; an ordinary permanent upload is not demoted. Standalone Pi
  isolates the video cache per session (1 GiB on disk, 96 MiB in memory
  for unsaved sessions). Source files and external archives are untouched.
  Requires ffmpeg and ffprobe with fd support, MJPEG and AAC.

### Reclaiming pre-retention sessions

Run `python3 scripts/mark-legacy-audio.py PATH_TO_SESSION` on the host to
audit a session without waking it. With pi-daemon **stopped**, repeat with
`--apply-offline` to mark eligible sidecars. The script checks exact read
results, recorder submission IDs and independent archive copies (use
`--archive DIR` for a custom audio root). Any other reference protects a
duplicate. It never deletes media or edits the database. The next compaction
or quota check does normal collection across all active histories and inboxes.
The audit reports candidates, not guaranteed freed space.

## Settings

Settings belong to each session. They are saved in the session's document and come back after a
restart:
- **Microphone:** `device=` (or `source=`, the Pulse source) and `server=` (the Pulse server).
- **STT, as TUI `/stt`:** `provider=`, `model=`, `language=`, `endpoint=`, `daemon_url=`,
  `energy=`, `insert=<ms>` (VAD insert-silence threshold), `commit=`, `min_speech=`, `timeout=` and the Azure auth keys.
- **Insert mode (`insert=auto|audio|transcription|both`):** what gets inserted to trigger the user
  turn (bd-6d0132). Also accepted as `voice_insert=` or `audio_input=`; a numeric `insert=` keeps
  its existing meaning as the VAD insert-silence threshold in ms.
  - `auto` (the default): sends raw audio (`audio`) when the session's active model natively
    understands audio over the Responses API (starting with `gpt-6.3-astra`, models declaring
    `"audio"` in `input`, or patterns in `agentUtils.voice.audioModels` / `PI_VOICE_AUDIO_MODELS`),
    and `transcription` on other models.
  - `audio`: skips STT on the critical path, encodes the captured clip (Ogg/Opus 24 kbps via
    `ffmpeg` when available, with WAV fallback), stores it in the session media store, and submits
    the attachment block directly as the user turn. When `transcript_notice=on` (the default), a
    background transcription is shown as a display-only notice (`🎙 …`) that never enters model
    context or disturbs the prompt cache.
  - `transcription`: classic STT-only text user turns.
  - `both`: attaches the raw audio clip alongside the transcript text in the user turn.

  settings.json `agentUtils.voice.insert` (or `PI_VOICE_INSERT`) sets the default for every
  session; `agentUtils.voice.transcriptNotice` (or `PI_VOICE_TRANSCRIPT_NOTICE`) controls the
  display-only transcript notice; `agentUtils.voice.audioModels` (or `PI_VOICE_AUDIO_MODELS`;
  `none` disables defaults) overrides the audio-capable model allowlist. On an older pi-daemon
  without session media bridges, `audio` degrades cleanly to `transcription`. Works the same on
  local `/stt` and `/ptt` (uploading via `/chord` `session.putMedia` in pi-client, or rewriting
  stored local clips in `before_provider_request` in standalone TUI Pi).
- **Delivery:** `send=steer|followup|interrupt` (`deliver=` is the older name). How a finished
  turn reaches an agent that is still working:
  - `steer` (the default): at the agent's next step, between tool calls.
  - `followup`: only after the agent's whole turn, however long.
  - `interrupt`: stop the agent's turn, then send. The session's background work goes on.

  settings.json `agentUtils.voice.send` (or `PI_VOICE_SEND`) sets the default for every session.
- **Call:** `mode=vad|ptt` (what `/call` starts in) and `hangup_after=5m|off`: how long a call
  stays up with no speech from either side. Your speech and the agent's (from `tts.mjs`) both
  count, and a reply that is still playing keeps it up.

An empty value (`server=`) removes a session's own setting. A value is checked before it is kept.
A `device=` the session's Pulse server does not have is refused, with the names it has; when the
server cannot be asked (`pactl` fails), the name is kept as given. The Nix package records
`pactl` beside `pacat`.

## Call entry and exit

A profile can supply defaults in `settings.json` under `agentUtils.call`:

```json
{ "thinkingLevel": "low", "muteSinks": ["vsink_music"] }
```

Without these settings the extension does not change thinking or the mixer. A session's
`/call settings` choices take precedence. Changing them while speaking affects the **next**
call. `/call status` shows the current call's preferences. `/stt` and `/ptt` dictation
do not enter call mode; `/call ptt` does, including between presses.

With a pi-daemon that supplies the call bridge, the conversation's background prompts wait
while a call is active. User speech, typed input and controls remain live. Periodic tasks
skip missed ticks; a stopped or replaced schedule does not fire when the call ends. This
also covers scheduled commands. The hold is independent of TTS. The daemon caps thinking
per call (`off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `inherit`), never raising a
lower level. The caller's normal preference is not overwritten. Older hosts still handle
speech and the mixer but do not implement the hold or thinking cap.

Select up to 16 exact Pulse **sink names**, not sources, indexes, patterns or shell commands.
The worker uses `pactl` on the call's Pulse server (the capture server, otherwise speech's
server or the local default). It skips the call output, a microphone's monitor sink,
missing and pre-muted sinks. Calls in one worker sharing that server share mute ownership.
A manual unmute relinquishes ownership; the worker follows sink changes by subscription,
not a timer. Before restoring, it checks both name and index and that the sink is still
muted. It never changes volume, source mute or default devices. A missing or unreachable
server does not prevent calls. Restoration is best effort: a server that stays unreachable
at hang-up or a killed worker may require a manual unmute.

The voice task owns the call, not a connected observer. Closing a client does not hang
up a call for other clients. Hang-up, `end_call`, silence, capture disconnect, startup
failure, task cancellation or switching back to dictation release the call. Muting the
mic and cancelling just one push-to-talk utterance leave the call active.

## Aliases: settings for one call

Aliases in settings.json `agentUtils.voice.aliases` name a whole voice setup. The older
`agentUtils.call.aliases` still works; `voice.aliases` wins on a name in both.

```json
"voice": {
  "send": "steer",
  "aliases": {
    "bt": "source=source.bluetooth sink=vsink_agent_call pan=0",
    "phone": "source=source.phone sink=vsink_agent_call pan=0"
  }
}
```

`/call bt` starts a call with them, and `/stt bt` and `/ptt bt` dictation; the TUI's and
pi-client's local `/stt bt` and `/ptt bt` use the same aliases. An alias's settings last only
while it runs. After a hang-up (by you, by `end_call`, or on silence) or `/stt off`, the session
is as it was: its own `/call` settings and its own `/tts` settings, nothing to reset by hand.
Settings typed after the alias go over it (`/call bt pan=0.3`). An alias may also set `mode=`,
`send=`, `hangup_after=`, `model=` and any other `/call` setting. An alias cannot be named after a
voice word, such as `status`.

Three settings are for the agent's speech during the call. `tts.mjs` reads them for the session
while the call is live:
- `sink=`: the Pulse sink the agent's replies, narration and spoken choices play on. It takes
  precedence over `/tts focus` and `/tts solo` for the call.
- `pan=`: -1 (left) to 1 (right). Use `0` (centre) when you are talking to one agent.
- `tts=on|off`: speak the agent's replies during the call even if `/tts` is off. It is on by
  default once `sink=` or `pan=` is given, as `/tts sink=` turns `/tts` on.

`sink=` and `pan=` can also be typed on a plain `/call`, `/stt` or `/ptt`, or on a live one to
change them. They always last for that run only. During a call, `/tts sink=` changes the session's own sink for after the call and says so; `/call sink=NAME` moves the call's speech. Other settings typed without an alias are kept for the session, as
before. `/call status` and `/tts status` show the call's own settings while it lasts.

Defaults come in order:
1. settings.json `agentUtils.stt`, including the Azure auth it shares with `tts`;
2. then the worker's environment (`PI_STT_*`, `PI_RT_LOCAL_VAD_*`, `PULSE_SOURCE`, `PULSE_SERVER`);
3. then the session's values.

A session's values are an overlay passed to its own processes; `process.env` never changes.

Each session records with its own process:
- **Nix package (Linux):** the package's `pacat --record` with `--device` and `--server`.
- **`PI_RT_RECORD_CMD`, or the TUI's default recorder:** run with the session's environment.

Any number of sessions can hold calls at once, on the same or different microphones.

## State and clients

A session's settings and call are one Durable session document, `agent-utils.voice`:
- the call's kind and mode;
- its phase: listening, on-air, transcribing, armed or muted;
- turns sent, the words heard so far, any error;
- and the last call's outcome.

Each turn is submitted with the request id `voice:<task>:<n>`, so a turn retried after a restart
is not sent twice. The call is a Durable background task, which resumes at startup.

**Over AHP.** A client that follows the session and sees none of its documents (Culture) has the live
call in the session's UI slots, `_meta["pi-daemon/ui"].slots.call`:
`{ kind: "call", mode, phase, muted, open, alias, startedAt, error }`. It is written with the
document and goes when the call does, however that ends. `open` is true while the microphone's sound
arrives, so a client can say it is listening when it is. Dictation has no slot, and nothing that was
heard is in it.

[`extensions/durable/voice-client.js`](../extensions/durable/voice-client.js) is the client part
for pi-client: list it in `client.extensions`. It follows the focused session's document and shows:
- the TUI's speech chip (`🎙 CALL`, `STT` or `PTT` and its phase), which the editor chips draw;
- a status line, such as `☎ call · vad · on-air · mic @ tcp:mac:4713 · 2 sent · “what is being said”`.

Every client of a session shows the same call. With no call live, the chip is left to the local
`/stt` and `/ptt`.

**The meter.** While the focused session has a live call, `voice-client.js` samples the call's
microphone itself, from the Pulse source and server in the call's document. It opens a listener of
its own, named `/meter:<session>`, beside the daemon's: nothing streams from the daemon, and the
call's own recording is not touched. The chip then shows the level as the local `/stt` does. A
server this machine cannot reach shows no meter (and is not retried for 30 seconds), nor does a
call on the daemon's unnamed default server, which may be the daemon's own machine. Turn it off
with settings.json `agentUtils.voice.clientMeter: false` or `PI_VOICE_CLIENT_METER=0`.

**Ctrl-Space** in pi-client controls the daemon's call while the focused session has a live one:
with no local voice mode on, `realtime-agent.js` offers the press first, `voice-client.js` takes
it and sends `/ptt talk`, which toggles that call's push-to-talk. With no live call, and in TUI
Pi, Ctrl-Space is the local push-to-talk, which records this machine's microphone into the
editor.

## Names in the mixer

Every stream says whose it is, so a Pulse mixer (pavucontrol, `pactl list source-outputs`) shows
who listens and who speaks. Each name is a kind and the session's name, or a short session id
when it has none:
- **Listening:** `/call:harbour`, `/stt:harbour`, `/ptt:harbour` (the daemon's microphone),
  `/meter:harbour` (pi-client's meter), and `/stt:…` or `/ptt:…` for the local `/stt` and `/ptt`.
- **Speaking:** `/tts:harbour`, `/narrate:harbour`, `/choices:harbour`.

pi-daemon sessions read their name from the catalog (`/name`, or the session's catalog name);
TUI Pi from its session name.
