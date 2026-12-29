// What a widget's own script has: `pi`. This function runs in the widget's frame before anything of
// the widget does; `server.mjs` writes it into the page as text, with what is in `patch.mjs`.
function inside(start) {
  "use strict";
  /*PATCH*/
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const up = (message) => parent.postMessage({ widget: message }, "*");
  const waiting = new Map();
  let last = 0;
  const ask = (what, params) => new Promise((resolve, reject) => {
    waiting.set((last += 1), { resolve, reject });
    up({ ask: what, id: last, ...params });
  });

  // ---- the state: what the server has, and on top of it what was changed here and is on its way ----
  let base = start.state;
  let revision = start.revision;
  let pending = [];
  const watchers = new Set();
  let seen;
  const apply = (state, change) => (change.set === undefined ? applyPatch(state, change.patch) : applySet(state, change.set));
  /** The same object until something changes. */
  const shown = () => {
    if (seen?.base !== base || seen.pending !== pending || seen.count !== pending.length) seen = { base, pending, count: pending.length, state: pending.reduce(apply, base) };
    return seen.state;
  };
  const settle = () => (pending = pending.filter((change) => change.revision === undefined || change.revision > revision));
  const draw = () => {
    for (const watcher of [...watchers]) call(watcher);
  };
  const call = (watcher) => {
    try {
      watcher(copy(shown()), { pending: pending.length > 0 });
    } catch (error) {
      setTimeout(() => { throw error; });
    }
  };
  const freeze = (value) => {
    if (typeof value === "object" && value !== null) Object.values(Object.freeze(value)).forEach(freeze);
    return value;
  };
  /** Tell the server of a change, which is shown at once. */
  const tell = async (what) => {
    const change = { ...what };
    pending.push(change);
    draw();
    try {
      change.revision = (await ask("change", what)).revision;
      settle();
    } catch (error) {
      pending = pending.filter((each) => each !== change);
      throw error;
    } finally {
      draw();
    }
  };
  /** The state as `pi.state` last gave it, until it changes. */
  let given;

  const pi = {
    /** The state now, to read. */
    get state() {
      const now = shown();
      if (given?.of !== now) given = { of: now, value: freeze(copy(now)) };
      return given.value;
    },
    /** Told the state at once and after every change. Returns what ends it. */
    watch(watcher) {
      watchers.add(watcher);
      call(watcher);
      return () => watchers.delete(watcher);
    },
    /** Change the state: with a function that changes a draft of it, or by a merge patch. */
    async change(work) {
      const before = shown();
      const draft = copy(before);
      const result = typeof work === "function" ? work(draft) : applyPatch(draft, work);
      const patch = patchOf(before, result !== null && typeof result === "object" && !(result instanceof Promise) ? copy(result) : copy(draft));
      if (patch !== undefined) await tell({ patch });
    },
    /** Change the state by values at paths ({"/items/0/done": true}), as native parts do. */
    set: (set) => tell({ set }),
    /** What native parts lack of the state, which show `state` and have `typed` still to tell. */
    newer: (state, typed) => Object.entries(setOf(patchOf(state, applySet(shown(), typed)) ?? {}, state)),
    /** Say something to the agent: words, or a value it reads as JSON. After a press alone. */
    send: async (value) => void (await ask("send", { text: typeof value === "string" ? value : JSON.stringify(value) })),
    /** Save a file for the person: a Blob, text, or a value as JSON. After a press alone. */
    async download(content, name = "file") {
      const blob = content instanceof Blob ? content : new Blob([typeof content === "string" ? content : JSON.stringify(content, null, 2)]);
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      await ask("save", { name: String(name), type: blob.type || "application/octet-stream", data });
      return true;
    },
    open: async (url) => void (await ask("open", { url: String(new URL(url)) })),
    fullscreen: async (on = true) => (await ask("full", { on: on === true })).mode === "fullscreen",
    theme: "dark",
  };
  Object.defineProperty(globalThis, "pi", { value: pi });

  // ---- the looks: the client's colours, under whatever the widget says itself ----
  const root = document.documentElement;
  const base_ = document.createElement("style");
  base_.textContent = `:where(html, body) { background: var(--color-background-primary); color: var(--color-text-primary); }
    :where(body) { margin: 0; font: 14px/1.5 var(--font-sans, system-ui, sans-serif); }
    :where(*, ::before, ::after) { box-sizing: border-box; }
    :where(button, input, select, textarea) { font: inherit; color: inherit; background: var(--color-background-secondary); border: 1px solid var(--color-border-primary); border-radius: var(--border-radius-sm, 6px); padding: 5px 12px; }
    :where(input[type=checkbox], input[type=radio], input[type=range]) { accent-color: var(--color-text-info); padding: 0; }
    :where(button) { cursor: pointer; }
    :where(a) { color: var(--color-text-info); }`;
  document.head.append(base_);
  const paint = ({ scheme, variables, full }) => {
    pi.theme = scheme === "light" ? "light" : "dark";
    root.style.colorScheme = pi.theme;
    root.classList.toggle("fullscreen", full === true);
    for (const [name, value] of Object.entries(variables)) root.style.setProperty(name, value);
    dispatchEvent(new CustomEvent("themechange"));
  };
  paint(start.theme);

  // ---- how tall it is, what went wrong, and links ----
  let height = 0;
  const measure = () => {
    if (document.body === null) return;
    const now = Math.ceil(Math.max(document.body.getBoundingClientRect().bottom + parseFloat(getComputedStyle(document.body).marginBottom), document.body.scrollHeight));
    if (now === height || now === 0) return;
    height = now;
    up({ height });
  };
  addEventListener("DOMContentLoaded", () => {
    if (start.height !== undefined) return;
    const observer = new ResizeObserver(measure);
    observer.observe(document.body);
    for (const child of document.body.children) observer.observe(child);
    measure();
  });
  addEventListener("load", () => start.height === undefined && measure());
  const wrong = (text) => up({ error: String(text) });
  addEventListener("error", (event) => {
    if (event.target !== window && event.target?.tagName) return wrong(`${event.target.tagName.toLowerCase()} did not load: ${event.target.src ?? event.target.href ?? ""}`);
    wrong(`${event.message}${event.lineno > start.lines ? ` (line ${event.lineno - start.lines})` : ""}`);
  }, true);
  addEventListener("unhandledrejection", (event) => wrong(`Unhandled rejection: ${event.reason?.message ?? event.reason}`));
  addEventListener("securitypolicyviolation", (event) => wrong(`Blocked: ${event.blockedURI || event.sourceFile} (${event.effectiveDirective})`));
  const { error } = console;
  console.error = (...words) => {
    error.apply(console, words);
    wrong(words.map((word) => (word instanceof Error ? word.message : typeof word === "string" ? word : JSON.stringify(word))).join(" "));
  };
  addEventListener("click", (event) => {
    const link = event.target?.closest?.("a[href]");
    if (!link || event.defaultPrevented || link.getAttribute("href").startsWith("#")) return;
    event.preventDefault();
    pi.open(link.href).catch((failed) => wrong(failed.message));
  });

  // A script moves the keyboard within its widget, and does not take it from where the person writes: a widget drawn
  // again at the agent's news would, at every change, and no app can stop a frame within its frame.
  for (const of of [HTMLElement.prototype, SVGElement.prototype, window]) {
    const { focus } = of;
    of.focus = function (...how) {
      if (document.hasFocus()) focus.apply(this, how);
    };
  }

  // The app this is in hears no key pressed in here. Escape, where the widget has no use for it, is
  // passed on: it is the way out of a page. (After the widget's own listeners, which may take it.)
  addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.isComposing) setTimeout(() => event.defaultPrevented || up({ escape: true }));
  });

  addEventListener("message", (event) => {
    const message = event.source === parent ? event.data?.widget : undefined;
    if (message === undefined) return;
    event.stopImmediatePropagation();
    if (message.theme !== undefined) paint(message.theme);
    if (message.news !== undefined) {
      const { news } = message;
      const changes = news.messages?.flatMap(({ updateDataModel: at }) => (at === undefined ? [] : [{ set: { [at.path]: at.value } }])) ?? news.patches?.map((patch) => ({ patch }));
      base = news.state ?? changes.reduce(apply, base);
      revision = news.revision;
      settle();
      draw();
    }
    if (message.reply !== undefined) {
      const { resolve, reject } = waiting.get(message.reply) ?? {};
      waiting.delete(message.reply);
      if (message.failed !== undefined) reject?.(new Error(message.failed));
      else resolve?.(message.value);
    }
  });
}
