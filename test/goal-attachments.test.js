// goal_done's optional attachments (pictures, links, a diff), and the rules they keep: without
// them nothing changes, and nothing about them keeps a goal from ending.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createGoalCommands, createGoalTask, createGoalTools } from "../extensions/lib/durable-goal.js";
import { MAX_CARD_ATTACHMENTS, parseAttachment, readAttachments } from "../extensions/lib/card-attachments.js";
import { TOOLS_AS_OF, newerVersion, nextTools, runningPi } from "../extensions/lib/next-tools.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** A session's documents and tasks, as far as goals use them. */
function session() {
  const docs = new Map();
  let next = 0;
  const tx = {
    async doc(token) {
      if (!docs.has(token.definition.kind)) docs.set(token.definition.kind, token.definition.initial());
      return docs.get(token.definition.kind);
    },
    createTask: async () => ++next,
  };
  return { docs, commit: async (change) => JSON.parse(JSON.stringify((await change(tx)) ?? null)) };
}

/** pi-daemon's execution environment over a directory of this machine. */
function executionEnv(cwd, sessionId = "chord-1") {
  const result = async (run) => {
    try {
      return { ok: true, value: await run() };
    } catch (error) {
      return { ok: false, error };
    }
  };
  return {
    cwd,
    fileInfo: (file) => result(() => stat(file)),
    readBinaryFile: (file) => result(() => readFile(file)),
    exec: async (_argv, { onOutput }) => {
      onOutput(sessionId, {}, { stream: "stdout" });
      return { ok: true, value: { exitCode: 0 } };
    },
  };
}

function store() {
  const puts = [];
  return {
    puts,
    put: async (sessionId, bytes, mimeType) => {
      puts.push({ sessionId, size: bytes.length, mimeType });
      return { id: `i${puts.length}`, uri: `ahp-session:/${sessionId}/content/i${puts.length}`, mimeType, size: bytes.length };
    },
  };
}

async function withGoal(run, { env, media = store(), next = true } = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "goal-card-"));
  try {
    await writeFile(path.join(cwd, "before.png"), PNG);
    await writeFile(path.join(cwd, "after.png"), Buffer.concat([PNG, Buffer.from("x")]));
    await writeFile(path.join(cwd, "fix.diff"), "--- a\n+++ b\n@@\n-old\n+new\n");
    await writeFile(path.join(cwd, "notes.txt"), "words");
    const held = session();
    const task = createGoalTask();
    const { goal } = createGoalCommands({ task });
    const notices = [];
    await goal.run("the audio player fits a phone", { sessionId: "s", conversationId: 1, context: {}, notify: (line) => notices.push(line), harness: { commit: held.commit, inspect: async () => ({ tasks: [] }), snapshot: async () => undefined } });
    const [goalDone] = createGoalTools({ task, next, media });
    const api = { conversationId: 1, commit: held.commit, env: env === undefined ? executionEnv(cwd) : env };
    return await run({ goalDone, api, cwd, media, open: () => Object.values(held.docs.values().next().value.loops).filter((entry) => entry.stopped !== true).length });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("without attachments goal_done says and returns what it always did", async () => {
  for (const attachments of [undefined, null, [], ["", "  "]]) {
    await withGoal(async ({ goalDone, api, media }) => {
      const result = await goalDone.execute({ summary: "done", ...(attachments === undefined ? {} : { attachments }) }, api, {});
      const output = [{ type: "text", text: "Goal #1 done. No more nudges." }];
      assert.deepEqual(result, { output, content: output, details: { goals: [1], blocked: false, open: 0 } });
      assert.equal(media.puts.length, 0);
    });
  }
});

test("pictures, a link and a diff go with the goal's end", async () => {
  await withGoal(async ({ goalDone, api, cwd, media }) => {
    const result = await goalDone.execute(
      { summary: "Playback stays under your thumb.", attachments: ["[Before](before.png)", path.join(cwd, "after.png"), "[PR 53](https://github.com/o/r/pull/53)", "fix.diff"] },
      api,
      {},
    );
    assert.equal(result.isError, undefined);
    assert.equal(result.output[0].text, "Goal #1 done. No more nudges. Shown with it: 2 pictures, 1 link, 1 diff.");
    assert.deepEqual(result.details.goalCard, {
      version: 1,
      goals: [{ number: 1, prompt: "the audio player fits a phone" }],
      blocked: false,
      summary: "Playback stays under your thumb.",
      attachments: [
        { type: "image", mimeType: "image/png", size: PNG.length, title: "Before", uri: "ahp-session:/chord-1/content/i1" },
        { type: "image", mimeType: "image/png", size: PNG.length + 1, title: "after.png", uri: "ahp-session:/chord-1/content/i2" },
        { type: "link", url: "https://github.com/o/r/pull/53", title: "PR 53" },
        { type: "diff", text: "--- a\n+++ b\n@@\n-old\n+new\n", title: "fix.diff" },
      ],
    });
    // As image_share shares them: this is what reaches clients over AHP.
    assert.deepEqual(result.details.media.map(({ mimeType, title, data }) => [mimeType, title, Buffer.from(data, "base64").length]), [["image/png", "Before", PNG.length], ["image/png", "after.png", PNG.length + 1], ["text/x-diff", "fix.diff", 25]]);
    assert.deepEqual(media.puts.map((put) => put.sessionId), ["chord-1", "chord-1"]);
  });
});

test("whatever is wrong with an attachment, the goal ends and the call succeeds", async () => {
  const broken = { put: async () => { throw new Error("the session's media store is full"); } };
  const cases = [
    { given: ["gone.png"], says: /Left out: gone\.png: there is no such file\.$/ },
    { given: ["notes.txt"], says: /notes\.txt: only pictures/ },
    { given: ["file:///etc/passwd"], says: /only http and https links are shown/ },
    { given: ["javascript:alert(1)"], says: /Left out/ },
    { given: "before.png", says: /Shown with it: 1 picture\.$/ },
    { given: [{ path: "before.png", title: "Before" }, 7], says: /Shown with it: 1 picture\. Left out: 7: / },
    { given: ["before.png"], media: broken, says: /Left out: before\.png: the session's media store is full\.$/, noMedia: true },
    { given: ["before.png"], env: null, says: /Left out/ },
    { given: Array(MAX_CARD_ATTACHMENTS + 3).fill("https://a.example/"), says: new RegExp(`only the first ${MAX_CARD_ATTACHMENTS} are shown`) },
  ];
  for (const { given, says, media, env, noMedia } of cases) {
    await withGoal(async ({ goalDone, api, open }) => {
      const result = await goalDone.execute({ summary: "done", attachments: given }, api, {});
      assert.equal(result.isError, undefined, JSON.stringify(given));
      assert.match(result.output[0].text, /^Goal #1 done\. No more nudges\./);
      assert.match(result.output[0].text, says);
      assert.equal(open(), 0);
      // A picture the store refused is not given to the host to store again: that would fail the call.
      if (noMedia) assert.equal(result.details.media, undefined);
    }, { ...(media ? { media } : {}), ...(env === undefined ? {} : { env }) });
  }
});

test("a host without a session media store still gets the pictures to share", async () => {
  await withGoal(async ({ goalDone, api }) => {
    const result = await goalDone.execute({ summary: "done", attachments: ["before.png"] }, api, {});
    assert.equal(result.output[0].text, "Goal #1 done. No more nudges. Shown with it: 1 picture.");
    assert.equal(result.details.media.length, 1);
    assert.deepEqual(result.details.goalCard.attachments, []);
  }, { media: {} });
});

test("the parameter is offered with the next Pi update; today's tool is unchanged", () => {
  const [now] = createGoalTools({ next: false });
  const [next] = createGoalTools({ next: true });
  assert.deepEqual(Object.keys(now.parameters.properties), ["id", "summary", "blocked"]);
  assert.deepEqual(Object.keys(next.parameters.properties), ["id", "summary", "blocked", "attachments"]);
  assert.deepEqual(next.parameters.required, ["summary"]);
  assert.equal(now.description, next.description);
});

test("tool changes wait for a Pi newer than the fleet's when they were written", async () => {
  assert.equal(newerVersion("1.11.0", "1.10.0"), true);
  assert.equal(newerVersion("1.10.1", "1.10.0"), true);
  assert.equal(newerVersion("1.9.9", "1.10.0"), false);
  assert.equal(newerVersion("1.10.0", "1.10.0"), false);
  assert.equal(newerVersion(undefined, "1.10.0"), false);
  assert.equal(nextTools("durable", { env: {}, version: TOOLS_AS_OF.durable }), false);
  assert.equal(nextTools("durable", { env: {}, version: "1.11.0" }), true);
  assert.equal(nextTools("tui", { env: {}, version: "1.11.0" }), false);
  assert.equal(nextTools("durable", { env: { AGENT_UTILS_NEXT_TOOLS: "1" }, version: "1.0.0" }), true);
  assert.equal(nextTools("durable", { env: { AGENT_UTILS_NEXT_TOOLS: "0" }, version: "9.0.0" }), false);

  const root = await mkdtemp(path.join(os.tmpdir(), "running-pi-"));
  try {
    const { mkdir, symlink } = await import("node:fs/promises");
    await mkdir(path.join(root, "app/dist"), { recursive: true });
    await mkdir(path.join(root, "app/node_modules/@earendil-works/pi-durable"), { recursive: true });
    await writeFile(path.join(root, "app/dist/worker.js"), "");
    await writeFile(path.join(root, "app/node_modules/@earendil-works/pi-durable/package.json"), JSON.stringify({ name: "@earendil-works/pi-durable", version: "1.12.3" }));
    await symlink(path.join(root, "app/dist/worker.js"), path.join(root, "bin"));
    assert.equal(runningPi("durable", path.join(root, "bin")), "1.12.3");
    assert.equal(runningPi("tui", path.join(root, "bin")), undefined);
    assert.equal(runningPi("durable", path.join(root, "nowhere")), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an attachment is a path or a URL, titled as a Markdown link", async () => {
  assert.deepEqual(parseAttachment("/a b.png"), { target: "/a b.png" });
  assert.deepEqual(parseAttachment("![After (new)](/tmp/a(1).png)"), { target: "/tmp/a(1).png", title: "After (new)" });
  assert.deepEqual(parseAttachment("[x](<https://a.example/?q=(1)>)"), { target: "https://a.example/?q=(1)", title: "x" });
  assert.equal(parseAttachment("  "), undefined);
  const { attachments, left } = await readAttachments(["HTTPS://A.example/x"], undefined, {});
  assert.deepEqual([attachments, left], [[{ type: "link", url: "https://a.example/x" }], []]);
});
