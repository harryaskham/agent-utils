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
//
// Rich (the default where the voice is synthesized directly on Azure): the line's delivery is
// decided per sentence by `ssml --tag` (tts-style-rich.js): several styles, rate, pitch, volume,
// pauses and stressed words, passed through inside the agent's own voice. Until the installed
// ssml can tag, or when tagging fails, a line gets one style as above. `styleAuto.rich: false`
// (PI_TTS_STYLE_AUTO_RICH=0) keeps one style per line.

import { readFileSync } from "node:fs";
import { DEFAULT_RICH_TIMEOUT_MS, DEFAULT_SSML_COMMAND, STYLE_SCOPES, createRichTagger, segmentStyle } from "./tts-style-rich.js";

export const AUTO_STYLE = "auto";
export const DEFAULT_STYLE_AUTO_MODEL = "github-copilot/microsoft-decision-1";
export const DEFAULT_STYLE_AUTO_TIMEOUT_MS = 2500;
export const DEFAULT_STYLE_AUTO_MIN_CONFIDENCE = 0.35;
/** The strongest styledegree auto uses when settings give none (the strongest Azure takes is 2). */
export const DEFAULT_STYLE_AUTO_MAX_DEGREE = 1.5;
const CACHE_LIMIT = 128;
const MAX_TEXT = 4000;

/**
 * What each express-as style is for, as the classifier reads it. Styles a voice takes come from
 * tts-voice-styles.json (Azure's voice list); a style missing here is described by its name.
 */
export const STYLE_MEANINGS = Object.freeze({
  neutral: "Plain, matter-of-fact information, a routine step or status, with no particular feeling",
  happy: "Pleased: things are going well, a small success",
  joyful: "Delighted and warm: celebrating something good",
  excited: "Enthusiastic and energetic: a breakthrough, something finally works, big news",
  hopeful: "Optimistic about something still to come: a likely fix, a promising lead",
  relieved: "A worry has passed: a fix worked at last, a scare turned out fine",
  determined: "Resolute: pressing on, committing to a plan despite difficulty",
  confused: "Puzzled: something does not add up, an unexpected result",
  embarrassed: "Sheepish: admitting one's own mistake",
  regretful: "Apologetic and rueful: sorry about something that went wrong",
  sad: "Disappointing or unfortunate news, something lost or failed",
  angry: "Frustrated or indignant at something broken, blocked or repeatedly failing",
  surprised: "Taken aback by something unexpected",
  fearful: "Worried about a risk or danger: something may break or be lost",
  disgusted: "Repelled by something awful, such as very bad code or a mess",
  jealous: "Envious of someone else's result",
  softvoice: "Gentle and soft: reassuring, calming, or delicate news",
  whispering: "A quiet aside, confidential or private",
  shouting: "Only for urgent alarm that demands immediate attention",
  agent: "A helpful assistant's friendly, even delivery of a routine update",
  narrator: "Telling a story or walking through what happened, step by step",
  audiobook: "Reading longer prose aloud, expressive and measured",
  educational: "Explaining or teaching how something works",
  customer_call_center: "Polite, patient service to someone waiting on help",
  cheerful: "Upbeat and bright",
  calm: "Steady and unhurried",
  empathetic: "Caring and understanding toward someone's trouble",
  friendly: "Warm and approachable",
  serious: "Grave and focused: something important or risky",
});

/** The emotions OpenAI-compatible voices are offered (they take any style as instructions). */
export const INSTRUCTION_STYLES = Object.freeze(["happy", "joyful", "excited", "hopeful", "relieved", "determined", "confused", "embarrassed", "regretful", "sad", "angry", "surprised", "softvoice", "whispering"]);

let voiceStyles;
/** Azure's express-as styles by voice ShortName (scripts/refresh-tts-styles.py). */
export function azureVoiceStyles() {
  if (!voiceStyles) {
    try { voiceStyles = JSON.parse(readFileSync(new URL("./tts-voice-styles.json", import.meta.url), "utf8")); }
    catch { voiceStyles = {}; }
  }
  return voiceStyles;
}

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
    styles = Object.fromEntries(value.styles.map(String).map((name) => name.trim()).filter(Boolean).map((name) => [name, STYLE_MEANINGS[name] ?? `Speak in a ${name.replace(/[-_]/g, " ")} manner`]));
  } else if (value.styles && typeof value.styles === "object") {
    styles = Object.fromEntries(Object.entries(value.styles).filter(([name, meaning]) => name.trim() && typeof meaning === "string").map(([name, meaning]) => [name.trim(), meaning]));
  }
  const flag = (raw, fallback) => {
    if (raw == null || String(raw).trim() === "") return fallback;
    const text = String(raw).trim().toLowerCase();
    return ["1", "true", "yes", "on"].includes(text) ? true : ["0", "false", "no", "off"].includes(text) ? false : fallback;
  };
  return {
    rich: flag(env.PI_TTS_STYLE_AUTO_RICH ?? value.rich, true),
    ssmlCommand: String(env.PI_TTS_SSML_COMMAND || value.ssmlCommand || DEFAULT_SSML_COMMAND).trim(),
    richTimeoutMs: number(value.richTimeoutMs, DEFAULT_RICH_TIMEOUT_MS, 500, 30_000),
    ...withScope([env.PI_TTS_STYLE_SCOPE, value.styleScope].map((scope) => String(scope ?? "").trim().toLowerCase()).find((scope) => STYLE_SCOPES.includes(scope))),
    model: String(env.PI_TTS_STYLE_AUTO_MODEL || value.model || DEFAULT_STYLE_AUTO_MODEL).trim(),
    timeoutMs: number(env.PI_TTS_STYLE_AUTO_TIMEOUT_MS ?? value.timeoutMs, DEFAULT_STYLE_AUTO_TIMEOUT_MS, 100, 30_000),
    minConfidence: number(value.minConfidence, DEFAULT_STYLE_AUTO_MIN_CONFIDENCE, 0, 1),
    ...(styles && Object.keys(styles).length ? { styles } : {}),
  };
}

/**
 * The styles a speech configuration can take, by label with what each means; null when none are
 * known. Azure voices (direct, or by name through the speech daemon) take their own StyleList
 * from Azure's voice list, which differs by voice: Harper takes emotions and scenarios, German
 * Klaus emotions only, Grant scenarios only, Iris and Jasper none. Any other style is HTTP 400.
 * Settings' `styles` narrows that list, or names the styles of a voice the list does not know.
 * OpenAI-compatible voices take the styles as instructions.
 */
export function autoStyleCriteria(config = {}, settings = {}, rejected = new Set()) {
  const provider = String(config.provider || "").toLowerCase();
  const voice = String(config.voice || "").trim();
  const allowed = settings.styles ? Object.keys(settings.styles) : undefined;
  let names;
  if (provider === "openai") names = allowed ?? INSTRUCTION_STYLES;
  else if (["azure", "daemon"].includes(provider) && voice) {
    const own = azureVoiceStyles()[voice];
    names = own ? (allowed ? own.filter((style) => allowed.includes(style)) : own) : allowed;
  }
  names = (names || []).filter((style) => style !== "neutral" && !rejected.has(`${voice}\0${style}`));
  if (!names.length) return null;
  const meaning = (style) => settings.styles?.[style] ?? STYLE_MEANINGS[style] ?? `Speak in a ${style.replace(/[-_]/g, " ")} manner`;
  return { neutral: STYLE_MEANINGS.neutral, ...Object.fromEntries(names.map((style) => [style, meaning(style)])) };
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

const HISTORY_LIMIT = 12;

/** `{ styleScope }` when one is set: ssml's own default (the whole line) otherwise. */
const withScope = (styleScope) => (styleScope ? { styleScope } : {});

/** A line's start, for history: one line, at most 72 characters. */
function snippet(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > 72 ? `${flat.slice(0, 71)}…` : flat;
}

/** A rich plan's segments as history keeps them: each one's delivery and the start of its text. */
function planSegments(plan) {
  return (Array.isArray(plan?.segments) ? plan.segments : []).map((segment) => ({
    text: snippet(segment?.text).slice(0, 48),
    ...(segmentStyle(plan, segment) ?? {}),
    ...(Number(segment?.rate) ? { rate: Number(segment.rate) } : {}),
    ...(Number(segment?.pitch) ? { pitch: Number(segment.pitch) } : {}),
    ...(segment?.volume != null && Number(segment.volume) !== 100 ? { volume: Number(segment.volume) } : {}),
    ...(Number(segment?.pause_ms) > 0 ? { pause: Number(segment.pause_ms) } : {}),
    ...(Array.isArray(segment?.emphasis) && segment.emphasis.length ? { stressed: segment.emphasis.map((item) => String(item?.text ?? "")).filter(Boolean) } : {}),
  }));
}

const signed = (value, unit) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value)}${unit}`;

/** One segment's delivery in words: `sad 1.4 · rate −10% · pitch −4% · pause 500 ms · stress "now"`. */
const styleName = ({ style, degree }) => `${style}${degree && degree !== 1 ? ` ${degree}` : ""}`;

function segmentDelivery(segment, { throughout = false } = {}) {
  const parts = throughout ? [] : [segment.style ? styleName(segment) : "plain"];
  if (segment.rate) parts.push(`rate ${signed(segment.rate, "%")}`);
  if (segment.pitch) parts.push(`pitch ${signed(segment.pitch, "%")}`);
  if (segment.volume != null) parts.push(`volume ${segment.volume}`);
  if (segment.pause) parts.push(`pause ${segment.pause} ms`);
  if (segment.stressed?.length) parts.push(`stress ${segment.stressed.map((word) => `"${word}"`).join(", ")}`);
  return parts.join(" · ") || "as the line";
}

/**
 * `/tts styles`: what style=auto gave the latest lines, newest last; each rich line with its
 * segments. `clock(at)` formats a time (local HH:MM:SS by default).
 */
export function formatStyleHistory(history = [], { clock = (at) => new Date(at).toTimeString().slice(0, 8) } = {}) {
  if (!history.length) return "style=auto: nothing spoken with it yet in this session.";
  const lines = [`style=auto, the last ${history.length === 1 ? "line" : `${history.length} lines`} (newest last):`];
  for (const entry of history) {
    const when = clock(entry.at);
    const refused = entry.refused ? " · refused by Azure (HTTP 400), spoken plainly" : "";
    const fallback = entry.note ? ` (rich: ${entry.note})` : "";
    if (entry.rich) {
      // One style for the whole line (ssml 0.4's default scope): said once, in the heading.
      const first = entry.segments[0];
      const throughout = entry.segments.length > 0 && entry.segments.every((segment) => segment.style === first.style && segment.degree === first.degree);
      const whole = throughout ? `, ${first.style ? `${styleName(first)} throughout` : "no style"}` : "";
      lines.push(`${when} rich, ${entry.segments.length} segment${entry.segments.length === 1 ? "" : "s"}${whole} · ${entry.cached ? "cached" : `${entry.ms} ms`}${refused}`);
      entry.segments.forEach((segment, index) => lines.push(`   ${index + 1}. ${segmentDelivery(segment, { throughout })}: "${segment.text}"`));
    } else if (entry.reason) {
      lines.push(`${when} plain: ${entry.reason.replace(/^style=auto: /, "")}${fallback}: "${entry.text}"`);
    } else {
      const pick = entry.style ? `${entry.style} ${entry.styleDegree}` : `plain (${entry.label && entry.label !== "neutral" ? `${entry.label} below the confidence floor` : "neutral"})`;
      lines.push(`${when} one style${fallback}: ${pick} · ${Math.round((entry.confidence ?? 0) * 100)}%${refused}: "${entry.text}"`);
    }
  }
  return lines.join("\n");
}

/**
 * One resolver per speech controller. `resolve(text, config, { signal, registry, rich })` returns
 * `{ fragment }` (rich: the line's SSML delivery fragment, for a caller that can pass SSML
 * through, `rich: true`), `{ style, styleDegree }` for the line, or `{}` for the voice's own
 * manner; it never rejects. `last()` is the latest pick or the reason there was none.
 */
export function createStyleAutoResolver({
  settings = resolveStyleAutoSettings(),
  getRegistry = () => undefined,
  onIssue = () => {},
  now = Date.now,
  env = process.env,
  tagger = settings.rich ? createRichTagger({ command: settings.ssmlCommand, env, timeoutMs: settings.richTimeoutMs, styleScope: settings.styleScope, now }) : undefined,
} = {}) {
  const cache = new Map();
  const issued = new Set();
  // Voice and style pairs Azure refused (HTTP 400): never offered again in this process.
  const rejected = new Set();
  let last = null;
  // Why the latest line was not rich, when it could have been (shown before the one-style pick).
  let richNote = null;
  // Azure refused a rich line (HTTP 400): one style per line from then on in this process.
  let richRefused = false;
  // What the latest lines got, newest last, for `/tts styles`.
  const history = [];
  const remember = (entry, body) => {
    last = entry;
    const record = { ...entry, text: snippet(body), note: richNote ?? undefined };
    history.push(record);
    while (history.length > HISTORY_LIMIT) history.shift();
    return record;
  };
  const issue = (key, reason) => {
    if (!issued.has(key)) { issued.add(key); try { onIssue(reason); } catch {} }
  };
  const none = (reason, body) => {
    remember({ reason, at: now() }, body);
    issue(reason, reason);
    return {};
  };

  async function resolve(text, config = {}, { signal, registry = getRegistry(), rich = false } = {}) {
    const body = String(text ?? "").trim().slice(0, MAX_TEXT);
    if (!body) return {};
    richNote = null;
    if (rich && tagger && !richRefused) {
      try {
        const tagged = await tagger.tag(body, config, { signal });
        if (signal?.aborted) return {};
        const record = remember({ rich: tagged.summary, segments: planSegments(tagged.plan), ms: tagged.ms, cached: !!tagged.cached, at: now() }, body);
        return {
          fragment: tagged.fragment,
          reject() {
            richRefused = true;
            record.refused = true;
            const styles = tagged.summary.styles.length ? `styles ${tagged.summary.styles.join(", ")}` : "no styles";
            issue("rich-refused", `style=auto: Azure refused a rich line (HTTP 400; ${tagged.summary.segments} segments, ${styles}), so it was spoken plainly; one style per line from now on`);
          },
        };
      } catch (error) {
        if (signal?.aborted || error?.code === "aborted") return {};
        richNote = error?.message || String(error);
        // An ssml without --tag is expected while it rolls out: no notice, only status says so.
        if (error?.code !== "unavailable") issue(`rich:${error?.code ?? "failed"}`, `style=auto: rich delivery failed (${richNote})`);
        if (error?.fallback === false) { const reason = `rich: ${richNote}`; richNote = null; remember({ reason, at: now() }, body); return {}; }
      }
    }
    const criteria = autoStyleCriteria(config, settings, rejected);
    // A voice with no styles is spoken as it is, without asking: no notice, it is not a fault.
    if (!criteria) { remember({ reason: `voice ${config.voice || "(provider default)"} takes no styles`, at: now() }, body); return {}; }
    if (typeof registry?.classify !== "function") return none("style=auto: this host offers no classifier models (TUI Pi 1.6+, pi-daemon with modelRegistry.classify)", body);
    let reference;
    try { reference = parseModelReference(settings.model); } catch (error) { return none(error.message, body); }
    const model = typeof registry.getModelOfType === "function"
      ? registry.getModelOfType("classifier", reference.provider, reference.id)
      : registry.findOfType?.("classifier", reference.provider, reference.id);
    if (!model) return none(`style=auto: classifier ${settings.model} is not known here`, body);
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
        if (result?.stopReason !== "stop") return none(`style=auto: ${settings.model} failed (${String(result?.errorMessage || result?.stopReason || "no answer").slice(0, 200)})`, body);
        const answer = result.answers?.style;
        pick = {
          label: String(answer?.choice ?? ""),
          confidence: Number(answer?.confidence ?? 0),
          intensity: Number(result.answers?.intensity?.score),
          ms: now() - started,
        };
      } catch (error) {
        if (signal?.aborted) return {};
        return none(`style=auto: ${settings.model} failed (${String(error?.message || error).slice(0, 200)})`, body);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", abort);
      }
      cache.set(key, pick);
      while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
    }
    const styled = Object.hasOwn(criteria, pick.label) && pick.label !== "neutral" && pick.confidence >= settings.minConfidence;
    const styleDegree = styled ? degreeForIntensity(pick.intensity, maxDegree) : undefined;
    const record = remember({ ...pick, cached: undefined, style: styled ? pick.label : undefined, styleDegree, at: now() }, body);
    if (!styled) return {};
    const voice = String(config.voice || "").trim();
    return {
      style: pick.label,
      styleDegree,
      // The provider refused it after all (the voice list moved on): speak plainly, and never
      // offer this voice that style again.
      reject() {
        rejected.add(`${voice}\0${pick.label}`);
        record.refused = true;
        const reason = `style=auto: ${voice} refused style ${pick.label} (HTTP 400), so that line was spoken plainly; scripts/refresh-tts-styles.py refreshes the voice list`;
        last = { reason, at: now() };
        issue(reason, reason);
      },
    };
  }

  return {
    resolve,
    settings,
    last: () => last,
    /** What the latest lines got (up to 12), newest last. */
    history: () => history.map((entry) => ({ ...entry })),
    /** For status lines: the latest pick (or why there was none). */
    describe() {
      const mode = !tagger ? "" : richRefused ? "one style per line: Azure refused rich SSML · " : richNote ? `one style per line: ${richNote} · ` : "";
      if (!last) return `auto (${tagger ? (tagger.state() === "unprobed" || tagger.state() === "ok" ? "rich, ssml --tag; " : `one style per line: ${tagger.state()}; `) : ""}${settings.model}; nothing spoken yet)`;
      if (last.rich) {
        const r = last.rich;
        const parts = [`${r.segments} segment${r.segments === 1 ? "" : "s"}`, r.styles.length ? r.styles.join(", ") : "no styles"];
        if (r.prosody) parts.push(`${r.prosody} with prosody`);
        if (r.pauses) parts.push(`${r.pauses} pause${r.pauses === 1 ? "" : "s"}`);
        if (r.emphasis) parts.push(`${r.emphasis} stressed`);
        return `auto (rich, last: ${parts.join(" · ")} · ${last.cached ? "cached" : `${last.ms} ms`})`;
      }
      if (last.reason) return `auto (${mode}none: ${last.reason.replace(/^style=auto: /, "")})`;
      return `auto (${mode}last: ${last.style ? `${last.style} ${last.styleDegree}` : `neutral${last.label && last.label !== "neutral" ? `, ${last.label} below ${settings.minConfidence}` : ""}`} · ${Math.round(last.confidence * 100)}% · ${last.ms} ms)`;
    },
  };
}
