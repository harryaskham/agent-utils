# Automatic assistant TTS and tool narration

Agent Utils separates two voice-output modes:

- `/tts` reads finalized plain assistant text verbatim.
- `/narrate` uses a cheap model to produce one-line first-person summaries before
  and after complete tool-call batches.

Neither mode requires the agent to call the `speak` tool.

pi-daemon sessions get the same modes, plus `ask_user` choice audio, from a Durable module; see [agent audio in pi-daemon sessions](durable-tts.md).

## Machine-wide speech feed

Every `/tts` and `/narrate` speech request appends its full text (including spoken prefixes/suffixes) to `~/.local/state/agent-utils/tts/speech.jsonl`, separate from the disposable PCM queue. `XDG_STATE_HOME`, `PI_AGENT_UTILS_STATE_DIR`, and `PI_TTS_FEED_PATH` can override the producer destination. Each JSON line contains a timestamp, kind, agent/session identity, host, PID, cwd, and text. Embedded newlines are escaped so each request occupies one physical line.

```sh
tail -F ~/.local/state/agent-utils/tts/speech.jsonl
# Global multi-node view using the packaged Rust CLI:
ag tts tail
# Readable local text view (requires jq):
tail -F ~/.local/state/agent-utils/tts/speech.jsonl | jq --unbuffered -r '"\(.timestamp) [\(.kind)] \(.session): \(.text)"'
```

On first write to a missing durable feed, an existing queue-adjacent `speech.jsonl` is copied once atomically. The legacy file is retained because old Pi processes may still write there; reload them to use the new path. Existing durable feeds are never overwritten or repeatedly merged. See the [`ag` guide](../ag/README.md) for fleet configuration and durable image storage.

Set `PI_TTS_FEED_ENABLED=0` to opt out of this durable feed. `PI_INCOGNITO=1` always suppresses it, including legacy-feed migration, even if the individual feed flag is enabled. This does not delete existing history. Incognito also bypasses the shared speech queue and image archive; see [private choices](choice.md#localprivate-spoken-choices).

This is a **request feed**, not proof of completed playback: failed, interrupted, or superseded speech remains in the log. Appends do not acquire the queue lock or add polling. Logging errors warn once per session without preventing speech. New files are owner-only (`0600`). Text may contain sensitive project content; the feed stays local, is append-only, and is not pruned by PCM queue cleanup. Operators can archive or remove it when desired; subsequent requests recreate it.

## Pulse identities and node-wide mute

Pulse client and stream names identify the speech source: `/tts`, `/narrate`, `/read`, and `/choices`. Narration shares voice/backend settings with TTS, but does not inherit its client name.

`ag tts mute` / `ag tts unmute` set a machine-wide runtime policy for all four types on all enabled configured nodes. Use `ag --host NAME tts mute --narrate --choices` or `ag --local tts unmute --read --tts` for narrower control. `ag tts status` shows policy without changing it. Muted audio is stopped/discarded, not replayed after unmute; per-session settings, narration text and this request feed remain unchanged. Updated extensions observe `~/.local/state/agent-utils/tts/mute.json` without idle polling. See [runtime speech control](speech-runtime-control.md).

## `/tts`: verbatim assistant messages

```text
/tts                 # enable
/tts off
/tts status
/tts voice=MAI-Voice-2.1-Flash speed=2 style=hopeful styledegree=1.5
/tts voice=reverb            # a voice by one word, as `tts --voice reverb`
/tts --harry            # Harry embedding, retaining this session's stereo pan
/tts prefix='Agent: ' suffix=' End.'
```

**A voice by one word.** `tts voices` lists the words (`~/.config/tts/voices.yaml`), and
`/tts`, `/narrate` and `/read` take them as `voice=`. A word stands for a provider, a
voice and how it speaks; other settings on the same line win over it, and the session's
speed stays unless the voice has one. What a voice brought (its speed, language, pitch
and style) goes when the voice does. A voice with a server of its own is sent the key
that its `api-key-env` names, or none, never the usual one. A `finish` applies only to
the `tts` command. To leave such a voice, name another, or give `provider=` too. Any
word that isn't listed goes to the provider as it is.

The extension listens to Pi's `message_end` lifecycle and joins only assistant
content blocks whose type is `text`. Thinking/reasoning blocks and tool-call
arguments are never spoken as verbatim assistant text. Each finalized message is
spoken exactly once. One malformed-output guard runs before priority decisions,
the feed and speech: after 64 or more consecutive line breaks, trailing padding
or a simulated user turn (a User or ユーザー heading followed by a timestamped
prompt or A2A envelope) is discarded. Even without a gap, the same prompt
under three user headings with distinct timestamps ends the spoken answer
before those turns and any leading A2A envelope. A single trailing lowercase
`user` turn after a completed sentence and three blank lines is also excluded
when it ends in a timestamped prompt or a timestamped A2A task envelope and
one line of message text. Ordinary quoted examples and long gaps
between paragraphs are preserved. The chat transcript is unchanged.

Synthesis and playback reuse `/read`'s first-party Azure, OpenAI-compatible, daemon and command providers. See [native speech providers](speech-providers.md) for `provider=daemon`, central playback, token rotation, direct OpenAI, and the remote cancellation limitation. The unchanged **Azure defaults** are:

- provider `azure`
- voice `MAI-Voice-2.1-Flash`
- embedding `0daec43c-911f-4529-820a-16dab73630d3`
- language `en-GB`
- speed `2`
- optional style/styledegree
- `AZURE_SPEECH_ENDPOINT` / `AZURE_SPEECH_API_KEY`
- Pulse output through `$PULSE_SERVER` and `$PULSE_SINK` / `@DEFAULT_SINK@`

The command accepts the same voice, embedding, language, endpoint/key, and
playback key/value settings as `/read`. Optional `prefix` and `suffix` wrap only
the text sent to speech synthesis. They support safe shell-style environment
expansion, for example `/tts prefix="$AGENT_ID"`; command substitutions are never
executed. `PI_TTS_PREFIX` and `PI_TTS_SUFFIX` override durable values. Editor-only delay/on-send settings remain
owned by `/read` and are rejected by `/tts`.

The local Pulse client/stream is named `/tts`. There are two separate decisions:
- **Within one session**, `/tts interrupt=false` lets each local line finish before the next plays. Contextual rewrites can prepare concurrently; synthesis and local playback remain serial. This covers both `/tts` and `/narrate`. `interrupt=true` replaces pending and playing speech on the next line. The session setting overrides `PI_TTS_INTERRUPT`, then `agentUtils.tts.interrupt`, then for local playback `TTS_SELF_INTERRUPT` (default true). A remote playback daemon queues by default and retains its own ordering. Off, mute and shutdown still cancel the corresponding work; older remote daemons may not support cancellation.
- **Across sessions**, the optional TUI machine queue schedules local audio if loaded. The pi-daemon audio extension normally plays directly through the backend (such as `pacat`); it is not itself a TTS playback daemon. Neither path blocks agent turns.

`/tts status` shows the path (`direct`, `machine-queue`, or `daemon`), replacement policy, pending count, and session-local outcome counts. `last:tts/playback/failed` distinguishes a player failure from `replaced`, `stopped` or `muted`. For PCM, compare `audio` (synthesized duration) with `elapsed` (time awaiting playback, including any machine queue wait). `lastPlayerError` retains the most recent direct child exit failure, with `afterWrite` from the parent’s final pipe write to child exit when available. A drain timeout means the completion acknowledgement didn’t arrive in time; even the full line might have played. A successful return does not guarantee audible output. These counters retain no text and reset when the controller is recreated.

`/tts` is off by default. Avoid enabling legacy `speak-replies` simultaneously,
since it is a separate historical auto-speech surface.

For the Azure provider, at `session_start`, `/tts`, `/narrate`, and spoken interactive choices hash Pi's stable session ID to choose
one voice from `agentUtils.tts.voices` and one constant-power stereo position
within `agentUtils.tts.panRange` (default `-0.9..0.9`). The assignment remains
stable for the session and differs independently across sessions. The built-in
pool uses MAI-Voice-2.1-Flash with the same persona order and quarantine
exclusions as the prior Cacophony pool; the version update is not a live synthesis receipt. `PI_TTS_VOICES`, `PI_TTS_PAN_MIN`, and `PI_TTS_PAN_MAX` override policy.
These three surfaces therefore retain the same audible identity for one session. `/read` deliberately remains the fixed embedded Harry voice used for editor readback and is not rotated or panned.

Start Pi with `--harry`, or run `/tts --harry` or `/narrate --harry`, to retain
the session's stereo position while selecting the shared `MAI-Voice-2.1-Flash` default with Harry's
`0daec43c-911f-4529-820a-16dab73630d3` embedding.

### Focus and solo output

`/tts p0` … `/tts p3` are shorthand for `/tts sink=vsink_agent_tts_p0` … `_p3`, the phone's per-agent speech sinks: the session's speech moves there (and speech turns on, as with any `/tts key=value`). There is no `/tts p0 off`; `/tts sink=…` or another `pN` moves it again.

`/tts focus` toggles the shared `agentUtils.tts.focus` output overlay; `/tts focus on|off` is explicit. `/tts solo on|off` routes the session to a named Pulse virtual sink, cleaning up only a sink this session created. Both affect TTS, narration, readback and choices without enabling those features or changing their normal settings. Solo takes precedence over focus. Focus sinks are retained; solo cleanup waits for admitted playback to settle. These modes are local-Pulse-only, not daemon-owned playback. See [focus/solo routing](speech-output-routing.md) for configuration, ownership and switching boundaries.

### Local command playback

`/tts command=...` selects the command provider. `/narrate` uses that same
provider and command, including its own effective speed/style overrides.
`/read command=...` independently configures editor readback.

```text
/tts command='termux-tts-speak -r "$PI_TTS_SPEED" "$@"' speed=1
/narrate on
/read command='termux-tts-speak -r "$PI_TTS_SPEED" "$@"' speed=1
/tts provider=azure
```

Commands run with `sh -c`; the entire utterance is one positional argument
(`$1`, or quoted `"$@"`). Speech is never interpolated into shell source.
Commands are trusted operator code: pipes, redirects, and shell expansion work.
Shell variables in `command=` are preserved until playback. Exported variables:
`PI_TTS_SPEED`, `PI_TTS_VOICE`, `PI_TTS_LANG`, `PI_TTS_STYLE`,
`PI_TTS_STYLEDEGREE`, `PI_TTS_EMBEDDING`, `PI_TTS_PAN`, `PI_TTS_KIND`, and `PI_TTS_STREAM_NAME`. Pulse-aware commands also receive source names through `PULSE_PROP`; commands with explicit `pacat --client-name` / `--stream-name` flags should use `"$PI_TTS_STREAM_NAME"` for those values. Unset optional
values are empty strings. Local providers interpret these values themselves;
Azure voice names, embeddings, pan, and PCM backend settings are not automatically
applied to a local engine. Configured Pulse server/sink are passed through.

The command owns playback: **no audio output file or PCM stdout is required**.
Stdout is discarded; nonzero exit reports a bounded stderr tail. Commands should
block until playback finishes. If an engine launches asynchronous playback, use
a blocking wrapper; terminating a process cannot necessarily stop audio already
handed to an external service. Cancellation terminates the shell's process group
on POSIX, escalating to SIGKILL after a short grace period.

With the queue extension loaded, command playback (including `/read`) holds a
machine-global queue slot until exit. Skip, clear, and concurrency controls still
work. Duration is unknown, so a command cannot trigger end-of-utterance timed
overlap. Only its originating session executes the command; speech, shell source,
and environment are kept in memory rather than serialized into the spool. Pending
command jobs do not survive the originating process exiting. Reload **all** queue
workers after updating; older workers only understand PCM jobs.

Startup configuration accepts `PI_TTS_COMMAND` or `agentUtils.tts.command` in
settings.json; a command selects the command provider unless a provider is also
specified. `provider=command` (alias `local`) can explicitly select it. Runtime
`/tts` settings survive session restart through the existing session override path.
This provider covers `/tts`, `/narrate`, `/read`, and spoken interactive choices,
but not Realtime audio. Choices inherit startup TTS settings (environment/settings),
not subsequent `/tts` runtime overrides.

#### Speech-only, without queue or session persistence

Load the two extension files directly from a checkout rather than loading the
whole package manifest (which includes the queue and other extensions):

```sh
PI_TTS_COMMAND='termux-tts-speak -r "$PI_TTS_SPEED" "$@"' \
PI_TTS_SPEED=1 \
pi --no-extensions --no-session \
  -e /path/to/agent-utils/extensions/read-aloud.js \
  -e /path/to/agent-utils/extensions/tts-narration.js
```

Then enable `/tts on`, `/narrate on`, or `/read on`. Without the queue extension,
commands execute directly and create no queue artifacts. Environment-supplied
commands are not copied into runtime overrides; `--no-session` disables Pi's
session-file persistence. This does not control shell history, terminal logs,
or logs created by the invoked program. Runtime `/tts command=...` **is** stored
in session overrides when session persistence is enabled.

### Durable settings

Both modes support the standard `env > settings.json > default` precedence.
`settings.json` is immutable startup policy. Every `/tts` and `/narrate`
`setting=value` change—including voice, model, speed, affixes, and narration-text
policy—is a runtime-only override, just like `on|off`; commands never rewrite the
file. Environment overrides are also runtime-only, and API keys are never
persisted. To change the next startup, edit the corresponding `agentUtils` slice
explicitly.

```json
{
  "agentUtils": {
    "tts": {
      "enabled": true,
      "provider": "azure",
      "voice": "MAI-Voice-2.1-Flash",
      "voices": [
        "en-US-Harper:MAI-Voice-2.1-Flash",
        "en-US-Iris:MAI-Voice-2.1-Flash",
        "en-US-Jasper:MAI-Voice-2.1-Flash"
      ],
      "panRange": { "min": -0.9, "max": 0.9 },
      "lang": "en-GB",
      "speed": 2,
      "embedding": "0daec43c-911f-4529-820a-16dab73630d3",
      "style": null,
      "styleDegree": null,
      "backend": "pulse",
      "device": "@DEFAULT_SINK@",
      "prefix": "",
      "suffix": ""
    },
    "narrate": {
      "enabled": true,
      "model": "github-copilot/gpt-6.1-terra",
      "speed": 2,
      "style": "excited",
      "styleDegree": 1.6,
      "textEnabled": false,
      "reasoningSummaries": true,
      "prefix": "",
      "suffix": ""
    }
  }
}
```

Credentials remain in `AZURE_SPEECH_ENDPOINT` / `AZURE_SPEECH_API_KEY`; Pulse
server/sink environment overrides remain available. `PI_TTS_BACKEND` overrides
the TTS backend specifically; `PI_RT_AUDIO_BACKEND` no longer leaks into `/read`
or `/tts`. If TTS backend is `auto`, configured Pulse routing selects `pacat`,
otherwise it resolves to a local platform backend instead of erroring. Persisted `enabled: true`
activates the corresponding hook immediately when the extension loads.

The same `agentUtils.tts` slice is resolved by `/read`, automatic `/tts`,
realtime spoken replies, and spoken choices. Agent Utils does not expose an
agent-callable `speak` tool; speech is controlled by those explicit runtime
surfaces instead. `PI_CASCADE_*` / `PI_TTS_*` environment values override this
slice, followed by shared built-in defaults. These direct surfaces share
interruptible `/tts` playback where applicable; credentials are still never
read from settings.

### Priority filtering

`/tts priority p1` lets urgent lines and important outcomes through, without turning
speech on or off. `/tts priority` lists the criteria and examples, `/tts priority default`
clears the session override, and `/tts status` shows the threshold and last decision.
The same setting is in **Switchboard → Speech → Priority threshold** and
`ag switchboard set -a AGENT --priority p1`. Like other key/value settings,
`/tts priority=p1` also enables TTS. **`/tts p1` is still a sink shortcut.**

| Speak through | Also includes | Example |
|---|---|---|
| P0 | Urgent or time-sensitive alerts and direct requests to act | Please sign in so I can continue. |
| P1 | Final answers, decisions for the listener and changes they can use | The fix shipped and all tests passed. |
| P2 | Useful intermediate results, findings and changes of plan | I found the source of the delay. |
| P3 (default) | Everything, including routine checks and coordination | Checks passed and I updated the ticket. |

Judge what changed for the listener. A successful check can still be routine.
To set a shared cutoff, change `agentUtils.tts.priority.threshold` to `"p1"`
in the shared settings. Once reloaded, all sessions without an override use
it for both `/tts` and `/narrate`. Per-session commands are only needed for
exceptions. Look for `priority:p1 (settings` in `/tts status`.

During a live `/call`, the call conversation’s `/tts` replies pass at P3 without
waiting for classification, including short answers. Their feed rows show the
effective P3 threshold. This does not enable speech by itself or bypass mute.
`/narrate`, dictation (`/stt` or `/ptt`), and other conversations keep the usual
cutoff. Hang-up leaves the saved settings and session overrides unchanged.

To label updates even when all are allowed, set `agentUtils.tts.priority` in
`settings.json`. Example arrays replace the examples of just those tiers.
Standalone installs with neither this object nor a session selection send no
priority requests. The host needs a classifier in Pi's model registry, for
example `github-copilot/microsoft-decision-1` or `typesafe/jev-latest`.

```json
{
  "threshold": "p3",
  "model": "github-copilot/microsoft-decision-1",
  "timeoutMs": 1500,
  "examples": {
    "p0": ["Please approve the deployment now.", "Your meeting starts in five minutes."],
    "p1": ["The fix shipped and all tests passed.", "Which colour do you prefer?"],
    "p2": ["The import works now; the export still needs work.", "I found the source of the delay."],
    "p3": ["Checks passed and I updated the ticket.", "I’ll check the logs next."]
  }
}
```

The classifier receives the original `/tts` or `/narrate` line before affixes
(first and last 2,000 characters if long) plus up to four recent user messages
or speech candidates, capped at 400 characters each. This context stays in
memory, not the feed or session settings. Tool results and attachments are not
included. Spoken choice prompts retain their independent Questions switch.

At P3 the classifier runs alongside playback unless a rewrite profile needs the tier. Stricter thresholds check first:
a filtered line never starts a rewrite, style lookup or synthesis. If the
classifier is missing, times out or returns an invalid choice, the line passes
as unclassified. Both the CLI and the TTS tab show the original line and
decision, e.g. **P2 · filtered at P1**. Passed means eligible, not confirmation
that audio played. JSONL adds `priority` (`p0`–`p3` or `unknown`), `threshold`
and `filtered`. An unclassified request can also include `priorityFailure`:
`unavailable` (no classifier), `timeout` (local deadline), `error` (provider
error or exception), or `invalid` (no usable choice). Only the category goes
into the feed and last-decision status, not the provider response or error
text. Older records omit the reason. Existing feed privacy controls still apply.

### Rewriting lines before they are spoken: rewrite profiles

A rewrite profile selects a pipe, a contextual model or a priority map for each admitted line. Agents write URLs, commit hashes, IDs, units and timestamps,
which a voice reads out character by character or gets wrong. A profile can
turn them into words (tools' `speech`), have a model summarise the line, or
say it some other way. Profiles are named in settings, and each session picks
one:

```json
{
  "agentUtils": {
    "tts": {
      "rewrite": {
        "profile": "adaptive",
        "profiles": {
          "adaptive": {
            "routes": { "p0": "tts-friendly", "call": "tts-friendly", "*": "tts-friendly-contextual" },
            "command": "speech"
          },
          "tts-friendly-contextual": {
            "model": "gpt-6.1-terra",
            "timeoutMs": 20000,
            "command": "speech"
          },
          "summary": {
            "command": "pi -p --no-session -nt -ne -np -ns -nc --model github-copilot/claude-haiku-5.5:off --system-prompt 'Turn this coding agent message into one or two short spoken sentences.' 'Message:' | speech",
            "timeoutMs": 15000,
            "description": "a model's one-sentence summary"
          },
          "prefix": "{ printf '%s: ' \"$PI_TTS_SESSION_NAME\"; speech; }"
        }
      }
    }
  }
}
```

| Profile | Where it comes from | Said for `merged https://github.com/a/b/pull/1 as 5eefb915` |
|---|---|---|
| `off` | built in | the line as written |
| `tts-friendly` | built in: tools' `speech` | merged github.com/a/b/pull/1 as five E E F |
| `adaptive` | priority map in settings | P0 and live call replies use rules; otherwise contextual |
| `tts-friendly-contextual` | model in settings | uses the matching local commit title when available |
| `summary`, `poetry`, `prefix`, … | `profiles` in settings | whatever the pipe prints |

With `speech` 0.4, paths and slash-separated lists keep all their parts.
Plain URLs lose only the HTTP(S) scheme, so the voice provider gets the query
and fragment too. Use Markdown links to speak just the label. Commits are
spelled out to four characters, including leading zeroes.

**Priority maps.** A `routes` object selects a named profile by the classified
tier (`p0`…`p3`), not the threshold or sink. Live call replies use the optional
`call` key immediately, without waiting for classification. The required `*`
handles everything else, including unclassified lines and `/tts preview`.
Targets must be direct profiles, not other maps. Invalid maps use their
`command` (also the compatibility path for older clients). With the example
above, select `/tts rewrite tts-friendly` for rules only, or `/tts rewrite haiku`
for a configured poem on every line. Neither goes through the map.
`/tts rewrite default` restores automatic selection.

**Contextual rewrites.** A `model` profile sends one non-streaming request to
`OPENAI_BASE_URL/responses` using the session's `OPENAI_API_KEY`. It requests
only `{"rewritten_text":"…"}`, checked when it arrives (a strict response schema
made each edit several times slower), with tools disabled and `store: false`. No agent turn, browsing, PR queries or history fetch. The
stable instructions include examples for reading tallies versus paired values.
The input separates the original line from up to four recent text snippets
(the same bounded context as priority), without tool results or attachments.
Numeric merge revisions are recognised both in a linked PR announcement
and in a revision table. If the same unmapped commit occurs twice, the
editor must keep its four-character prefix twice. A numeric revision can
also lead a scored platform test report or a batch confirmation followed
by release validation. A batch number alone is not a revision cue.
An explicit release-owner integration, a bead-linked patch going into
a named batch, or a leading revision with isolated test results can
identify a numeric commit. Keep recursive globs, Bazel targets and MP4
filenames literal. Expand standalone six-digit UTC tags before validation.
Marked task identifiers (including grouped OSWorld paths), message IDs,
checksum fragments and file globs stay literal. They are excluded from
commit title lookups and checked in order after editing, so a task ID
cannot turn into a four-character commit in a mixed evaluation report.
A main-branch range with a commit count and PR list identifies both
revisions, even when both are all digits. A bare numeric arrow is not
enough. In evaluation reports, “1st” immediately after a marked task ID
means one step; a normal ordinal stays unchanged.
Keep recursive directory globs such as `harbour/**` intact. Distinguish
shard labels from paths and dates, including HAB tail runs and lists of
approved shards. Preserve both endpoints of each range. Calc task IDs stay
whole even when a later commit has the same short spelling. Step counts,
target confidence scores and pending task lists also identify evaluation
IDs. A merged PR and its work item or an independent test result on that
PR can identify a numeric revision. Status codes after a determiner (“some
404s”, “no 403s or 429s”) are responses, not seconds. UUIDs are left out and
their label kept. Evaluation IDs in a table’s task column stay whole. A six-octet hardware address stays
literal, even if one octet looks like a duration. A clock range in a
table can abbreviate the final seconds (`07:54:07–17`). Film
cues use elapsed minutes and seconds rather than clock times. A transient 503 is a response, not 503 seconds. Vote
and night counts keep their denominators in comparison tables. Evaluation
reports distinguish scores from stop counts and step totals. A Radeon
890M keeps its model letter; 890M tokens is a quantity. The rules
repeat the build prefix when a Merlin report shortens the second endpoint.
Preserve route placeholders such as `/visits/{visit_id}/brief` and
slash-separated pipeline lists literally. A GET brief or hosted Web status
plural means responses, not seconds; an explicit wait remains a duration.
Treat explicit point totals and weighted scores as fractions, but not build
IDs or service references like `svc-hab-151/152`. A shard position is
not a calendar date. In a transcription-error column, `13 → 20 / 50`
shares its denominator: 13 of 50 to 20 of 50.
A job label can accompany either a shard number or a pipeline/build ID:
`3/18` can mean shard 3 of 18, but `649/5434624` stays a single reference.
Elapsed deployment comparisons expand `PT75M` to 75 minutes. The
preobserve gate report gives calls and sends, not a success fraction.
A thread count paired with memory is two measurements, not a fraction.
Shard labels take only one “shard”, and shortened clock windows repeat
the minute without inventing a time zone.
For all-digit main revisions, check each mention against its own branch,
merge or paired-revision context. A job or record count elsewhere in the
same report is still a number. A short UTC seconds range inherits the
hour and minute, so 00:39:16–23Z ends at 00:39:23 UTC.
Numeric revisions in a Merged section need the PR and version-bump
annotation. A feature heading needs both a batch introduction and an
explicit commit handoff. Repeated CI references retain a subject, e.g.
“once that run finishes green”.
Morning-brief, not-found and chart-section 404s are responses. The editor
checks for added durations without rejecting a genuine wait in the same
report. A named batch with a job and commit count can identify an
all-digit revision; a job or sample count alone cannot.
For a measured HTTP burst, counted routes like `14 POST /make-eval/spec 502s`
report responses, not time. Keep pipeline/build references together and
use the accompanying runs to distinguish two pipeline IDs from a test total.
Expand each source range before comparing values, so the comma between
`76–130,245–255` doesn't join the middle two line numbers.
The editor keeps both keys in horizontal arrow pairs and repeats Alt for
both bracket shortcuts. Named benchmark case scores keep the maximum,
while independent seed readings remain separate. It keeps paired Fn
arrows in order and compact model-size lists
such as `Jedi-7B/3B` whole. A MIDI report ending in `stk` gives a stuck-note
count, not a clock-tick count.

A verification summary such as “Verified `833135655` (297/297 on
`qa-midi.cjs`)” identifies a revision by the scored script run. A bare
verified count is not a revision. Benchmark changes with grouped totals
repeat the denominator: `693→0/1,008` under “window binding” reads
“693 of 1,008 to 0 of 1,008”.

A code-marked list like `Test.kt:106,124,129` is three line numbers,
not one large number. The editor and the value check see those lines
separately. Literal absolute paths such as `/__proxy/*` retain their
underscores and wildcards.

For a shortened line reference like `lines 1569–71`, both the model and the
quantity check use “lines 1569 to 1571”. A reply ending the range at 71
instead falls back to the rules. When a release range like `0.12.1102–.1104`
is followed by `(.1105 uploading)`, that build also keeps the `0.12` prefix.
Short references such as `#4906–08` must retain the full endpoint (4908).
A marked numeric Git prefix without a local title can be shortened to its
first four spoken digits; a matching revision counter still needs its full value.
Parenthesized commit IDs, commit lists handed to the release owner, and
revision labels on versioned benchmark results keep the same short spelling.
A confirmed release group, a role with a bead in a batch, or a handoff
distinguished from a numbered PR can identify a numeric commit too.
A test count, case count or thread ID alone is not a commit.
A queued contribution needs a bead, another Git hash, or a release cue
such as a patch queued for a named batch or a staged batch with a Git
prefix in parentheses. An author name alone is not enough. MIDI reports
like `13/13/44 clk` give note-on, note-off and clock counts, in that order.
A labelled, backtick-quoted choice UUID becomes “choice ID”. Single-dash
option names such as `-timeout` are flags, not negative quantities; a second
file line reference such as `:64` keeps its line number.

For a possible hash, a local read of the last 64 commits at HEAD is cached
per session and working directory for three minutes. Only matching subjects
go to the model. Git must recognise a unique prefix of at least five characters.
For example, `I reverted commit abcde` can become “I reverted the commit that
adds the new tab button.” A numeric prefix in a release note like
`` Shipped as `2776579` `` can also match local history. A matching revision
counter still has to be read in full. Unmatched hashes use the short spelling instead.
Model output is spoken directly, **not** passed through another rewrite. On
an unavailable endpoint, timeout (default 20 seconds), malformed response or
missing numeric values, the original goes through the profile's fallback
`command` (default `speech`, with the normal pipe timeout). Check `/tts status`
for the last route and any fallback. No prompt or model response is added to
the original-text feed.

- **Choosing:** `/tts rewrite` lists the profiles and marks the current one.
  `/tts rewrite NAME` sets this session's profile and leaves `/tts` on or off
  as it was. `rewrite=NAME` also works among other `/tts key=value` settings.
  `/tts rewrite default` returns to settings' `profile`. In pi-daemon, ag's
  switchboard sets it too: the **Rewrite** buttons in the Speech panel, or
  `ag switchboard set -a AGENT --rewrite summary`.
- **Scope:** the choice is saved with the session's other `/tts` settings, so
  it survives restarts (TUI Pi: the session's entries; pi-daemon: its module
  state). The default is `profile` (`PI_TTS_REWRITE`), else `off`. A profile in
  settings may redefine a built-in one.
- **The command:** it runs through `sh -c` in the session's directory, with the
  line on stdin, and what it prints on stdout is spoken. It gets
  `PI_TTS_SESSION_NAME` (the session's name, else its directory),
  `PI_TTS_KIND` (`tts` or `narrate`) and `PI_TTS_REWRITE` (the profile).
  pi-daemon runs it with the session's variables, as the agent's bash has them.
  `timeoutMs` is the profile's own, else the rewrite's, else 1500 (at most
  60000).
- **Order:** it runs after narration's model has written its line and before
  the line's style is chosen (`style=auto`, `ssml --tag`), so styles are chosen
  for the words that are said. It applies to `/tts` and `/narrate` in TUI Pi and
  in pi-daemon. `prefix` and `suffix` are added after it, so a summary never
  rewrites them. Ordinary lines keep their order. P0 and live call rules can
  pass an unfinished model edit, not interrupt a playing line in queue mode.
  The session’s interrupt policy still applies.
- **Failures:** if the command is not on PATH, fails, prints nothing or takes
  longer than its timeout, the line is spoken as it came. A missing command
  gives no warning, since it is expected until it is installed. Any other
  failure gives one warning.
- **Checking:** `/tts status` shows the profile, whose choice it is and what it
  did with the last line (`rewrite:summary (session; rewrote the last line,
  2100 ms)`). `/tts preview TEXT` shows what a line would become, without
  speaking it.

### Speaking style chosen per line: `style=auto`

`/tts style=auto`, `/narrate style=auto`, or `"style": "auto"` in
`agentUtils.tts` or `agentUtils.narrate` lets a classifier choose each line's
speaking style. Before a line is synthesized, a classifier model reads it and
picks one of the voice's express-as styles, and how strongly to use it. The
default model is `github-copilot/microsoft-decision-1`, reached through Pi's
`ctx.modelRegistry.classify`. Durable sessions do the same through pi-daemon's
`info.modelRegistry`. So "Phew, the daemon came back" is spoken relieved,
"Oh no, I deleted the wrong branch" embarrassed, and "Running the tests"
plainly. A classification takes about 0.3–0.5 s, and a repeated line reuses
the earlier answer.

Each voice is offered only the styles it accepts. Azure's voice list says
which those are, and Azure rejects any other style with HTTP 400. The list is
kept in `extensions/lib/tts-voice-styles.json` and refreshed with
`scripts/refresh-tts-styles.py`. The voices of the session pool differ:

| Voice | Styles `auto` chooses from |
|---|---|
| en-US-Harper (MAI-Voice-2.1, Flash) | 14 emotions (angry, confused, determined, embarrassed, excited, happy, hopeful, joyful, regretful, relieved, sad, shouting, softvoice, whispering) and the scenarios agent, audiobook, customer_call_center, educational and narrator |
| de-DE-Klaus, en-US-Ethan, en-US-Olivia, en-AU-Isla … | 18 emotions, such as disgusted, fearful, jealous and surprised |
| en-US-Grant and many non-English voices | the scenarios only |
| en-US-Iris, en-US-Jasper | none: spoken as they are, with no classification |
| Azure neural voices, such as en-GB-SoniaNeural | their own list (cheerful, sad) |
| OpenAI-compatible voices | common emotions, sent as instructions |
| Voices the list does not know | none, unless `styleAuto.styles` names them |

#### Rich delivery: per sentence, through `ssml --tag`

Where the plugin builds the line's SSML itself (provider `azure`), `auto` goes
further when the installed `ssml` can tag (tools' ssml-cli 0.3 or later,
`ssml --tag`). The line is split into sentences, and a classifier picks:

- a style and how strongly to use it. ssml 0.4 picks one for the whole line,
  because MAI voices restart their delivery at each change of style, which
  can be heard as a seam. 0.3 picks one per sentence;
- for each sentence, the rate, pitch and volume, relative to the agent's own;
- a pause after each sentence;
- a word to stress in each sentence.

`styleAuto.styleScope` (or `PI_TTS_STYLE_SCOPE`) asks ssml 0.4 for more
variety: `paragraph` gives one style per paragraph, and `sentence` one per
sentence, kept unless the mood clearly changes. `text` is ssml's default.
The plugin passes the scope only to an `ssml` whose `--help` lists
`--style-scope`.

The text is never edited. `/tts status` shows what the latest line got, for
example `style:auto (rich, last: 3 segments · relieved, embarrassed · 1 with
prosody · 2 pauses · 480 ms)`. `/tts styles` lists the latest 12 lines of the
session: each rich line by sentence, each other line with its one style or why
it had none.

```text
style=auto, the last 3 lines (newest last):
22:41:05 rich, 3 segments, relieved 1.2 throughout · 480 ms
   1. pitch +4% · pause 500 ms: "Good news: the build is green again."
   2. pause 250 ms: "Sorry, I deleted the wrong branch earlier."
   3. as the line: "Next, I'll update the docs."
22:41:20 rich, 2 segments · 510 ms
   1. excited 1.4 · pause 250 ms: "It works!"
   2. sad · rate −10%: "I am so sleepy."
22:41:30 one style (rich: ssml --tag failed (classifier HTTP 500)): relieved 1.2 · 93%: "Phew, fixed."
```

A line with one style throughout says so in its heading (ssml 0.4's default
scope). Otherwise each sentence names its own style.

Expect most of an agent's lines to be plain. The classifier gives factual
sentences such as status reports no style, and no change of rate or pitch,
with high confidence. They keep their pauses and an occasional stressed word.
Lines with feeling ("Phew…", "Sorry…", "Oh no…") get styles. Voices that take
no styles get pauses, rate, pitch and stress only.

The plugin runs `ssml` twice, with the line on stdin:

1. `--tag --print-plan` gets the plan. This fails if any classifier request fails.
2. `--plan - --fragment` renders the plan offline into `<lang>` elements.
   These carry the agent's speed, pitch and volume in each sentence's prosody.

The fragment is placed inside the plugin's own `<voice>` and embedding. Only
delivery elements may appear in it: `lang`, `express-as`, `prosody`, `break`,
`emphasis`, `say-as`, `sub`, `silence`, `s` and `p`. A voice, speak,
embedding or audio element is refused. So the voice always comes from the
agent's settings, and an agent's text can never change it. `ssml` uses its own
classifier (`OPENAI_BASE_URL` and `OPENAI_API_KEY`, or the `SSML_CLASSIFIER_*`
variables). In TUI Pi these come from Pi's environment. In pi-daemon they come
from the session's variables (`ctx.env.all()`): the profile's `envFiles` and the
session's own, as the agent's bash has them, since the worker's environment
holds no keys. ANSI sequences and control characters that XML forbids are
removed before tagging. Tagging takes about 0.5–1 s, and a
repeated line reuses its plan.

Rich delivery falls back without failing speech:

| When | The line is spoken |
|---|---|
| `ssml` is missing or has no `--tag` (it is checked again every 5 minutes) | with one style, as above; status says why, with no warning |
| tagging fails (a classifier error, a bad plan) | with one style; one warning |
| tagging takes longer than `richTimeoutMs` (6000) | in the voice's own manner, with no second wait for the one-style classifier |
| Azure refuses the rich SSML (HTTP 400) | again plainly, and with one style per line from then on in that process; one warning |
| the speech daemon or an OpenAI voice speaks it | with one style: those build their own SSML |

`styleAuto.rich: false` (or `PI_TTS_STYLE_AUTO_RICH=0`) uses the earlier
one-style classifier instead of `ssml --tag`. `styleAuto.ssmlCommand` (or `PI_TTS_SSML_COMMAND`) names another `ssml`.

A neutral pick sends no style at all. If Azure still refuses a chosen style,
the line is spoken again plainly. That voice is not offered that style again,
and one warning names the pair.

`styleDegree` sets how strong the strongest pick is (1.5 without one). The
classifier's intensity scales it from 40% to 100% of that value. A neutral
pick, or one below `minConfidence`, is spoken with no express-as.

Speech never fails or waits long because of `auto`. Without a classifier, or
when it fails or exceeds `timeoutMs`, the line is spoken in the voice's own
manner and one warning is shown. An unresolved `auto` is never sent to a
provider. `/tts status` and `/narrate status` show the latest pick, its
confidence and how long it took.

```json
{
  "agentUtils": {
    "tts": {
      "style": "auto",
      "styleDegree": 2,
      "styleAuto": {
        "model": "github-copilot/microsoft-decision-1",
        "timeoutMs": 2500,
        "minConfidence": 0.35,
        "styles": ["happy", "relieved", "sad"],
        "rich": true,
        "richTimeoutMs": 6000,
        "styleScope": "text"
      }
    }
  }
}
```

`styleAuto` is optional. `styles` is optional too: a list of style names, or
an object mapping each name to when to use it. It narrows each voice's own
list, or names the styles of a voice the list does not know. `PI_TTS_STYLE_AUTO_MODEL` and
`PI_TTS_STYLE_AUTO_TIMEOUT_MS` override the model and the timeout. A style
named on `/narrate` or in a line's own settings is used as given, not
classified.

### Session-aware prefixes

Set `prefixWithSessionName: true` and use punctuation such as `prefix: ": "` in
both `agentUtils.tts` and `agentUtils.narrate`. At speech time the extension
prepends, in priority order, the live Pi session name, the GitHub repository
root name, or the current directory name. An exact home-directory cwd is called
`home`. The configured prefix remains concatenative, so session `release` plus
`: ` becomes `release: `. A date or time that ends the name, as in
`release · 20261222-1544`, isn't spoken. Session renames take effect without
restarting Pi.
Environment overrides are `PI_TTS_PREFIX_WITH_SESSION_NAME` and
`PI_NARRATE_PREFIX_WITH_SESSION_NAME`; runtime commands accept
`prefix_with_session_name=true`.

## `/narrate`: tool batches

```text
/narrate
/narrate model=github-copilot/gpt-6.1-terra
/narrate style=excited styledegree=1.6
/narrate style=auto       # a classifier picks each line's style
/narrate prefix="$AGENT_ID: " suffix=" done"
/narrate reasoning_summaries=true
/narrate text=false       # keep speech; omit retained text/context summaries
/narrate off
/narrate status
```

### Sinks of their own: narration and spoken choices

Narration and spoken choices can play on Pulse sinks of their own, apart from `/tts`'s:

```json
"agentUtils": {
  "tts": { "device": "vsink_agent_tts" },
  "narrate": { "sink": "vsink_agent_narrate" },
  "choice": { "sink": "vsink_agent_tts" }
}
```

- `/narrate sink=NAME` sets this session's narration sink (`PI_NARRATE_SINK` for the process);
  `sink=tts` plays narration where `/tts` plays, and `sink=` (empty) returns to settings'.
- `/choice settings sink=NAME` does the same for spoken choices in TUI Pi (`PI_CHOICE_SINK`); in
  pi-daemon sessions it is `/tts choices_sink=NAME`.
- Unset, both play where `/tts` plays. Focus and solo (`/tts focus`) still route them.
- A live `/call`, or a local `/stt` or `/ptt` with `sink=`, `pan=` or an alias, plays every kind
  on its own sink until it stops.

Each stream names its session in the mixer: `/tts:mac-utils`, `/narrate:mac-utils`,
`/choices:mac-utils` (a short session id when the session has no name).

The default narration model is `github-copilot/gpt-6.1-terra`, overridable with
`PI_NARRATE_MODEL` or the runtime command. Narration normally inherits
`agentUtils.tts.speed`, but `agentUtils.narrate.speed`, `PI_NARRATE_SPEED`, or
`/narrate speed=2` applies a per-call speech-rate override without changing
verbatim `/tts` speed. `prefix` and `suffix` independently wrap narration speech
without changing retained summary text; `PI_NARRATE_PREFIX` and
`PI_NARRATE_SUFFIX` override settings. Inference goes through Pi's first-party
`ctx.modelRegistry.complete` surface, which owns provider authentication; the
extension does not import the removed legacy `pi-ai` top-level `complete` export.

The GPT-6 Luna default was verified against GitHub Copilot on 2026-09-23:
`/models` reported it enabled, and a `/responses` inference returned HTTP 200
with status `completed`. The catalog advertises Responses endpoints, a
1,000,000-token context window, 872,000 prompt tokens and 128,000 output tokens.
Explicit per-session model overrides remain operator-owned; changing the default
does not rewrite historical sessions.

When an assistant message contains one or more tool calls, all sibling calls in
that assistant message form one batch—even when Pi executes them in parallel.
Before tools run, narration uses this preference order:

1. The main model's native visible reasoning-summary `thinking` block when
   `reasoningSummaries` is enabled (the default).
2. The main model's plain-text tool preamble.
3. A non-blocking request to the configured narration model using the isolated
   sanitized tool-batch payload.

A cut-off response can contribute a complete first sentence, but an incomplete
fragment (“I’ll extract and resize a”) is discarded, not given a full stop.

This lets GPT-5.6 Responses reasoning summaries benefit from the main agent's
full context and avoids a redundant before-model call. `/narrate
reasoning_summaries=false` disables only the first preference for the current
session; `PI_NARRATE_REASONING_SUMMARIES` overrides the immutable startup value.
Redacted thinking blocks are never narrated, and reasoning-summary reuse is
restricted to OpenAI/Azure Responses messages so raw thinking from other
provider protocols is never mistaken for a shareable summary. When `/tts` and `/narrate` are both
enabled, `/narrate` owns tool-batch preambles so they are spoken only once.

Pi executes tools normally; narration is never awaited by the tool lifecycle.
After every sibling emits `tool_execution_end`, one non-blocking request creates
a short natural outcome. Prompts ask for varied, non-formulaic sentence
structure rather than forcing every message to begin with “I am” or “I found.”
Each available narration goes through the shared `/tts` speech controller and
follows its interrupt policy.

A newer tool batch or a final plain assistant answer aborts stale narration model
requests. Errors and unavailable narration models are warnings only.

### Optional conversation injection without a model turn

Set `agentUtils.narrate.textEnabled=false`, `PI_NARRATE_TEXT_ENABLED=0`, or run
`/narrate text=false` to keep spoken narration while omitting transcript and
next-turn context entries entirely. The setting uses `env > settings > true`;
the runtime setter changes this preference for the current session only.

When text is enabled, each completed narration is appended with `pi.sendMessage`
as a tagged custom message:

```text
[tool summary][before] I am checking the configuration and current process state.
[tool summary][after] I found the service healthy and the configuration valid.
```

Delivery uses:

```js
{ deliverAs: "nextTurn", triggerTurn: false }
```

This is intentionally **not** a user message. It cannot steer or trigger the
in-flight agent, does not impersonate operator input, and becomes context only
with the next genuine user prompt. The explicit `[tool summary]` tag prevents the
next model from confusing narration with original tool output.

Tool arguments/results are bounded and common credential/token/secret fields are
redacted before they reach the narration model. The narration system prompt also
treats all tool data as untrusted and forbids literal secrets, raw URLs, code, or
long values.
