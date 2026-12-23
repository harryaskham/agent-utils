// ag says which voice an agent speaks in by itself, so it keeps agent-utils' pool too.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_SESSION_VOICES } from "../extensions/lib/tts-identity.js";

test("ag's pool of voices is agent-utils', in the same order", () => {
  const source = readFileSync(new URL("../ag/src/voices.rs", import.meta.url), "utf8");
  const list = source.slice(source.indexOf("SESSION_VOICES"), source.indexOf("];"));
  assert.deepEqual([...list.matchAll(/^ +"([^"]+)",$/gm)].map((m) => m[1]), [...DEFAULT_SESSION_VOICES]);
});
