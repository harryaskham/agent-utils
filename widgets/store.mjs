// The widgets of this machine: each with its versions, its state, and what went wrong where it was
// opened. One SQLite file, which every session's server shares.
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { applyPatch, patchOf, plainSet, setOf } from "./patch.mjs";

export const MAX_HTML = 2 * 1024 * 1024;
export const MAX_STATE = 1024 * 1024;
const MAX_NAME = 120;
/** Changes kept, so that an open page is sent those it lacks and not the whole state. */
const KEPT_CHANGES = 500;
const MAX_ERRORS = 20;
/** How often another session's changes are looked for, while a page waits for one. */
const LOOK_MS = 400;

const bytes = (text) => Buffer.byteLength(text);
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

export class Widgets {
  #db;
  #session;
  #waiting = new Set();
  #timer;
  #seen;

  constructor(dir, session = "") {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.#session = session;
    this.#db = new DatabaseSync(join(dir, "widgets.sqlite"));
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS widgets (id TEXT PRIMARY KEY, name TEXT NOT NULL, session TEXT NOT NULL, height INTEGER, version INTEGER NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS widgets_name ON widgets (name, at);
      CREATE TABLE IF NOT EXISTS versions (widget TEXT NOT NULL, version INTEGER NOT NULL, html TEXT NOT NULL, words TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (widget, version)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS parts (widget TEXT NOT NULL, version INTEGER NOT NULL, components TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (widget, version)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS changes (widget TEXT NOT NULL, revision INTEGER NOT NULL, patch TEXT NOT NULL, PRIMARY KEY (widget, revision)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS errors (widget TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (widget, version, text)) WITHOUT ROWID;
    `);
  }

  close() {
    clearInterval(this.#timer);
    for (const wake of this.#waiting) wake();
    this.#db.close();
  }

  #row(id) {
    const row = this.#db.prepare("SELECT * FROM widgets WHERE id = ?").get(id);
    if (row === undefined) throw new Error("This widget is not on this machine.");
    return row;
  }

  /**
   * A widget by the name the agent gave it: this session's own, else the newest of that name, as after
   * a conversation went on in another session.
   */
  named(name) {
    const row = this.#db.prepare("SELECT * FROM widgets WHERE name = ? ORDER BY session = ? DESC, at DESC LIMIT 1").get(String(name).trim(), this.#session);
    if (row !== undefined) return row;
    const own = this.#db.prepare("SELECT name FROM widgets WHERE session = ? ORDER BY at DESC LIMIT 20").all(this.#session);
    throw new Error(own.length === 0 ? `There is no widget "${name}". make creates one.` : `There is no widget "${name}". This session has: ${own.map((each) => each.name).join(", ")}.`);
  }

  #change(work) {
    this.#db.exec("BEGIN IMMEDIATE");
    let result;
    try {
      result = work();
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    for (const wake of this.#waiting) wake();
    return result;
  }

  /** A version: a page, or native parts as `compile` made them of what the agent wrote. */
  #write(id, version, { html, words = "", parts }) {
    if (html.trim() === "") throw new Error("html is empty.");
    if (bytes(html) > MAX_HTML) throw new Error("A widget is at most 2 MiB.");
    if (parts === undefined && words.trim() === "") throw new Error("words are missing: what the page shows, for where it cannot be opened.");
    this.#db.prepare("INSERT INTO versions VALUES (?, ?, ?, ?, ?)").run(id, version, html, words.trim(), Date.now());
    if (parts !== undefined) this.#db.prepare("INSERT INTO parts VALUES (?, ?, ?, ?)").run(id, version, JSON.stringify(parts.components), JSON.stringify(parts.state));
    this.#db.prepare("UPDATE widgets SET version = ?, at = ? WHERE id = ?").run(version, Date.now(), id);
    this.#db.prepare("DELETE FROM errors WHERE widget = ?").run(id);
    return version;
  }

  /** A new widget, or the next version of this session's widget of that name. */
  make({ name, words, html, parts, height, state }) {
    const title = String(name).replace(/\s+/g, " ").trim();
    if (title === "" || title.length > MAX_NAME) throw new Error(`name is 1 to ${MAX_NAME} characters.`);
    return this.#change(() => {
      const own = this.#db.prepare("SELECT id, version FROM widgets WHERE name = ? AND session = ?").get(title, this.#session);
      const id = own?.id ?? `w_${randomBytes(9).toString("base64url")}`;
      if (own === undefined) this.#db.prepare("INSERT INTO widgets VALUES (?, ?, ?, ?, 0, 0, '{}', ?)").run(id, title, this.#session, null, Date.now());
      if (height !== undefined) this.#db.prepare("UPDATE widgets SET height = ? WHERE id = ?").run(height, id);
      const before = own === undefined ? undefined : this.read(id);
      const version = this.#write(id, (own?.version ?? 0) + 1, { html, words, parts });
      // What the new version says of the state is new; what it says as before stays as people left it.
      if (parts !== undefined) this.#patch(id, patchOf(before?.state ?? {}, parts.state) ?? {});
      if (state !== undefined) this.#patch(id, state);
      return { id, name: title, version };
    });
  }

  /** The next version, by exact replacements in the newest. `compile` makes native parts of the new text. */
  edit(name, edits, words, compile) {
    return this.#change(() => {
      const { id, version } = this.named(name);
      const newest = this.read(id);
      let html = newest.html;
      for (const [index, { old, new: text }] of edits.entries()) {
        const parts = html.split(old);
        if (old === "" || parts.length !== 2) throw new Error(`Edit ${index + 1}: its old text is in the widget ${old === "" ? "nowhere" : `${parts.length - 1} times`}, and must be there once. Nothing was changed.`);
        html = parts.join(text);
      }
      if (newest.components === undefined) return { id, version: this.#write(id, version + 1, { html, words: words ?? newest.words }) };
      const parts = compile(html);
      const patch = patchOf(newest.state, parts.state) ?? {};
      const now = this.state(id).state;
      for (const path of Object.keys(setOf(patch, newest.state))) {
        const at = (state) => JSON.stringify(path.split("/").slice(1).reduce((held, key) => held?.[key.replaceAll("~1", "/").replaceAll("~0", "~")], state));
        if (at(now) !== at(newest.state)) throw new Error(`$${path} was changed since, by people or by change_state, and this edit would undo it. Leave its line as it was, and change it with change_state. Nothing was changed.`);
      }
      const next = this.#write(id, version + 1, { html, words: words ?? newest.words, parts });
      this.#patch(id, patch);
      return { id, version: next };
    });
  }

  /** One version, the newest by default. */
  read(id, version) {
    const widget = this.#row(id);
    const row = this.#db.prepare("SELECT version, html, words FROM versions WHERE widget = ? AND version = ?").get(id, version ?? widget.version);
    if (row === undefined) throw new Error(`"${widget.name}" has versions 1 to ${widget.version}.`);
    const parts = this.#db.prepare("SELECT components, state FROM parts WHERE widget = ? AND version = ?").get(id, row.version);
    return { ...row, ...(parts === undefined ? {} : { components: JSON.parse(parts.components), state: JSON.parse(parts.state) }) };
  }

  /** What is shown as a widget is opened: its page, or its native parts. */
  open(id) {
    const { name, height, version, revision, state } = this.#row(id);
    const { html, components, words } = this.read(id);
    return { name, version, revision, state: JSON.parse(state), ...(components === undefined ? { html, ...(height === null ? {} : { height }) } : { components }), words };
  }

  #patch(id, patch) {
    if (!isObject(patch)) throw new Error("patch is an object: a JSON merge patch.");
    const before = JSON.parse(this.#row(id).state);
    return this.#hasParts(id) ? this.#keep(id, plainSet(before, setOf(patch, before))) : this.#keep(id, { state: applyPatch(before, patch), patch });
  }

  #hasParts(id) {
    return this.#db.prepare("SELECT 1 FROM parts JOIN widgets ON widget = id AND parts.version = widgets.version WHERE id = ?").get(id) !== undefined;
  }

  /** The next revision of a state, and what made it: values at paths where native parts are open, a merge patch for a page. */
  #keep(id, { state, set, patch = set }) {
    const { revision } = this.#row(id);
    const next = JSON.stringify(state);
    if (bytes(next) > MAX_STATE) throw new Error("A widget's state is at most 1 MiB. Nothing was changed.");
    this.#db.prepare("UPDATE widgets SET state = ?, revision = ? WHERE id = ?").run(next, revision + 1, id);
    this.#db.prepare("INSERT INTO changes VALUES (?, ?, ?)").run(id, revision + 1, JSON.stringify(patch));
    this.#db.prepare("DELETE FROM changes WHERE widget = ? AND revision <= ?").run(id, revision + 1 - KEPT_CHANGES);
    return revision + 1;
  }

  /** Change the state by a merge patch, or by values at paths; its new revision. */
  change(id, { patch, set }) {
    return this.#change(() => {
      if (set === undefined) return this.#patch(id, patch);
      const before = JSON.parse(this.#row(id).state);
      const next = plainSet(before, set);
      return this.#keep(id, this.#hasParts(id) ? next : { state: next.state, patch: patchOf(before, next.state) ?? {} });
    });
  }

  state(id) {
    const { state, revision } = this.#row(id);
    return { state: JSON.parse(state), revision };
  }

  /** What went wrong where a version was opened. Kept for the newest alone, each text once. */
  report(id, version, text) {
    const widget = this.#row(id);
    if (version !== widget.version || this.errors(id).length >= MAX_ERRORS) return;
    this.#db.prepare("INSERT OR IGNORE INTO errors VALUES (?, ?, ?)").run(id, version, String(text).slice(0, 600));
  }

  errors(id) {
    return this.#db.prepare("SELECT text FROM errors WHERE widget = ?").all(id).map((row) => row.text);
  }

  /**
   * What an open widget lacks: the changes since `revision`, or the state whole, and whether there is a
   * newer version. Native parts are told in A2UI's own messages, a new version's parts too.
   */
  #news(id, version, revision) {
    const row = this.#row(id);
    if (row.version === version && row.revision === revision) return undefined;
    const patches = this.#db.prepare("SELECT patch FROM changes WHERE widget = ? AND revision > ? ORDER BY revision").all(id, revision).map((each) => JSON.parse(each.patch));
    if (this.#hasParts(id)) {
      const whole = row.version !== version || patches.length !== row.revision - revision;
      const say = (body) => ({ version: "1.0", ...body });
      const values = whole ? [["/", JSON.parse(row.state)]] : patches.flatMap((set) => Object.entries(set));
      return {
        version: row.version,
        revision: row.revision,
        messages: [
          // (The state first: a part that shows what is new finds it there.)
          ...values.map(([path, value]) => say({ updateDataModel: { surfaceId: id, path, value } })),
          ...(row.version === version ? [] : [say({ updateComponents: { surfaceId: id, components: this.read(id).components } })]),
        ],
      };
    }
    return {
      version: row.version,
      revision: row.revision,
      ...(patches.length === row.revision - revision ? { patches } : { state: JSON.parse(row.state) }),
    };
  }

  /** Wait until an open page lacks something, or `waitMs` passed: then nothing is new. */
  async watch(id, { version, revision, waitMs, signal }) {
    const until = Date.now() + waitMs;
    for (;;) {
      const news = this.#news(id, version, revision);
      const left = until - Date.now();
      if (news !== undefined || left <= 0 || signal?.aborted) return news ?? { version, revision, ...(this.#hasParts(id) ? { messages: [] } : { patches: [] }) };
      this.#look();
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          this.#waiting.delete(done);
          if (this.#waiting.size === 0) {
            clearInterval(this.#timer);
            this.#timer = undefined;
          }
          resolve();
        };
        const timer = setTimeout(done, left);
        signal?.addEventListener("abort", done);
        this.#waiting.add(done);
      });
    }
  }

  /** Another session's server may change a widget: SQLite's own counter says that somebody did. */
  #look() {
    if (this.#timer !== undefined) return;
    const counter = () => this.#db.prepare("PRAGMA data_version").get().data_version;
    this.#seen = counter();
    this.#timer = setInterval(() => {
      const now = counter();
      if (now === this.#seen) return;
      this.#seen = now;
      for (const wake of this.#waiting) wake();
    }, LOOK_MS);
  }
}
