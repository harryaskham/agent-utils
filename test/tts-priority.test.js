import test from "node:test";
import assert from "node:assert/strict";
import { createSpeechPriority } from "../extensions/lib/tts-priority.js";

const answer = choice => ({ stopReason: "stop", answers: { priority: { choice } } });
const levels = ["p0", "p1", "p2", "p3"];
function harness(classify, settings = {}) {
  const registry = { findOfType: (...args) => args, classify };
  const gate = createSpeechPriority({ settings, getRegistry: () => registry });
  const feed = [], spoken = [];
  const submit = (text, kind = "tts") => gate.submit(kind, text, row => feed.push({ text, ...row }), () => spoken.push(text));
  return { gate, submit, feed, spoken };
}

test("priority: the shared P1 cutoff distinguishes outcomes from routine work without session overrides", async () => {
  const settings = { threshold: "p1" };
  const classify = (_, { state, questions: { priority } }) => {
    assert.match(priority.instructions, /benefit to the listener/);
    assert.match(priority.criteria.p1, /final answer/);
    assert.match(priority.criteria.p2, /intermediate result/);
    assert.match(priority.criteria.p3, /Checks passed and I updated the ticket/);
    return answer(state.current_message);
  };
  const a = harness(classify, settings), b = harness(classify, settings);
  for (const session of [a, b]) {
    for (const level of levels) await session.submit(level, session === a ? "tts" : "narrate");
    assert.deepEqual(session.spoken, ["p0", "p1"]);
    assert.match(session.gate.describe(), /priority:p1 \(settings/);
  }
  a.gate.choose("p3");
  await a.submit("p2");
  await b.submit("p2");
  assert.deepEqual(a.spoken, ["p0", "p1", "p2"]);
  assert.deepEqual(b.spoken, ["p0", "p1"]);
});

test("priority: inclusive thresholds, session overrides, settings examples and invalid values", async () => {
  const seen = [];
  const { gate, feed, spoken, submit } = harness((model, input) => {
    seen.push({ model, input });
    return answer(input.state.current_message);
  }, { model: "typesafe/jev-latest", threshold: "p2", examples: { p0: ["Pick up the phone."] } });
  assert.match(gate.list(), /P0: .*Pick up the phone/);
  for (const [i, limit] of levels.entries()) {
    assert.equal(gate.choose(limit.toUpperCase()), limit);
    for (const line of levels) await submit(line);
    assert.deepEqual(spoken.splice(0), levels.slice(0, i + 1));
    assert.deepEqual(feed.splice(0), levels.map((priority, n) => ({ text: priority, priority, threshold: limit, filtered: n > i })));
  }
  assert.deepEqual(seen[0].model, ["classifier", "typesafe", "jev-latest"]);
  assert.match(seen[0].input.questions.priority.criteria.p0, /Pick up the phone/);
  assert.throws(() => gate.choose("p4"), /Usage/);
  assert.equal(gate.choose("default"), undefined);
  assert.match(gate.describe(), /priority:p2 \(settings/);
});

test("priority: call answers never wait for a pending narration decision or rewrite the session cutoff", async () => {
  const requests = [];
  const { gate, spoken, feed } = harness(() => new Promise(resolve => requests.push(resolve)), { threshold: "p1" });
  gate.choose("p0");
  const submit = (kind, text, callReply) => gate.submit(kind, text, row => feed.push(row), () => spoken.push(text), { callReply });
  const before = submit("narrate", "Checking.", false);
  const reply = submit("tts", "Yes.", true);
  const after = submit("tts", "Ready.", false);
  assert.deepEqual(spoken, ["Yes."]);
  requests[1](answer("p3"));
  requests[0](answer("p2"));
  requests[2](answer("p1"));
  await Promise.all([before, reply, after]);
  assert.deepEqual(spoken, ["Yes."]);
  assert.deepEqual(feed.map(r => [r.threshold, r.filtered]), [["p0", true], ["p3", false], ["p0", true]]);
  assert.match(gate.describe(), /priority:p0 \(session/);
});

test("priority: P3 never waits for its classification; stricter thresholds gate playback and preserve order", async () => {
  const requests = [];
  const { gate, spoken, feed, submit } = harness((model, input, { signal }) => new Promise(resolve => requests.push({ resolve, signal })));
  const first = submit("first");
  assert.deepEqual(spoken, ["first"]);
  assert.deepEqual(feed, []);
  gate.choose("p1");
  const second = submit("progress", "narrate");
  const third = submit("release");
  requests[2].resolve(answer("p1"));
  requests[1].resolve(answer("p2"));
  requests[0].resolve(answer("p3"));
  await Promise.all([first, second, third]);
  assert.deepEqual(spoken, ["first", "release"]);
  assert.deepEqual(feed.map(r => r.text), ["first", "progress", "release"]);
  const late = submit("never play");
  gate.cancel("tts");
  await late;
  assert.ok(requests[3].signal.aborted);
  assert.deepEqual(spoken, ["first", "release"]);
});

test("priority: no classifier, invalid answer, error and timeout pass without pretending to know the tier", async () => {
  for (const [priorityFailure, classify] of [
    ["unavailable", undefined],
    ["invalid", () => answer("bad")],
    ["error", () => { throw Error("private request detail"); }],
    ["error", () => ({ stopReason: "error", errorMessage: "private provider detail" })],
    ["timeout", () => new Promise(() => {})],
  ]) {
    const { gate, submit, feed, spoken } = harness(classify, { threshold: "p0", timeoutMs: 100 });
    await submit("alert");
    assert.deepEqual(spoken, ["alert"]);
    assert.deepEqual(feed, [{ text: "alert", priority: "unknown", threshold: "p0", filtered: false, priorityFailure }]);
    assert.ok(gate.describe().includes(`unclassified, passed (${priorityFailure})`));
  }
});

test("priority: concurrent failures stay with their request and never delay a call reply", async () => {
  let reject;
  const { gate, feed, submit, spoken } = harness((_, { state }) => {
    if (state.current_message === "first") return new Promise((_, fail) => { reject = fail; });
    return answer(state.current_message);
  }, { threshold: "p1", timeoutMs: 1000 });
  const first = submit("first");
  const call = gate.submit("tts", "bad", row => feed.push(row), () => spoken.push("call"), { callReply: true });
  const third = submit("p1");
  assert.deepEqual(spoken, ["call"]);
  reject(Error("private"));
  await Promise.all([first, call, third]);
  assert.deepEqual(feed.map(r => r.priorityFailure), ["error", "invalid", undefined]);
  assert.deepEqual(spoken, ["call", "first", "p1"]);
  assert.doesNotMatch(gate.describe(), /error|invalid|private/);
});

test("priority: bounded text-only context, no history after a session change", async () => {
  const states = [];
  const { submit, gate } = harness((model, { state }) => { states.push(state); return answer("p2"); });
  gate.observeUser({ role: "user", content: [{ type: "image", data: "private" }, { type: "text", text: "Watch the build" }] });
  gate.observeUser({ role: "toolResult", content: "private" });
  await submit("Checking");
  assert.deepEqual(states[0].recent, [{ role: "user", text: "Watch the build" }]);
  for (let i = 0; i < 6; i++) await submit("x".repeat(5000) + "urgent");
  const final = states.at(-1);
  assert.equal(final.recent.length, 4);
  assert.ok(final.recent.every(r => r.text.length <= 400));
  assert.ok(final.current_message.length <= 4001 && final.current_message.endsWith("urgent"));
  gate.conversation("fork");
  await submit("child");
  assert.deepEqual(states.at(-1).recent, []);
  gate.reset();
  await submit("new session");
  assert.deepEqual(states.at(-1).recent, []);
});
