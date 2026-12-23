import test from "node:test";
import assert from "node:assert/strict";
import { sessionLabel, speechStreamName } from "../extensions/lib/stream-names.js";

test("a stream's name is ASCII, whatever the session is called", () => {
  assert.equal(speechStreamName("tts", "mac-utils"), "/tts:mac-utils");
  assert.equal(speechStreamName("/narrate", " my  lane "), "/narrate:my-lane");
  // The dash reads the same label back from a session's title (ag's ascii_label).
  assert.equal(speechStreamName("tts", "lane · nightly"), "/tts:lane-nightly");
  assert.equal(speechStreamName("tts", "caf\u00e9 \u2014 plan\n"), "/tts:caf-plan");
  assert.equal(speechStreamName("tts", "x".repeat(60)), `/tts:${"x".repeat(48)}`);
  assert.equal(speechStreamName("call", "\u4f60\u597d"), "/call");
  assert.equal(speechStreamName("call", sessionLabel({ sessionId: "chord-0123456789" })), "/call:01234567");
});
