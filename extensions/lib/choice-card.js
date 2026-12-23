// A question with something to show (bd-e223d6), as /choices asks it in pi-client: the question,
// its choices with the recommended one marked, and under them its pictures, links and diffs and
// then the highlighted choice's. Up and Down move, Enter answers, Escape goes back.
//
// Pictures and diffs get smaller until the card fits the terminal; what still does not is cut and
// counted. They come last, so in a low split pane, whose height a card is not told, only they go.
//
// Plain JavaScript with no import: `kit` is pi-client's own pi-tui, and pictures come from the
// session's host (ctx.sessionMedia). What cannot be drawn is named instead.
export const MAX_IMAGE_ROWS = 14;
export const MAX_DIFF_ROWS = 16;
/** What a picture and a diff may take, the first that fits; no rows for a picture is its name alone. */
const SIZES = [
  { image: MAX_IMAGE_ROWS, diff: MAX_DIFF_ROWS },
  { image: 10, diff: 12 },
  { image: 7, diff: 8 },
  { image: 4, diff: 5 },
  { image: 0, diff: 3 },
];
/** The terminal's rows that are not the card's: the session's title, status lines and footer. */
const AROUND = 7;

const list = (value) => (Array.isArray(value) ? value.filter((item) => item !== null && typeof item === "object") : []);
/** An agent's text, never a terminal's instruction. */
const plain = (value) => String(value ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");

/** Whether a question has more to show than its words. */
export function hasCard(question) {
  if (typeof question?.recommended === "string" && question.recommended !== "") return true;
  if (list(question?.attachments).length > 0) return true;
  const byChoice = question?.choiceAttachments;
  return byChoice !== null && typeof byChoice === "object" && Object.values(byChoice).some((attachments) => list(attachments).length > 0);
}

export class ChoiceCard {
  /** `options`: what may be picked, as listed. `done(option)`, or `done(undefined)` for Escape. */
  constructor({ kit, tui, theme, question, options, media, done }) {
    Object.assign(this, { kit, tui, theme, question, options, media, done });
    this.index = 0;
    this.focused = false;
    this.pictures = new Map();
    for (const item of [question.attachments, ...Object.values(question.choiceAttachments ?? {})].flatMap(list)) if (item.type === "image") this.load(item.uri);
  }

  load(uri) {
    if (typeof uri !== "string" || this.pictures.has(uri)) return;
    this.pictures.set(uri, { state: "loading" });
    const settle = (picture) => {
      this.pictures.set(uri, picture);
      this.tui?.requestRender?.();
    };
    Promise.resolve(this.media?.(uri)).then(
      (item) => settle(item?.data ? { state: "ready", item, drawn: new Map() } : { state: "missing" }),
      () => settle({ state: "missing" }),
    );
  }

  handleInput(data) {
    const { matchesKey } = this.kit;
    const move = (to) => {
      this.index = (to + this.options.length) % this.options.length;
      this.tui?.requestRender?.();
    };
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return this.done(undefined);
    if (matchesKey(data, "enter") || matchesKey(data, "return")) return this.done(this.options[this.index]);
    if (matchesKey(data, "up")) return move(this.index - 1);
    if (matchesKey(data, "down")) return move(this.index + 1);
    if (matchesKey(data, "home")) return move(0);
    if (matchesKey(data, "end")) return move(this.options.length - 1);
    return undefined;
  }

  invalidate() {
    for (const picture of this.pictures.values()) picture.drawn?.clear();
  }

  wrap(text, width, style = (value) => value, indent = "") {
    const inner = Math.max(8, width - indent.length);
    return plain(text).split("\n").flatMap((line) => (line === "" ? [""] : this.kit.wrapTextWithAnsi(line, inner).map((part) => indent + style(part))));
  }

  image(item, width, rows) {
    const { theme, kit } = this;
    const name = plain(item.title || "picture");
    const label = theme.fg("dim", name);
    const picture = this.pictures.get(item.uri);
    if (picture?.state === "loading") return [label, theme.fg("dim", "loading…")];
    if (picture?.state !== "ready") return [theme.fg("warning", `${name} is unavailable`)];
    if (rows === 0) return [theme.fg("dim", `[picture: ${name}] (no room to draw it)`)];
    if (!kit.getCapabilities().images) return [theme.fg("dim", `[picture: ${name}] (this terminal draws none)`)];
    const size = `${width}x${rows}`;
    let drawn = picture.drawn.get(size);
    if (drawn === undefined) {
      drawn = new kit.Image(picture.item.data, picture.item.mimeType, { fallbackColor: (text) => theme.fg("dim", text) }, { maxWidthCells: Math.min(width, 72), maxHeightCells: rows, filename: name });
      picture.drawn.set(size, drawn);
    }
    return [label, ...drawn.render(width)];
  }

  diff(item, width, rows) {
    const { theme, kit } = this;
    const lines = plain(item.text).replace(/\n$/, "").split("\n");
    const color = (line) => (/^(\+\+\+|---|@@|diff |index )/.test(line) ? "muted" : line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext");
    const more = lines.length - rows;
    return [
      theme.fg("dim", plain(item.title || "diff")),
      ...lines.slice(0, rows).map((line) => theme.fg(color(line), kit.truncateToWidth(line, width, "…"))),
      ...(more > 0 ? [theme.fg("dim", `… ${more} more line${more === 1 ? "" : "s"}`)] : []),
    ];
  }

  attachments(items, width, size) {
    return list(items).flatMap((item) => {
      if (item.type === "image") return ["", ...this.image(item, width, size.image)];
      if (item.type === "diff") return ["", ...this.diff(item, width, size.diff)];
      if (item.type === "link") {
        const title = plain(item.title);
        return ["", ...this.wrap(title ? `${title}: ${item.url}` : item.url, width, (part) => this.theme.fg("mdLink", part))];
      }
      return [];
    });
  }

  render(width) {
    const rows = Number(this.tui?.terminal?.rows);
    const room = rows > 0 ? rows - AROUND : Infinity;
    let drawn;
    for (const size of SIZES) {
      drawn = this.draw(width, size);
      if (drawn.head.length + drawn.shown.length <= room) return [...drawn.head, ...drawn.shown];
    }
    // Still too much at the smallest size, which has no pictures: cut and counted, or a terminal
    // that shows the end of what is drawn would lose the question and its choices.
    const { head, shown } = drawn;
    const kept = shown.slice(0, Math.max(0, room - head.length - 1));
    const left = shown.slice(kept.length).filter((line) => line !== "").length;
    return room > head.length ? [...head, ...kept, this.theme.fg("dim", ` … ${left} more line${left === 1 ? "" : "s"}`)] : head;
  }

  draw(width, size) {
    const { theme, question } = this;
    const inner = Math.max(12, width - 2);
    const apart = question.summaries !== null && typeof question.summaries === "object";
    const context = apart ? question.callerContext : question.context;
    const lines = [theme.fg("border", "─".repeat(inner)), ...this.wrap(question.question, inner, (part) => theme.bold(part))];
    if (context) lines.push("", ...this.wrap(context, inner, (part) => theme.fg("muted", part)));
    lines.push("");
    for (const [index, option] of this.options.entries()) {
      const here = index === this.index;
      const mark = option === question.recommended ? theme.fg("success", " · recommended") : "";
      const [first = "", ...rest] = this.wrap(option, inner - 2 - (mark ? 14 : 0), (part) => (here ? theme.fg("accent", part) : part));
      lines.push(`${here ? theme.fg("accent", "▸ ") : "  "}${first}${mark}`, ...rest.map((part) => `  ${part}`));
      const summary = apart && Object.hasOwn(question.summaries, option) ? question.summaries[option] : undefined;
      if (summary) lines.push(...this.wrap(summary, inner, (part) => theme.fg("dim", part), "    "));
    }
    lines.push("", theme.fg("dim", "↑/↓ choose · enter answer · esc back"));
    const shown = [...this.attachments(question.attachments, inner, size), ...this.attachments(question.choiceAttachments?.[this.options[this.index]], inner, size)];
    const inset = (line) => (line === "" ? "" : ` ${line}`);
    return { head: lines.map(inset), shown: shown.map(inset) };
  }
}

/** Ask a question with its card: the option picked, or undefined for Escape. Rejects where it cannot be drawn. */
export async function askWithCard(ctx, question, options, { loadKit = () => import("@earendil-works/pi-tui") } = {}) {
  const kit = await loadKit();
  return ctx.ui.custom((tui, theme, _keybindings, done) => new ChoiceCard({ kit, tui, theme, question, options, media: ctx.sessionMedia, done }));
}
