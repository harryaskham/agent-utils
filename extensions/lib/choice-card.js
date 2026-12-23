// A question with something to show (bd-e223d6), as /choices asks it in pi-client: the question,
// its pictures, links and diffs, its choices with the recommended one marked, and under them what
// the highlighted choice shows. Up and Down move, Enter answers, Escape goes back.
//
// Plain JavaScript with no import: `kit` is pi-client's own pi-tui, and pictures come from the
// session's host (ctx.sessionMedia). What cannot be drawn is named instead.
export const MAX_IMAGE_ROWS = 14;
export const MAX_DIFF_ROWS = 16;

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

  image(item, width) {
    const { theme, kit } = this;
    const name = plain(item.title || "picture");
    const label = theme.fg("dim", name);
    const picture = this.pictures.get(item.uri);
    if (picture?.state === "loading") return [label, theme.fg("dim", "loading…")];
    if (picture?.state !== "ready") return [theme.fg("warning", `${name} is unavailable`)];
    if (!kit.getCapabilities().images) return [theme.fg("dim", `[picture: ${name}] (this terminal draws none)`)];
    let drawn = picture.drawn.get(width);
    if (drawn === undefined) {
      drawn = new kit.Image(picture.item.data, picture.item.mimeType, { fallbackColor: (text) => theme.fg("dim", text) }, { maxWidthCells: Math.min(width, 72), maxHeightCells: MAX_IMAGE_ROWS, filename: name });
      picture.drawn.set(width, drawn);
    }
    return [label, ...drawn.render(width)];
  }

  diff(item, width) {
    const { theme, kit } = this;
    const lines = plain(item.text).replace(/\n$/, "").split("\n");
    const color = (line) => (/^(\+\+\+|---|@@|diff |index )/.test(line) ? "muted" : line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext");
    const more = lines.length - MAX_DIFF_ROWS;
    return [
      theme.fg("dim", plain(item.title || "diff")),
      ...lines.slice(0, MAX_DIFF_ROWS).map((line) => theme.fg(color(line), kit.truncateToWidth(line, width, "…"))),
      ...(more > 0 ? [theme.fg("dim", `… ${more} more line${more === 1 ? "" : "s"}`)] : []),
    ];
  }

  attachments(items, width) {
    return list(items).flatMap((item) => {
      if (item.type === "image") return [...this.image(item, width), ""];
      if (item.type === "diff") return [...this.diff(item, width), ""];
      if (item.type === "link") {
        const title = plain(item.title);
        return [...this.wrap(title ? `${title}: ${item.url}` : item.url, width, (part) => this.theme.fg("mdLink", part)), ""];
      }
      return [];
    });
  }

  render(width) {
    const { theme, question } = this;
    const inner = Math.max(12, width - 2);
    const apart = question.summaries !== null && typeof question.summaries === "object";
    const context = apart ? question.callerContext : question.context;
    const lines = [theme.fg("border", "─".repeat(inner)), ...this.wrap(question.question, inner, (part) => theme.bold(part))];
    if (context) lines.push("", ...this.wrap(context, inner, (part) => theme.fg("muted", part)));
    lines.push("", ...this.attachments(question.attachments, inner));
    for (const [index, option] of this.options.entries()) {
      const here = index === this.index;
      const mark = option === question.recommended ? theme.fg("success", " · recommended") : "";
      const [first = "", ...rest] = this.wrap(option, inner - 2 - (mark ? 14 : 0), (part) => (here ? theme.fg("accent", part) : part));
      lines.push(`${here ? theme.fg("accent", "▸ ") : "  "}${first}${mark}`, ...rest.map((part) => `  ${part}`));
      const summary = apart && Object.hasOwn(question.summaries, option) ? question.summaries[option] : undefined;
      if (summary) lines.push(...this.wrap(summary, inner, (part) => theme.fg("dim", part), "    "));
    }
    const shown = this.attachments(question.choiceAttachments?.[this.options[this.index]], inner);
    if (shown.length > 0) lines.push("", ...shown);
    else lines.push("");
    lines.push(theme.fg("dim", "↑/↓ choose · enter answer · esc back"));
    return lines.map((line) => (line === "" ? "" : ` ${line}`));
  }
}

/** Ask a question with its card: the option picked, or undefined for Escape. Rejects where it cannot be drawn. */
export async function askWithCard(ctx, question, options, { loadKit = () => import("@earendil-works/pi-tui") } = {}) {
  const kit = await loadKit();
  return ctx.ui.custom((tui, theme, _keybindings, done) => new ChoiceCard({ kit, tui, theme, question, options, media: ctx.sessionMedia, done }));
}
