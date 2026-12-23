// The voice's side of answering by colour: a made-up dash, no sound and no keyboard.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createChoiceKeys, formatColourIntroduction } from "../extensions/lib/choice-keys.js";
import { createChoiceSpeaker, normalizeChoices } from "../extensions/lib/choice.js";
import { createDurableAgentAudio } from "../extensions/lib/durable-agent-audio.js";

const tmp = mkdtempSync(join(tmpdir(), "choice-keys-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const DASH = "http://dash.invalid:7795";
const ARGS = { question: "Which first?", choices: ["the loop fix", "ask me tomorrow"] };
const PLAIN = "Which first? Option 1: the loop fix Option 2: ask me tomorrow Selected: the loop fix.";
const COLOURED = "Which first? Green: the loop fix. Blue: ask me tomorrow.";

test("each choice has its colour, and a time to light", () => {
  const spoken = formatColourIntroduction("Which first?", normalizeChoices(["the loop fix", { label: "x", headline: "Wait", summary: "Until Monday!" }]), ["Green", "Blue"]);
  assert.equal(spoken.text, "Which first? Green: the loop fix. Blue: Wait. Until Monday!");
  assert.deepEqual(spoken.at(spoken.text.length * 10), [130, 340]);
  assert.deepEqual(spoken.at(0), [0, 0]);
});

/** One session's audio with a dash that answers `reply`; what it was sent, and what was said. */
function host({ reply, keys = DASH, speak = async () => ({}) } = {}) {
  const sent = [];
  const said = [];
  const audio = createDurableAgentAudio({
    env: { PATH: process.env.PATH, PI_TTS_FEED_PATH: join(tmp, "feed.jsonl"), PI_TTS_QUEUE_DIR: join(tmp, "queue"), PI_TTS_MUTE_PATH: join(tmp, "mute.json") },
    persistedSettings: { choice: keys ? { keys } : {} },
    createKeys: ({ url }) => createChoiceKeys({
      url,
      host: "alpha",
      fetchImpl: async (at, { headers, body }) => {
        assert.equal(headers["x-ag-dash"], "1");
        sent.push([at.slice(DASH.length), JSON.parse(body)]);
        const answer = at.endsWith("/ask") ? await reply() : { ok: true };
        return { ok: true, json: async () => answer };
      },
    }),
    createChoiceSpeech: () => ({ async speak(text, call) { said.push(text); return speak(text, call); }, interrupt() {}, dispose() {} }),
    which: () => "/bin/true",
    log: () => {},
  });
  const ask = async (toolCallId, args = ARGS) => {
    await audio.observe({ type: "tool_execution_start", toolCallId, toolName: "ask_user", args }, { sessionId: "chord-s", conversationId: "c" });
    await audio.idle();
  };
  return { ask, sent, said };
}
const lit = async () => ({ id: "q", colours: ["Green", "Blue"] });

test("with the keys, it names colours and says when", async () => {
  const at = host({ reply: lit, speak: async (_text, call) => call.onPlay(5_600) });
  await at.ask("1");
  assert.deepEqual(at.said, [COLOURED]);
  assert.deepEqual(at.sent, [
    ["/api/answers/ask", { host: "alpha", session: "chord-s", choices: ARGS.choices }],
    ["/api/answers/telling", { id: "q", at: [1_300, 3_400] }],
  ]);
  assert.match(readFileSync(join(tmp, "feed.jsonl"), "utf8"), /Green: the loop fix/);
});

test("without them it reads as before, and nobody is asked where it isn't set up", async () => {
  for (const reply of [async () => ({ colours: null }), async () => ({ id: "q", colours: ["Green"] })]) {
    const at = host({ reply });
    await at.ask("1");
    assert.deepEqual(at.said, [PLAIN]);
    assert.equal(at.sent.length, 1);
  }
  const off = host({ reply: lit, keys: "" });
  await off.ask("1");
  assert.deepEqual([off.said, off.sent], [[PLAIN], []]);
  const free = host({ reply: lit });
  await free.ask("1", { question: "What name?" });
  assert.deepEqual([free.said, free.sent], [["What name?"], []]);
});

test("choices given as objects are read by their label", async () => {
  const at = host({ keys: "" });
  await at.ask("1", { question: "Which first?", choices: [{ label: "the loop fix" }, { label: "ask me tomorrow", preview: "later" }] });
  assert.deepEqual(at.said, [PLAIN]);
});

test("a dash that is away is asked once a minute, not once a question", async () => {
  const at = host({ reply: async () => { throw new Error("connection refused"); } });
  await at.ask("1");
  await at.ask("2");
  assert.deepEqual(at.said, [PLAIN, PLAIN]);
  assert.equal(at.sent.length, 1);
});

test("a question nobody heard gives the board back", async () => {
  for (const speak of [async () => ({ muted: true }), async () => { throw new Error("no player"); }]) {
    const at = host({ reply: lit, speak });
    await at.ask("1");
    assert.deepEqual(at.sent.at(-1), ["/api/answers/telling", { id: "q", stop: true }]);
  }
});

test("the speaker says when it begins, and for how long", async () => {
  const order = [];
  const speaker = createChoiceSpeaker({
    env: { PI_TTS_PROVIDER: "azure", AZURE_SPEECH_API_KEY: "fixture-key", AZURE_SPEECH_ENDPOINT: "https://example.invalid", PI_TTS_MUTE_PATH: join(tmp, "mute.json") },
    synthesize: async () => Buffer.alloc(48_000),
    player: { play: async () => { order.push("play"); return {}; }, interrupt() {} },
  });
  await speaker.speak("Green: go.", { onPlay: (ms) => order.push(ms) });
  assert.deepEqual(order, [1_000, "play"]);
});
