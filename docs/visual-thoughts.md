# Visual thoughts

`extensions/visual-thoughts.js` paints the agent's work. While the agent thinks, replies and calls tools, a fast model turns its latest output into an image prompt, an image model paints it, and the images crossfade as a soft backdrop behind Pi's screen. Text stays on top; the backdrop never blocks the agent.

```text
/thoughts                 status: on/off, what it is doing, images, last prompt and error
/thoughts on|off|toggle   for this session
/thoughts now             paint from the current output now
/thoughts next            crossfade to the next image
/thoughts clear           drop the images (the files stay)
/thoughts opacity 0.4     change a setting for this session (see below; effect ripple, fps 30, …)
```

It is off by default. Enable it at startup with `agentUtils.visualThoughts.enabled` or `PI_VISUAL_THOUGHTS=1`. Incognito sessions (`PI_INCOGNITO=1`) never paint.

![pi-client, two panes side by side, each with its own session's painting behind its text](assets/visual-thoughts/pi-client-split.jpg)

## How it paints

- **What feeds it.** The run's prompt, streamed reasoning and reply text, and tool calls (names and redacted arguments) go into a bounded digest. Secrets are redacted as for `/narrate`.
- **When it paints.** The first image of a run needs `firstChars` of new output, later ones `minChars`, at least `minIntervalMs` apart, at most `maxPerRun` per run, one at a time. When the run ends, what is left paints once more. Rate limits wait for the provider's reset; other failures back off (15 s doubling to 5 min) and warn once.
- **The prompt.** `promptModel` (default `github-copilot/gpt-6.1-terra`, then `gpt-6-luna`, then `claude-haiku-5.5`: Pi's own models, asked in process through the host's model registry as a side completion, never a turn of the conversation and never a fork) gets the task (the latest prompt, kept however much output follows) and the output tail, and writes one 20–45 word scene of the work's actual subject: its real objects, places and people, or a close, legible analogy (a plugin system as instruments slotting into a great machine), never an unrelated mood piece; no readable text, code or literal values; when one answers nothing (a reasoning model that spent its tokens thinking) or fails (withdrawn, an outage), the next is asked and that one is passed over for 10 minutes; soft, low-contrast and mostly dark so text stays readable; the same subject while the work is the same. `style` is appended as a house style.
- **The image.** `provider: "litellm"` posts to an OpenAI-compatible `/v1/images/generations` (`LITELLM_BASE_URL`, key from `LITELLM_MASTER_KEY`), with `width` and `height` for MAI models (which ignore `size` and `quality`: the shortest side 768, their least, the aspect of `size`); `provider: "mai"` posts to `<maiEndpoint>/mai/images/generations` with an Entra token from `az` (or `maiAuth: "key"`), painting with the `MAI-Image-2.7-Flash` deployment unless `imageModel` names another (such as `MAI-Image-2.7`).
- **The rotation.** Each run's images form a batch. The backdrop cycles the newest batch (each held `holdMs`, crossfaded over `fadeMs`); while it has fewer than `minSet` images the latest earlier ones join, so there is always recent imagery and a new run's images take over one by one. A new image is shown once the current one has had `minShowMs`.
- **Where images go.** `~/.local/state/agent-utils/visual-thoughts/<session>/` keeps each PNG and an `index.jsonl` of prompts (the newest `keep`). A reloaded or resumed session starts from its recent images. Sessions untouched for 14 days go, and the oldest go while the store is over 1.5 GB.

Measured on 2026-11-22: `mai-image-2.7-flash` (the default) 15–25 s through LiteLLM at 1152×768, about $0.009 a painting ($10 per million output tokens, 864 tokens), 6 requests a minute deployed and 12 allowed per subscription; `MAI-Image-2.7` 32 s and about $0.03; neither has a quality or step setting (`quality` is ignored, `num_inference_steps` refused), and smaller images are cheaper, not faster. `gpt-6.1-terra` writes a prompt in 3.5–9 s, `gpt-6-luna` in 3–5 s. Measured on 2026-10-30 (sandbox deployments, ~30-word prompts): `gpt-image-2.5-flare` at 1536×1024 `quality=low` ~14 s through LiteLLM; `MAI-Image-2.5-Flash` (removed 22 Nov) / `2.6-Flash` ~10 s at 768×768 and ~13 s at 1344×768 (768 px minimum per side), limited to 2 requests a minute per deployment; `gpt-image-2` / `2.5-sunburst` ~22 s; `gpt-image-1.5` ~28 s. The prompt model adds 2–5 s.

## pi-daemon sessions: painted once, for every client

List `extensions/durable/visual-thoughts.mjs` (the package's `visual-thoughts.mjs`) in a pi-daemon profile's `extensions`. With pi-daemon 1.15+ (session UI slots), the session's worker paints, once per session, and every client shows the same images: each pi-client pane on the session, on any machine, `/web` and Culture (AHP `_meta["pi-daemon/ui"]`).

- **The slot.** The module owns the session's `backdrop` slot: `{ kind: "image-set", images, current, hints }`. `images` are the newest `slotImages` paintings, stored as the session's media (PNG; a painting over the 2 MiB limit is scaled down on a worker thread first); `current` is the one to show now; `hints` say how (`placement`, `opacity`, `fit`, `feather`, `cycleMs` from `holdMs`, `transition`). The module claims the slot, empty, as soon as it meets a session, so clients never paint it themselves as well.
- **Which sessions paint (`daemon`).** `watched` (the default): a session paints while a client shows it, on pi-daemon versions that tell modules how many clients watch (pi-daemon bd-046baf: `ui.watchers()`, `ui_watchers` events). Until then, and with `manual`, only sessions turned on with `/thoughts on` paint. `all`: every session that works. Sessions that never run a turn are never touched. `/thoughts auto` returns a session to the setting.
- **One budget per worker.** Every painting of the worker's sessions waits its turn: `budgetConcurrent` (1) at a time, `budgetPerMinute` (1) started a minute, sessions alternating. A rate limit, server error, timeout or dropped connection pauses all of them (15 s doubling to 5 min, or the limit's own reset); a request over `timeoutMs` (120 s) is dropped. The daemon log has a line per painting (time, size, budget) and per session when it starts or stops painting, and why.
- **Clients show it.** pi-client sees the module among the session's commands and follows the slot (`session.watchDocument`): images are fetched once by URI, the hints set the look and the cycle (every image in the slot, newest first shown, while idle too), a new `current` is shown once the shown image has had `minShowMs`, and the transitions (effect, fps, layer) stay the client's own. While the module has not painted a session, its panes stay plain: never a painting of their own as well. A session without the module and TUI Pi paint locally as before.
- **`/thoughts` in pi-client goes to the session.** `on`, `off`, `auto`, `now`, `next`, `clear`, `status` and the painting settings run as the module's command, for every client: `off` empties the slot; `next` moves everyone on. The display settings (`effect`, `fps`, `layer`, `pixels`, `fade`, `min-show`, `canvas-opacity`, `transport`) stay with the pane. A session's choice and its own settings persist in the module's session state; everything else follows `settings.json`, read again when it changes. `/thoughts reset` drops the session's own settings.
- **Prompts** are side completions over the worker's own models (pi-daemon's `info.modelRegistry`, bd-f85aa2): no fork, nothing committed, no LiteLLM. Only the image goes to LiteLLM; `LITELLM_BASE_URL` and `LITELLM_MASTER_KEY` come from the session's variables (the profile's `envFiles`).

![pi-client on a pi-daemon session: the session's own painting, from its backdrop slot](assets/visual-thoughts/pi-daemon-slot.jpg)

## Display

TUI Pi in fullscreen mode (`tuiMode: fullscreen`) on a Kitty-graphics terminal (Kitty, Ghostty, WezTerm), and pi-client.

- **pi-client: each pane paints its own session.** Add `extensions/visual-thoughts.js` to `client.extensions`. pi-client gives each pane a backdrop (`ctx.ui.backdrop()`, pi-daemon 1.15+): the images sit inside the pane, never over its neighbours, the dividers or the sidebar, and follow splits, zoom and tabs. The focused pane paints and cycles; `/thoughts on|off` and settings there are that pane's own; all panes share one painting budget. The others hold their current image still, made again at their new size when the layout changes. A pane switched to another session starts from that session's images. pi-client runs extensions without the agent's process or a model registry, so a pane painting on its own (a session without the pi-daemon module) prompts with `clientPromptModel` on the OpenAI-compatible endpoint (`LITELLM_BASE_URL`), its models in turn; `litellm/<model>` entries in `promptModel` do the same anywhere.

![The six transitions midway: fade, ripple, wave (top); dissolve, bloom, drift (bottom)](assets/visual-thoughts/effects.jpg)

- **Holds are sharp and free.** Each image is fitted and uploaded once, at the screen's real resolution (Pi's cell size in device pixels, so HiDPI is right) or the source's, whichever is smaller, then placed over the whole screen under the text. Holding an image costs nothing.
- **Transitions run on a worker thread.** A transition is one of `ripple` (a ring spreads from a point, the water rippling at its edge), `wave` (heat haze: rows sway while the new image rises through), `dissolve` (soft noise with a faint glow along its edge), `bloom` (both images drift outwards and glow midway) or `drift` (the old image recedes as the new one settles in), or a plain `fade`; `random` (the default) picks one of the first five each time. Frames render at up to `transitionPixels` (400k by default) on a worker and play at `fps` (60 by default; frames the renderer cannot deliver in time are skipped, never queued). A frame costs the renderer 2–10 ms at 690×580 and Pi's own thread a few hundred bytes of output.
- **Frames travel as files.** When the terminal runs on this machine, a frame is raw RGBA in a temporary file the terminal reads and deletes (`t=t`): no PNG encoding, no base64. Over SSH or inside tmux, frames go inline, zlib-compressed. A frame file stays open here until the terminal has deleted it, and is emptied before it is closed: macOS writes a closed file's bytes to the disk even when it is already deleted, which came to 46 GB an hour for one window at 60 fps. Files are never left to the terminal alone: one still there 5 s after it was written is deleted, at most 48 wait at once, and a process's leftovers go when it exits. A terminal seen keeping them (one that reads `t=t` but never deletes the file, as `caco tui` did, or one that never reads it) switches that process to inline frames for good. Any pi or pi-client with visual thoughts also deletes frames left behind by processes that are gone, or older than 10 minutes.
- **Nothing plays where nobody looks.** Where pi-client knows that no one can see its terminal (its multiplexer shows the pane nowhere) and says so to the backdrop (`visible()`, `onVisible()`), transitions stop, what shows stays, and the cycle carries on when the pane is seen again. A pi-client that cannot say counts as seen.
- **With `/gfx full` (pi-graphics' canvas), the thoughts blend into its background.** With the gfx-core renderer the canvas is their render backend: the painting's frames (holds and transitions) go to the canvas, which places them inside its own frames just above its background (aurora, nebula, waves, …) and tint, under its glow, panes, card and text, replayed when it clears the screen. In TUI Pi it covers the screen; in pi-client each pane's painting covers that pane (pi-client with backdrop rects). The painting is drawn at `canvasOpacity` (0.45) and its dark parts give way to the background (`canvasBlend`, 0.6): the background glows through its shadows while its light stays, and both keep moving. When the canvas stops, the painting returns to the pane's own backdrop. (The TypeScript renderer: the backdrop sits at the canvas's blend layer, drawn by visual thoughts.)
![TUI Pi with layer over (left: the tool box tinted) and under (right: panels solid, the image around the text)](assets/visual-thoughts/layers-over-under.jpg)

![/gfx full with the gfx-core renderer: the thoughts blended into its aurora, under the glowing editor card](assets/visual-thoughts/gfx-canvas-blend.jpg)

- **Pi's redraws are handled.** Pi deletes every placement when its own images change and frees images on full redraws; the extension watches Pi's output and puts the backdrop back inside the same frame, uploading again what was freed.

Only a terminal that shows kitty graphics paints: where pi-tui detects none, or is told none (`PI_IMAGE_PROTOCOL=none`, as a host without graphics such as `caco tui --no-gfx` should give its panes), TUI Pi paints nothing and pi-client has no pane backdrop, so no prompt or image is requested. tmux is not supported yet (`PI_VISUAL_THOUGHTS_TMUX=1` to try). `PI_VISUAL_THOUGHTS_TRACE=<file>` logs transitions, frames and main-thread stalls.

## Settings

`agentUtils.visualThoughts` in `settings.json`, read again within 30 s of a change by pi-daemon workers, Pi and pi-client: every session takes the new values except those it changed itself with `/thoughts <key> <value>` (the running session only; a pi-daemon session keeps them). `/thoughts reset` drops a session's own changes; raising `overridesEpoch` drops every session's at once. `hold`, `fade`, `interval` and `min-show` take seconds.

| Key | Default | |
|---|---|---|
| `enabled` | `false` | paint from startup |
| `promptModel` | `github-copilot/gpt-6.1-terra,github-copilot/gpt-6-luna,github-copilot/claude-haiku-5.5` | Pi models (`provider/id`, in process) or `litellm/<model>`, tried in order; one that fails or answers nothing is passed over for 10 minutes (`/thoughts status` names it) |
| `clientPromptModel` | `deepseek-v4-flash,claude-haiku-5.5,gemini-3.8-flash` | only where there is no model registry (a pi-client pane painting on its own): LiteLLM chat models, in order as above |
| `provider` | `litellm` | `litellm` or `mai` |
| `imageModel` | `mai-image-2.7-flash` | a LiteLLM image model (`gpt-image-2.6-flare`, `mai-image-2.7`); with `provider: mai`, the deployment |
| `size`, `quality` | `1536x1024`, `low` | MAI models: the aspect only (1152×768); no quality |
| `style` | | a house style: the prompt model keeps to it and it ends every image prompt (`/thoughts style lofi, nord palette`, or `suffix`; `/thoughts style none` clears it) |
| `opacity` | `0.3` | backdrop alpha |
| `canvasOpacity` | `0.45` | backdrop alpha blended into `/gfx full`'s background (`canvas-opacity` at runtime) |
| `canvasBlend` | `0.6` | on `/gfx full` (gfx-core): how much the painting's dark parts give way to the background (`canvas-blend`) |
| `fit` | `cover` | `cover`, `contain`, `stretch` |
| `feather` | `0.12` | edge fade, fraction of the shorter side |
| `area` | `transcript` | `transcript`: only above the editor (the editor, its chips and the footer stay plain; the image follows the editor as it grows), or the whole `screen` (pi-client: pane). pi-client needs pi-daemon with backdrop regions |
| `layer` | `auto` | `over` cell backgrounds and under the text (kitty z between −2³⁰ and 0: tool boxes, panels and dialogs are tinted by the image, text stays on top), or `under` them (backgrounds stay solid; the image shows only around the text); `auto` is `over` |
| `holdMs`, `fadeMs` | `18000`, `2800` | |
| `effect` | `random` | `ripple`, `wave`, `dissolve`, `bloom`, `drift`, `fade` |
| `fps` | `60` | transition frame rate |
| `transitionPixels` | `400000` | transition frame size (`pixels` at runtime) |
| `minIntervalMs` | `300000` | between a session's paintings (5 min; `interval` in seconds) |
| `firstChars`, `minChars` | `160`, `2000` | new output needed: for a run's first painting, then for each next |
| `maxPerRun`, `maxImages`, `minSet` | `3`, `8`, `3` | paintings an agent run may have |
| `slotImages` | `8` | paintings a pi-daemon session's backdrop slot keeps (`images` at runtime) |
| `slotImageBytes` | `900000` | each painting stored in the session's media at most this size (a scaled-down PNG); a painting that leaves the ring is given back with pi-daemon's `ui.release` once the slot no longer lists it (bd-8620a0; hosts without it keep the file). A session whose media store is full (pi-daemon keeps 1 GiB a session) stops painting for 30 minutes, then tries again |
| `daemon` | `watched` | pi-daemon sessions that paint: `watched`, `manual`, `all` |
| `budgetConcurrent`, `budgetPerMinute`, `budgetPerHour` | `1`, `1`, `12` | one process's painting budget, every session together (`concurrent`, `per-minute`, `per-hour` at runtime) |
| `overridesEpoch` | `0` | raise it to drop every session's own `/thoughts` settings once |
| `timeoutMs` | `120000` | a painting request taking longer is dropped |
| `keep` | `24` | stored images per session |
| `transport` | `auto` | `file` (`t=t`) or `stream` (inline), for panes opened after the change |

Environment: `PI_VISUAL_THOUGHTS`, `PI_VISUAL_THOUGHTS_PROMPT_MODEL`, `PI_VISUAL_THOUGHTS_IMAGE_MODEL`, `PI_VISUAL_THOUGHTS_PROVIDER`, `PI_VISUAL_THOUGHTS_OPACITY`, `PI_VISUAL_THOUGHTS_DIR`, `PI_VISUAL_THOUGHTS_SESSION` (use another session's stored images), `PI_VISUAL_THOUGHTS_TRACE`.
