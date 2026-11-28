// style=auto for /tts and /narrate: a classifier chooses each line's speaking style.
//
// `/tts style=auto` (or `agentUtils.tts.style: "auto"`, `/narrate style=auto`) asks a classifier
// model (github-copilot/microsoft-decision-1 by default, through Pi's ctx.modelRegistry.classify)
// which of the voice's express-as styles suits the line about to be spoken, and how strongly.
// TUI Pi and Durable sessions (pi-daemon's info.modelRegistry) use the same resolver.
//
// Speech never waits long for it and never fails because of it: with no classifier, an error,
// a timeout, low confidence or a voice with no known styles, the line is spoken in the voice's
// own manner (no express-as). An unresolved "auto" never reaches a provider (see
// `withoutAutoStyle`).

export const AUTO_STYLE = "auto";
export const DEFAULT_STYLE_AUTO_MODEL = "github-copilot/microsoft-decision-1";
export const DEFAULT_STYLE_AUTO_TIMEOUT_MS = 2500;
export const DEFAULT_STYLE_AUTO_MIN_CONFIDENCE = 0.35;
/** The strongest styledegree auto uses when settings give none (the strongest Azure takes is 2). */
export const DEFAULT_STYLE_AUTO_MAX_DEGREE = 1.5;
const CACHE_LIMIT = 128;
const MAX_TEXT = 4000;

/**
 * The express-as styles MAI-Voice-2.1 and MAI-Voice-2.1-Flash take, with what each is for.
 * Measured against Azure on 28 Nov 2026: any other style (cheerful, calm, empathetic, fearful,
 * surprised, newscast …) is HTTP 400, and MAI-Voice-2 takes only neutral.
 */
export const MAI_VOICE_STYLES = Object.freeze({
  neutral: "Plain, matter-of-fact information, a routine step or status, with no particular feeling",
  happy: "Pleased: things are going well, a small success",
  joyful: "Delighted and warm: celebrating something good",
  excited: "Enthusiastic and energetic: a breakthrough, something finally works, big news",
  hopeful: "Optimistic about something still to come: a likely fix, a promising lead",
  relieved: "A worry has passed: a fix worked at last, a scare turned out fine",
  determined: "Resolute: pressing on, committing to a plan despite difficulty",
  confused: "Puzzled: something does not add up, an unexpected result",
  embarrassed: "Sheepish: admitting one's own mistake, apologising",
  sad: "Disappointing or unfortunate news, regret, something lost or failed",
  angry: "Frustrated or indignant at something broken, blocked or repeatedly failing",
  whispering: "A quiet aside, confidential or private",
  shouting: "Only for urgent alarm that demands immediate attention",
});

const INTENSITY = ["barely: a faint hint", "mildly", "clearly", "strongly: as much as the voice can"];

export function isAutoStyle(value) {
  return typeof value === "string" && value.trim().toLowerCase() === AUTO_STYLE;
}

/** Speech options with an unresolved style=auto removed (and its degree with it): the voice's own manner. */
export function withoutAutoStyle(options) {
  if (!options || !isAutoStyle(options.style)) return options;
  const { style: _style, styleDegree: _degree, styledegree: _lower, ...rest } = options;
  return rest;
}

/** `agentUtils.tts.styleAuto` with the environment's overrides, validated. */
export function resolveStyleAutoSettings(persisted = {}, env = process.env) {
  const value = persisted && typeof persisted === "object" && !Array.isArray(persisted) ? persisted : {};
  const number = (raw, fallback, min, max) => {
    const n = Number(raw);
    return raw != null && raw !== "" && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  let styles;
  if (Array.isArray(value.styles)) {
    styles = Object.fromEntries(value.styles.map(String).map((name) => name.trim()).filter(Boolean).map((name) => [name, MAI_VOICE_STYLES[name] ?? name]));
  } else if (value.styles && typeof value.styles === "object") {
    styles = Object.fromEntries(Object.entries(value.styles).filter(([name, meaning]) => name.trim() && typeof meaning === "string").map(([name, meaning]) => [name.trim(), meaning]));
  }
  return {
    model: String(env.PI_TTS_STYLE_AUTO_MODEL || value.model || DEFAULT_STYLE_AUTO_MODEL).trim(),
    timeoutMs: number(env.PI_TTS_STYLE_AUTO_TIMEOUT_MS ?? value.timeoutMs, DEFAULT_STYLE_AUTO_TIMEOUT_MS, 100, 30_000),
    minConfidence: number(value.minConfidence, DEFAULT_STYLE_AUTO_MIN_CONFIDENCE, 0, 1),
    ...(styles && Object.keys(styles).length ? { styles } : {}),
  };
}

/**
 * The styles a speech configuration can take, by label with what each means; null when none are
 * known. Settings' `styles` win; else MAI-Voice-2.1 voices on Azure (direct or through the speech
 * daemon) take MAI_VOICE_STYLES, and OpenAI-compatible voices take them as instructions.
 */
export function autoStyleCriteria(config = {}, settings = {}) {
  if (settings.styles) return { neutral: MAI_VOICE_STYLES.neutral, ...settings.styles };
  const provider = String(config.provider || "").toLowerCase();
  if (provider === "openai") return MAI_VOICE_STYLES;
  if (["azure", "daemon"].includes(provider) && /:MAI-Voice-2\.1(?:-Flash)?$/i.test(String(config.voice || "").trim())) return MAI_VOICE_STYLES;
  return null;
}

/** "provider/id" (the id may hold slashes) to its parts. */
export function parseModelReference(reference) {
  const text = String(reference || "").trim();
  const slash = text.indexOf("/");
  if (slash <= 0 || slash === text.length - 1) throw new Error(`style=auto: model must be provider/id, not '${text}'`);
  return { provider: text.slice(0, slash), id: text.slice(slash + 1) };
}

/** A styledegree from the classifier's intensity (0–3), up to `maxDegree`. */
export function degreeForIntensity(score, maxDegree = DEFAULT_STYLE_AUTO_MAX_DEGREE) {
  const top = Number.isFinite(maxDegree) && maxDegree >= 0.01 && maxDegree <= 2 ? maxDegree : DEFAULT_STYLE_AUTO_MAX_DEGREE;
  const level = Math.max(0, Math.min(INTENSITY.length - 1, Number.isFinite(score) ? score : 1));
  const degree = top * (0.4 + (0.6 * level) / (INTENSITY.length - 1));
  return Math.max(0.01, Math.min(2, Math.round(degree * 100) / 100));
}

/** The classifier questions for one line. */
export function styleQuestions(criteria) {
  return {
    style: {
      type: "choice",
      instructions: "This text is about to be read aloud by a coding agent's voice. Which speaking style suits it best? Choose neutral unless the text clearly carries that feeling.",
      criteria,
    },
    intensity: {
      type: "score",
      instructions: "How strongly should that style be expressed when reading it aloud?",
      criteria: INTENSITY,
    },
  };
}

/**
 * One resolver per speech controller. `resolve(text, config, { signal, registry })` returns
 * `{ style, styleDegree }` for the line, or `{}` for the voice's own manner; it never rejects.
 * `last()` is the latest pick or the reason there was none, for status lines.
 */
export function createStyleAutoResolver({
  settings = resolveStyleAutoSettings(),
  getRegistry = () => undefined,
  onIssue = () => {},
  now = Date.now,
} = {}) {
  const cache = new Map();
  const issued = new Set();
  let last = null;
  const none = (reason) => {
    last = { reason, at: now() };
    if (!issued.has(reason)) { issued.add(reason); try { onIssue(reason); } catch {} }
    return {};
  };

  async function resolve(text, config = {}, { signal, registry = getRegistry() } = {}) {
    const body = String(text ?? "").trim().slice(0, MAX_TEXT);
    if (!body) return {};
    const criteria = autoStyleCriteria(config, settings);
    if (!criteria) return none(`style=auto: no styles known for voice ${config.voice || "(provider default)"}; set agentUtils.tts.styleAuto.styles`);
    if (typeof registry?.classify !== "function") return none("style=auto: this host offers no classifier models (TUI Pi 1.6+, pi-daemon with modelRegistry.classify)");
    let reference;
    try { reference = parseModelReference(settings.model); } catch (error) { return none(error.message); }
    const model = typeof registry.getModelOfType === "function"
      ? registry.getModelOfType("classifier", reference.provider, reference.id)
      : registry.findOfType?.("classifier", reference.provider, reference.id);
    if (!model) return none(`style=auto: classifier ${settings.model} is not known here`);
    const maxDegree = Number(config.styleDegree ?? config.styledegree);
    const key = JSON.stringify([settings.model, Object.keys(criteria), body]);
    let pick = cache.get(key);
    if (pick) { cache.delete(key); cache.set(key, pick); }
    else {
      const started = now();
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener?.("abort", abort, { once: true });
      let timer;
      try {
        const timeout = new Promise((resolveTimeout) => { timer = setTimeout(() => { controller.abort(); resolveTimeout({ stopReason: "error", errorMessage: `timed out after ${settings.timeoutMs} ms` }); }, settings.timeoutMs); });
        const result = await Promise.race([
          Promise.resolve().then(() => registry.classify(model, { state: { spoken_text: body }, questions: styleQuestions(criteria) }, { signal: controller.signal })),
          timeout,
        ]);
        if (signal?.aborted) return {};
        if (result?.stopReason !== "stop") return none(`style=auto: ${settings.model} failed (${String(result?.errorMessage || result?.stopReason || "no answer").slice(0, 200)})`);
        const answer = result.answers?.style;
        pick = {
          label: String(answer?.choice ?? ""),
          confidence: Number(answer?.confidence ?? 0),
          intensity: Number(result.answers?.intensity?.score),
          ms: now() - started,
        };
      } catch (error) {
        if (signal?.aborted) return {};
        return none(`style=auto: ${settings.model} failed (${String(error?.message || error).slice(0, 200)})`);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", abort);
      }
      cache.set(key, pick);
      while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
    }
    const styled = Object.hasOwn(criteria, pick.label) && pick.label !== "neutral" && pick.confidence >= settings.minConfidence;
    const styleDegree = styled ? degreeForIntensity(pick.intensity, maxDegree) : undefined;
    last = { ...pick, style: styled ? pick.label : undefined, styleDegree, at: now() };
    return styled ? { style: pick.label, styleDegree } : {};
  }

  return {
    resolve,
    settings,
    last: () => last,
    /** For status lines: the latest pick (or why there was none). */
    describe() {
      if (!last) return `auto (${settings.model}; nothing spoken yet)`;
      if (last.reason) return `auto (none: ${last.reason.replace(/^style=auto: /, "")})`;
      return `auto (last: ${last.style ? `${last.style} ${last.styleDegree}` : `neutral${last.label && last.label !== "neutral" ? `, ${last.label} below ${settings.minConfidence}` : ""}`} · ${Math.round(last.confidence * 100)}% · ${last.ms} ms)`;
    },
  };
}
