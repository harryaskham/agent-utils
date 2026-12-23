// What a question shows beside its words (bd-e223d6): written by the choice tools to pi-daemon's
// question document, and drawn by /choices in pi-client.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import choiceClient, { OWN_ANSWER } from "../extensions/durable/choice-client.js";
import { ChoiceCard, MAX_DIFF_ROWS, hasCard } from "../extensions/lib/choice-card.js";
import { INPUT_DOC, createChoiceTools, normalizeChoices, recommendedChoice } from "../extensions/lib/durable-choice.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

function durable() {
  const docs = new Map();
  let next = 10;
  const tx = {
    async doc(token, owner) {
      const at = `${token.definition.kind}:${owner ?? "session"}`;
      if (!docs.has(at)) docs.set(at, token.definition.initial());
      return docs.get(at);
    },
    createTask: async () => ++next,
  };
  return { commit: async (change) => JSON.parse(JSON.stringify((await change(tx)) ?? null)), question: (id) => docs.get(`${INPUT_DOC.definition.kind}:${id}`) };
}

async function session(run, { media, sessionId = "chord-1" } = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "question-card-"));
  const result = async (read) => {
    try {
      return { ok: true, value: await read() };
    } catch (error) {
      return { ok: false, error };
    }
  };
  let puts = 0;
  let commands = 0;
  const env = {
    cwd,
    fileInfo: (file) => result(() => stat(file)),
    readBinaryFile: (file) => result(() => readFile(file)),
    exec: async (_argv, { onOutput }) => {
      commands += 1;
      onOutput(sessionId, {}, { stream: "stdout" });
      return { ok: true, value: { exitCode: 0 } };
    },
  };
  const store = durable();
  const bridge = media ?? { put: async (id, bytes, mimeType) => ({ id: "x", uri: `ahp-session:/${id}/content/${++puts}`, mimeType, size: bytes.length }) };
  try {
    await writeFile(path.join(cwd, "a.png"), PNG);
    await writeFile(path.join(cwd, "b.png"), PNG);
    await writeFile(path.join(cwd, "fix.diff"), "-old\n+new\n");
    const tools = (options) => Object.fromEntries(createChoiceTools({ media: bridge, ...options }).map((tool) => [tool.name, tool]));
    return await run({ cwd, tools, store, api: { conversationId: 1, taskId: 5, env, commit: store.commit }, ran: () => commands });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("a question carries pictures, a link and a diff, its choices theirs, and the recommended one", async () => {
  await session(async ({ tools, store, api, ran }) => {
    const posted = await tools({ next: true }).async_choice.execute(
      {
        question: "Which header?",
        recommended: "compact",
        attachments: ["[Now](a.png)", "https://a.example/spec"],
        choices: [{ label: "compact", headline: "Compact", attachments: ["b.png", "fix.diff"] }, { label: "tall" }],
      },
      api,
      {},
    );
    const { details, output } = posted;
    assert.doesNotMatch(output[0].text, /Not shown/);
    assert.deepEqual(store.question(Number(details.ids[0])), {
      status: "pending",
      question: "Which header?",
      choices: ["Compact", "tall"],
      freeText: true,
      recommended: "Compact",
      attachments: [
        { type: "image", mimeType: "image/png", size: PNG.length, title: "Now", uri: "ahp-session:/chord-1/content/1" },
        { type: "link", url: "https://a.example/spec" },
      ],
      choiceAttachments: {
        Compact: [
          { type: "image", mimeType: "image/png", size: PNG.length, title: "b.png", uri: "ahp-session:/chord-1/content/2" },
          { type: "diff", text: "-old\n+new\n", title: "fix.diff" },
        ],
      },
      blocking: false,
    });
    assert.equal(ran(), 1, "the session is asked for once");
  });
});

test("a plain question is written as it always was, and nothing is read or run for it", async () => {
  await session(async ({ tools, store, api, ran }) => {
    const { details } = await tools({ next: true }).async_choice.execute({ question: "Ship?", choices: [{ label: "yes" }, { label: "no" }] }, { ...api, env: undefined }, {});
    assert.deepEqual(store.question(Number(details.ids[0])), { status: "pending", question: "Ship?", choices: ["yes", "no"], freeText: true, blocking: false });
    assert.equal(ran(), 0);
  });
});

test("a question is asked whatever is wrong with what it shows, and says so", async () => {
  await session(async ({ tools, store, api }) => {
    const { isError, details, output } = await tools({ next: true }).async_choice.execute({ question: "Ship?", recommended: "maybe", attachments: ["gone.png"], choices: [{ label: "yes", attachments: ["a.png"] }, { label: "no" }] }, api, {});
    assert.equal(isError, undefined);
    assert.match(output[0].text, /Not shown: recommended: maybe is not one of the choices; gone\.png: there is no such file; a\.png: this host cannot show pictures on a question\.$/);
    assert.deepEqual(Object.keys(store.question(Number(details.ids[0]))), ["status", "question", "choices", "freeText", "blocking"]);
  }, { media: {} });
});

test("a blocking question carries the same", async () => {
  await session(async ({ tools, store, api }) => {
    const waiting = tools({ next: true }).ask_user.execute(
      { question: "Go?", recommended: "1", choices: [{ label: "yes" }, { label: "no" }], attachments: ["fix.diff"] },
      {
        ...api,
        watchDoc: async () => ({ value: { ...store.question(5), status: "answered", answer: "yes" }, start() {}, stop: async () => undefined }),
      },
      {},
    );
    assert.equal((await waiting).output[0].text, "yes");
    assert.equal(store.question(5).recommended, "yes");
    assert.equal(store.question(5).attachments[0].type, "diff");
  }, { sessionId: "" });
});

test("the parameters are offered with the next Pi update; today's tools are unchanged", async () => {
  await session(({ tools }) => {
    const now = tools({ next: false });
    const next = tools({ next: true });
    for (const name of ["interactive_choice", "async_choice"]) {
      assert.equal(JSON.stringify(now[name].parameters).includes("attachments"), false);
      assert.equal(JSON.stringify(now[name].parameters).includes("recommended"), false);
    }
    for (const name of ["ask_user", "async_choice"]) {
      assert.ok(next[name].parameters.properties.recommended && next[name].parameters.properties.attachments);
      assert.ok((next[name].parameters.properties.choices.items.anyOf?.[1] ?? next[name].parameters.properties.choices.items).properties.attachments);
    }
    assert.ok(next.async_choice.parameters.properties.questions.items.properties.attachments);
  });
});

test("the recommended choice is named by its id or label", () => {
  const choices = normalizeChoices([{ id: "b", label: "a", headline: "First" }, { label: "b" }]);
  assert.equal(recommendedChoice(choices, "b"), "First", "an id first");
  assert.equal(recommendedChoice(choices, "a"), "First");
  assert.equal(recommendedChoice(choices, "First"), "First");
  assert.equal(recommendedChoice(choices, "2"), "b");
  assert.equal(recommendedChoice(choices, "c"), undefined);
  assert.equal(recommendedChoice(choices, undefined), undefined);
});

const theme = { fg: (_color, text) => text, bold: (text) => text };
const kit = {
  matchesKey: (data, key) => data === key,
  truncateToWidth: (text, width) => text.slice(0, width),
  wrapTextWithAnsi: (text, width) => text.match(new RegExp(`.{1,${width}}`, "g")) ?? [""],
  getCapabilities: () => ({ images: "kitty" }),
  Image: class {
    constructor(data, mimeType) {
      this.said = `<${mimeType} ${data}>`;
    }
    render() {
      return [this.said];
    }
  },
};
const question = {
  id: 7,
  question: "Which header?",
  choices: ["Compact", "Tall"],
  blocking: false,
  context: "It wraps on a phone.\nCompact: one row",
  callerContext: "It wraps on a phone.",
  summaries: { Compact: "one row" },
  recommended: "Tall",
  attachments: [{ type: "link", url: "https://a.example/", title: "Spec" }],
  choiceAttachments: { Compact: [{ type: "image", uri: "u1", mimeType: "image/png", title: "Compact shot" }], Tall: [{ type: "diff", text: "-old\n+new", title: "fix.diff" }] },
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the card shows what the highlighted choice shows, and answers with it", async () => {
  const answers = [];
  const card = new ChoiceCard({ kit, tui: { requestRender() {} }, theme, question, options: [...question.choices, OWN_ANSWER], media: async (uri) => ({ data: uri, mimeType: "image/png" }), done: (answer) => answers.push(answer) });
  await settle();
  const first = card.render(80).join("\n");
  assert.match(first, /▸ Compact\n {5}one row\n/);
  assert.match(first, /Tall · recommended/);
  assert.doesNotMatch(first, /Compact · recommended/);
  assert.match(first, /Spec: https:\/\/a\.example\//);
  assert.match(first, /<image\/png u1>/);
  assert.doesNotMatch(first, /\+new/);
  assert.equal(first.split("one row").length, 2, "a summary shows once");
  card.handleInput("down");
  const second = card.render(80).join("\n");
  assert.match(second, /-old\n \+new/);
  assert.doesNotMatch(second, /u1/);
  card.handleInput("enter");
  card.handleInput("up");
  card.handleInput("up");
  card.handleInput("enter");
  card.handleInput("escape");
  assert.deepEqual(answers, ["Tall", OWN_ANSWER, undefined]);
});

test("a card names what it cannot draw, cuts a long diff, and passes on no terminal codes", async () => {
  const long = Array.from({ length: MAX_DIFF_ROWS + 5 }, (_, index) => `+line ${index}`).join("\n");
  const odd = { ...question, question: "Evil\x1b[2J\x1b]0;x\x07?", attachments: [{ type: "image", uri: "gone", title: "Lost" }, { type: "diff", text: long }, { type: "video" }, null, "x"], choiceAttachments: { Compact: "no", constructor: [] } };
  const card = new ChoiceCard({ kit, theme, question: odd, options: ["Compact", "constructor"], media: async () => undefined, done() {} });
  await settle();
  const shown = card.render(60).join("\n");
  assert.match(shown, /Lost is unavailable/);
  assert.match(shown, /… 5 more lines/);
  assert.equal(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(shown), false);
  const none = new ChoiceCard({ kit: { ...kit, getCapabilities: () => ({ images: null }) }, theme, question, options: question.choices, media: async (uri) => ({ data: uri, mimeType: "image/png" }), done() {} });
  await settle();
  assert.match(none.render(80).join("\n"), /\[picture: Compact shot\] \(this terminal draws none\)/);
});

test("a card fits the terminal: smaller pictures and diffs, never the choices or the keys", async () => {
  const diff = Array.from({ length: 30 }, (_, index) => `+line ${index}`).join("\n");
  const picture = (uri) => ({ type: "image", uri, mimeType: "image/png", title: uri });
  const tall = { ...question, attachments: [picture("now")], choiceAttachments: { Compact: [picture("after"), { type: "diff", text: diff, title: "fix.diff" }] } };
  // A picture as tall as it may be.
  const sized = { ...kit, Image: class { constructor(data, _type, _theme, options) { this.rows = options.maxHeightCells; this.data = data; } render() { return Array.from({ length: this.rows }, (_, index) => `<${this.data} ${index + 1}/${this.rows}>`); } } };
  const lines = async (rows) => {
    const card = new ChoiceCard({ kit: sized, tui: { terminal: { rows }, requestRender() {} }, theme, question: tall, options: question.choices, media: async (uri) => ({ data: uri, mimeType: "image/png" }), done() {} });
    await settle();
    return card.render(80);
  };
  assert.ok((await lines(90)).includes(" <after 14/14>"), "full size where there is room");
  for (const rows of [60, 50, 40, 32]) assert.ok((await lines(rows)).length <= rows - 7, `${rows} rows`);
  assert.ok((await lines(50)).some((line) => line.startsWith(" <after")), "still pictures in 50 rows");
  assert.ok((await lines(32)).some((line) => line.includes("no room to draw it")), "names where there is no room");
  const low = (await lines(12)).slice(0, 12).join("\n");
  for (const text of ["Which header?", "▸ Compact", "Tall · recommended", "enter answer"]) assert.ok(low.includes(text), `${text} in twelve rows`);
});

test("what does not fit at the smallest size is cut and counted, not the choices", async () => {
  const many = { ...question, attachments: Array.from({ length: 12 }, (_, index) => ({ type: "link", url: `https://e.x/${index}` })), choiceAttachments: {} };
  for (const rows of [200, 31, 24, 21, 8]) {
    const card = new ChoiceCard({ kit, tui: { terminal: { rows }, requestRender() {} }, theme, question: many, options: question.choices, media: async () => undefined, done() {} });
    const lines = card.render(80);
    const keys = lines.findIndex((line) => line.includes("enter answer"));
    assert.notEqual(keys, -1);
    assert.ok(lines.length <= Math.max(rows - 7, keys + 1), `${lines.length} lines in ${rows} rows`);
    const more = Number(/… (\d+) more line/.exec(lines.at(-1))?.[1] ?? 0);
    if (rows - 7 > keys + 1) assert.equal(lines.filter((line) => line.includes("https://e.x/")).length + more, 12, `every link is shown or counted in ${rows} rows`);
  }
});

test("only a question with something to show has a card", () => {
  assert.equal(hasCard({ question: "x", choices: ["a", "b"], context: "y" }), false);
  assert.equal(hasCard({ attachments: [], choiceAttachments: {}, recommended: "" }), false);
  assert.equal(hasCard({ choiceAttachments: { a: [] } }), false);
  assert.equal(hasCard({ recommended: "a" }), true);
  assert.equal(hasCard({ choiceAttachments: { a: [{ type: "link", url: "https://a.example" }] } }), true);
  assert.equal(hasCard(undefined), false);
});

test("/choices asks with the card, and with the plain list where there is none", async () => {
  for (const drawn of [true, false]) {
    const commands = new Map();
    const calls = [];
    let pending = [{ ...question, blocking: true }];
    let listed = 0;
    const ctx = {
      chord: { call: async (method, params) => {
        calls.push([method, params]);
        if (method === "session.questions") return pending;
        if (method === "session.answerQuestion") pending = [];
        return null;
      } },
      sessionMedia: async (uri) => ({ data: uri, mimeType: "image/png" }),
      ui: {
        setWidget() {},
        notify() {},
        select: async (_title, options) => (options[0].startsWith("1.") ? options[0] : (listed += 1, options[1])),
        custom: (factory) => new Promise((done) => {
          const card = factory({ requestRender() {} }, theme, undefined, done);
          card.handleInput("down");
          card.handleInput("enter");
        }),
      },
    };
    choiceClient({ on() {}, registerCommand: (name, options) => commands.set(name, options) }, { setTimer: () => 1, clearTimer() {}, loadKit: async () => {
      if (!drawn) throw new Error("no pi-tui here");
      return kit;
    } });
    await commands.get("choices").handler("", ctx);
    assert.deepEqual(calls.filter(([method]) => method === "session.answerQuestion").map(([, params]) => params), [{ questionId: 7, answer: "Tall" }]);
    assert.equal(listed, drawn ? 0 : 1);
  }
});
