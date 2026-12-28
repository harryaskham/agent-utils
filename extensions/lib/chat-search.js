// Search over what was said in this machine's pi-daemon sessions (bd-571b63): the index, and what is
// asked of it. Everything here is synchronous SQLite, so it runs in a process of its own
// (scripts/pi-fleet.mjs, on this machine or another), never in a session's worker.
//
// - What is indexed: the words of people's and agents' messages. Not thinking, tool calls, their
//   results, or a compaction's summary.
// - The index holds no text, only where each word is. An excerpt is read from the session's own
//   store when it is shown, so a session that is removed leaves nothing readable behind.
// - It is brought up to date when something is searched, from each store's last entry read. Nothing
//   runs in between, and a machine nobody searches never builds one.
// - Stores are opened read-only. The index can be deleted at any time; the next search makes it anew.
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A change to what is indexed, or how, is a new format: the index is then made anew. */
const FORMAT = 1;
/** What is read before it is put in: how much is held, and how long another process may wait for the index. */
const BATCH_MESSAGES = 500;
const BATCH_ENTRIES = 5000;
/** An entry larger than this is no message with words worth finding (a picture, most likely). */
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
/** Entries before the last one read that are looked at again: one may be committed after a later id. */
const OVERLAP = 256;
/** Matches looked at to answer a search: a copied conversation has each message several times. */
const CANDIDATES = 400;
export const MAX_HITS = 50;
const EXCERPT = 320;
const READ_CHARS = 24_000;

const USER = 0;
const ASSISTANT = 1;
const COMPACTION = 2;
const KINDS = new Map([["pi.user", USER], ["pi.assistant", ASSISTANT], ["pi.compaction", COMPACTION]]);

/** pi-daemon's state directory on this machine. */
export function stateDir(env = process.env) {
  const name = env.PI_DAEMON_INSTANCE || "daemon-main";
  return env.PI_DAEMON_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-daemon", name);
}

/** Where the index is: beside the sessions it is about, so it goes with them. */
export const indexPath = (state) => join(state, "plugins", "chat-search", "index.sqlite");

const storePath = (state, session) => join(state, "sessions", session, "session.sqlite");
const readOnly = (path) => new DatabaseSync(path, { readOnly: true, timeout: 5000 });

/** The words of a stored message, or undefined. */
export function wordsOf(message) {
  const content = message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((block) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n") : "";
  return text.trim() === "" ? undefined : text;
}

function openIndex(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout: 30_000 });
  chmodSync(path, 0o600);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  if (db.prepare("PRAGMA user_version").get().user_version === FORMAT) return db;
  db.exec("BEGIN IMMEDIATE");
  // (Another process may have made it meanwhile.)
  if (db.prepare("PRAGMA user_version").get().user_version !== FORMAT) {
    db.exec(`
      DROP TABLE IF EXISTS words; DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS sessions;
      CREATE TABLE sessions (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, last INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session INTEGER NOT NULL, conversation INTEGER NOT NULL,
        entry INTEGER NOT NULL, role INTEGER NOT NULL, at INTEGER NOT NULL, size INTEGER NOT NULL, UNIQUE (session, entry));
      CREATE VIRTUAL TABLE words USING fts5(text, content='', contentless_delete=1, tokenize='porter unicode61 remove_diacritics 2');
      PRAGMA user_version = ${FORMAT};`);
  }
  db.exec("COMMIT");
  return db;
}

/** One transaction: another process may be at the same index. */
function within(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Put in what a session's store has that the index has not. Whether it is all in: false once `until` has passed. */
function follow(db, state, session, until) {
  const store = readOnly(storePath(state, session));
  try {
    db.prepare("INSERT OR IGNORE INTO sessions (id) VALUES (?)").run(session);
    const mark = db.prepare("SELECT n, last FROM sessions WHERE id = ?");
    const newest = store.prepare("SELECT max(id) AS id FROM entries").get().id ?? 0;
    if (mark.get(session).last >= newest) return true;
    const entries = store.prepare("SELECT id, conversation_id AS conversation, CASE WHEN octet_length(record) <= ? THEN record END AS record FROM entries WHERE id > ? ORDER BY id");
    const put = db.prepare("INSERT OR IGNORE INTO messages (session, conversation, entry, role, at, size) VALUES (?, ?, ?, ?, ?, ?)");
    const say = db.prepare("INSERT INTO words (rowid, text) VALUES (?, ?)");
    const done = db.prepare("UPDATE sessions SET last = max(last, ?) WHERE id = ?");
    let said = [];
    let read = 0;
    let last = 0;
    const keep = () => {
      within(db, () => {
        const { n } = mark.get(session);
        for (const { conversation, entry, role, at, text } of said) {
          const { changes, lastInsertRowid } = put.run(n, conversation, entry, role, at, text.length);
          if (changes > 0 && role !== COMPACTION) say.run(lastInsertRowid, text);
        }
        done.run(last, session);
      });
      said = [];
      read = 0;
    };
    for (const row of entries.iterate(MAX_RECORD_BYTES, Math.max(0, mark.get(session).last - OVERLAP))) {
      last = row.id;
      said.push(...messageOf(row));
      read += 1;
      if (said.length < BATCH_MESSAGES && read < BATCH_ENTRIES) continue;
      keep();
      if (Date.now() > until) return last >= newest;
    }
    if (read > 0) keep();
    return true;
  } finally {
    store.close();
  }
}

function messageOf({ id, conversation, record }) {
  // (Most of a store is thinking and tool results: only what may be a message is parsed.)
  if (record === null || !(record.includes('"pi.user"') || record.includes('"pi.assistant"') || record.includes('"pi.compaction"'))) return [];
  const { kind, model } = JSON.parse(record);
  const role = KINDS.get(kind);
  if (role === undefined) return [];
  const messages = [model ?? []].flat();
  const text = role === COMPACTION ? "" : messages.map(wordsOf).filter(Boolean).join("\n");
  if (role !== COMPACTION && text === "") return [];
  return [{ conversation, entry: id, role, at: Number(messages.find((message) => message?.timestamp)?.timestamp ?? 0), text }];
}

/**
 * Bring the index up to date with every session of this machine, for at most `waitMs`. Answers how many
 * sessions are not in it yet, and why any could not be read.
 */
export function catchUp(db, state, waitMs, first) {
  const until = Date.now() + waitMs;
  const root = join(state, "sessions");
  const there = new Set(existsSync(root) ? readdirSync(root).filter((name) => existsSync(storePath(state, name))) : []);
  const gone = db.prepare("SELECT n, id FROM sessions").all().filter(({ id }) => !there.has(id));
  for (const { n } of gone) {
    within(db, () => {
      db.prepare("DELETE FROM words WHERE rowid IN (SELECT id FROM messages WHERE session = ? AND role <> ?)").run(n, COMPACTION);
      db.prepare("DELETE FROM messages WHERE session = ?").run(n);
      db.prepare("DELETE FROM sessions WHERE n = ?").run(n);
    });
  }
  // The one asked about first, then the ones changed last.
  const changed = (id) => Math.max(...["", "-wal"].map((end) => statSync(storePath(state, id) + end, { throwIfNoEntry: false })?.mtimeMs ?? 0));
  const order = [...there].map((id) => [id, id === first ? Infinity : changed(id)]).sort(([, a], [, b]) => b - a);
  let waiting = 0;
  const failed = [];
  for (const [id] of order) {
    try {
      if (!follow(db, state, id, until)) waiting += 1;
    } catch (error) {
      failed.push(`${id}: ${error.message}`);
    }
  }
  return { sessions: there.size, waiting, failed };
}

/**
 * What a person or an agent typed as FTS5 asks for it: every word, in any order; "words in quotes" beside each
 * other; `word*` for its beginnings. All else is only text, so no search is a syntax error.
 */
export function matchOf(query) {
  const terms = [...String(query).matchAll(/"([^"]*)"|(\S+)/g)].flatMap(([, quoted, word]) => {
    const text = (quoted ?? word).replaceAll('"', " ").replaceAll("\0", " ");
    if (!/[\p{L}\p{N}]/u.test(text)) return [];
    return [`"${text}"${quoted === undefined && word.endsWith("*") ? " *" : ""}`];
  });
  return terms.length === 0 ? undefined : terms.join(" AND ");
}

/** The part of a text to show for a search: around the first of its words, longest first. */
export function excerptOf(text, query, length = EXCERPT) {
  const plain = text.replace(/\s+/g, " ").trim();
  const low = plain.toLowerCase();
  const words = [...String(query).toLowerCase().matchAll(/"([^"]*)"|(\S+)/g)].map(([, quoted, word]) => (quoted ?? word).replace(/\*$/, "").trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  let at = -1;
  // (The index knows a word by its stem: "batteries" is found by "battery".)
  for (const cut of [0, 2, 3]) {
    for (const word of words) if (at < 0 && word.length - cut >= Math.min(3, word.length)) at = low.indexOf(word.slice(0, word.length - cut));
    if (at >= 0) break;
  }
  if (plain.length <= length) return plain;
  const start = Math.max(0, Math.min(at - Math.floor(length / 3), plain.length - length));
  return `${start > 0 ? "…" : ""}${plain.slice(start, start + length).trim()}${start + length < plain.length ? "…" : ""}`;
}

/** Titles and directories, from the catalog. Without it a hit has its session's id alone. */
function catalogOf(state) {
  try {
    const db = readOnly(join(state, "catalog.sqlite"));
    try {
      return new Map(db.prepare("SELECT id, title, name, cwd, is_archived AS archived FROM sessions").all().map((row) => [row.id, row]));
    } finally {
      db.close();
    }
  } catch {
    return new Map();
  }
}

function textOf(state, session, entry) {
  const store = readOnly(storePath(state, session));
  try {
    const row = store.prepare("SELECT id, conversation_id AS conversation, record FROM entries WHERE id = ?").get(entry);
    return row === undefined ? undefined : messageOf(row)[0]?.text;
  } finally {
    store.close();
  }
}

const roleName = (role) => (role === USER ? "user" : "assistant");
const timeOf = (value, name) => {
  if (value === undefined) return undefined;
  const at = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(at)) throw new Error(`${name} must be a date, such as 2026-12-24 or 2026-12-24T09:00Z`);
  return at;
};

/**
 * Search what was said. `session`, `conversation`: only there. `here`: the conversation that asks,
 * whose messages since its last compaction are left out, as it still has them.
 */
export function searchChats({ state = stateDir(), query, session, conversation, role, since, until, newest = false, limit = 10, here, waitMs = 20_000 }) {
  const match = matchOf(query);
  if (match === undefined) throw new Error("query needs a word to look for");
  if (role !== undefined && role !== "user" && role !== "assistant") throw new Error("role is user or assistant");
  const most = Math.min(MAX_HITS, Math.max(1, Math.floor(limit)));
  const db = openIndex(indexPath(state));
  try {
    const { waiting, failed, sessions } = catchUp(db, state, waitMs, session ?? here?.session);
    const where = ["words MATCH ?"];
    const values = [match];
    const only = (clause, ...given) => {
      where.push(clause);
      values.push(...given);
    };
    if (session !== undefined) only("s.id = ?", session);
    if (conversation !== undefined) only("m.conversation = ?", conversation);
    if (role !== undefined) only("m.role = ?", role === "user" ? USER : ASSISTANT);
    if (since !== undefined) only("m.at >= ?", timeOf(since, "since"));
    if (until !== undefined) only("m.at < ?", timeOf(until, "until"));
    if (here !== undefined) {
      const compacted = db.prepare("SELECT max(entry) AS entry FROM messages m JOIN sessions s ON s.n = m.session WHERE s.id = ? AND m.conversation = ? AND m.role = ?").get(here.session, here.conversation, COMPACTION).entry ?? 0;
      only("NOT (s.id = ? AND m.conversation = ? AND m.entry > ?)", here.session, here.conversation, compacted);
    }
    const from = `FROM words JOIN messages m ON m.id = words.rowid JOIN sessions s ON s.n = m.session WHERE ${where.join(" AND ")}`;
    const rows = db.prepare(`SELECT s.id AS session, m.conversation, m.entry, m.role, m.at, m.size, words.rank AS score ${from} ORDER BY ${newest ? "m.at DESC, m.entry DESC" : "words.rank"} LIMIT ${CANDIDATES}`).all(...values);
    // A conversation that was moved or copied has the same messages in several sessions: the last one's is shown.
    const catalog = catalogOf(state);
    const seen = new Map();
    for (const row of rows) {
      const key = `${row.role} ${row.at} ${row.size} ${row.score}`;
      const before = seen.get(key);
      if (before === undefined) seen.set(key, { ...row, copies: 1 });
      else {
        const later = row.session > before.session && !catalog.get(row.session)?.archived;
        seen.set(key, { ...(later ? row : before), copies: before.copies + 1 });
      }
    }
    const hits = [...seen.values()];
    return {
      hits: hits.slice(0, most).flatMap(({ session: id, conversation: chat, entry, role: said, at, score }) => {
        const text = textOf(state, id, entry);
        if (text === undefined) return [];
        const about = catalog.get(id);
        return [{ session: id, conversation: chat, entry, role: roleName(said), at: new Date(at).toISOString(), title: about?.name || about?.title || "", cwd: about?.cwd ?? "", excerpt: excerptOf(text, query), score }];
      }),
      more: hits.length > most,
      sessions,
      ...(waiting === 0 ? {} : { waiting }),
      ...(failed.length === 0 ? {} : { failed: failed.slice(0, 5) }),
    };
  } finally {
    db.close();
  }
}

/** The messages around one, in its conversation, oldest first: `before` and `after` of them. */
export function readChat({ state = stateDir(), session, entry, before = 3, after = 3 }) {
  if (!/^[\w.-]{1,128}$/.test(String(session)) || !existsSync(storePath(state, session))) throw new Error(`this machine has no session ${session}`);
  const store = readOnly(storePath(state, session));
  try {
    const at = store.prepare("SELECT conversation_id AS conversation FROM entries WHERE id = ?").get(entry);
    if (at === undefined) throw new Error(`session ${session} has no entry ${entry}`);
    const side = (sign, order, count) => {
      const found = [];
      const rows = store.prepare(`SELECT id, conversation_id AS conversation, record FROM entries WHERE conversation_id = ? AND id ${sign} ? AND octet_length(record) <= ? ORDER BY id ${order}`);
      for (const row of rows.iterate(at.conversation, entry, MAX_RECORD_BYTES)) {
        if (found.length >= count) break;
        const message = messageOf(row)[0];
        if (message !== undefined && message.role !== COMPACTION) found.push(message);
      }
      return found;
    };
    const cap = (count) => Math.min(50, Math.max(0, Math.floor(count)));
    const messages = [...side("<", "DESC", cap(before)).reverse(), ...side(">=", "ASC", cap(after) + 1)];
    // What there is no room for is cut from each message alike, the one asked for last.
    const each = Math.floor(READ_CHARS / Math.max(1, messages.length));
    const about = catalogOf(state).get(session);
    return {
      session,
      conversation: at.conversation,
      title: about?.name || about?.title || "",
      messages: messages.map(({ entry: id, role, at: when, text }) => {
        const room = id === entry ? READ_CHARS : each;
        return { entry: id, role: roleName(role), at: new Date(when).toISOString(), text: text.length <= room ? text : `${text.slice(0, room)}… (${text.length - room} more characters)` };
      }),
    };
  } finally {
    store.close();
  }
}

/** Remove the index: the next search makes it anew. */
export function forgetIndex(state = stateDir()) {
  rmSync(dirname(indexPath(state)), { recursive: true, force: true });
}

/** One request as JSON, answered as JSON: what another process or machine asks (chat-search-fleet.js). */
export function answerRequest(input, env = process.env) {
  try {
    const { method, ...request } = JSON.parse(input);
    const state = stateDir(env);
    if (method === "search") return searchChats({ ...request, state });
    if (method === "read") return readChat({ ...request, state });
    return { error: `unknown method ${method}` };
  } catch (error) {
    return { error: error.message };
  }
}
