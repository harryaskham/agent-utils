# Editor status chips

`extensions/editor-chips.js` moves selected session/footer metadata into Pi's editor rails. It is independent of `piGraphics.mode`: it works with `/gfx off`, and when another extension has already installed a custom editor it wraps that editor and applies chips after the existing rail render.

## Configuration

Editor chips are immutable startup policy. Configure them in `settings.json` and reload Pi; there is no runtime setter and the extension never rewrites settings.

```json
{
  "agentUtils": {
    "editorChips": {
      "enabled": true,
      "topLeft": ["speech"],
      "topRight": ["model", "effort"],
      "topCenter": ["directory"],
      "bottomRight": ["mcp", "cost", "context"],
      "bottomLeft": ["meter"],
      "bottomCenter": ["branch", "diff"],
      "hideFooter": true,
      "hiddenStatuses": ["jev"],
      "aliases": { "github-copilot": "ghcp" }
    }
  }
}
```

Available fields are:

- `model` — provider and model.
- `effort` — active Pi thinking level.
- `mcp` — MCP count recovered from Pi's extension status data.
- `cost` — cumulative session cost, including nested usage-bearing entries.
- `context` — current context percentage and context-window size.
- `cache` — how many of the conversation's newest requests read the prompt cache, `19/20▌cache`: on green while every one read, on the warning colour while any did not. pi-client only (its `ctx.cacheStats()`, the numbers its host tells every client); no chip in TUI Pi, nor while there is nothing to judge: a conversation's first request, the first after a compaction, a provider that reports no cache. Not placed by default. Where its row is short of room it sheds its label first, before any other chip gives way, and goes last.
- `directory` — the session's working directory, under `~` by its host's home (pi-client's `ctx.home` for a session on another machine, else this machine's).
  Where a directory is shown and `agent` is not placed, a Cacophony agent's chip goes just before `branch` (else before `directory`), beside it and never in its place.
- `agent` — a Cacophony agent's project and name, `cacophony▌router`. A native agent's name is the one its configuration declares (`CACOPHONY_AGENT_NAME`), else its full id (`CACO_AGENT_ID`, `CACOPHONY_AGENT`); a visiting agent's (`/caco-agent-register`) is its id, `pi-daemon▌visiting-abcdef`. TUI Pi reads its own identity; pi-client reads each pane's session's from agent-utils' cacophony module (`extensions/durable/cacophony.mjs`), which records a native agent's identity from the session's variables (pi-daemon 1.15's `env.all()`; clients never receive the variables). None when Cacophony is disabled (`DISABLE_PI_CACO`, incognito).
- `lane` — a fork's lane (bd-fd98a3, [fork lanes](fork-lanes.md)): `⑂ qa▌harbour-qs` (qa, read-only, in the warning colour) or `⑂ work▌docs` (green), its focus cut at 28 characters; none for a session that is not a lane fork. TUI Pi reads it from the session branch's role note; pi-client from pi-git's module state (`pi-daemon.module-state`, key `git`, value `lane`). Unless placed, it goes just after the `working` chip (top left by default).
- `branch` — current Git branch.
- `diff` — tracked additions and deletions relative to `HEAD`.
- `speech` — `/ptt`, `/stt` and `/rt` microphone state: a grey dot when no voice mode is enabled, blue when armed/listening, red on air, amber while transcribing, green after a send. See [the speech indicator](realtime-agent.md#speech-indicator).
- `meter` — input level, dBFS and a `✎` transcription mark; present only while audio is being captured.

`cwd` aliases `directory`, `caco`/`cacophony` alias `agent`, `fork` aliases `lane`, `thinking` aliases `effort`, `stt`/`ptt`/`mic`/`recording` alias `speech`, and `volume`/`level`/`db` alias `meter`. Unknown and duplicate field names are ignored. `PI_EDITOR_CHIPS_ENABLED` can provide process-local startup enable/disable policy without changing the settings file.

`hideFooter` defaults to `true`. The extension replaces the ordinary footer because the configured values now live on the editor rails. Extension statuses not represented by the `mcp` chip remain visible on a residual footer line.

`hiddenStatuses` lists extension status keys to keep off that residual line (for example the third-party `jev` package's `jev: ready`). A hidden status that reports a failure (`unconfigured`, `error`, `failed`, `unavailable`, `invalid`, `blocked`, `denied`) is shown once as a warning notification instead.

`aliases` rewrites chip text for display only: `"github-copilot": "ghcp"` turns the model chip `github-copilot  claude-opus-5.5` into `ghcp  claude-opus-5.5`. Matching is on the whole text, case-sensitive. A string value applies wherever that text appears as the provider, model, effort, directory or branch; an object keyed by one of those fields applies only there, and wins over a string alias:

```json
"aliases": {
  "github-copilot": "ghcp",
  "model": { "claude-opus-5.5": "opus 5.5" },
  "directory": { "~/cosmos/projects/agent-utils": "agent-utils" }
}
```

An empty string hides the provider half of the model chip, or the effort chip. Colours, layout and everything else keep the real values: an aliased effort keeps its colour, and the session's provider and model are unchanged. pi-client draws the same chips (it runs this extension for each pane), so the aliases apply there too.

## Theme behavior

Chip backgrounds are derived from the active Pi theme rather than terminal ANSI defaults:

- model: dark Nord provider segment followed by dark-Nord text on a light Nord-white model segment
- effort: a deliberately distinct semantic ramp — low blue, medium yellow, high orange, xhigh red, max pink (off/minimal remain subdued)
- MCP: magenta and dark Nord, separated with `▌`
- cost: one plain green chip, formatted as `$5.33` with no subscription suffix
- cache: the count on `success` while every request read and on `warning` while any did not, the label on dark Nord, separated with `▌`
- context: darkened `success` below 40%, darkened `warning` below 60%, full `warning` from 60% through 80%, and the high-contrast `text`/`error` pair above 80%
- diff: `success` additions and `error` deletions

Powerline rounded caps and transition dividers are painted with the adjacent chip backgrounds. Provider-to-model keeps the chevron transition; icon-to-label uses a rounded ``; balanced data pairs such as additions/deletions and context percent/window use `▌`. This gives continuity without making unrelated segment types look identical.

## Responsive layout

Configured `topLeft`, `topCenter` and `topRight` groups share the top rail. The bottom row places `bottomLeft`, `bottomCenter`, and `bottomRight` independently. `editorPaddingX` from Pi settings (or the same field inside `editorChips`) preserves that many visible rail cells at both the left and right edges.

When space is constrained, fitting proceeds deterministically:

1. Drop the lane chip's focus, leaving its mode, then the agent chip's project, leaving its name.
2. Shorten the directory: every component but the last to its first character, a dot-directory keeping its dot (`/home/me/.herdr/worktrees/pi-daemon/pi-client` becomes `/h/m/.h/w/p/pi-client`), then the last component alone. Once shortened it stays so until the longer form has 4 cells to spare, so a ticking working status does not flip it.
3. Drop the speech hint and the meter's dB label, but only on the row that carries them.
4. Collapse the branch chip to its Git icon.
5. Reduce the speech chip to its state glyph.
6. Remove inter-group rail gaps and allow deterministic overlap/clipping at the terminal boundary.

The renderer always applies Pi's ANSI-aware width clamp after composing the rails, so editor rows never exceed terminal width or corrupt cursor/focus behavior.

## Data refresh

Model, effort, context, cost, and MCP status are read at render time. Speech state arrives on Pi's per-session event bus (`agent-utils:speech-indicator.v1`); the chip claims it so realtime-agent skips its fallback line, and a mount-time request replays the current state after reloads. Meter-only updates are coalesced to ten per second. Git branch and tracked `HEAD` diff totals refresh at session start, after editing/shell tool execution, and at turn completion. Git probing is bounded and failures retain the last stable values.

## Host editor class

The chips decorate Pi's own `CustomEditor` instance, so they must use the
running Pi's class (it carries the app keybindings, abort, focus and
hardware-cursor behaviour). `extensions/editor-chips.js` gets it from
`extensions/lib/pi-host.js`, a two-line bridge whose **static** import of
`@earendil-works/pi-coding-agent` Pi's extension loader maps to Pi's own module
(the documented extension API; a dynamic `import()` is not mapped in Pi's
compiled build). There is no reflection over the live component tree, and the
class follows Pi updates. The behaviour lives in
`extensions/lib/editor-chips-extension.js`, which tests load with an injected
stand-in. `/editor-chips status` reports `CustomEditor=pi-host`.
