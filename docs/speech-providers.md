# Native speech providers

Agent Utils supports `provider=azure`, `provider=openai`, `provider=daemon`, and the existing TTS `provider=command` (`local` alias). These are native JavaScript HTTP clients, not `tts --remote`/`stt --remote` subprocess wrappers. Existing Azure TTS and automatic Azure/OpenAI batch-STT defaults remain unchanged; selecting a new provider is explicit.

## Shared named connections

[Named audio providers](audio-providers.md) add `agentUtils.audio.providers` and
`/audio settings` as one connection/auth authority. Select the same name from
`/tts`, `/read`, `/narrate`, `/stt` or `/ptt`; choices follow the startup TTS
provider. Existing configurations keep working without migration. The legacy
fields below remain fallbacks; a configured shared provider owns its connection,
so edit its auth with `/audio <name> ...`, not a competing per-surface override.

## Azure key or Microsoft Entra authentication

The provider stays `azure`. `agentUtils.tts.providers.azure.auth` selects `"key"` (backward-compatible default) or `"entra"`. Entra runs the configured executable via argv, not a shell:

```text
az account get-access-token --resource https://cognitiveservices.azure.com/ --output json --only-show-errors
```

`providers.azure.az` defaults to `"az"`; an absolute executable path or a compatible broker such as `"az-token"` works unchanged. The broker must return Azure CLI JSON (`accessToken` and UTC epoch-seconds `expires_on`, or a JWT with `exp`). A timezone-less legacy `expiresOn` from a remote broker is not reliable expiry evidence. Tokens are held only in memory, shared between TTS and STT, acquired lazily, and refreshed on the next request before expiry (normally five minutes early). No idle refresh timer, `az login`, key fallback, or secret persistence is added.

```json
{
  "agentUtils": {
    "tts": {
      "provider": "azure",
      "providers": {
        "azure": {
          "auth": "entra",
          "az": "az",
          "endpoint": "https://YOUR-RESOURCE.cognitiveservices.azure.com/tts"
        }
      },
      "voice": "en-US-Harper:MAI-Voice-2.1-Flash"
    },
    "stt": {
      "provider": "azure",
      "model": "mai-transcribe-2.5",
      "providers": {
        "azure": {
          "endpoint": "https://YOUR-RESOURCE.services.ai.azure.com"
        }
      }
    }
  }
}
```

STT inherits auth, broker, audience, tenant and subscription from `tts.providers.azure`; `stt.providers.azure` overrides those individually. It never inherits the TTS endpoint or Speech resource ID. Readback, TTS, narration, choices and cascade synthesis share the TTS config; normal `/stt`, `/ptt`, choice freeform and cascade transcription share STT config. Full multimodal `/rt` WebSocket authentication remains separate.

Azure custom-domain TTS uses `/tts/cognitiveservices/v1` (an already-qualified endpoint is preserved); regional TTS uses `/cognitiveservices/v1`. Choose a resource custom subdomain for Entra. That endpoint may require a locale/persona-qualified MAI voice rather than a bare embedding base. Existing explicit voices and embeddings are never silently rewritten. Optional `resourceId` makes the Speech-only bearer `aad#RESOURCE_ID#TOKEN`; MAI transcription always uses a raw Entra bearer. The Cognitive Services data-plane RBAC role must already permit the signed-in identity to use the resource.

Optional provider fields: `resource` (audience, default above), `tenant`, `subscription`, and TTS-only `resourceId`. Non-secret runtime overrides are accepted as `/tts auth=entra az=az-token`, `/read auth=entra az=az-token`, `/narrate auth=entra az=az-token`, or `/stt auth=entra az=az-token` (the latter starts capture like other STT setters). Environment: `PI_TTS_AZURE_AUTH/AZ/RESOURCE/TENANT/SUBSCRIPTION/RESOURCE_ID`, `PI_TTS_AZURE_ENDPOINT`, and corresponding `PI_STT_AZURE_*` auth fields; `AZURE_SPEECH_AUTH/AZ/RESOURCE/TENANT/SUBSCRIPTION/RESOURCE_ID` are shared fallbacks. Auth precedence: explicit/runtime options > per-surface env > shared env > provider settings > defaults. An explicit TTS provider endpoint overrides the legacy `AZURE_SPEECH_ENDPOINT` regional default; `PI_TTS_AZURE_ENDPOINT` overrides both.

In key mode, the existing Speech/STT key environment variables and explicit key override remain unchanged. In Entra mode, no subscription-key/api-key header is sent even if old key variables are set. Acquisition is bounded to 45 s / 128 KiB output, also covered by the speech request deadline. Concurrent waiters share acquisition; cancelling one leaves others intact, cancelling the last terminates owned broker children. A 401 invalidates only the rejected token for the next request; the failed speech HTTP request is **not** automatically replayed. Broker error output and HTTP error bodies are omitted from diagnostics.

## Use the Helsinki daemons

```text
/tts provider=daemon daemon_url=helsinki
/read provider=daemon daemon_url=helsinki
/narrate provider=daemon daemon_url=helsinki enabled=true
/stt provider=daemon daemon_url=helsinki
/ptt provider=daemon daemon_url=helsinki
```

`/narrate` shares `/tts`'s speech configuration. Its `model=` still selects the **summary LLM**; use `tts_model=` for the speech model. Choices inherit startup `agentUtils.tts` / `PI_TTS_*` settings. `/stt` and `/ptt` share settings with choice freeform PTT and cascade microphone input. Ctrl-Space toggles `/ptt` from Pi's editor (first press starts, second finishes/sends), without changing the provider or model.

TTS defaults to `http://helsinki:7633`; STT to `http://helsinki:7634`. Explicit HTTP(S) URLs, proxy path prefixes and bare `host[:port]` are supported. These clients do not parse the CLI's YAML or support its Unix-socket transport. Set the URL in Agent Utils settings or environment when it differs. HTTP sends the bearer token in plaintext: use the trusted Tailnet or HTTPS termination. Redirects and credential-bearing URLs are refused.

Daemon authentication is resolved **on each request**, including status polls:

1. `TTS_DAEMON_TOKEN` / `STT_DAEMON_TOKEN` (nonempty).
2. Compatibility spelling `TTS_DAMEON_TOKEN` / `STT_DAMEON_TOKEN`.
3. `token_file=` / startup `tokenFile`, then `TTS_TOKEN_FILE` / `STT_TOKEN_FILE` through the settings resolver, then `$XDG_CONFIG_HOME/{tts,stt}/daemon-token` (default `~/.config/{tts,stt}/daemon-token`).

Managed symlinks are followed without modifying them. Files are bounded, read afresh, and never generated or copied. Rotating the token file is picked up by running sessions; changing the parent shell's environment does not modify an already-running process. Upstream Azure/OpenAI keys stay on the daemon. Token values never enter request JSON, status, logs, session settings or local PCM player environments.

### Queue and output ownership

`provider=daemon` defaults to **server playback** (`playback=daemon`): one `tts` admission, then correlated `tts.status` polls until playback completes. The daemon owns provider fallback policy, FIFO playback lanes, overlap, output routing and global mute. Agent Utils does not also enqueue/play those bytes locally.

```text
/tts provider=daemon daemon_provider=azure voice=MAI-Voice-2.1-Flash speed=1.5
/tts provider=daemon daemon_provider=openai model=my-model voice=my-voice
/tts provider=daemon daemon_sink=my-server-sink
/tts provider=daemon playback=local
/tts provider=daemon interrupt=false  # default: keep earlier speech queued
/tts provider=daemon interrupt=true   # opt in to cancelling superseded speech
/tts provider=daemon pan=-0.4         # requires a daemon advertising pan
```

`daemon_provider=` pins the daemon's upstream provider; omit it to use server policy. `daemon_sink=` targets a sink **on the server**. Ambient client `PULSE_SERVER`, `PULSE_SINK`, `backend` and `device` are not sent as remote output overrides. Session or explicit `pan` is sent only for daemon-owned playback after capability discovery; receipts must echo the pan and report stereo PCM at 24 kHz. Explicit `pan=` fails before admission on an older server; automatic session pan is omitted with a warning until the server supports it. `pan=none` disables the session pan override. `playback=local` requests raw mono PCM **without** a pan field, verifies job identity/path/byte count/channel metadata, then applies pan once in the local interruptible player and machine queue. This mode centralizes synthesis credentials but **not playback queueing**. The daemon cannot stop PCM already downloaded to a local player. Choice speech bypasses its local PCM cache in daemon mode so each new utterance consults server policy. Direct `synthesizeSpeechDirect()` is always a raw-audio API, including for `provider=daemon`.

**Queue by default, cancel explicitly.** New daemon-owned narration/messages do not interrupt previous queued speech (`interrupt=false` by default). `interrupt=true` opts into replacement. For [local `/tts` and `/narrate`](tts-narration.md), `interrupt=false` (or `TTS_SELF_INTERRUPT=false` when no explicit interrupt setting is present) also keeps earlier lines, in session order. Other local surfaces such as `/read` retain their own replacement policy. Pending client requests are bounded to 64 per speech controller; overflow rejects the new request rather than discarding old speech. Explicit `/tts off` cancels tracked TTS requests; `/narrate off` cancels tracked narration without killing TTS. Read/choice stop, local mute, cascade stop and session shutdown also abort their owned requests.

The client probes `/health` **on every submission**, so a daemon deployment is picked up without restarting Pi. If `tts.cancel` is advertised, an explicit abort sends `{operation:"tts.cancel", input:{id}}` with a fresh signal and separate bounded cleanup deadline. Confirmed `cancelled`, already `completed`/`failed`, `not_found` (the server retains a late-admission tombstone), `cancel_pending`, and lost/mismatched replies remain distinct outcomes. `cancel_pending` or a failed cleanup is not proof that audio stopped. Older daemons receive no unsupported cancel operation; their admitted work may continue. No session sends global `daemon.mute` to simulate local cancellation.

A queue-wait timeout or transport failure **does not cancel** accepted speech, resubmit it, or fall back locally. The error carries the job ID for explicit `tts job status` / `tts job cancel` recovery; jobs whose waits have already ended are no longer in the controller's pending set. Provider work dispatched before cancellation may still be billed. Raw/local playback centralizes synthesis, not server playback control.

The client contract matches Tools commit `c2f4bf3` (merged by PR #11): **bd-190093** cancellation and **bd-ba35ef** panning. Those capabilities are implemented upstream but may not yet be deployed; missing capability flags are treated as unsupported, never inferred from a version number.

## Direct OpenAI-compatible TTS

```text
/tts provider=openai base_url=http://localhost:4000 model=my-model voice=my-voice speed=1.2
/read provider=openai voice=coral instructions='Speak calmly.'
/tts provider=openai base_url=http://localhost:4000 style=cheerful styledegree=1.2
```

**OpenAI's own speech models end on 6 January 2027.** [OpenAI shuts down](https://developers.openai.com/api/docs/deprecations) `gpt-4o-mini-tts` (and its dated versions), `tts-1` and `tts-1-hd`, and offers no other model for `/v1/audio/speech`; its replacement, `gpt-realtime-2.1-mini`, speaks only over the Realtime API, which this provider does not use. From then on `api.openai.com` cannot serve it: use `provider=azure`, or `base_url=` and `model=` of a compatible server. A refused request for one of these models says so.

Uses `OPENAI_API_KEY`, `PI_TTS_BASE_URL` / `OPENAI_BASE_URL` (default `https://api.openai.com/v1`), `OPENAI_TTS_MODEL` (default `gpt-4o-mini-tts`) and `OPENAI_TTS_VOICE` (default `alloy`). The body is plain `audio/speech` JSON with `response_format=pcm`, not SSML. Origins, `/v1`, proxy prefixes and complete `/audio/speech` endpoints are normalized once. Custom compatible model/voice IDs are accepted.

`lang`, `style`, `styledegree`, `role`, `pitch`, `volume` and `instructions` compose into prompt instructions; they are not exact DSP guarantees. Speed is 0.25–4, pitch −50–50, volume 0–100, degree 0.01–2. `tts-1`/`tts-1-hd` reject instruction controls. Azure embeddings/SSML fail explicitly rather than being silently dropped. Changing providers with `/tts` or `/read` resets the old provider's model, voice, embedding, endpoint and credentials; set desired overrides in the same command. Non-Azure providers do not get the automatic Azure session-voice assignment. Deliberate persisted/explicit voice overrides remain your responsibility.

## STT and realtime boundaries

```text
/stt provider=openai model=gpt-4o-mini-transcribe language=en
/ptt provider=daemon language=en
/rt stt=vad provider=daemon daemon_url=helsinki
/rt stt=ptt provider=daemon
/cascade start provider=daemon daemon_url=helsinki
```

Batch STT wraps complete captured PCM turns in WAV and calls `stt.transcribe` or OpenAI multipart `audio/transcriptions`. Provider selection, model, language and prompt are shared by local VAD, PTT, choice freeform, quickfile and cascade input. Daemon requests omit unconfigured model/language/prompt so server defaults apply. When health advertises `stt.transcribe.cancel`, batch requests include a stable `request_id`, require the echoed ID on success, and send `stt.transcribe.cancel {id}` on explicit cancellation using an independent cleanup deadline. Completed, cancelled, late-admission tombstone and unconfirmed outcomes stay distinct. Older servers get the original ID-less request and no cancellation command. Neither path replays audio after an ambiguous response; `stt.transcribe.status {id}` can recover a retained outcome on a capable daemon. Direct OpenAI defaults to `gpt-4o-mini-transcribe`; `provider=auto` retains the existing MAI/Azure-first selection. Direct Azure MAI does not accept `prompt`.

Explicit `/rt stt=vad|ptt provider=daemon` uses native `stt.stream.open/append/events/close/abort`. Appends are serialized and bounded; sequenced events deduplicate and completed items are delivered in commit order. PTT commits close the current daemon stream; the next audio opens a new stream, without replay. Shutdown/cancel abort only the owned session. The capture rate is explicitly negotiated as 24 kHz; a daemon returning another rate is rejected instead of corrupting audio. `streaming_model=` / `agentUtils.stt.streamingModel` / `PI_STT_STREAMING_MODEL` selects the streaming model independently of the batch model. `/rt trans=` also selects the next daemon stream's model. VAD threshold, silence and prefix controls are included at open. Daemon stream settings are immutable: restart with `/rt stt=vad|ptt` after changing them; no audio is replayed to emulate a live update. Server VAD auto mode is subject to the selected upstream model's capabilities; models without turn detection may only finalize on commit/stop.

The **full multimodal Realtime conversation** (`/rt start`, model-generated audio) remains its separate Azure/OpenAI protocol, not a TTS-daemon request. `provider=daemon` is not advertised as a full Realtime model. `/rt speak_replies=on` and cascade's standalone TTS do use the shared TTS providers. Legacy `force-speech` also honors an explicitly selected shared provider; without one it retains its Cacophony route. Cascade keeps chat `base_url` separate from `tts_endpoint` / `daemon_url`; remote TTS admission is deferred to its ordered playback phase.

## Focus and solo local output

`/tts focus` and `/tts solo` provide temporary shared output routing for local Pulse playback across TTS, narration, readback and choices. Daemon synthesis is compatible with `playback=local`; server-owned playback is not rerouted. See [focus/solo routing](speech-output-routing.md).

## Startup configuration

```json
{
  "agentUtils": {
    "tts": {
      "provider": "daemon",
      "daemonUrl": "http://helsinki:7633",
      "playback": "daemon"
    },
    "stt": {
      "provider": "daemon",
      "daemonUrl": "http://helsinki:7634",
      "language": "en"
    }
  }
}
```

No key belongs in this JSON. Restarted sessions restore their own runtime overrides above startup settings. A fresh session uses startup configuration again; nothing automatically starts microphone capture on reload.

TTS environment: `PI_TTS_PROVIDER`, `PI_TTS_MODEL`, `PI_TTS_VOICE`, `PI_TTS_LANG`, `PI_TTS_SPEED`, existing style/embedding variables, `PI_TTS_INSTRUCTIONS`, `PI_TTS_DAEMON_URL` (then `TTS_DAEMON_URL`), `PI_TTS_DAEMON_PROVIDER`, `PI_TTS_DAEMON_SINK`, `PI_TTS_PLAYBACK`, `PI_TTS_TIMEOUT_MS`, `PI_TTS_PAN`, `PI_TTS_INTERRUPT`. Startup JSON uses `pan` and `interrupt`; both are accepted by `/tts`, `/read` and narration's shared speech controls. Cascade accepts `pan=` for its daemon playback.

STT environment: `PI_STT_PROVIDER`, `PI_STT_MODEL` (below legacy `PI_RT_LOCAL_VAD_MODEL`), `PI_STT_ENDPOINT`, `PI_STT_DAEMON_URL` (then `STT_DAEMON_URL`), `PI_STT_DAEMON_PROVIDER`, `PI_STT_LANGUAGE` (then `STT_LANGUAGE`), `PI_STT_PROMPT`, `PI_STT_STREAMING_MODEL`; existing local-VAD timeout/tuning variables continue to work.

Defaults: 30 s direct speech/batch STT, 120 s daemon TTS including queued playback, a 5 s capability probe, and up to 8 s for explicit cancellation cleanup. `timeout_ms=` overrides TTS (1–600000 ms). Response/audio sizes are bounded; timeout covers response consumption, not just headers. HTTP errors omit response bodies to avoid echoing private speech or credentials. See [acceptance](speech-providers-acceptance.json) and `test/speech-providers.test.js` for isolated protocol fixtures.
