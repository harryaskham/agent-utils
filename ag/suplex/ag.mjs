// ag in Suplex: a server plugin (Suplex docs/PLUGINS.md) that puts ag's dash in every Suplex
// client's lists, a thing for each of its tabs (Choices, Health, Sessions, ...), each a page
// the client loads itself (`url`): the dash's own page, at that tab. A pane of one is
// pinned, split and arranged as any other thing.
//
// It serves nothing and writes nothing to ag: the pages are `ag dash`'s, at the address the
// fleet reaches it by. It reads the dash once, as it begins, for which tabs it shows, and
// nothing after: never on a clock.
//
// With AG_MARKS=1 it also says after a tab what the dash's own badge says (questions that
// wait, nodes that are not well), from the feed the dash sends its own page. That is off
// unless asked for, because it is not free: a dash whose feed is followed is a watched
// one, which reads the fleet's questions again every 20 s for as long as it is watched
// (ag 0.12: `current()` in dash.rs), and this follows it day and night.
//
//   node ag.mjs                              (with `suplex-sdk` where Node finds it)
//
// In a node's config it is one of Suplex's plugins, run through a two-line shim that hands
// it the SDK (as yoneda's is):
//
//   import * as sdk from "suplex-sdk"; await (await import(process.env.AG_SUPLEX)).run(sdk);
//
//   AG_URL     where `ag dash` is, as this program reaches it (else http://127.0.0.1:7795)
//   AG_PAGES   where the fleet's clients reach it (else http://REACH:PORT: REACH what the
//              node's Suplex daemon says it is reached by, PORT AG_URL's; and with no such
//              name AG_URL, which is this machine alone)
//   AG_NAME    the backend's name (else ag)
//   AG_MARKS   1: what the dash's badges say stands after its tabs, from its feed (see above)

import { fileURLToPath } from "node:url";

const schema = {
  title: "ag",
  levels: [
    { name: "shelf", arrangement: "list", children: ["tab"], ops: [] },
    { name: "tab", arrangement: "leaf", kinds: ["tab"], ops: [] },
  ],
  root: ["shelf"],
  // (A tab is a place: a pane on Health stays on Health, whatever is followed out of it. Suplex `stays`.)
  kinds: { tab: { presentations: ["url"], stays: true } },
};

/** The dash's tabs, in its order: the word in its address, and what it is called. */
export const TABS = [
  ["choices", "Choices"],
  ["health", "Health"],
  ["mail", "Mail"],
  ["sessions", "Sessions"],
  ["loops", "Loops"],
  ["tts", "TTS"],
  ["switchboard", "Switchboard"],
  ["images", "Images"],
  ["audio", "Audio"],
  ["canvases", "Canvases"],
];

/** A count as the dash's badge writes it: 1234 is 1.2k, and 12345 is 12k. */
export const compact = (n) => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
const many = (n, one, more) => `${n} ${n === 1 ? one : more}`;

/**
 * What stands after each tab, from what the dash says of itself (its `summary`, or its
 * whole state): `{tab: {detail?, activity}}`. What the dash's own badge counts, in words;
 * a question that waits is a tab that waits for a person, and a node in error is an error.
 */
export function marks(said) {
  const out = {};
  for (const [tab] of TABS) out[tab] = { activity: "idle" };
  const waiting = count(said?.actionable ?? said?.choices?.actionable);
  if (waiting > 0) out.choices = { detail: `${waiting} waiting`, activity: "blocked" };
  const counts = said?.doctor?.counts ?? {};
  const [bad, warn, off] = [count(counts.error), count(counts.warn), count(counts.offline)];
  if (bad > 0) out.health = { detail: many(bad, "error", "errors"), activity: "error" };
  else if (warn > 0) out.health = { detail: many(warn, "warning", "warnings"), activity: "idle" };
  else if (off > 0) out.health = { detail: `${off} offline`, activity: "idle" };
  const running = count(said?.loops?.loops) + count(said?.loops?.goals);
  if (running > 0) out.loops.detail = String(running);
  const mail = said?.mail ?? {};
  const idleHeld = count(mail.idle_pending);
  const held = count(mail.pending);
  if (idleHeld > 0) out.mail = { detail: `${compact(idleHeld)} held`, activity: "blocked" };
  else if (held > 0) out.mail.detail = `${compact(held)} held`;
  const board = said?.switchboard ?? {};
  if (count(board.calls) > 0) out.switchboard.detail = "on call";
  else if (count(board.routed) > 0) out.switchboard.detail = String(count(board.routed));
  if (count(said?.images?.images) > 0) out.images.detail = compact(count(said.images.images));
  if (count(said?.audio?.clips) > 0) out.audio.detail = compact(count(said.audio.clips));
  if (count(said?.canvases?.canvases) > 0) out.canvases.detail = String(count(said.canvases.canvases));
  return out;
}

/** The tabs the dash shows: all but those it hides (Mail, Sessions and Switchboard, where its state says they are not enabled). */
export function shown(state) {
  return TABS.filter(([tab]) => !((tab === "mail" || tab === "sessions" || tab === "switchboard") && state?.[tab]?.enabled !== true));
}

/** A tab's thing: the same after a restart, so that a pane finds its tab again. */
export const idOf = (tab) => `t_${tab}`;
/** A tab's page: the dash, at that tab. */
export const pageOf = (pages, tab) => `${pages}/#${tab}`;

export const entity = (pages, [tab, title], mark) => ({
  id: idOf(tab),
  level: "tab",
  kind: "tab",
  parent: "tabs",
  title,
  state: { url: pageOf(pages, tab), title, named: true, activity: mark.activity, ...(mark.detail === undefined ? {} : { detail: mark.detail }) },
});

/**
 * What there is to say of the tabs as they are now, after what was said last (`said`: each
 * thing as JSON, by its ID; `order`: their IDs as they stood; `sure`: whether it has said
 * yet that it knows what it has): an edit of the tree, or nothing where nothing is other.
 * A summary that says what the last one did says nothing.
 */
export function edits(said, order, now, sure) {
  const put = now.filter((one) => said.get(one.id) !== JSON.stringify(one));
  const ids = new Set(now.map((one) => one.id));
  const ended = [...said.keys()].filter((id) => !ids.has(id));
  const children = now.map((one) => one.id);
  const moved = children.join(" ") !== order;
  const first = sure ? {} : { unsure: null };
  if (put.length === 0 && ended.length === 0 && !moved) return sure ? null : first;
  return { put, ended, ...(moved ? { order: [{ parent: "tabs", children }] } : {}), ...first };
}

async function read(url) {
  const answer = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } });
  if (!answer.ok) throw new Error(`${url}: ${answer.status}`);
  return answer.json();
}

/**
 * The dash's feed, followed for as long as `going()`: `joined()` each time it is joined
 * (what was missed while it was away is read then), and `heard(summary)` at each summary.
 * Found again when it goes, a little later each time, to half a minute.
 */
async function follow(url, joined, heard, going) {
  let wait = 500;
  while (going()) {
    const ends = new AbortController();
    try {
      const answer = await fetch(`${url}/api/events`, { headers: { accept: "text/event-stream" }, signal: ends.signal });
      if (!answer.ok || answer.body === null) throw new Error(`${url}/api/events: ${answer.status}`);
      wait = 500;
      joined();
      let kept = "";
      let event = "";
      const text = new TextDecoder();
      for await (const part of answer.body) {
        if (!going()) break;
        kept += text.decode(part, { stream: true });
        // (A line at a time. One event of the dash's is every question that waits, so a line may be long: 16 MiB, and no more.)
        if (kept.length > 1 << 24) throw new Error("the dash's feed sent 16 MiB with no line in it");
        let end;
        while ((end = kept.indexOf("\n")) !== -1) {
          const line = kept.slice(0, end).replace(/\r$/, "");
          kept = kept.slice(end + 1);
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:") && event === "summary") {
            try {
              heard(JSON.parse(line.slice(5)));
            } catch {
              // (A line that is no JSON says nothing.)
            }
          } else if (line === "") event = "";
        }
      }
    } catch {
      // (Gone, or never there: found again below.)
    } finally {
      ends.abort();
    }
    if (!going()) return;
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, 30_000);
  }
}

export async function run({ connect }) {
  const url = (process.env.AG_URL ?? "http://127.0.0.1:7795").replace(/\/+$/, "");
  const follows = process.env.AG_MARKS === "1";
  const suplex = await connect();
  const shelf = [{ id: "tabs", level: "shelf", title: "ag" }];
  // (Its shelf is said as it is begun, and that the rest is not known yet: a pane on a
  // tab waits for the dash, where one told its tab was not there would be over.)
  const backend = await suplex.backend({
    name: process.env.AG_NAME ?? "ag",
    version: "0.1.0",
    schema,
    pages: ["tab"],
    tree: { unsure: "ag's dash is being read", put: shelf },
  });
  await backend.untilConnected();
  const { reach } = await backend.state();
  const pages = (process.env.AG_PAGES ?? (reach ? `http://${reach.includes(":") ? `[${reach}]` : reach}:${new URL(url).port || 80}` : url)).replace(/\/+$/, "");

  /** What was said last, by ID, as JSON; the tabs the dash shows; and whether it has said yet that it knows what it has. */
  const said = new Map();
  let tabs = null;
  let order = null;
  let sure = false;
  let over = false;
  let failing = false;

  /** Say what is other than it was, of the tabs there are and what stands after each. */
  async function say(of) {
    if (tabs === null) return;
    const mark = marks(of);
    const now = tabs.map((tab) => entity(pages, tab, mark[tab[0]]));
    const edit = edits(said, order, now, sure);
    if (edit === null) return;
    await backend.tree(edit);
    sure = true;
    for (const one of edit.put ?? []) said.set(one.id, JSON.stringify(one));
    for (const id of edit.ended ?? []) said.delete(id);
    order = now.map((one) => one.id).join(" ");
  }

  /** Read the dash's state: which tabs it shows, and (where its badges are followed) what stands after each. */
  async function reading() {
    const state = await read(`${url}/api/state`);
    tabs = shown(state);
    await say(follows ? state : {});
  }

  // One thing said at a time. What waits is at most a reading of the dash's state (the feed
  // was joined: which tabs it shows may be other), and then the newest summary heard.
  let saying = null;
  let joined = false;
  let newest = null;
  function told() {
    saying ??= (async () => {
      while ((joined || newest !== null) && !over) {
        try {
          if (joined) {
            joined = false;
            await reading();
          } else {
            const summary = newest;
            newest = null;
            await say(summary);
          }
          if (failing) console.error("ag: its dash is read again");
          failing = false;
        } catch (error) {
          if (!failing) console.error(`ag: ${error.message}`);
          failing = true;
        }
      }
      saying = null;
    })();
  }

  /** The dash read once, as this begins: asked again, a little later each time to half a minute, until it answers. */
  async function begun() {
    let wait = 500;
    while (!over) {
      try {
        await reading();
        if (failing) console.error("ag: its dash is read");
        return;
      } catch (error) {
        if (!failing) console.error(`ag: ${error.message}`);
        failing = true;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = Math.min(wait * 2, 30_000);
    }
  }
  const following = follows
    ? follow(
        url,
        () => {
          joined = true;
          told();
        },
        (summary) => {
          newest = summary;
          told();
        },
        () => !over,
      )
    : begun();
  console.error(`ag: at the daemon's door, the dash at ${url}, its pages at ${pages}${follows ? ", its badges followed" : ""}`);

  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => suplex.end());
  const why = await suplex.ended;
  over = true;
  if (why) {
    console.error(`ag: ${why.message}`);
    process.exit(1);
  }
  // (What it follows or waits for is let go as the program ends: nothing waits for it.)
  void following;
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await run(await import("suplex-sdk"));
}
