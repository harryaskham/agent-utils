// Visual thoughts: settings (`agentUtils.visualThoughts`), environment, and runtime changes.
//
// Settings are policy, read again when they change (a session's own `/thoughts key value` changes
// stay on top of them); `/thoughts key value` changes the running session only.

export const DEFAULT_PROMPT_MODEL = "github-copilot/gpt-6.1-terra";

/**
 * The MAI image deployment `provider: "mai"` paints with when `imageModel` is unset: the
 * sandbox's MAI-Image-2.7-Flash (MAI-Image-2.7 beside it). MAI-Image-2.5-Flash was removed on
 * 22 Nov 2026.
 */
export const MAI_IMAGE_DEPLOYMENT = "MAI-Image-2.7-Flash";

export const DEFAULTS = Object.freeze({
  enabled: false,
  // Pi's own models (provider/id), asked in process through the host's model registry: a side
  // completion, never a turn of the conversation. In order: the next is asked when one fails or
  // answers nothing, and that one is passed over 10 min. `litellm/<model>` entries go to the
  // OpenAI-compatible endpoint instead.
  promptModel: `${DEFAULT_PROMPT_MODEL},github-copilot/gpt-6-luna,github-copilot/claude-haiku-5.5`,
  // Only where there is no model registry (a pi-client pane painting on its own): chat models on
  // the OpenAI-compatible endpoint (baseUrl, LiteLLM), in order as above.
  clientPromptModel: "deepseek-v4-flash,claude-haiku-5.5,gemini-3.8-flash",
  provider: "litellm",
  // MAI-Image-2.7-Flash: ~$0.009 a painting at 1152x768, 6 a minute deployed (12 allowed), 15-25 s.
  // MAI models are asked for width and height (the shortest side 768, MAI's least), not size.
  imageModel: "mai-image-2.7-flash",
  size: "1536x1024",
  quality: "low",
  baseUrl: "",
  apiKeyEnv: "LITELLM_MASTER_KEY",
  maiEndpoint: "",
  maiAuth: "entra",
  maiKeyEnv: "AZURE_MAI_API_KEY",
  style: "",
  // Display.
  opacity: 0.3,
  // Blended into pi-graphics' canvas background (/gfx full): stronger, as the canvas glows through.
  canvasOpacity: 0.45,
  // On pi-graphics' canvas: how much the painting's dark parts give way to its background.
  canvasBlend: 0.6,
  fit: "cover",
  feather: 0.12,
  layer: "auto",
  // The transcript only (above the editor, its chips and the footer), or the whole screen/pane.
  area: "transcript",
  holdMs: 18_000,
  fadeMs: 2_800,
  fps: 60,
  effect: "random",
  transitionPixels: 400_000,
  minShowMs: 5_000,
  minSet: 3,
  maxImages: 8,
  // Paintings a pi-daemon session's backdrop slot keeps (its clients rotate through them).
  slotImages: 8,
  // Each painting stored in the session's media at most this size (a scaled-down PNG): a soft
  // backdrop needs no more, and the media stays (pi-daemon has no way to release it yet).
  slotImageBytes: 900_000,
  // Generation: how often a session paints. At most one painting every minIntervalMs (5 min), the
  // first of an agent run once firstChars of output arrived, the next only after minChars more, at
  // most maxPerRun a run; and every painting of a process within budgetPerHour.
  minIntervalMs: 300_000,
  firstChars: 160,
  minChars: 2_000,
  maxPerRun: 3,
  maxConcurrent: 1,
  // A painting request that takes longer is dropped (it would hold the budget).
  timeoutMs: 120_000,
  // One budget for every painting of a process (a pi-daemon worker's sessions, a pi-client's
  // panes): at most this many at once, and started per minute; struggling providers pause all.
  budgetConcurrent: 1,
  budgetPerMinute: 1,
  budgetPerHour: 12,
  // Raise it (any larger number) to drop every session's own `/thoughts <setting>` changes, once.
  overridesEpoch: 0,
  // pi-daemon sessions (visual-thoughts.mjs): which paint. `watched`: while a client shows the
  // session (hosts that can tell; others paint only sessions turned on with /thoughts on);
  // `manual`: only sessions turned on; `all`: every session that works.
  daemon: "watched",
  keep: 24,
  transport: "auto",
});

const NUMERIC = Object.freeze({
  opacity: [0, 1], canvasOpacity: [0, 1], canvasBlend: [0, 1], feather: [0, 0.5], fps: [1, 120], transitionPixels: [20_000, 2_000_000],
  holdMs: [1_000, 600_000], fadeMs: [0, 60_000], minShowMs: [0, 600_000],
  minSet: [1, 32], maxImages: [1, 64], slotImages: [1, 32], slotImageBytes: [200_000, 2_080_000], minIntervalMs: [0, 3_600_000], firstChars: [0, 100_000],
  minChars: [0, 100_000], maxPerRun: [0, 1_000], maxConcurrent: [1, 4], keep: [0, 10_000],
  budgetConcurrent: [1, 8], budgetPerMinute: [1, 60], budgetPerHour: [1, 3_600], timeoutMs: [10_000, 600_000], overridesEpoch: [0, 1_000_000_000],
});
const CHOICES = Object.freeze({
  fit: ["cover", "contain", "stretch"],
  effect: ["random", "fade", "ripple", "wave", "dissolve", "bloom", "drift"],
  layer: ["auto", "over", "under"],
  area: ["transcript", "screen"],
  provider: ["litellm", "mai"],
  maiAuth: ["entra", "key"],
  transport: ["auto", "file", "stream"],
  daemon: ["watched", "manual", "all"],
});
const STRINGS = new Set(["promptModel", "clientPromptModel", "imageModel", "size", "quality", "baseUrl", "apiKeyEnv", "maiEndpoint", "maiKeyEnv", "style"]);
/** Seconds-friendly aliases for the millisecond settings, and short names. */
const ALIASES = Object.freeze({
  hold: ["holdMs", 1000], "canvas-opacity": ["canvasOpacity", 1], "canvas-blend": ["canvasBlend", 1], fade: ["fadeMs", 1000], interval: ["minIntervalMs", 1000], "min-show": ["minShowMs", 1000],
  model: ["imageModel", 1], "image-model": ["imageModel", 1], "prompt-model": ["promptModel", 1], "per-hour": ["budgetPerHour", 1], suffix: ["style", 1], "client-prompt-model": ["clientPromptModel", 1], "chat-models": ["clientPromptModel", 1],
  "max-images": ["maxImages", 1], images: ["slotImages", 1], "slot-images": ["slotImages", 1], "per-run": ["maxPerRun", 1], "per-minute": ["budgetPerMinute", 1], concurrent: ["budgetConcurrent", 1], "min-set": ["minSet", 1], pixels: ["transitionPixels", 1],
});

function bool(value, fallback) {
  if (value == null || String(value).trim() === "") return fallback;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  return fallback;
}

/** One setting checked and normalized; undefined when invalid. */
export function normalizeSetting(key, value) {
  if (key === "enabled") return bool(value, undefined);
  if (NUMERIC[key]) {
    const number = Number(value);
    if (!Number.isFinite(number)) return undefined;
    const [min, max] = NUMERIC[key];
    return Math.min(max, Math.max(min, number));
  }
  if (CHOICES[key]) {
    const text = String(value ?? "").trim().toLowerCase();
    return CHOICES[key].includes(text) ? text : undefined;
  }
  if (STRINGS.has(key)) {
    const text = String(value ?? "").trim();
    if (/[\r\n\0]/.test(text) || text.length > 2_000) return undefined;
    return text;
  }
  return undefined;
}

/** The startup config: defaults < settings < environment. Incognito never enables. */
export function resolveVisualThoughtsConfig(settings = {}, env = process.env) {
  const raw = settings?.agentUtils?.visualThoughts || settings?.visualThoughts || {};
  const config = { ...DEFAULTS };
  for (const [key, value] of Object.entries(raw)) {
    const normalized = normalizeSetting(key, value);
    if (normalized !== undefined) config[key] = normalized;
  }
  // A MAI provider without an explicit size uses MAI's landscape minimum.
  if (config.provider === "mai" && raw.size === undefined) config.size = "1344x768";
  if (config.provider === "mai" && raw.imageModel === undefined) config.imageModel = MAI_IMAGE_DEPLOYMENT;
  const envMap = {
    PI_VISUAL_THOUGHTS: "enabled",
    PI_VISUAL_THOUGHTS_PROMPT_MODEL: "promptModel",
    PI_VISUAL_THOUGHTS_IMAGE_MODEL: "imageModel",
    PI_VISUAL_THOUGHTS_PROVIDER: "provider",
    PI_VISUAL_THOUGHTS_OPACITY: "opacity",
  };
  for (const [name, key] of Object.entries(envMap)) {
    if (env[name] == null || String(env[name]).trim() === "") continue;
    const normalized = normalizeSetting(key, env[name]);
    if (normalized !== undefined) config[key] = normalized;
  }
  config.incognito = bool(env.PI_INCOGNITO, false);
  if (config.incognito) config.enabled = false;
  return config;
}

/**
 * A runtime change from `/thoughts <key> <value>`: `{ key, value }` normalized, or `{ error }`.
 * Seconds aliases (`hold 20`, `fade 2.5`, `interval 30`) convert to milliseconds.
 */
export function parseSettingChange(name, value) {
  const alias = ALIASES[name];
  const key = alias ? alias[0] : name;
  const scale = alias ? alias[1] : 1;
  if (!(key in DEFAULTS) || key === "enabled") return { error: `unknown setting '${name}'` };
  // `/thoughts style none` (or off, clear, -): no house style.
  if (key === "style" && /^\s*(none|off|clear|-)\s*$/i.test(String(value ?? ""))) return { key, value: "" };
  const input = scale !== 1 && Number.isFinite(Number(value)) ? Number(value) * scale : value;
  const normalized = normalizeSetting(key, input);
  if (normalized === undefined) return { error: `invalid value for ${key}: '${value}'` };
  return { key, value: normalized };
}
