import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ag/ui/ui.js is the script every ag page shares. It is a browser script, so it is run here against a page that
// answers every call and holds nothing; only `matchMedia` is real enough to say whether the reader asked for no
// motion.
const source = readFileSync(join(import.meta.dirname, "../ag/ui/ui.js"), "utf8");
const anything = () => new Proxy(function () {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => "" : anything()), apply: () => anything(), construct: () => anything(), set: () => true });
function page({ reduce }) {
  const listeners = [];
  const media = { reduce: { matches: reduce, addEventListener: (_, f) => listeners.push(f) } };
  const context = vm.createContext({
    document: Object.assign(anything(), {}), localStorage: { getItem: () => null, setItem() {} }, addEventListener() {}, performance,
    matchMedia: q => (q.includes("prefers-reduced-motion") ? media.reduce : { matches: false, addEventListener() {} }),
    ResizeObserver: class { observe() {} }, window: { parent: null }, location: { origin: "http://dash" }, Date,
  });
  context.window = context; context.parent = context;
  vm.runInContext(source + "\n;globalThis.__ag=ag;", context);
  return { ag: context.__ag, media };
}

test("AG-UI-CALM-1 ages under a minute count by the second, and are one word where the reader asked for no motion", () => {
  const moving = page({ reduce: false }).ag, still = page({ reduce: true }).ag;
  const now = Date.now();
  assert.equal(moving.ago(now - 12_000), "12s ago");
  assert.equal(still.ago(now - 12_000), "just now");
  assert.equal(still.ago(now - 59_000), "just now");
  // From a minute on both say the same, by the minute, the hour and the day.
  for (const ms of [61_000, 180_000, 2 * 3600_000, 3 * 86400_000]) assert.equal(still.ago(now - ms), moving.ago(now - ms));
  assert.equal(moving.ago(now - 180_000), "3m ago");
  assert.equal(moving.ago(0), "never"); assert.equal(still.ago(0), "never");
  assert.equal(moving.calm.matches, false); assert.equal(still.calm.matches, true);
});

test("AG-UI-CALM-2 the answer is read as it is asked, so a change of the setting is followed without a reload", () => {
  const { ag, media } = page({ reduce: false });
  const now = Date.now();
  assert.equal(ag.ago(now - 30_000), "30s ago");
  media.reduce.matches = true;
  assert.equal(ag.ago(now - 30_000), "just now");
});

test("AG-UI-CALM-3 the same words are not written again", () => {
  const { ag } = page({ reduce: false });
  let writes = 0, text = "choices 3m ago";
  const element = { get textContent() { return text; }, set textContent(v) { writes++; text = v; } };
  ag.put(element, "choices 3m ago");
  assert.equal(writes, 0, "nothing is written where the words are the same");
  ag.put(element, "choices 4m ago");
  assert.equal(writes, 1); assert.equal(text, "choices 4m ago");
  ag.put(null, "nothing to write to"); // a part of the page that is not there
});
