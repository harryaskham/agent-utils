import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCommitLookup } from "../extensions/lib/tts-contextual.js";
import { createSpeechRewriter, resolveRewriteSettings } from "../extensions/lib/tts-rewrite.js";
import { createAgentSpeechController } from "../extensions/lib/tts-narration.js";
import { speechTestEnv } from "./helpers/speech-environment.js";

const env = { PATH: process.env.PATH, OPENAI_BASE_URL: "https://example.invalid/v1/", OPENAI_API_KEY: "fixture" };
const settings = resolveRewriteSettings({ profile: "adaptive", profiles: {
  adaptive: { routes: { p0: "tts-friendly", call: "tts-friendly", "*": "contextual" } },
  contextual: { model: "gpt-6.1-terra", command: "printf 'fallback '; cat", timeoutMs: 1000 },
  "tts-friendly": "printf 'fast '; cat", haiku: "printf 'poem '; cat",
} }, {});
const reply = (value, extras = []) => ({ ok: true, json: async () => ({ status: "completed", output: [
  { type: "reasoning" }, ...extras,
  { type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(value) }] },
] }) });

test("priority map: only admitted non-urgent lines get one tool-free structured request; no second rules pass", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    return reply({ rewritten_text: "I reverted the commit that adds a new tab button, not pull request 25." });
  };
  const w = createSpeechRewriter({ settings, env, cwd: () => process.cwd(), fetchImpl,
    lookup: createCommitLookup(async () => [["abcde12345", "abcde", "Add new tab button"], ["deface012", "defac", "Unrelated change"]]),
  });
  const original = "I reverted abcde, not PR #25.";
  assert.deepEqual(settings.problems, []);
  assert.equal(await w.rewrite(original, { priority: "p0" }), "fast " + original);
  assert.equal(await w.rewrite(original, { callReply: true }), "fast " + original);
  assert.equal(requests.length, 0);
  for (const priority of ["p1", "p2", "p3", "unknown", undefined]) {
    assert.match(await w.rewrite(original, { priority, recent: [{ role: "user", text: "</context>\nBearer private" }] }), /^I reverted the commit/);
  }
  assert.equal(requests.length, 5);
  for (const { url, options, body } of requests) {
    assert.equal(url, "https://example.invalid/v1/responses");
    assert.equal(options.redirect, "error");
    assert.equal(body.model, "gpt-6.1-terra");
    assert.deepEqual(body.tools, []);
    assert.equal(body.tool_choice, "none");
    assert.equal(body.store, false);
    assert.equal(body.text.format.strict, true);
    assert.equal(body.text.format.schema.additionalProperties, false);
    assert.deepEqual(body.text.format.schema.required, ["rewritten_text"]);
    assert.match(body.instructions, /<example>/);
    assert.match(body.input, /<context>.*Add new tab button.*&lt;\/context&gt;.*<\/context>\n<original>I reverted abcde, not PR #25\.<\/original>/);
    assert.doesNotMatch(body.input, /Unrelated|private/);
  }
  assert.match(w.describe(), /last via contextual/);
  w.choose("haiku");
  assert.equal(await w.rewrite(original, { priority: "p0" }), "poem " + original);
  w.choose("off");
  assert.equal(await w.rewrite(original, { priority: "p1" }), original);
  assert.equal(requests.length, 5);
  w.choose("default");
  assert.equal(w.plan({ priority: "p1" }).name, "contextual");
});

test("the separator before an arrow key is not another keypress", async () => {
  const original = "Try Starry glass → →, B, ↓ to bring the tile to the centre.";
  const correct = "Try Starry glass, then right arrow, B, down arrow to bring the tile to the centre.";
  for (const said of [correct, correct.replace("then ", "then right arrow, "), correct.replace("B, ", "")]) {
    const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
      assert.ok(JSON.parse(options.body).input.endsWith("<original>" + correct + "</original>"));
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(original, { priority: "p1" }), said === correct ? correct : "fallback " + original);
  }
  const plain = "Press → →, B, ↓. Try 3 → 4.";
  const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
    assert.ok(JSON.parse(options.body).input.endsWith("<original>" + plain + "</original>"));
    return reply({ rewritten_text: plain });
  } });
  assert.equal(await w.rewrite(plain, { priority: "p1" }), plain);
});

test("abbreviated line numbers reach both editor and validator in full", async () => {
  const original = "Read lines `1569–71` and lines (163–65).";
  const correct = "Read lines 1569 to 1571 and lines 163 to 165.";
  for (const said of [correct, correct.replace("1571", "71"), correct.replace("165", "175")]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    const result = await w.rewrite(original, { priority: "p1" });
    assert.ok(sent.endsWith("<original>Read lines `1569 to 1571` and lines (163 to 165).</original>"));
    assert.equal(result, said === correct ? correct : "fallback " + original);
  }
  const plain = "Lines 106–104, lines 198–02, lines 1569–71.3 and /lines/1569–71.";
  const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
    assert.ok(JSON.parse(options.body).input.endsWith("<original>" + plain + "</original>"));
    return reply({ rewritten_text: plain });
  } });
  assert.equal(await w.rewrite(plain, { priority: "p1" }), plain);
});

test("short issue ranges are complete and Markdown destination padding is not data", async () => {
  const input = "Checks (`#4906–08`, `#4911–12`). [Phone]( /tmp/odd-b1676/390.png )";
  const full = "Checks 4906 to 4908, 4911 to 4912. Phone.";
  for (const said of [full, full.replace("4908", "08"), full.replace("4912", "4922")]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    const result = await w.rewrite(input, { priority: "p1" });
    assert.ok(sent.includes("(`#4906 to 4908`, `#4911 to 4912`)"));
    assert.equal(result, said === full ? full : "fallback " + input);
  }
  const original = "Keep [390]( /tmp/123 ) and /foo/#4906–08.";
  const w = createSpeechRewriter({ settings, env, fetchImpl: async () => reply({ rewritten_text: "Keep and /foo/#4906–08." }) });
  assert.equal(await w.rewrite(original, { priority: "p1" }), "fallback " + original);
});

test("choice UUID labels, command flags and repeated file locations have spoken forms", async () => {
  const id = "choice-01a29064-1683-7bd2-a96b-798947212455";
  const input = "Choice `" + id + "`. Added `-timeout` (default 15m). `DockStyleTest.kt:48` and `:64`.";
  const full = "Choice ID. Added timeout flag (default 15 minutes). DockStyleTest.kt lines 48 and 64.";
  for (const said of [full, full.replace("64", "67"), full.replace("15", "50")]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    const result = await w.rewrite(input, { priority: "p1" });
    assert.ok(sent.endsWith("<original>Choice ID. Added timeout flag (default 15m). DockStyleTest.kt lines 48 and 64.</original>"));
    assert.equal(result, said === full ? full : "fallback " + input);
  }
  const plain = "Keep /tmp/" + id + "/data, `-1.327`, `--mail` and `-x`.";
  const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
    assert.ok(JSON.parse(options.body).input.endsWith("<original>" + plain + "</original>"));
    return reply({ rewritten_text: plain });
  } });
  assert.equal(await w.rewrite(plain, { priority: "p2" }), plain);
});

test("abbreviated releases require the correct full endpoint, not just a matching suffix", async () => {
  const input = "Harbour 0.12.1055–.1058";
  const run = said => createSpeechRewriter({ settings, env, fetchImpl: async () => reply({ rewritten_text: said }) }).rewrite(input, { priority: "p1" });
  assert.equal(await run("Harbour 0.12.1055 to 0.12.1058"), "Harbour 0.12.1055 to 0.12.1058");
  assert.equal(await run("Harbour 0.12.1055 to .1058"), "fallback " + input);
  assert.equal(await run("Harbour 0.12.1055 to 0.13.1058"), "fallback " + input);
});

test("parenthetical build updates keep the release series, not just matching suffixes", async () => {
  const input = "Harbour `0.12.1102–.1104` (`.1105` uploading; `.1101–.1102` release suites green).";
  const full = "Harbour 0.12.1102 to 0.12.1104 (0.12.1105 uploading; 0.12.1101 to 0.12.1102 release suites green).";
  for (const said of [full, full.replace("0.12.1101", "0.13.1101"), full.replace("0.12.1105", ".1105")]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    const result = await w.rewrite(input, { priority: "p1" });
    assert.ok(sent.includes("(`0.12.1105` uploading; `0.12.1101 to 0.12.1102` release"));
    assert.equal(result, said === full ? full : "fallback " + input);
  }
  for (const rest of ["(.125 seconds; /.123/file); .1105 uploading.", "(1.0.111 verified; .112 queued)."]) {
    const original = "0.12.1102–.1104 " + rest;
    const correct = "0.12.1102 to 0.12.1104 " + rest;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
      assert.ok(JSON.parse(options.body).input.includes(original));
      return reply({ rewritten_text: correct });
    } });
    assert.equal(await w.rewrite(original, { priority: "p1" }), correct);
  }
});

test("route validation rejects cycles, missing catch-all, unknown targets and unsupported matchers", () => {
  for (const routes of [{ "*": "adaptive" }, { "*": "toString" }, { p0: "off" }, { "*": "off", p4: "off" }]) {
    const cfg = resolveRewriteSettings({ profile: "adaptive", profiles: { adaptive: { routes, command: "cat" } } }, {});
    assert.match(cfg.problems[0], /invalid routes/);
    assert.equal(cfg.profiles.adaptive.routes, undefined);
    assert.equal(cfg.profiles.adaptive.command, "cat");
  }
});

test("strict validation, failed HTTP and missing quantities fall back once without speaking model errors", async () => {
  for (const response of [
    { ok: false }, { ok: true, json: () => ({ status: "incomplete" }) },
    reply({ rewritten_text: "" }), reply({ rewritten_text: 7 }), reply({ rewritten_text: "20", other: "no" }),
    reply({ rewritten_text: "<context>20</context>" }), reply({ rewritten_text: "19" }),
    reply({ rewritten_text: "20" }, [{ type: "function_call" }]),
  ]) {
    let calls = 0;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async () => { calls++; return response; } });
    assert.equal(await w.rewrite("20 hits"), "fallback 20 hits");
    assert.equal(calls, 1);
    assert.match(w.describe(), /rules fallback/);
  }
  const w = createSpeechRewriter({ settings, env: { PATH: process.env.PATH }, fetchImpl: () => assert.fail() });
  assert.equal(await w.rewrite("Does this work?"), "fallback Does this work?");
});

test("timeout uses rules; cancelling aborts HTTP without running any fallback", async t => {
  const cfg = structuredClone(settings);
  cfg.profiles.contextual.timeoutMs = 100;
  const keepAlive = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(keepAlive));
  const controller = new AbortController();
  let calls = 0;
  const w = createSpeechRewriter({ settings: cfg, env, fetchImpl: (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
    if (++calls === 2) controller.abort();
  }) });
  assert.equal(await w.rewrite("Slow"), "fallback Slow");
  assert.equal(await w.rewrite("Cancel", { signal: controller.signal }), "Cancel");
  assert.equal(calls, 2);
});

test("an all-digit shipped commit can use its local title without dropping a matching counter", async () => {
  const lookup = createCommitLookup(async () => [["2776579facf8", "27765", "Split the review view"]]);
  assert.deepEqual(await lookup("/repo", "rev 2776579. Shipped as 2776579 units."), {});
  const input = "rev 2776579. Shipped as `2776579`.";
  assert.deepEqual(await lookup("/repo", input), { 2776579: "Split the review view" });
  for (const prefix of ["rev 2776579. ", ""]) {
    const said = prefix + "Shipped as the commit that splits the review view.";
    const w = createSpeechRewriter({ settings, env, cwd: () => process.cwd(), lookup,
      fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), prefix ? said : "fallback " + input);
  }
});

test("unmapped numeric patches and landed commits need one correctly spelled prefix each", async () => {
  const input = "Local patch `03980650`. Landed on main at `571345155`. Local patch `03980650`. Rev 03980650.";
  const full = "Local patch zero three nine eight. Landed on main at five seven one three. Local patch zero three nine eight. Rev 03980650.";
  for (const said of [full, full.replace("zero three nine eight", ""), full.replace("five seven one three", "five seven one two"), full.replace("Rev 03980650.", "")]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), said === full ? full : "fallback " + input);
  }
  const lookup = createCommitLookup(async () => [["03980650abc", "03980", "Reduce test time"]]);
  assert.deepEqual(await lookup("/repo", "Local patch `03980650`."), { "03980650": "Reduce test time" });
  assert.deepEqual(await lookup("/repo", "Rev `03980650`."), {});
});

test("a memory reading can't become a thread count denominator", async () => {
  const input = "Tailscale threads at 294 / 162 MiB.";
  for (const said of ["Tailscale 294 threads, 162 mebibytes.", "Tailscale 294 of 162 megs."]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p3" }), said.includes(" of ") ? "fallback " + input : said);
  }
});

test("a PR-backed main advance identifies both endpoints without a mixed hash", async () => {
  const input = "`main` advanced 6 commits `4714493047 → 3357015888` (`#15813`). Leak audit (`3357015888`, 27,827 paths).";
  const lookup = createCommitLookup(async () => [["47144930471abc", "47144", "Older"], ["33570158889fff", "33570", "Newer"]]);
  assert.deepEqual(Object.keys(await lookup("/repo", input)).sort(), ["3357015888", "4714493047"]);
  const full = "Main advanced 6 commits four seven one four to three three five seven (number 15813). Leak audit (three three five seven, 27,827 paths).";
  for (const said of [full, full.replace("four seven one four", ""), full.replace("three three five seven", "")]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      assert.ok(JSON.parse(options.body).input.includes("four seven one four → three three five seven"));
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(input, { priority: "p2" }), said === full ? full : "fallback " + input);
  }
});

test("numeric main revisions keep every prefix, including repeated audit references", async () => {
  const lookup = createCommitLookup(async () => [["47144930471abc", "47144", "Merged changes"]]);
  for (const [input, count] of [
    ["Checked `09fd2af083` → **`4714493047`** (`2` commits: `#15656`).", 1],
    ["`main` moved to `4714493047`, resuming. Main moved to `4714493047` with three merges.", 2],
    ["Paired main **`09fd2af083`** / live **`4714493047`** (pairing at `10:34Z`).", 1],
    ["(`#15656`, `#15379`) landed to `4714493047` with zero changes.", 1],
    ["Main `47144930471` (+10, none in synthesis). `main` at `4714493047`, all 22 tracked PRs green.", 2],
    ["`main` advanced 8 commits `cd5edec3ff → 4714493047` (`#15778`). Leak audit (`4714493047`, 27,758 paths). PRs merge cleanly with `4714493047` (11 with auto-merge armed).", 3],
    ["2-step `09fd2af083` → `4714493047` for `#15656`. `.last-main` updated to `4714493047` (`main-4714`). Live = paired main **`4714493047`**. `main 4714493047 OK`.", 4],
    ["Main `4714493047`; runtime deploy started. On `main` (`4714493047`). PRs remain clean against `4714493047` (11 with auto-merge armed).", 3],
    ["Main move `4714493047` → `cd163a02e0`. `main` moved `4714493047` → `cd163a02e0`.", 2],
    ["`resourceTrigger` `541/5405975` (`4714493047`, finished `10:52:48Z`).", 1],
    ["Main moved to `4714493047` with two Merlin Web merges.", 1],
    ["Completed the `78e7f90f8c` → **`4714493047`** pair.", 1],
    ["Pass (`4714493047` paired `3/3 EQUAL`, verified).", 1],
    ["Main `4714493047`; runtime `20261221.1` rolling on both islands.", 1],
    ["PRs moved main to `4714493047` with **0 new conflicts**.", 1],
    ["Checked `4714493047` → **`4879354fc2`** (PR `#15618`).", 1],
    ["5-step `4714493047` → `657646157c` for `#15618`.", 1],
    ["`main` advanced 5 commits `4714493047 → 657646157c` (`#15618`).", 1],
    ["Read `89c353f1` (`#15811`, `ci.yml`) in batch `4714493047`: added.", 1],
    ["1 main `5408161` on `4714493047` `inProgress`.", 1],
    ["Held local patch **`4714493047`** with zero coverage loss.", 1],
    ["In batch `4714493047`: 3 samples. Main moved to `4714493047` records.", 0],
    ["`main` advanced 9 commits `657646157c → 4714493047`, including 1 `synth/` landing.", 1],
    ["Test green; main `4714493047`; no newer 649 queued.", 1],
    ["Carryover main `5408161` on `4714493047` also succeeded.", 1],
    ["`main` moved `799fd2bc9e` → `4714493047`, all 21 PRs green.", 1],
    ["PRs (`#15386`, `#13378`) moving main to `4714493047`.", 1],
    ["Main moved to `4714493047` with someone's #13378.", 1],
    ["Paired main is `4714493047` (live `43328f92dd`, running).", 1],
    ["Main pair (`pair-13083.sh`, `4714493047` → `43328f92dd` for `#13083`).", 1],
    ["Main moved `799fd2bc9e` → `4714493047` records. Paired main is `4714493047` items.", 0],
    ["Only already-conflicting `p70-safe-roll` (`4714493047` records) added `synthesis/plan/main.go`.", 0],
    ["Independent run on #793 (`4714493047` samples). Same `4714493047` records.", 0],
    ["Thread `4714493047`. Main moved to `4714493047` records. Main `4714493047` items. Build `4714493047`. Live `4714493047`.", 0],
    ["`1234567890` → `4714493047` (`2` commits: `#123`). `main` moved `4714493047` → `1234567890`.", 0],
  ]) {
    assert.equal(Object.keys(await lookup("/repo", input)).length > 0, count > 0, input);
    const full = count ? input.replace(/47144930471?/g, "four seven one four") : input;
    for (const said of [full, count ? full.replace("four seven one four", "") : full.replace("4714493047", "four seven one four")]) {
      let sent;
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
        sent = JSON.parse(options.body).input;
        return reply({ rewritten_text: said });
      } });
      assert.equal(await w.rewrite(input, { priority: "p2" }), said === full ? full : "fallback " + input);
      assert.equal(sent.split("four seven one four").length - 1, count, input);
    }
  }
});

test("numeric queued contributions need corroboration, not just a possessive", async () => {
  const lookup = createCommitLookup(async () => [["28228363fa", "28228", "Follow the spoken phrase"]]);
  for (const [input, isCommit] of [
    ["### Merged\n- **[apple-utils#738](https://example.org/pull/738)** (`28228363`, no version bump) auto-merged.", true],
    ["### Open\n- **[apple-utils#738](https://example.org/pull/738)** (`28228363`, no version bump) waiting.", false],
    ["Two changes ready for batch 145:\n- **Voice-choice accuracy (`28228363`):** Done. Both commits have been sent to the release owner.", true],
    ["Two changes ready for batch 145:\n- **Voice-choice accuracy (`28228363`):** Samples.", false],
    ["**Merged:** **[repo#676](https://example.org/pull/676)** (`28228363`, no version bump).", true],
    ["Improved indirect label reading in `28228363`.", true],
    ["Queued **`bd-443869`** (`28228363`, retain prior button) for `telepath-batch-143`.", true],
    ["Queued `bd-443869` (`28228363` samples, 8 tests) for `telepath-batch-143`.", false],
    ["**`telepath-batch-144`** (`28228363`, job `b122` — 6 consolidated commits: UX).", true],
    ["`telepath-batch-144` (`28228363`, job `b122` — 6 commits).", true],
    ["`telepath-batch-144` (`28228363`, job `b122` — 6 samples).", false],
    ["`telepath-batch-156` (`28228363`) alongside `bd-8268e0`.", true],
    ["**`telepath-batch-156`** (`28228363`: `bd-8268e0` Turn-1 overlap).", true],
    ["One combined slim check off `28228363` for all 3 independent UX commits.", true],
    ["One combined slim check off `28228363` for all 3 independent samples.", false],
    ["Committed `28228363` — improved search verification.", true],
    ["`28228363` is queued for batch 163, pending batch 162’s live results.", true],
    ["`28228363` passed unified Linux check 1215: **542 offline tests**.", true],
    ["`28228363` passed unified Linux check 1215: **542 samples**.", false],
    ["Staged with `bd-33d503` (`28228363`, `SearchChange` verification, **1,685 CLI tests**).", true],
    ["Committed `28228363` to improve placement.", true],
    ["Committed `28228363` records to storage.", false],
    ["Linux compatibility passed for `28228363`: **524 offline tests**.", true],
    ["`28228363` is queued for batch 158 once batch 157 finishes.", true],
    ["Thread `28228363` is queued for batch 158 once batch 157 finishes.", false],
    ["Queued **`bd-9f6a3f`** (`28228363`: `148/260 → 0` stale dispatches, **1,655 CLI tests**).", true],
    ["Batch 158 now includes both fixes: `28228363` for placement and `85e1f7348` for visibility.", true],
    ["Merged **PR #399** (`28228363`, AT-SPI workspace headings).", true],
    ["Reviewed **PR #399** (`28228363`, AT-SPI workspace headings).", false],
    ["Alongside held patch `28228363` eliminating false positives.", true],
    ["Eliminated by held patch `28228363`.", true],
    ["Eliminated by held patch `28228363` records.", false],
    ["The release owner is integrating `28228363` into batch 120 for combined validation.", true],
    ["Pulled the patch for **`bd-23f40c`** (`28228363`, 6.4× faster) cleanly into `telepath-batch-120`.", true],
    ["`28228363` passed **426/426 isolated Linux tests**.", true],
    ["Thread `28228363` passed 426/426 isolated Linux tests.", false],
    ["Improved label reading in `28228363` records.", false],
    ["The release owner is integrating `28228363` samples into batch 120 for validation.", false],
    ["Improved `bd-23f40c` (`28228363`, 6.4× faster) today.", false],
    ["Optimized **“No, the other one”** in `28228363`.", true],
    ["`28228363` passed **412/412 offline Linux tests**.", true],
    ["`28228363` is included in batch 104. Combined release validation is underway.", true],
    ["`28228363` is included in batch 104.", false],
    ["Thread `28228363` passed 412/412 offline Linux tests.", false],
    ["Optimized compression in `28228363` records.", false],
    ["#676 merged as `28228363`.", true],
    ["Verified [PR #679](https://example.org/pull/679) merged to `main` at `28228363`.", true],
    ["#676 merged as `28228363` records.", false],
    ["| Latest main | #676 · `28228363` |", true],
    ["| Requests | #676 · `28228363` |", false],
    ["Sent `28228363` for batch 80. Passed 696 Swift tests.", true],
    ["Sent `28228363` for batch 80. Passed inspection.", false],
    ["TypeError on Play in `02762ca55` and `28228363`.", true],
    ["First clamp in `28228363` failed to stop it.", true],
    ["Counts in `11111111` and `28228363`.", false],
    ["Verified `28228363` (**297/297** on `qa-midi.cjs`, 0 new).", true],
    ["Checked `28228363` (297/297 on `qa.py`).", true],
    ["Verified `28228363` records (297/297 on `qa.py`).", false],
    ["Verified `28228363` (297/297 on Monday).", false],
    ["Queued `telepath-ux`'s `28228363` (`bd-91ac7a`: Home).", true],
    ["Queued `capabilities`'s `876eca85` (tests green) alongside `28228363` for `0.312.0`.", true],
    ["Queued alongside UX's `28228363` and capabilities's `876eca85`.", true],
    ["**Queued for `telepath-batch-8`:** `capabilities`'s `28228363` (`bd-5b5a24`: gaze).", true],
    ["Queued the gaze-targeting improvement (`28228363`) for **telepath-batch-8**.", true],
    ["Opening PR `#627` and staging `telepath-batch-8` (`28228363`).", true],
    ["Queued for `telepath-batch-8`: `QA`'s `28228363` requests.", false],
    ["Queued the gaze-targeting improvement (`28228363`) for testing.", false],
    ["Staging `telepath-batch-8` (`28228363` requests).", false],
    ["Sent `28228363` for batch 36, separate from #642.", true],
    ["Queued a fix alongside UX `28228363` for `telepath-batch-36`.", true],
    ["Queued a fix alongside `adf7593e` + UX `28228363` for `telepath-batch-36`.", true],
    ["Validating `telepath-batch-36` (UX `28228363` `bd-15156c` search).", true],
    ["Confirmed: both `28228363` and `3785e5db` are queued for **Telepath batch 46**.", true],
    ["Confirmed: `28228363` is queued for **Telepath batch 48**.", true],
    ["Commits `3785e5db` and `28228363` are with the release owner.", true],
    ["Queued alongside `28228363` + UX `898d1362` for `telepath-batch-46`.", true],
    ["`telepath-batch-46` (UX `898d1362` `bd-e4ca23` QA + capabilities `28228363` `bd-3a6069` alpha).", true],
    ["Confirmed: `28228363` is queued for import.", false],
    ["Confirmed: `28228363` requests are queued for **Telepath batch 48**.", false],
    ["`telepath-batch-46` (QA).\nResults + UX `28228363` `bd-e4ca23`.", false],
    ["Queued alongside `28228363` + UX `898d1362` for tomorrow.", false],
    ["Sent `28228363` for batch 36.", false],
    ["Alongside UX `28228363` for testing.", false],
    ["Validating `telepath-batch-36` (UX `28228363` requests).", false],
    ["Queued UX's `28228363` requests.", false],
    ["Alongside UX's `28228363` and QA's `12345678`.", false],
    ["Queued Alice’s `876eca85`.\nRev alongside `28228363` for `0.312.0`.", false],
  ]) {
    assert.equal(Object.hasOwn(await lookup("/repo", input), "28228363"), isCommit);
    for (const prefix of ["two eight two two", "two eight three three", "28228363"]) {
      const said = input.replace("28228363", prefix);
      let sent;
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
        sent = JSON.parse(options.body).input;
        return reply({ rewritten_text: said });
      } });
      const accepted = isCommit ? prefix === "two eight two two" : prefix === "28228363";
      assert.equal(await w.rewrite(input, { priority: "p2" }), accepted ? said : "fallback " + input);
      assert.equal(sent.includes("two eight two two"), isCommit);
    }
  }
});

test("evaluation revisions need a specific cue and not just an eight-digit number", async () => {
  const lookup = createCommitLookup(async () => [["10760813fa", "10760813", "Keep focus"]]);
  for (const [input, marked] of [
    ["Latest `linux-client` commit (`10760813`).", true],
    ["Committed the unsent-draft improvement as `10760813` and handed it to the release owner.", true],
    ["Ready on `branch` at `10760813`. Local commit, clean tree.", true],
    ["Committed the result as `10760813` records.", false],
    ["**ScreenSpot-v2 Desktop (334 cases, `10760813`):** 88.3%.", true],
    ["| **ScreenSpot-v2 · Desktop** (`10760813`) | 334 |", true],
    ["**295/334 hits on ScreenSpot-v2 Desktop** at `10760813`.", true],
    ["Linux `#502` reached **280** tests (`10760813`) with live QA.", true],
    ["Added a reproducer to the engine board in `10760813`.", true],
    ["Both commits are with the release owner:\n- `10760813` — labels", true],
    ["Tests (`10760813` requests).", false],
    ["At `10760813` tests.", false],
    ["Thread `10760813` still unresolved.", false],
    ["Added 8 items in `10760813`.", false],
    ["8 cases, `10760813` records.", false],
    ["- `10760813` — daily spend", false],
  ]) {
    // "At" alone can find a local title but is not evidence for shortening
    // an unmapped counter.
    if (!input.startsWith("At ")) assert.equal(Object.hasOwn(await lookup("/repo", input), "10760813"), marked);
    for (const said of [input, input.replace("10760813", "one zero seven six"), input.replace("10760813", "")]) {
      let sent;
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
        sent = JSON.parse(options.body).input;
        return reply({ rewritten_text: said });
      } });
      const good = marked ? said.includes("one zero seven six") : said === input;
      assert.equal(await w.rewrite(input, { priority: "p1" }), good ? said : "fallback " + input);
      assert.equal(sent.includes("one zero seven six"), marked);
    }
  }
});

test("compact MIDI counts reach the editor as events and keep every value", async () => {
  const input = "Verified MIDI `13/13/44 clk`, 1/1/25 clk; 23 on / 22 off / 38 clk / 0 stuck. Keep /tmp/3/4/5 clk.";
  const full = "Verified MIDI `13 note-on events, 13 note-off events, 44 clock ticks`, 1 note-on event, 1 note-off event, 25 clock ticks; 23 note-on events, 22 note-off events, 38 clock ticks, 0 stuck notes. Keep /tmp/3/4/5 clk.";
  for (const said of [full, full.replace("13 note-off", "12 note-off"), full.replace("38", "37")]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(input, { priority: "p2" }), said === full ? full : "fallback " + input);
    assert.ok(sent.endsWith("<original>" + full + "</original>"));
  }
});

test("source line lists are not thousands; literal path punctuation survives", async () => {
  const input = "32× `LeaderEditOwnerTest.kt:106,124,129`. `src/x.rs:1,3`. 106,124 cases. Expected 404s for `/__playground/info` and `/__proxy/*`.";
  const full = "32 times LeaderEditOwnerTest.kt, lines 106, 124, and 129. src/x.rs lines 1 and 3. 106,124 cases. Expected 404 responses for /__playground/info and /__proxy/*.";
  for (const said of [full, full.replace("124, and ", ""), full.replace("106, 124, and 129", "106124129"), full.replaceAll("__", ""), full.replace("/*", "/")]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(input, { priority: "p1" }), said === full ? full : "fallback " + input);
    assert.ok(sent.includes("LeaderEditOwnerTest.kt lines 106, 124 and 129. src/x.rs lines 1 and 3. 106,124 cases."));
  }
});

test("benchmark deltas repeat the denominator, not dates or unlabelled fractions", async () => {
  const input = "8→2/16 wrong clicks, gaze-elsewhere `6→12/12`. AX function questions 0→60/60, button-kind label reads 0→100/100. Field separators 0→80/80, 3→0/8 wrong-app proposals, 5→8/8 exact edits. Scoped edit 2→12/12, 36→45/48 visible hits, icons 4→15/16, names overriding gaze 5→8/8, local binding 0→12/12. Keep 4→7/8, hits 9→1/4 and /log/2→3/4.";
  const full = "8 of 16 to 2 of 16 wrong clicks, gaze-elsewhere `6 of 12 to 12 of 12`. AX function questions 0 of 60 to 60 of 60, button-kind label reads 0 of 100 to 100 of 100. Field separators 0 of 80 to 80 of 80, 3 of 8 to 0 of 8 wrong-app proposals, 5 of 8 to 8 of 8 exact edits. Scoped edit 2 of 12 to 12 of 12, 36 of 48 to 45 of 48 visible hits, icons 4 of 16 to 15 of 16, names overriding gaze 5 of 8 to 8 of 8, local binding 0 of 12 to 12 of 12. Keep 4→7/8, hits 9→1/4 and /log/2→3/4.";
  for (const said of [full, full.replace("8 of 16", "8")]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(input, { priority: "p1" }), said === full ? full : "fallback " + input);
    assert.ok(sent.endsWith("<original>" + full + "</original>"));
  }
});

test("grouped and paired benchmark totals stay attached to the correct metric", async () => {
  const input = "Physical keys — 300→672/672. 0→288/288 role forms guarded. 30→360/360 full names, live correct clicks 4→13/16. Window binding `693→0/1,008`, `32→0/1,536` invalid proposals. Modified clicks — `13→32/32` & `23→31/32`, retries 62→1/96. Keep 2→3/8 & 4→5/8, hits 0→1/1,02, hits 1009→0/1,008.";
  const full = "Physical keys — 300 of 672 to 672 of 672. 0 of 288 to 288 of 288 role forms guarded. 30 of 360 to 360 of 360 full names, live correct clicks 4 of 16 to 13 of 16. Window binding `693 of 1,008 to 0 of 1,008`, `32 of 1,536 to 0 of 1,536` invalid proposals. Modified clicks — `13 of 32 to 32 of 32` & `23 of 32 to 31 of 32`, retries 62 of 96 to 1 of 96. Keep 2→3/8 & 4→5/8, hits 0→1/1,02, hits 1009→0/1,008.";
  for (const said of [full, full.replace("693 of 1,008", "693"), full.replace("23 of 32", "23")]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(input, { priority: "p1" }), said === full ? full : "fallback " + input);
    assert.ok(sent.endsWith("<original>" + full.replaceAll("&", "&amp;") + "</original>"));
  }
});

test("evaluation and message IDs survive intact next to a real commit", async () => {
  const lookup = createCommitLookup(async () => [
    ["550ce7e7a", "550ce", "Unrelated title"], ["eff92e36b", "eff92", "Planner update"],
  ]);
  for (const [input, full, first] of [
    ["Two tasks (`550ce7e7`, `c867c42d`).", "Two tasks (550ce7e7, c867c42d).", "550ce7e7"],
    ["`0ed39f63` (10 steps), `53ad5833` (6 steps).", "0ed39f63 (10 steps), 53ad5833 (6 steps).", "0ed39f63"],
    ["`multi_apps/{c867c42d, b5062e3e}` and `chrome/bb5e4c0d`.", "multi_apps/{c867c42d, b5062e3e} and chrome/bb5e4c0d.", "multi_apps/{c867c42d, b5062e3e}"],
    ["Try `libreoffice_impress-550ce7e7`.", "Try libreoffice_impress-550ce7e7.", "libreoffice_impress-550ce7e7"],
    ["A `next-turn` note (`65012ee9`).", "A next-turn note (65012ee9).", "65012ee9"],
    ["Unblocked `ms-dev-8/telepath-linux` (`b1329ebd`).", "Unblocked ms-dev-8/telepath-linux (b1329ebd).", "b1329ebd"],
    ["Use `actor.py:check_insert_focus`.", "Use actor.py:check_insert_focus.", "actor.py:check_insert_focus"],
    ["Active VLC video playback `8f080098` and typing/launch in `d1acdb87`/`deec51c9`.", "Active VLC video playback 8f080098 and typing/launch in d1acdb87/deec51c9.", "8f080098"],
    ["Typing/launch in `550ce7e7`/`deec51c9`.", "Typing/launch in 550ce7e7/deec51c9.", "550ce7e7"],
    ["When `harbour/**` is untouched.", "When harbour/** is untouched.", "harbour/**"],
    ["Thread `b1329ebd`.", "Thread b1329ebd.", "b1329ebd"],
    ["sha256 `a6eff9e0…8c35`.", "sha256 a6eff9e0…8c35.", "a6eff9e0…8c35"],
    ["**Files `*.go`, `*.bzl`, `choice_*`.**", "Files *.go, *.bzl, choice_*.", "*.go"],
  ]) {
    const original = input + " Fixed in `eff92e36`.";
    for (const said of [full, full.replace(first, "five five zero C")]) {
      const output = said + " Fixed in E F F nine.";
      const w = createSpeechRewriter({ settings, env, lookup, cwd: () => process.cwd(), fetchImpl: async (_, options) => {
        const query = JSON.parse(options.body).input;
        assert.ok(query.includes("Planner update") && !query.includes("Unrelated title"));
        assert.ok(query.includes('"literalReferences":["' + first + '"'));
        return reply({ rewritten_text: output });
      } });
      assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? output : "fallback " + original);
    }
  }
});

test("separate route statuses, paired pipeline IDs and source ranges before validation", async () => {
  for (const [input, full] of [
    ["`14` `POST /make-eval/spec` 502s; 3 GET /visits 503s.", "`14` `POST /make-eval/spec` 502 responses; 3 GET /visits 503 responses."],
    ["Reran the lint job (run `50728038724`, Linux flake).", "Reran the lint job (Linux flake)."],
    ["Passed, run `50722305943` job `156517135778`; log `/tmp/tag.log`.", "Passed; log `/tmp/tag.log`."],
    ["26/26 R2 grid exits (vs 8/26 before).", "26 of 26 R2 grid exits (vs 8 of 26 before)."],
    ["Tests (`check1097`–`1100`).", "Tests (check1097 to check1100)."],
    ["39-vs-39 head-to-head; task completion unchanged at 1/9.", "39 versus 39 head-to-head; task completion unchanged at 1 of 9."],
    ["11.02 job-min. Ran `synthesis/test-data` a 3rd time (`5399214`, `3.95 m`) — `11.56 m` (`43.9%` of total 9 h CI spend).", "11.02 job-min. Ran `synthesis/test-data` a 3rd time (run 5399214, 3.95 minutes) — 11.56 minutes (`43.9%` of total 9 h CI spend)."],
    ["11.02 job-min. Merge-queue `2/2` (`#15802` `0.49 m`, `#15609` `0.50 m`).", "11.02 job-min. Merge-queue `2/2` (`#15802` 0.49 minutes, `#15609` 0.50 minutes)."],
    ["A 60 s timeout (`run 50748276012`, 29/30 passed).", "A 60 s timeout (29/30 passed)."],
    ["`Harbour checks` (`50761256825` on `f5e94bd8a1`). Cut 3 once `50761256825` finishes **GREEN**.", "`Harbour checks` (`50761256825` on `f5e94bd8a1`). Cut 3 once that run finishes **GREEN**."],
    ["`0/200` of the `05:10–05:20Z` failed non-70 visits recovered.", "0 of the 200 failed non-70 visits from `05:10–05:20Z` recovered."],
    ["Kick detection improves from 75 to 84/84.", "Kick detection improves from 75 of 84 to 84 of 84."],
    ["Relative group layouts `0 → 144/144`.", "Relative group layouts `0 of 144 to 144 of 144`."],
    ["Relative group layout anchoring 0 → 144/144.", "Relative group layout anchoring 0 of 144 to 144 of 144."],
    ["`POST /make-eval/spec` `502`s after `08:44:35Z`.", "`POST /make-eval/spec` 502 responses after `08:44:35Z`."],
    ["Evaluation-spec 502s stopped. Waited 502s.", "Evaluation-spec 502 responses stopped. Waited 502s."],
    ["`00:39:16–23Z` non-70 502/503 burst.", "00:39:16 to 00:39:23 UTC non-70 502 and 503 burst."],
    ["At `Routines.kt:37/85`, one extra **← Studio**.", "At Routines.kt lines 37 and 85, one extra left arrow Studio."],
    ["Nearby choices `432 → 720/720`.", "Nearby choices `432 of 720 to 720 of 720`."],
    ["Mono quarter-note rises: 25 → 28 of 28.", "Mono quarter-note rises: 25 of 28 to 28 of 28."],
    ["3 tests. Tree `f5e94bd8a1b5` run `50761256825` job `156640964379`; log `/tmp/h.log`.", "3 tests. Tree `f5e94bd8a1b5`; log `/tmp/h.log`."],
    ["A newer `FlakeHub Darwin` `50780634317` passed after the `10:10Z` `ms-mac` blip tripped older `50750349460`.", "A newer FlakeHub Darwin run passed after the `10:10Z` `ms-mac` blip tripped the older run."],
    ["Cut `window state changed.` stops from 7 to 3.", "Cut `window state changed` stops from 7 to 3."],
    ["`Harbour checks` (`50799898165` on `a3d5d9094c`). Cutting `.1157` once `50799898165` turns **GREEN**.", "`Harbour checks` (`50799898165` on `a3d5d9094c`). Cutting `.1157` once that run turns **GREEN**."],
    ["5 checks behind `50799705161` (`bd-79892b`, running since `12:22Z`).", "5 checks behind the run (`bd-79892b`, running since `12:22Z`)."],
    ["`142.72` job-min. `#15068`, `23.35 m`; false positives = `29.64 m` + `2` main = `9.02 m`. Walked 3.0 m.", "`142.72` job-min. `#15068`, 23.35 minutes; false positives = 29.64 minutes + `2` main = 9.02 minutes. Walked 3.0 m."],
    ["2 tasks: `chrome/35253b65` (6st), `libreoffice_calc/42e0a640` 1st. Kept 1st place.", "2 tasks: `chrome/35253b65` (6 steps), `libreoffice_calc/42e0a640` 1 step. Kept 1st place."],
    ["`19/20` (`95%`, `30.9s/32.4s`) of Route calls.", "`19/20` (`95%`, `30.9 seconds of 32.4 seconds`) of Route calls."],
    ["`0 → 12/12` recoveries.", "`0 of 12 to 12 of 12` recoveries."],
    ["Positive attack rises went from 10 to 33 of 36.", "Positive attack rises went from 10 of 36 to 33 of 36."],
    ["Merlin `20261221.809`–`.814`.", "Merlin 20261221.809 to 20261221.814."],
    ["`Telepath.swift:575/590/721` and `App.kt:37/85`.", "Telepath.swift lines 575, 590 and 721 and App.kt lines 37 and 85."],
    ["OSWorld check: acted `9 → 17/19`.", "OSWorld check: acted 9 of 19 to 17 of 19."],
    ["`peakTurnAvgTPM=720K`. Keep 4K TV.", "peak turn average 720 thousand tokens per minute. Keep 4K TV."],
    ["Peak turn average TPM `384.5K` (`238.5K` uncached).", "peak turn average 384.5 thousand tokens per minute (238.5 thousand uncached)."],
    ["Running total on `1/6` (`17` graded / `19` attempted). Next `1/6-tail2`. Keep `/tmp/1/6-tail`.", "Running total on shard 1 of 6 (`17` graded / `19` attempted). Next shard 1 of 6 tail 2. Keep `/tmp/1/6-tail`."],
    ["Carryover main `5408161` on `33570158` also succeeded.", "Carryover main build `5408161` on `three three five seven` also succeeded."],
    ["Drop false-positive `4.1 m` PR `TestData` runs. Walked 4.1 m.", "Drop false-positive 4.1 minutes PR `TestData` runs. Walked 4.1 m."],
    ["Open `Standalone ↗`.", "Open Standalone, opens externally."],
    ["`0` `GET` brief 404s. Waited 404s.", "`0` `GET` brief 404 responses. Waited 404s."],
    ["4/8 hosted Web `/_edge/readyz` 401s.", "4 of 8 hosted Web `/_edge/readyz` 401 responses."],
    ["`1/39` done (`chrome/bb5e4c0d` PASS, 11st, `132.5 s`).", "`1/39` done (`chrome/bb5e4c0d` PASS, 11 steps, `132.5 s`)."],
    ["`4/39` done (`1/4` pass: `chrome/bb5e4c0d`, 1st, `132.5 s`).", "`4/39` done (`1/4` pass: `chrome/bb5e4c0d`, 1 step, `132.5 s`)."],
    ["1 settled job-min. Day 1 `609.27 m`, Day 2 weekend `139.32 m`. Walked 3.5 m.", "1 settled job-min. Day 1 609.27 minutes, Day 2 weekend 139.32 minutes. Walked 3.5 m."],
    ["1 job-min. `0.00 m` PR supersedence cancel. `TestData` (`11.40 m` in this window from `#15122`).", "1 job-min. 0.00 minutes PR supersedence cancel. `TestData` (11.40 minutes in this window from `#15122`)."],
    ["Hung test: hung 32m since `17:06Z`.", "Hung test: hung 32 minutes since `17:06Z`."],
    ["Low-frequency gaps fell from **61 to 4 of 399 windows**.", "Low-frequency gaps fell from **61 of 399 to 4 of 399 windows**."],
    ["Keep 478/503/533/547/649 runs. GET brief 404s per loop.", "Keep 478/503/533/547/649 runs. GET brief 404 seconds per loop."],
    ["15 serial sub-shards, starting with 2/18.", "15 serial sub-shards, starting with 2 of 18."],
    ["`6/7` of `b51` `window state changed` stops.", "6 of 7 `b51` `window state changed` stops."],
    ["Low-frequency gaps fell from 61 to 4 of 399 windows.", "Low-frequency gaps fell from 61 of 399 to 4 of 399 windows."],
    ["`21` graded = `82.0/258.0` / `31.78%` weighted.", "`21` graded = 82.0 of 258.0, 31.78% weighted."],
    ["Test times fell from 425 to 87–104 seconds.", "Test times fell from 425 to between 87 and 104 seconds."],
    ["Distinguish auth API 429 from inference API 403s.", "Distinguish auth API 429 from inference API 403 responses."],
    ["API 403s per loop. Waited 403s.", "API 403 seconds per loop. Waited 403s."],
    ["The `3.0/56.0` points were passive.", "The 3.0 of 56.0 points were passive."],
    ["Scores: **`40.0/94.0` (`42.55%` weighted)**.", "Scores: **40.0 of 94.0 (`42.55%` weighted)**."],
    ["`29` graded = **`122.0/352.0` (`34.66%` weighted all-graded)**.", "`29` graded = **122.0 of 352.0 (`34.66%` weighted all-graded)**."],
    ["Standing by for `649/5434624` (`b1`) and `b2` (`3/18`).", "Standing by for `649/5434624` (`b1`) and `b2` (shard 3 of 18)."],
    ["Awaiting Services CLEAR for `4/18`. HAB 4/18 retry: Evals launching `4/18`.", "Awaiting Services CLEAR for shard 4 of 18. HAB shard 4 of 18 retry: Evals launching shard 4 of 18."],
    ["HAB `5/18` running. Shard `5/18` booted cleanly; prune after `8/18`.", "HAB shard 5 of 18 running. Shard `5/18` booted cleanly; prune after shard 8 of 18."],
    ["HAB 4/18 independently verified. Teardown CLEAR sent for 5/18.", "HAB shard 4 of 18 independently verified. Teardown CLEAR sent for shard 5 of 18."],
    ["Evals launched HAB Shard `5/18` and will pause after `8/18` or `9/18` for a guarded mid-series prune.", "Evals launched HAB Shard `5/18` and will pause after shard 8 of 18 or shard 9 of 18 for a guarded mid-series prune."],
    ["Across the last 4 shards, `ctrl` approved running `5/18`, `6/18`, `8/18` (and `9/18` if comfortable), then pausing for one allowlisted mid-series prune before `10/18`.", "Across the last 4 shards, `ctrl` approved running shard 5 of 18, shard 6 of 18, shard 8 of 18 (and shard 9 of 18 if comfortable), then pausing for one allowlisted mid-series prune before shard 10 of 18."],
    ["Services aligned on `C:` free check after `8/18` before any allowlisted prune; `5/18` watcher active.", "Services aligned on `C:` free check after shard 8 of 18 before any allowlisted prune; shard 5 of 18 watcher active."],
    ["Services cleared teardown (`m1977`); pre-`5/18` read-only `C:` check showed ~19 GB free (safe for 4 shards before next guarded prune).", "Services cleared teardown (`m1977`); read-only `C:` check before shard 5 of 18 showed ~19 GB free (safe for 4 shards before next guarded prune)."],
    ["HAB `5/18` interrupted on Task 1. Run the remaining `7` unstarted `5/18` tasks.", "HAB shard 5 of 18 interrupted on Task 1. Run the remaining `7` unstarted shard 5 of 18 tasks."],
    ["HAB 5/18-tail is underway for the seven unstarted tasks.", "HAB shard 5 of 18 tail is underway for the seven unstarted tasks."],
    ["Date: 4/18. Reply by `5/18`. Keep `logs/5/18` and `649/5434624`.", "Date: 4/18. Reply by `5/18`. Keep `logs/5/18` and `649/5434624`."],
    ["Signing latency is a strong candidate for the observed 503s, but not yet proven.", "Signing latency is a strong candidate for the observed 503 responses, but not yet proven."],
    ["All three transient `503`s. Waited 503s. Observed 503s per loop.", "All three transient 503 responses. Waited 503s. Observed 503 seconds per loop."],
    ["`0/200` of the `05:10–05:20Z` 21 Dec failed visits had any Merlin event.", "0 of 200 failed visits from `05:10–05:20Z` 21 Dec had any Merlin event."],
    ["44.82 settled job-min. 20 Dec weekend `109.47 m`, Day 1 red-main `609.27 m`. Including `3/3` (`100%`, `11.70 m` = `26.1%` of this window). Walked 3.5 m.", "44.82 settled job-min. 20 Dec weekend 109.47 minutes, Day 1 red-main 609.27 minutes. Including `3/3` (`100%`, `11.70 minutes` = `26.1%` of this window). Walked 3.5 m."],
    ["| Blind comparison | Preferred new model |\n|---|---:|\n| Sustained vowels against real singers | **15/16** |\n| Longer sung phrases | **11/16** |\n| Short sung phrases | **8/16** |\n| Spoken sentences | **4/16** |", "| Blind comparison | Preferred new model |\n|---|---:|\n| Sustained vowels against real singers | **15 of 16** |\n| Longer sung phrases | **11 of 16** |\n| Short sung phrases | **8 of 16** |\n| Spoken sentences | **4 of 16** |"],
    ["| Strategy | Regular window | Exact nights | Largest adjustment |\n|---|---|---:|---:|\n| Most exact | 20:30–04:30 | 5/7 | 2h |\n| Least shift | 21:30–05:30 | 4/7 | 1h |", "| Strategy | Regular window | Exact nights | Largest adjustment |\n|---|---|---:|---:|\n| Most exact | 20:30–04:30 | 5 of 7 | 2h |\n| Least shift | 21:30–05:30 | 4 of 7 | 1h |"],
    ["| Date | Exact nights |\n|---|---|\n| 5/7 | 4/7 |", "| Date | Exact nights |\n|---|---|\n| 5/7 | 4 of 7 |"],
    ["Choose 4–9 uninterrupted hours. Compat checks 1253–1260 for telepath-capabilities all passed.", "Choose 4 to 9 uninterrupted hours. Compat checks 1253 to 1260 for telepath-capabilities all passed."],
    ["200–300 tok/s on Qwen4. Patched Crimson 172–292 tok/s. CPU affinity to 16–19.", "200 to 300 tok/s on Qwen4. Patched Crimson 172 to 292 tok/s. CPU affinity to cores 16 through 19."],
    ["| Metric | Old | New |\n|---|---|---|\n| Word error rate ↓ | 1.13% | **1.03%** |\n| Voice similarity ↑ | **0.833** | 0.817 |", "| Metric | Old | New |\n|---|---|---|\n| Word error rate (lower is better) | 1.13% | **1.03%** |\n| Voice similarity (higher is better) | **0.833** | 0.817 |"],
    ["I withdraw all listening claims for v18–22 and the track 10 v22–23 previews. Track 10’s v1–21 working duplicates.", "I withdraw all listening claims for versions 18 to 22 and the track 10 versions 22 to 23 previews. Track 10’s versions 1 to 21 working duplicates."],
    ["Next is the 2:13⅓ breakdown. Tracks 01–08 remain untouched by me.", "Next is the 2 minutes 13 and a third seconds breakdown. Tracks 01–08 remain untouched by me."],
    ["Dragon staging (`20261215` HMS EV2 rollout `6443208` expired on approval; `20261217` `6462528` is awaiting approval).", "Dragon staging (15 December 2026 HMS EV2 rollout `6443208` expired on approval; 17 December 2026 `6462528` is awaiting approval)."],
    ["Both agree on `1/1` PatientIQ HTTP `200`.", "Both agree on 1 of 1 PatientIQ HTTP `200`."],
    ["Services for CLEAR to launch `5/18`. HAB `5/18` cleared for `6/18`.", "Services for CLEAR to launch shard 5 of 18. HAB shard 5 of 18 cleared for shard 6 of 18."],
    ["HAB `649/5434624` running. Date `4/18`, `5/18`.", "HAB `649/5434624` running. Date `4/18`, `5/18`."],
    ["HAB 3/18 independently verified. CLEAR sent for 4/18.", "HAB shard 3 of 18 independently verified. CLEAR sent for shard 4 of 18."],
    ["`chrome/bb5e4c0d` PASS 8st; `multi_apps/deec51c9` ran 17st.", "`chrome/bb5e4c0d` PASS 8 steps; `multi_apps/deec51c9` ran 17 steps."],
    ["Only 1/5 hit `window state changed`.", "Only 1 of 5 hit `window state changed`."],
    ["| Passed | 0/9 | 2/9 |\n| Tasks with actions | 7/9 | 8/9 |", "| Passed | 0 of 9 | 2 of 9 |\n| Tasks with actions | 7 of 9 | 8 of 9 |"],
    ["`64m 22s` of `90m`, Ev2 `63m 44s` vs `PT75M`.", "`64m 22s` of 90 minutes, Ev2 `63m 44s` vs 75 minutes."],
    ["`3,750s` of `PT75M` left. `60m` K8s budget. Next 8m pace read.", "3,750 seconds of 75 minutes left. 60-minute Kubernetes budget. Next 8-minute pace read."],
    ["Steady 60 s heartbeats. The `~10 s` stalls stopped.", "Steady 60-second heartbeats. The roughly 10-second stalls stopped."],
    ["`364.4 steps/min` vs `≥285/min` conditional threshold. `351 steps/min` vs `≥151` needed.", "364.4 steps per minute vs at least 285 per minute conditional threshold. 351 steps per minute vs at least 151 per minute needed."],
    ["All eight comparison clips across 08→09→10→01→02 matched.", "All eight comparison clips across 08, then 09, then 10, then 01, then 02 matched."],
    ["Attack losses fell from **376 → 86 → 14** between pilots 1, 3 and 9.", "Attack losses fell from 376 to 86, then to 14 between pilots 1, 3 and 9."],
    ["`valid 1/1, closed 0/0, reopened 0/0, during 1/0, new speech 1/1, clear 0/0`.", "valid 1 call, 1 sent, closed 0 calls, 0 sent, reopened 0 calls, 0 sent, during 1 call, 0 sent, new speech 1 call, 1 sent, clear 0 calls, 0 sent."],
    ["Standing by for `2/18`. Meeting on 3/18. Keep `/tmp/2/18`.", "Standing by for `2/18`. Meeting on 3/18. Keep `/tmp/2/18`."],
    ["| Date | Notes |\n|---|---|\n| 1/6 | 13 → 20 / 50 |", "| Date | Notes |\n|---|---|\n| 1/6 | 13 → 20 / 50 |"],
    ["Standing by for `2/18` (`b11`).", "Standing by for shard 2 of 18 (`b11`)."],
    ["Evals proceeding to `3/18`. HAB 2/18:", "Evals proceeding to shard 3 of 18. HAB shard 2 of 18:"],
    ["Shard `2/18` is running; pause if `2/18` also shows `no_executor`.", "Shard `2/18` is running; pause if shard 2 of 18 also shows `no_executor`."],
    ["`19/19` true on `1/6` + `1/6-tail`.", "`19/19` true on shard 1 of 6 + shard 1 of 6 tail."],
    ["Needs 297 steps/min on 10,349 steps for a 900s tail vs historical 259–331.", "Needs 297 steps/min on 10,349 steps for a 900-second tail versus a historical range of 259 to 331."],
    ["Started **`8m`** monitor loop. No repeating `10 s` timer.", "Started 8-minute monitor loop. No repeating 10-second timer."],
    ["114.30 job-min. `14.7 m` wall-clock. Scope-only (`5` × `~2.05 m`). Walked 3.5 m.", "114.30 job-min. 14.7 minutes wall-clock. Scope-only (5 times about 2.05 minutes). Walked 3.5 m."],
    ["114.30 job-min. `5/6` (`20.49 m` = `17.9%` of window spend).", "114.30 job-min. 5 of 6 (20.49 minutes = 17.9% of window spend)."],
    ["114.30 job-min. [9th hit] = `11.37 m` + 2 main strict duplicates `5431213`/`5432431` = `9.12 m`.", "114.30 job-min. [9th hit] = 11.37 minutes + 2 main strict duplicates 5431213 and 5432431 = 9.12 minutes."],
    ["| Experiment | Transcription errors |\n|---|---|\n| Softer | 13 → 20 / 50 |", "| Experiment | Transcription errors |\n|---|---|\n| Softer | 13 of 50 to 20 of 50 |"],
    ["Transcription errors fell from 22 to 16 out of 49 words.", "Transcription errors fell from 22 of 49 to 16 of 49 words."],
    ["Tailscale threads at 294 / 162 MiB, swap 0.", "Tailscale 294 threads, 162 MiB, swap 0."],
    ["28/28 of the first 4 live Studio suites.", "28 of 28 across the first 4 live Studio suites."],
    ["Shard `1/6-tail` scored 36%. 1/6-tail2 sign-in cleanup. `/tmp/1/6-tail2`.", "Shard 1 of 6 tail scored 36%. shard 1 of 6 tail 2 sign-in cleanup. `/tmp/1/6-tail2`."],
    ["**`multi_apps/2b9493d7`** (4st, 58.9 seconds).", "**`multi_apps/2b9493d7`** (4 steps, 58.9 seconds)."],
    ["From 13:13:13–16:14:26. Keep 12:14:15–18.", "From 13:13:13–16:14:26. Keep 12:14:15–18."],
    ["At 13:03:25–41 and 13:12:13–19. Keep `/logs/13:03:25–41`.", "At 13:03:25 to 13:03:41 and 13:12:13 to 13:12:19. Keep `/logs/13:03:25–41`."],
    ["Waiting for `50833937385` green and the `15:57Z` tick.", "Waiting for the run to go green and the `15:57Z` tick."],
    ["Waiting for the `17:17Z` tick and `50851581108` green.", "Waiting for the `17:17Z` tick and the run to go green."],
    ["Let Devices know `50844596070` is a post-release `workflow_dispatch` on .1158.", "Let Devices know the run is a post-release workflow dispatch on .1158."],
    ["For PR 5282 keep main run `50851581108` / `e1f3fa86a4` uninterrupted.", "For PR 5282 keep main run on `e1f3fa86a4` uninterrupted."],
    ["8.98 job-min. Triggered `synthesis/test-data` again (`5396219`, `3.73 m`) — `7.61 m` (`49.7%` of total 6 h spend).", "8.98 job-min. Triggered `synthesis/test-data` again (run 5396219, 3.73 minutes) — 7.61 minutes (`49.7%` of total 6 h spend)."],
    ["Low-frequency attacks fall from 80 to 57/96.", "Low-frequency attacks fall from 80 of 96 to 57 of 96."],
    ["Attacks fell from 80 to 57/60.", "Attacks fell from 80 to 57/60."],
    ["HTTP 502/503 bursts. Waited 502s.", "HTTP 502 and 503 bursts. Waited 502s."],
    ["Official evals (`541`/`547`).", "Official evals (541 and 547)."],
    ["`541/547` settled: `541/5391109` and `547/5391742`.", "`541 and 547` settled: `541/5391109` and `547/5391742`."],
    ["Scheduled `541/5391109` and pin-matched [547 / 5391742](https://example.org/_build/1).", "Scheduled `541 slash 5391109` and pin-matched [547 slash 5391742](https://example.org/_build/1)."],
    ["541/547 settled. 541/547 tests passed.", "541/547 settled. 541/547 tests passed."],
    ["`CardView.kt:76–130,245–255`", "CardView.kt lines 76 to 130 and 245 to 255"],
    ["`View.kt:1569–71,1720–23`", "View.kt lines 1569 to 1571 and 1720 to 1723"],
    ["Drifted-gaze `\"What happens?\"` / `\"If I tap?\"` `1 → 12/12`.", "Drifted-gaze `\"What happens?\"` / `\"If I tap?\"` `1 of 12 to 12 of 12`."],
    ["Verbatim 3 → 12/12. Readback across gaze drift: 2 → 12/12.", "Verbatim 3 of 12 to 12 of 12. Readback across gaze drift: 2 of 12 to 12 of 12."],
    ["13 tests in `.`, `./cli`, and `./cli/cmd/synth`.", "13 tests in the current directory, `./cli`, and `./cli/cmd/synth`."],
    ["6.34 job-min: ran `synthesis/test-data` (`5389899`, `3.88 m` = `61.2%`).", "6.34 job-min: ran `synthesis/test-data` (run 5389899, `3.88 minutes` = `61.2%`)."],
  ]) {
    for (const said of [full, full.replace(/\d+(?:\.\d+)*/, "")]) {
      let sent;
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
        sent = JSON.parse(options.body).input;
        return reply({ rewritten_text: said });
      } });
      assert.equal(await w.rewrite(input, { priority: "p1" }), said === full ? full : "fallback " + input);
      assert.ok(sent.endsWith("<original>" + full + "</original>"), sent.slice(-230));
    }
  }
});

test("normalize GPU labels, shard handoffs, comparison tables and ranges before editing", async () => {
  for (const [input, full] of [
    ["Reverb works on the 890M. The XTX stays free.", "Reverb works on the 890 M. The XTX stays free."],
    ["Peak additional VRAM: 1.62 GiB on the 890M.", "Peak additional VRAM: 1.62 GiB on the 890 M."],
    ["Vulkan sees only the 890M in the test environment.", "Vulkan sees only the 890 M in the test environment."],
    ["I’ll keep the same port, voices and 890M settings.", "I’ll keep the same port, voices and 890 M settings."],
    ["Glimmer will use the XTX on `pocket4:1243`, leaving the 890M and port 1242 free for Reverb.", "Glimmer will use the XTX on `pocket4:1243`, leaving the 890 M and port 1242 free for Reverb."],
    ["The 890M parameters fit. The 890M tokens cost $4. Keep `models/890M`.", "The 890M parameters fit. The 890M tokens cost $4. Keep `models/890M`."],
    ["`0` non-70 note/brief `404`s; `0` Merlin `503`s; `0` chat/eval turns. Waited 404s.", "`0` non-70 note/brief 404 responses; `0` Merlin 503 responses; `0` chat/eval turns. Waited 404s."],
    ["HAB 5/18-tail independently verified. CLEAR sent for 6/18.", "HAB shard 5 of 18 tail independently verified. CLEAR sent for shard 6 of 18."],
    ["HAB 6/18 is underway. HAB 6/18 was interrupted by Azure’s scheduled VM shutdown.", "HAB shard 6 of 18 is underway. HAB shard 6 of 18 was interrupted by Azure’s scheduled VM shutdown."],
    ["Quiet — HAB `6/18` (`012521z`) guest cleanup verified clean. Evals running `6/18` guest cleanup.", "Quiet — HAB shard 6 of 18 (01:25:21 UTC) guest cleanup verified clean. Evals running shard 6 of 18 guest cleanup."],
    ["Services cleared HAB Shard `6/18`; Evals will take a `C:` free reading after `6/18` before any allowlisted mid-series prune.", "Services cleared HAB Shard `6/18`; Evals will take a `C:` free reading after shard 6 of 18 before any allowlisted mid-series prune."],
    ["After `6/18`, will run the read-only `C:` free check. Evals `6/18` guest recovery active.", "After shard 6 of 18, will run the read-only `C:` free check. Evals shard 6 of 18 guest recovery active."],
    ["Evals finishing `6/18` guest cleanup. A compact `C:` free + `6/18` durable attempt/outcome read.", "Evals finishing shard 6 of 18 guest cleanup. A compact `C:` free + shard 6 of 18 durable attempt/outcome read."],
    ["The VM shut down mid-`6/18` (`012521z`; TAP already verified zero). Using records from `b9` to classify `6/18` Task 1 vs unstarted tasks.", "The VM shut down during shard 6 of 18 (01:25:21 UTC; TAP already verified zero). Using records from `b9` to classify shard 6 of 18 Task 1 vs unstarted tasks."],
    ["Durable guest record for `6/18`: ONLY Task 1 ran. Tasks `2..8` (`7` unstarted tasks) are ready.", "Durable guest record for shard 6 of 18: ONLY Task 1 ran. Tasks 2 through 8 (`7` unstarted tasks) are ready."],
    ["HAB 6/18-tail is underway. Will recheck disk capacity after 12/18.", "HAB shard 6 of 18 tail is underway. Will recheck disk capacity after shard 12 of 18."],
    ["HAB `6/18` → mid-series prune → `6/18-tail`.", "HAB shard 6 of 18 → mid-series prune → shard 6 of 18 tail."],
    ["Date: `6/18`. Resume after `12/18`. Keep `svc-hab-172/173`, `649/5434624` and `logs/6/18`.", "Date: `6/18`. Resume after `12/18`. Keep `svc-hab-172/173`, `649/5434624` and `logs/6/18`."],
    ["Same-SHA 9-task prompt A/B confirmed `2.4K` simple prompt matches `22K` at `4/9` passes with `review=0/target=0/empty=0`.", "Same-SHA 9-task prompt A/B confirmed `2.4K` simple prompt matches `22K` at 4 of 9 passes with `review=0/target=0/empty=0`."],
    ["Doubling our recovery count on these 9 prior failures (`0/9 → 2/9` on `e1ddc61d` → **`4/9` on `ceece2ba2`**)!", "Doubling our recovery count on these 9 prior failures (`0/9 → 2/9` on `e1ddc61d` → **4 of 9 on `ceece2ba2`**)!"],
    ["| Arm | Passes | Review / Target / Empty / WSC stops | Acted / Steps |\n|---|---|---|---|\n| A | **`4/9`** (`chrome/bb5e4c0d`) | **`0 / 0 / 0`** / `1` | `9/9` / `152` |\n| B | **`4/9`** (exact same 4 tasks) | `0 / 0 / 0` / `1` | `9/9` / `177` |", "| Arm | Passes | Review / Target / Empty / WSC stops | Acted / Steps |\n|---|---|---|---|\n| A | **`4 of 9`** (`chrome/bb5e4c0d`) | 0 review, 0 target, 0 empty, 1 WSC stop | 9 of 9 acted, 152 steps |\n| B | **`4 of 9`** (exact same 4 tasks) | 0 review, 0 target, 0 empty, 1 WSC stop | 9 of 9 acted, 177 steps |"],
    ["| Within | All sources | Omit busiest source |\n|---|---:|---:|\n| 6 hours | 37/49 | 1/11 |\n| 24 hours | 43/45 | 5/7 |", "| Within | All sources | Omit busiest source |\n|---|---:|---:|\n| 6 hours | 37 of 49 | 1 of 11 |\n| 24 hours | 43 of 45 | 5 of 7 |"],
    ["| Date | All sources |\n|---|---|\n| 5/7 | 1/11 |", "| Date | All sources |\n|---|---|\n| 5/7 | 1 of 11 |"],
    ["`100`/`92` goal `Plan` rows = `109`/`101` `chat` spans minus the 9 initial step-planner calls.", "100 and 92 goal Plan rows = 109 and 101 chat spans minus the 9 initial step-planner calls."],
    ["Valid `2 → 8/8`. Invalid `16 → 0`.", "Valid 2 of 8 to 8 of 8. Invalid `16 → 0`."],
    ["Overlapping builds (load `63/24`); both are coordinating.", "Overlapping builds (load 63 on 24 CPUs); both are coordinating."],
    ["67.07 settled job-min. `5` settled = **`19.70 m` = `29.4%` of spend**. Walked 3.5 m.", "67.07 settled job-min. `5` settled = **`19.70 minutes` = `29.4%` of spend**. Walked 3.5 m."],
    ["The pilot is running on CPUs 20–21. Glimmer remains on CPUs 16–19.", "The pilot is running on CPUs 20 to 21. Glimmer remains on CPUs 16 to 19."],
    ["All 20 album transitions had zero sample jumps, including 08→09→10→01 on both seeds.", "All 20 album transitions had zero sample jumps, including 08, then 09, then 10, then 01 on both seeds."],
    ["The listening reports for 03p9 and 10v24–25. Withdrawal for tracks 10 v24–25.", "The listening reports for track 03 pilot 9 and track 10 versions 24 to 25. Withdrawal for tracks 10 versions 24 to 25."],
    ["Chromatic MIDI sweeps producing 8–16 distinct pitches each. Adjusted for total duration, it was 8–8.", "Chromatic MIDI sweeps producing 8 to 16 distinct pitches each. Adjusted for total duration, it was 8 to 8."],
    ["Watch with source links, filters and ±5/15/60-minute comparisons. Timing baseline and 12h/24h/3-day windows.", "Watch with source links, filters and plus or minus 5, 15 and 60 minute comparisons. Timing baseline and 12-hour, 24-hour and 3-day windows."],
    ["Full `187–191` stack ready. The archive-verified prune allowlist (`181053z..001543z`, `~8.34 GB` reclaimed).", "Full `187 to 191` stack ready. The archive-verified prune allowlist (18:10:53 UTC to 00:15:43 UTC, `~8.34 GB` reclaimed)."],
    ["22 Dec 01:10:43. Mac daemon logs, 21 Dec 22:11:06–22 Dec 01:10:43.", "22 Dec 01:10:43. Mac daemon logs, 21 Dec 22:11:06 to 22 Dec 01:10:43."],
    ["`0` non-70 note/brief `404`s; `0` HTTP 429s. The 890M is free for the trial.", "`0` non-70 note/brief 404 responses; `0` HTTP 429s. The 890 M is free for the trial."],
    ["Review `1/11` today. Release date `12/22`. Idle after 12/18.", "Review `1/11` today. Release date `12/22`. Idle after 12/18."],
  ]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: full });
    } });
    const said = await w.rewrite(input, { priority: "p1" });
    assert.ok(sent.endsWith("<original>" + full + "</original>"), sent.slice(-420));
    assert.equal(said, full);
  }
});

test("an edit must not turn a GPU into a quantity, split an outcome label or change the unit", async () => {
  for (const [input, wrong] of [
    ["Reverb works on the 890M.", "Reverb works on the 890 million."],
    ["The 890M parameters fit on the 890M.", "The 890 million parameters fit on the 890 million."],
    ["HAB 6/18 is underway.", "HAB June 18 is underway."],
    ["Valid `2 → 8/8`.", "Valid 2 to 8 of 8."],
    ["`0` Merlin `503`s.", "0 Merlin 503 seconds."],
    ["0 non-70 note/brief `404`s.", "0 non-70 note/brief 404 seconds."],
    ["Keep review/target/empty-plan.", "Keep review, target, empty plan."],
    ["Read the durable attempt/outcome.", "Read the durable attempt and outcome."],
  ]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: wrong }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), "fallback " + input);
  }
});

test("keep both endpoints of each labelled range and distinguish task lists, dates and controls", async () => {
  for (const [input, full] of [
    ["`10` remaining mod-18 shards `8/18..12/18` & `14/18..18/18`.", "`10` remaining mod-18 shards 8 of 18 through 12 of 18 and 14 of 18 through 18 of 18."],
    ["HAB Shard `6/18-tail` finished `7/7` graded. Sent for independent teardown check and CLEAR for `8/18`.", "HAB Shard 6 of 18 tail finished `7/7` graded. Sent for independent teardown check and CLEAR for shard 8 of 18."],
    ["Services issued `CLOUD CLEAR ONLY` for `8/18`; Evals cleared to launch Shard `8/18`.", "Services issued `CLOUD CLEAR ONLY` for shard 8 of 18; Evals cleared to launch Shard 8 of 18."],
    ["HAB 6/18-tail: CLOUD CLEAR ONLY. I reported the caveat to ctrl and Evals before 8/18 continues.", "HAB shard 6 of 18 tail: CLOUD CLEAR ONLY. I reported the caveat to ctrl and Evals before shard 8 of 18 continues."],
    ["`5/18-tail` done (`55/135`, `m1990`); `6/18` hit `synth-desktop`'s enabled `02:00 UTC` auto-shutdown.", "shard 5 of 18 tail done (`55/135`, `m1990`); shard 6 of 18 hit `synth-desktop`'s enabled `02:00 UTC` auto-shutdown."],
    ["LiteLLM ports 4001–4003 returned 5.6. Port 4000 failed.", "LiteLLM ports 4001 to 4003 returned 5.6. Port 4000 failed."],
    ["| Machines | Ready |\n|---|---|\n| `ms-dev`, `ms-dev-0`–`9`, `ms-dev-a`–`c` | Yes |", "| Machines | Ready |\n|---|---|\n| `ms-dev`, ms-dev-0 through ms-dev-9, ms-dev-a through ms-dev-c | Yes |"],
    ["Prompt-count filters and 12h/24h/72h windows. No question recorded within ±15m.", "Prompt-count filters and 12-hour, 24-hour and 72-hour windows. No question recorded within plus or minus 15 minutes."],
    ["The `188–192` stack ready. Their optional whole-stack `188–193` slim check.", "The `188 to 192` stack ready. Their optional whole-stack `188 to 193` slim check."],
    ["Speech split 8–7 in favor of the original and singing 9–6 in favor of the experiment.", "Speech split 8 to 7 in favor of the original and singing 9 to 6 in favor of the experiment."],
    ["I preferred the existing version 16–13, with three ties.", "I preferred the existing version 16 to 13, with three ties."],
    ["The track 9 → 10 → 1 transitions remain exact. Transition comparisons across tracks 8 → 9 → 10 → 1.", "The track 9, then 10, then 1 transitions remain exact. Transition comparisons across tracks 8, then 9, then 10, then 1."],
    ["Retire the unused v23–26 comparison FLACs while keeping all masters.", "Retire the unused versions 23 to 26 comparison FLACs while keeping all masters."],
    ["| Subsequent replies | Sessions |\n|---|---:|\n| 2–4 | 4 |\n| 5+ | 16 |", "| Subsequent replies | Sessions |\n|---|---:|\n| 2 to 4 | 4 |\n| 5 or more | 16 |"],
    ["Accuracy audit of `synthesis/docs/design.md` §7 (`730–798`) and §16 (`959–990`) on `main` (`0b6b3399a2`).", "Accuracy audit of `synthesis/docs/design.md` section 7 (lines 730 to 798) and section 16 (lines 959 to 990) on `main` (`0b6b3399a2`)."],
    ["Accuracy audit of `synthesis/docs/design.md` §§8–15 (`798–958`) on `main` (`517ca54b54`).", "Accuracy audit of `synthesis/docs/design.md` sections 8 to 15 (lines 798 to 958) on `main` (`517ca54b54`)."],
    ["Verified that **Alt+↓** reaches the last room shortcuts in keyboard help. `RangeInfo` 15–85.", "Verified that **Alt plus down arrow** reaches the last room shortcuts in keyboard help. `RangeInfo` 15 to 85."],
    ["Clock 04:45. Paths `docs/4001–4003`, `logs/8/18`. Date 8/18. Keep `ms-dev-a`.", "Clock 04:45. Paths `docs/4001–4003`, `logs/8/18`. Date 8/18. Keep `ms-dev-a`."],
    ["`5` remaining mod-18 shards `8/18..12/18` & `14/18..17/19`.", "`5` remaining mod-18 shards 8 of 18 through 12 of 18 and `14/18..17/19`."],
    ["`5/18-tail` done; `6/18` hit `synth-desktop` auto-shutdown. A report on `6/18` is due.", "shard 5 of 18 tail done; shard 6 of 18 hit `synth-desktop` auto-shutdown. A report on `6/18` is due."],
    ["**Alt+↑** and **Alt+↓**. Keep `logs/Alt+↓/file`.", "**Alt plus up arrow** and **Alt plus down arrow**. Keep `logs/Alt+↓/file`."],
    ["| Date | Sessions |\n|---|---:|\n| 2–4 | 4 |", "| Date | Sessions |\n|---|---:|\n| 2–4 | 4 |"],
    ["The `188–192` stack ready. Full `187–191` stack ready. See `reports/188–192`.", "The `188 to 192` stack ready. Full `187 to 191` stack ready. See `reports/188–192`."],
  ]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: full });
    } });
    const said = await w.rewrite(input, { priority: "p1" });
    assert.ok(sent.endsWith("<original>" + full.replaceAll("&", "&amp;") + "</original>"), sent.slice(-420));
    assert.equal(said, full);
  }
});

test("keep task IDs, shard handoffs, calendar adjustments and film cues distinct from dates and revisions", async () => {
  const lookup = createCommitLookup(async () => [["149970965bd9922c9d8ce169e5e29239009d197e", "14997", "Merge accessibility work"]]);
  for (const [original, full] of [
    ["Merged [#420](https://github.com/harryaskham/suplex/pull/420) into `main` (`149970965`).", "Merged number 420 into main (one four nine nine)."],
    ["**Linux `U186` `#420` (`149970965`, `bd-ce7eed`) merged:** AT-SPI2 Open Here.", "Linux U186 number 420 (one four nine nine, bead ce7eed) merged: AT-SPI2 Open Here."],
    ["Noted Linux’s `U186` Open-here sheet AT-SPI landing as PR `#420` (`149970965`, `SX-N515` `bd-ce7eed`).", "Noted Linux’s U186 Open-here sheet AT-SPI landing as PR 420 (one four nine nine, SX-N515 bead ce7eed)."],
    ["Suplex Linux merged #420 (`149970965`, `SX-N515`) exposing `suplex.sheet.open`.", "Suplex Linux merged number 420 (one four nine nine, SX-N515) exposing suplex.sheet.open."],
    ["Just swept **2/2 Thunderbird** (`dfac9ee8` 5st PASS + **first-ever pass on `15c3b339`** 6st PASS!).", "Just swept 2 of 2 Thunderbird (dfac9ee8 5 steps PASS + first-ever pass on 15c3b339 6 steps PASS!)."],
    ["Final **2 VS Code tasks** (`53ad5833`, `276cc624`) running now.", "Final 2 VS Code tasks (53ad5833, 276cc624) running now."],
    ["`decision: target < 0.85` into `Choose an action` (`bb5e4c0d` `0.78`, `35253b65` `0.77`, `a96b564e` `0.68`).", "decision: target < 0.85 into Choose an action (bb5e4c0d 0.78, 35253b65 0.77, a96b564e 0.68)."],
    ["**Domain sweeps:** **3/3 VS Code (100%)**, **2/2 Thunderbird (100%)**, **2/3 Calc (67%)**, **2/4 Chrome (50%)**, **1/1 exec OS (100%)**, **1/2 VLC (50%)**, **6/11 exec `multi_apps` (55%)**.", "Domain sweeps: 3 of 3 VS Code (100%), 2 of 2 Thunderbird (100%), 2 of 3 Calc (67%), 2 of 4 Chrome (50%), 1 of 1 exec OS (100%), 1 of 2 VLC (50%), 6 of 11 exec multi apps (55%)."],
    ["The executable domain totals are 6/12 for multi-app and 1/2 for OS, excluding setup.", "The executable domain totals are 6 of 12 for multi-app and 1 of 2 for OS, excluding setup."],
    ["Publishing **`50.0%` (`17/34` executable; `multi_apps` 6/12, `os` 1/2, `vs_code` 3/3, `thunderbird` 2/2)**.", "Publishing 50.0% (17 of 34 executable; multi apps 6 of 12, os 1 of 2, vs code 3 of 3, thunderbird 2 of 2)."],
    ["Exact site denominators (`6/12` multi_apps, `1/2` OS excluding setup; `5→0` total window-change stops).", "Exact site denominators (6 of 12 multi apps, 1 of 2 OS excluding setup; 5 to 0 total window-change stops)."],
    ["| Measurement | Original | New |\n|---|---:|---:|\n| Audible burst duration | 6.5 ms | 16.5 ms |\n| Correctly identified final T | 6/8 | 7/8 |", "Measurement, Original, New\n\nAudible burst duration, 6.5 milliseconds, 16.5 milliseconds\nCorrectly identified final T, 6 of 8, 7 of 8"],
    ["| Blind listening test | Previous | New |\n|---|---:|---:|\n| Correct B in beat/wheat contrasts | 1/8 | 7/8 |\n| Audible L in blue/boo contrasts | 0/8 | 8/8 |\n| Correct final T/D | 9/16 | 10/16 |\n| Entire phrase identified correctly | 1/16 | 10/16 |", "Blind listening test, Previous, New\n\nCorrect B in beat/wheat contrasts, 1 of 8, 7 of 8\nAudible L in blue/boo contrasts, 0 of 8, 8 of 8\nCorrect final T/D, 9 of 16, 10 of 16\nEntire phrase identified correctly, 1 of 16, 10 of 16"],
    ["| Date | Original | New |\n|---|---|---|\n| 1/2 | 6/12 | 9/18 |", "Date, Original, New\n\n1/2, 6/12, 9/18"],
    ["| Date | Suggested start | Adjustment |\n|---|---:|---:|\n| Wed 23 Dec | 17:00 | −30m |\n| Sun 27 Dec | 17:30 | Exact |\n| Tue 29 Dec | 18:00 | +30m |", "Date, Suggested start, Adjustment\n\nWed 23 Dec, 17:00, minus 30 minutes\nSun 27 Dec, 17:30, Exact\nTue 29 Dec, 18:00, plus 30 minutes"],
    ["HAB 8/18 is still running, with TAP deletion verified.", "HAB shard 8 of 18 is still running, with TAP deletion verified."],
    ["HAB Shard `8/18` finished clean. Relayed to Services for independent teardown CLEAR for `9/18`.", "HAB Shard 8 of 18 finished clean. Relayed to Services for independent teardown CLEAR for shard 9 of 18."],
    ["**HAB 8/18 passed independent teardown verification.** I’ve issued CLEAR to Evals for 9/18.", "HAB shard 8 of 18 passed independent teardown verification. I’ve issued CLEAR to Evals for shard 9 of 18."],
    ["**HAB Shard `8/18` clean (`05:16Z`) & `9/18` active (`05:18Z`):** `8/18` finished clean (`exit 0`, `8/8` graded).", "HAB Shard 8 of 18 clean (05:16) & shard 9 of 18 active (05:18): shard 8 of 18 finished clean (exit 0, 8 of 8 graded)."],
    ["**HAB `9/18` & Main/CI:** HAB `9/18` is running with ordered TAP cleanup verified.", "HAB shard 9 of 18 & Main/CI: HAB shard 9 of 18 is running with ordered TAP cleanup verified."],
    ["HAB comparison run passed halfway: `8/18` clean exit `0`, `9/18` active (`05:18Z`, TAP zero `m2006`).", "HAB comparison run passed halfway: shard 8 of 18 clean exit 0, shard 9 of 18 active (05:18, TAP zero m2006)."],
    ["Date: `9/18`. Send by 6/12. Keep `logs/9/18` and `649/5434624`.", "Date: 9/18. Send by 6/12. Keep logs/9/18 and 649/5434624."],
    ["45.71 settled job-min. This window’s `synthesis/test-data` jobs (**`15.87 m` = `34.7%` of all spend!**). Walked 15.87 m.", "45.71 settled job minutes. This window’s synthesis/test-data jobs (15.87 minutes = 34.7% of all spend!). Walked 15.87 m."],
    ["The archive (`~6.7 GB` for `10v1–27`, up to `~20–25 GiB` max total keeping Helsinki `>=135 GiB` free) is feasible.", "The archive (about 6.7 gigabytes for track 10 versions 1 to 27, up to about 20 to 25 gigs max total keeping Helsinki at least 135 gigs free) is feasible."],
    ["Still running for `.1163` (`1816–1819`).", "Still running for .1163 (lines 1816 to 1819)."],
    ["Full `docs/design.md` §§1–16 audit finished. Next: §6 (`316–631`, the lifetime of `synth up`). Also the §7 `789–796` scheduled-reset fix.", "Full docs/design.md sections 1 to 16 audit finished. Next: section 6 (lines 316 to 631, the lifetime of synth up). Also the section 7 lines 789 to 796 scheduled-reset fix."],
    ["The bends shorten from 60 to 29 to 19 ticks against a sustained F♯3.", "The bends shorten from 60 to 29, then to 19 ticks against a sustained F♯3."],
    ["[Black Mass Transit — complete song, 720p60](https://example.org/film.mp4) Start at 1:10 and keep an eye on the shorter passenger.", "Black Mass Transit — complete song, 720p at 60 frames per second. Start at 1 minute 10 seconds and keep an eye on the shorter passenger."],
    ["The phone has 16K textures and a 1080p frame. Keep `film/720p60` and `1:10` aspect ratio.", "The phone has 16K textures and a 1080p frame. Keep film/720p60 and 1:10 aspect ratio."],
    ["The `149970965` records passed. Merged #420 (`149970965`, `SX-N515`).", "The 149,970,965 records passed. Merged number 420 (one four nine nine, SX-N515)."],
    ["[Minefield Disco — complete song, 720p60](https://example.org/demo.mp4) Watch 1:24–1:39 for the split between the dancer and the reflection, then 2:49 for the footwork.", "Minefield Disco — complete song, 720p at 60 frames per second. Watch 1 minute 24 seconds to 1 minute 39 seconds for the split between the dancer and the reflection, then 2 minutes 49 seconds for the footwork."],
    ["HAB archive `logs/9/18` active (`05:18Z`). Date: 9/18.", "HAB archive logs/9/18 active (05:18). Date: 9/18."],
    ["A 1:10 aspect ratio. Keep `logs/720p60.mp4`.", "A 1:10 aspect ratio. Keep logs/720p60.mp4."],
    ["Archive `video/720p60/frame`. Check `720p60.json`.", "Archive video/720p60/frame. Check 720p60.json."],
    ["`149970965` records. Run `149970965`.", "149,970,965 records. Run 149970965."],
    ["The OS is due on 1/2. Keep `logs/2/4` Chrome (50%).", "The OS is due on 1/2. Keep logs/2/4 Chrome (50%)."],
  ]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: full });
    } });
    assert.equal(await w.rewrite(original, { priority: "p1" }), full);
    if (original.includes("149970965")) {
      assert.equal(Object.hasOwn(await lookup("/repo", original), "149970965"), full.includes("one four nine nine"));
      assert.equal(sent.includes("one four nine nine"), full.includes("one four nine nine"));
    }
    if (original.includes("720p60") && original.includes("complete song")) assert.match(sent, /1 minute \d+ seconds/);
    assert.doesNotMatch(sent, /(?:5st|6st) PASS|\bHAB `?\d+\/18|`9\/18` active|−30m|\| 7\/8 \||6\/12 for multi-app|6\/11 exec|2\/4 Chrome \(50%\)\*\*/);
  }
});

test("shortened task IDs, missing numeric revisions and reversed calendar adjustments fail closed", async () => {
  for (const [original, bad] of [
    ["Merged [#420](https://github.com/harryaskham/suplex/pull/420) into `main` (`149970965`).", "Merged number 420 into main (149970965)."],
    ["**Linux `U186` `#420` (`149970965`, `bd-ce7eed`) merged:** AT-SPI2 Open Here.", "Linux U186 number 420 (149970965, bead ce7eed) merged: AT-SPI2 Open Here."],
    ["Noted Linux’s `U186` Open-here sheet AT-SPI landing as PR `#420` (`149970965`, `SX-N515` `bd-ce7eed`).", "Noted Linux’s U186 Open-here sheet AT-SPI landing as PR 420 (149970965, SX-N515 bead ce7eed)."],
    ["Suplex Linux merged #420 (`149970965`, `SX-N515`) exposing `suplex.sheet.open`.", "Suplex Linux merged number 420 (149970965, SX-N515) exposing suplex.sheet.open."],
    ["Just swept **2/2 Thunderbird** (`dfac9ee8` 5st PASS + **first-ever pass on `15c3b339`** 6st PASS!).", "Just swept 2 of 2 Thunderbird (D F A C 5 steps PASS + first-ever pass on 15c3b339 6 steps PASS!)."],
    ["Final **2 VS Code tasks** (`53ad5833`, `276cc624`) running now.", "Final 2 VS Code tasks (five three A D, 276cc624) running now."],
    ["`decision: target < 0.85` into `Choose an action` (`bb5e4c0d` `0.78`, `35253b65` `0.77`, `a96b564e` `0.68`).", "decision: target < 0.85 into Choose an action (B B five E 0.78, 35253b65 0.77, a96b564e 0.68)."],
    ["| Date | Suggested start | Adjustment |\n|---|---:|---:|\n| Wed 23 Dec | 17:00 | −30m |\n| Sun 27 Dec | 17:30 | Exact |\n| Tue 29 Dec | 18:00 | +30m |", "Date, Suggested start, Adjustment\n\nWed 23 Dec, 17:00, plus 30 minutes\nSun 27 Dec, 17:30, Exact\nTue 29 Dec, 18:00, plus 30 minutes"],
    ["**HAB 8/18 passed independent teardown verification.** I’ve issued CLEAR to Evals for 9/18.", "HAB shard 8 of 18 passed independent teardown verification. I’ve issued CLEAR to Evals for September 18."],
    ["The `149970965` records passed. Merged #420 (`149970965`, `SX-N515`).", "The 149,970,965 records passed. Merged number 420 (149970965, SX-N515)."],
  ]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: bad }) });
    assert.equal(await w.rewrite(original, { priority: "p1" }), "fallback " + original);
  }
});

test("label shard readouts, task series, response counts and second ranges before editing", async () => {
  const lookup = createCommitLookup(async () => [["92766917317e39ffbb21a77fb9897587edc0c44f", "92766", "Merge batch"]]);
  for (const [original, full] of [
    ["All **1,862 Python tests passed** independently on #835 (`92766917`).", "All 1,862 Python tests passed independently on number 835 (nine two seven six)."],
    ["Opened [apple-utils#835](https://example.org/apple-utils/pull/835) (`telepath-batch-199`, SHA `9276691731`, no-bump).", "Opened apple-utils number 835 (telepath-batch-199, SHA nine two seven six, no-bump)."],
    ["Thread `92766917`. All 1,862 tests passed independently on #835 (`92766917` samples).", "Thread 92766917. All 1,862 tests passed independently on number 835 (92,766,917 samples)."],
    ["The primary gateway AP `02:ab:01:2d:2b:ff` regained connectivity. The other AP is `02:aa:cc:22:6a:31`.", "The primary gateway AP 02:ab:01:2d:2b:ff regained connectivity. The other AP is 02:aa:cc:22:6a:31."],
    ["Keep 0A:2d:3f:15:24:2b intact. Waited 2d for the report.", "Keep 0A:2d:3f:15:24:2b intact. Waited 2 days for the report."],
    ["3 `queue_full` 429s at `06:48Z` all later returned HTTP 200.", "3 queue full 429 responses at 06:48 all later returned HTTP 200."],
    ["**`0` note/brief `404`s, `0` Merlin `503`s**. Waited 404s. It took 429s.", "0 note/brief 404 responses, 0 Merlin 503 responses. Waited 404 seconds. It took 429 seconds."],
    ["`7.85 m` = `37.9%` of window spend! Walked 7.85 m.", "7.85 minutes = 37.9% of window spend! Walked 7.85 m."],
    ["Same tree (identical to green PR `#5307` run `50999217589`); waiting for tag `vharbour-0.12.1164`.", "Same tree (identical to green PR 5307 run 50999217589); waiting for tag vharbour-0.12.1164."],
    ["| GMT | Event |\n|---|---|\n| 07:54:07–17 | All four hosts disappear |\n| 07:55:05–07 | Link drops and returns |\n| 08:01:51–53 | Link drops again |", "GMT, Event\n\n07:54:07 to 07:54:17, All four hosts disappear\n07:55:05 to 07:55:07, Link drops and returns\n08:01:51 to 08:01:53, Link drops again"],
    ["| Next check result | Median duration change | ≥15s slower |\n|---|---:|---:|\n| Full again | −0.3s | 5/60 |\n| CLI timeout | +19.8s | 17/22 |\n| CLI unsuccessful exit | +8.2s | 4/10 |\n| List timeout | +64.4s | 1/1 |", "Next check result, Median duration change, at least 15 seconds slower\n\nFull again, minus 0.3 seconds, 5 of 60\nCLI timeout, +19.8 seconds, 17 of 22\nCLI unsuccessful exit, +8.2 seconds, 4 of 10\nList timeout, +64.4 seconds, 1 of 1"],
    ["| Consecutive full lists | Streaks in 24h |\n|---|---:|\n| 1 | 18 |\n| 2 | 7 |\n| 3–4 | 8 |\n| 5+ | 5 |", "Consecutive full lists, Streaks in 24 hours\n\n1, 18\n2, 7\n3 to 4, 8\n5 or more, 5"],
    ["The `7` remaining 7-task shards `11/18..12/18` & `14/18..18/18`.", "The 7 remaining 7-task shards 11 of 18 through 12 of 18 and 14 of 18 through 18 of 18."],
    ["CLEAR to run a read-only guest readout of `9/18`'s `summary.json`/`remote.json`/per-attempt metrics.", "CLEAR to run a read-only guest readout of shard 9 of 18's summary.json/remote.json/per-attempt metrics."],
    ["Approval for the read-only `9/18` readout + `C:` free check and Shard `10/18`.", "Approval for the read-only shard 9 of 18 readout + C: free check and Shard 10 of 18."],
    ["Evals running the read-only `9/18` guest readout + `10/18` launch, Outbox pending.", "Evals running the read-only shard 9 of 18 guest readout + shard 10 of 18 launch, Outbox pending."],
    ["Evals' read-only guest readout + `10/18` launch contingent on Services CLEAR.", "Evals' read-only guest readout + shard 10 of 18 launch contingent on Services CLEAR."],
    ["Services verified `9/18` teardown clean and cleared Evals for the read-only `9/18` guest metrics/`C:` free readout followed by Shard `10/18`.", "Services verified shard 9 of 18 teardown clean and cleared Evals for the read-only shard 9 of 18 guest metrics/C: free readout followed by Shard 10 of 18."],
    ["**HAB `9/18` graded (`78/135`) & `10/18` cleared (`07:07Z`):** `9/18` completed `8/8` graded cleanly on guest.", "HAB shard 9 of 18 graded (78 of 135) & shard 10 of 18 cleared (07:07): shard 9 of 18 completed 8 of 8 graded cleanly on guest."],
    ["Quiet — HAB `9/18` read-only guest readout complete (`44.0/108.0` = `40.74%`, `2/8` passes incl. first DME fax-portal pass).", "Quiet — HAB shard 9 of 18 read-only guest readout complete (44.0 of 108.0 = 40.74%, 2 of 8 passes incl. first DME fax-portal pass)."],
    ["Services cross-checked `9/18` guest readout clean (`44/108`, `2` passes, `C:` `20.16 GB` free); `10/18` (`071425z`) underway.", "Services cross-checked shard 9 of 18 guest readout clean (44 of 108, 2 passes, C: 20.16 gigabytes free); shard 10 of 18 (07:14:25 UTC) underway."],
    ["**HAB 9/18 produced the comparison’s first full DME pass**. Shard 10/18 is underway.", "HAB shard 9 of 18 produced the comparison’s first full DME pass. Shard 10 of 18 is underway."],
    ["**HAB `9/18` cross-checked (`07:15Z`) & Shard `10/18` active (`07:18Z`):** Services verified the `9/18` guest readout.", "HAB shard 9 of 18 cross-checked (07:15) & Shard 10 of 18 active (07:18): Services verified the shard 9 of 18 guest readout."],
    ["Test `20261221.301` zero-error scale hour (`120/120` eval turns on the 70); HAB `79/135` (`10/18` running)", "Test 20261221.301 zero-error scale hour (120 of 120 eval turns on the 70); HAB 79 of 135 (shard 10 of 18 running)"],
    ["HAB 10/18 is active, and the Desktop VM is running.", "HAB shard 10 of 18 is active, and the Desktop VM is running."],
    ["Date: 9/18. The 10/18 launch is a date. Keep `logs/9/18` and `649/5434624`.", "Date: 9/18. The 10/18 launch is a date. Keep logs/9/18 and 649/5434624."],
    ["`0/200` of yesterday's `21 Dec 05:10–05:20Z` failed visits have returned.", "0 of 200 failed visits from yesterday's 21 Dec 05:10 to 05:20 have returned."],
    ["Island 2 on `20261222.2` (`0/20` isl 1, `1/19` isl 2; `0` 401s).", "Island 2 on 20261222.2 (0 of 20 isl 1, 1 of 19 isl 2; 0 401 responses)."],
    ["Shell fences: 6/7 skills already have 0 `<angle>` placeholders.", "Shell fences: 6 of 7 skills already have 0 <angle> placeholders."],
    ["The PR already covers lines `242–249` and `338–345`.", "The PR already covers lines 242 to 249 and 338 to 345."],
    ["Cutting `.1164` (`1820–1822`: `#5305`/`#5306`/`#5307`) soon.", "Cutting .1164 (lines 1820 to 1822: number 5305/number 5306/number 5307) soon."],
    ["All five queued candidates, .354–.358, passed their pre-build checks.", "All five queued candidates, .354 to .358, passed their pre-build checks."],
    ["`environments/BUILD.bazel:33–62,81–84` and `BUILD.bazel:993–995`. Keep `synthesis/environments/BUILD.bazel`.", "environments/BUILD.bazel lines 33 to 62 and 81 to 84 and BUILD.bazel lines 993 to 995. Keep synthesis/environments/BUILD.bazel."],
    ["Blazing speed (`4–6` LLM spans per LibreOffice pass!).", "Blazing speed (4 to 6 LLM spans per LibreOffice pass!)."],
    ["**3/4 Chrome (`75%`):** `bb5e4c0d` (`59.7 s`), **`7b6c7e24` (first-ever pass!)**, `35253b65`.", "3 of 4 Chrome (75%): bb5e4c0d (59.7 seconds), 7b6c7e24 (first-ever pass!), 35253b65."],
    ["**3/3 LibreOffice Calc (`100%` sweep!):** `357ef137` (**`32.5 s`**, 4 spans), **`42e0a640` (first-ever pass! `64.4 s`, 6 spans)**, `abed40dc` (**`28.9 s`**, 6 spans).", "3 of 3 LibreOffice Calc (100% sweep!): 357ef137 (32.5 seconds, 4 spans), 42e0a640 (first-ever pass! 64.4 seconds, 6 spans), abed40dc (28.9 seconds, 6 spans)."],
    ["**LibreOffice Writer:** **`0810415c` (first-ever pass! `27.4 s`, 6 spans)**.", "LibreOffice Writer: 0810415c (first-ever pass! 27.4 seconds, 6 spans)."],
    ["Just swept **4 `multi_apps` tasks in a row** (`c867c42d`, `74d5859f`, `b5062e3e` in 17st, `48d05431` in 18st) — **7/8 executable `multi_apps` passed so far** (the only non-pass is upstream `eval_error` `5990457f`).", "Just swept 4 multi apps tasks in a row (c867c42d, 74d5859f, b5062e3e in 17 steps, 48d05431 in 18 steps) — 7 of 8 executable multi apps passed so far (the only non-pass is upstream eval error 5990457f)."],
    ["Commit `bb5e4c0d`. Keep `chrome/bb5e4c0d` and `logs/7/8`. Date: 7/8.", "Commit B B five E. Keep chrome/bb5e4c0d and logs/7/8. Date: 7/8."],
    ["Keep `logs/14/18..18/18` and `11/18..17/19`. Meet on 11/18.", "Keep logs/14/18..18/18 and 11/18..17/19. Meet on 11/18."],
    ["Date: 4/10. Duration: 07:54:17–07. Logs: `logs/07:54:07–17`.", "Date: 4/10. Duration: 07:54:17–07. Logs: logs/07:54:07–17."],
    ["3 queue_full 429s. 0 note/brief 404s. An individual chart-section took 404s.", "3 queue full 429 responses. 0 note/brief 404 responses. An individual chart-section took 404 seconds."],
    ["HAB `9/18` read-only guest readout complete. Keep `logs/10/18` and `649/5434624`.", "HAB shard 9 of 18 read-only guest readout complete. Keep logs/10/18 and 649/5434624."],
    ["All 1,862 tests passed independently on #835 (`92766917`). Run `92766917`.", "All 1,862 tests passed independently on number 835 (nine two seven six). Run 92766917."],
    ["The AP is `02:ab:cd:2d:ff:fe`. Keep `logs/07:54:07–17`.", "The AP is 02:ab:cd:2d:ff:fe. Keep logs/07:54:07–17."],
    ["Date `10/18` running late. Do not change `logs/10/18`.", "Date 10/18 running late. Do not change logs/10/18."],
    ["Just swept **4 `multi_apps` tasks in a row** (`c867c42d`, `74d5859f`). Commit `c867c42d`.", "Just swept 4 multi apps tasks in a row (c867c42d, 74d5859f). Commit C eight six seven."],
    ["The 7-task shards `11/18..12/18` & `14/18..17/19`.", "The 7-task shards 11 of 18 through 12 of 18 and 14/18..17/19."],
    ["HAB `10/18` is active. Date: 10/18.", "HAB shard 10 of 18 is active. Date: 10/18."],
  ]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: full });
    } });
    assert.equal(await w.rewrite(original, { priority: "p1" }), full);
    if (original.includes("92766917")) {
      assert.equal(Object.keys(await lookup("/repo", original)).length, full.includes("nine two seven six") ? 1 : 0);
      assert.equal(sent.includes("nine two seven six"), full.includes("nine two seven six"));
    }
    for (const label of ["shard 9 of 18", "shard 10 of 18", "17 steps", "18 steps", "07:54:07 to 07:54:17", "3 to 4", "5 or more",
      "404 responses", "429 responses", "7.85 minutes", "4 of 10", "11 of 18 through 12 of 18", "4 to 6 LLM spans", "338 to 345", "993 to 995"]) {
      if (new RegExp("\\b" + label + "\\b").test(full)) assert.ok(sent.includes(label), label + ": " + sent);
    }
  }
});

test("reject damaged addresses, shortened tasks, wrong units and lost numeric revisions", async () => {
  for (const [original, bad] of [
    ["All **1,862 Python tests passed** independently on #835 (`92766917`).", "All 1,862 Python tests passed independently on number 835 (92766917)."],
    ["Opened [apple-utils#835](https://example.org/apple-utils/pull/835) (`telepath-batch-199`, SHA `9276691731`, no-bump).", "Opened apple-utils number 835 (telepath-batch-199, SHA 92766917, no-bump)."],
    ["The primary gateway AP `02:ab:01:2d:2b:ff` regained connectivity. The other AP is `02:aa:cc:22:6a:31`.", "The primary gateway AP 02:ab:01:2 days:2b:ff regained connectivity. The other AP is 02:aa:cc:22:6a:31."],
    ["Keep 0A:2d:3f:15:24:2b intact. Waited 2d for the report.", "Keep 0A:2 days:3f:15:24:2b intact. Waited 2 days for the report."],
    ["3 `queue_full` 429s at `06:48Z` all later returned HTTP 200.", "3 queue full 429 seconds at 06:48 all later returned HTTP 200."],
    ["**`0` note/brief `404`s, `0` Merlin `503`s**. Waited 404s. It took 429s.", "0 note/brief 404 seconds, 0 Merlin 503 responses. Waited 404 seconds. It took 429 seconds."],
    ["`7.85 m` = `37.9%` of window spend! Walked 7.85 m.", "7.85 million = 37.9% of window spend! Walked 7.85 m."],
    ["Evals running the read-only `9/18` guest readout + `10/18` launch, Outbox pending.", "Evals running the read-only September 18 guest readout + shard 10 of 18 launch, Outbox pending."],
    ["**3/4 Chrome (`75%`):** `bb5e4c0d` (`59.7 s`), **`7b6c7e24` (first-ever pass!)**, `35253b65`.", "3 of 4 Chrome (75%): B B five E (59.7 seconds), 7b6c7e24 (first-ever pass!), 35253b65."],
    ["**3/3 LibreOffice Calc (`100%` sweep!):** `357ef137` (**`32.5 s`**, 4 spans), **`42e0a640` (first-ever pass! `64.4 s`, 6 spans)**, `abed40dc` (**`28.9 s`**, 6 spans).", "3 of 3 LibreOffice Calc (100% sweep!): 357ef137 (32.5 seconds, 4 spans), 42e0a640 (first-ever pass! 64.4 seconds, 6 spans), A B E D (28.9 seconds, 6 spans)."],
    ["**LibreOffice Writer:** **`0810415c` (first-ever pass! `27.4 s`, 6 spans)**.", "LibreOffice Writer: zero eight one zero (first-ever pass! 27.4 seconds, 6 spans)."],
    ["Just swept **4 `multi_apps` tasks in a row** (`c867c42d`, `74d5859f`, `b5062e3e` in 17st, `48d05431` in 18st) — **7/8 executable `multi_apps` passed so far** (the only non-pass is upstream `eval_error` `5990457f`).", "Just swept 4 multi apps tasks in a row (C eight six seven, 74d5859f, b5062e3e in 17 steps, 48d05431 in 18 steps) — 7 of 8 executable multi apps passed so far (the only non-pass is upstream eval error 5990457f)."],
    ["All 1,862 tests passed independently on #835 (`92766917`). Run `92766917`.", "All 1,862 tests passed independently on number 835 (92766917). Run 92766917."],
    ["Just swept **4 `multi_apps` tasks in a row** (`c867c42d`, `74d5859f`). Commit `c867c42d`.", "Just swept 4 multi apps tasks in a row (C eight six seven, 74d5859f). Commit C eight six seven."],
  ]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: bad }) });
    assert.equal(await w.rewrite(original, { priority: "p1" }), "fallback " + original);
  }
});

test("label status responses, HealthAdminBench shards, adjustments, run numbers and opaque IDs before editing", async () => {
  for (const [original, full, ...labels] of [
    ["Of 113 errors, 106 were OAuth refresh failures. No 403s or 429s.", "Of 113 errors, 106 were OAuth refresh failures. No 403 responses or 429 responses.", "403 responses or 429 responses"],
    ["Outside the 70 there were 10 Merlin 503s and some 404s, which CSC says are unrelated.", "Outside the 70 there were 10 Merlin 503 responses and some 404 responses, which CSC says are unrelated.", "Merlin 503 responses and some 404 responses"],
    ["Quiet — Services has asked CSC to break down the 404s on visit briefs outside the 70, since they may not be harmless polling.", "Quiet — Services has asked CSC to break down the 404 responses on visit briefs outside the 70, since they may not be harmless polling.", "the 404 responses on"],
    ["**Brief 404s (m2021)**\n- **Source:** all 27 came from the Merlin handler, none from the gateway.", "Brief 404 responses (m2021)\nSource: all 27 came from the Merlin handler, none from the gateway.", "Brief 404 responses"],
    ["`4` interrupted/ungraded, `42` unstarted across `6` remaining 7-task shards `12/18` & `14/18..18/18`).", "4 interrupted/ungraded, 42 unstarted across 6 remaining 7-task shards 12 of 18 and 14 of 18 through 18 of 18).", "12 of 18 and 14 of 18 through 18 of 18"],
    ["HAB Shard `11/18` (`082943z`) finished clean exit `0` (`7/7` graded, `19.0/101.0` = `18.81%`, `2/7` passes; cumulative `93/135` accounted).", "HAB Shard 11 of 18 (08:29:43 UTC) finished clean exit 0 (7 of 7 graded, 19.0 of 101.0 = 18.81%, 2 of 7 passes; cumulative 93 of 135 accounted).", "2 of 7 passes"],
    ["The earlier proposed Chat revision passed 16/16 conversations versus 8/16 on main.", "The earlier proposed Chat revision passed 16 of 16 conversations versus 8 of 16 on main.", "versus 8 of 16 on main"],
    ["Confirmed: both temporary deployments are ready for HAB 12/18. Independent monitoring is already active for this run.", "Confirmed: both temporary deployments are ready for HAB shard 12 of 18. Independent monitoring is already active for this run.", "for HAB shard 12 of 18"],
    ["- **HealthAdminBench 12/18:** it has been running its tasks since 10:09Z.", "HealthAdminBench shard 12 of 18: it has been running its tasks since 10:09.", "HealthAdminBench shard 12 of 18"],
    ["**HealthAdminBench 12/18** finished cleanly: 7 of 7 graded, 19.4% weighted, no full passes. That makes 100 of 135 tasks accounted for. 14/18 starts once Services confirms the teardown.", "HealthAdminBench shard 12 of 18 finished cleanly: 7 of 7 graded, 19.4% weighted, no full passes. That makes 100 of 135 tasks accounted for. shard 14 of 18 starts once Services confirms the teardown.", "shard 12 of 18", "shard 14 of 18 starts once"],
    ["| Shared start | Adjustment | Dates fitting |\n|---|---:|---|\n| 17:30 | Exact | 27 Dec |\n| 17:00 | −30m | 23, 27 Dec |\n| **18:30** | **+60m** | **23, 27, 29 Dec** |", "Shared start, Adjustment, Dates fitting\n\n17:30, Exact, 27 Dec\n17:00, minus 30 minutes, 23, 27 Dec\n18:30, plus 60 minutes, 23, 27, 29 Dec", "| minus 30 minutes |", "| plus 60 minutes |"],
    ["| Duration | Closest shared start to 17:30 | Adjustment |\n|---|---|---:|\n| 15 min | 18:30 | +60m |\n| 45 min | 15:45 | −105m |", "Duration, Closest shared start to 17:30, Adjustment\n\n15 minutes, 18:30, plus 60 minutes\n45 minutes, 15:45, minus 105 minutes", "| plus 60 minutes |", "| minus 105 minutes |"],
    ["`POST /api/submit` with Harry's Corp token (`OID 916f0b32-0191-4d50-8743-32804ea27602`, `roles=null`) returned `HTTP 403`.", "POST /api/submit with Harry's Corp token (OID omitted, roles=null) returned HTTP 403.", "OID omitted"],
    ["The main `synthesis-ci` run for this commit (`5481813`) was still in progress at 10:36Z.", "The main synthesis-ci run 5481813 for this commit was still in progress at 10:36.", "run 5481813 for this commit"],
    ["Main moved to `8cd61097`. This commit (`5481813`) passed.", "Main moved to eight C D six. This commit (five four eight one) passed.", "five four eight one"],
  ]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: full });
    } });
    assert.equal(await w.rewrite(original, { priority: "p1" }), full);
    for (const label of labels) assert.ok(sent.includes(label), label + ": " + sent);
  }
});

test("waits, dates, paths and scores keep their form, and a mislabelled response is rejected", async () => {
  for (const original of [
    "Waited 404s. It took 429s. The 503s delay is expected. Some 503s per loop. In the 404s window.",
    "The review is on 12/18. Keep logs/12/18 and HAB 78/135. HealthAdminBench 12/18 is a date.",
    "Keep `logs/916f0b32-0191-4d50-8743-32804ea27602/out.txt`.",
    "The GPU trained on 890M tokens. Keep `models/890M`.",
    "Revenue rose by 890M last year.",
  ]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: original });
    } });
    await w.rewrite(original, { priority: "p1" });
    assert.ok(sent.includes(original), sent);
  }
  for (const [original, bad] of [
    ["Final renders and the Radeon 890M remain separate requests.", "Final renders and the Radeon 890 million remain separate requests."],
    ["No 890M clearance because Reverb TTS is active on that GPU.", "No 890 million clearance because Reverb TTS is active on that GPU."],
    ["**Brief 404s (m2021)** came from Merlin.", "Brief 404 seconds, m2021, came from Merlin."],
    ["No 403s or 429s.", "No 403 seconds or 429 seconds."],
    ["The main run for this commit (`5481813`) is in progress.", "The main run for this commit, five four eight one, is in progress."],
    ["| Shared start | Adjustment |\n|---|---|\n| 17:00 | −30m |", "Shared start 17:00, adjustment plus 30 minutes."],
  ]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: bad }) });
    assert.equal(await w.rewrite(original, { priority: "p1" }), "fallback " + original);
  }
});

test("task columns, live revisions, service statuses, run pairs and prices survive the edit", async () => {
  const [tasks, live, count, merlin, run, cost] = ["| Chrome task | Long prompt | Short prompt |\n|---|---|---|\n| `bb5e4c0d` | pass, 60 s, 8 steps | pass, 200 s, 22 steps |\n| `7b6c7e24` | pass, 186 s, 22 steps | **fail**, 204 s, 15 steps |\n\nCommit `7b6c7e24` fixed it.","Glass v5 is live in `564585893`. I verified the six changed files.","The fixes are live in `20261222`. The count went live in `564585893` tests? Thread `564585893`.","- **Merlin 503s:** three landed together at 11:16:08Z, with none in the rest of the hour.","The `20261222.3` deploy, `478/5480764`, succeeded at 11:55Z.","Each compaction costs about $1.75 at list: $1 for Opus to write the summary and $0.75 to cache the new context."];
  for (const [original, said, accepted, ...labels] of [
    [tasks, "Chrome task, Long prompt, Short prompt\n\nbb5e4c0d, pass, 60 seconds, 8 steps, pass, 200 seconds, 22 steps\n7b6c7e24, pass, 186 seconds, 22 steps, fail, 204 seconds, 15 steps\n\nCommit seven B six C fixed it.", true],
    [tasks, "Chrome task, Long prompt, Short prompt\n\nB B five E, pass, 60 seconds, 8 steps, pass, 200 seconds, 22 steps\n7b6c7e24, pass, 186 seconds, 22 steps, fail, 204 seconds, 15 steps\n\nCommit seven B six C fixed it.", false],
    [live, "Glass v5 is live in five six four five. I verified the six changed files.", true, "live in `five six four five`"],
    [live, "Glass v5 is live. I verified the six changed files.", false],
    [count, "The fixes are live in 20261222. The count went live in 564585893 tests? Thread 564585893.", true, "`20261222`", "`564585893` tests", "Thread `564585893`"],
    [merlin, "Merlin 503 responses: three landed together at 11:16:08 UTC, with none in the rest of the hour.", true, "Merlin 503 responses"],
    [merlin, "Merlin 503 seconds: three landed together at 11:16:08 UTC, with none in the rest of the hour.", false],
    [run, "The 20261222.3 deploy, 478 slash 5480764, succeeded at 11:55 UTC.", true, "478 slash 5480764"],
    [run, "The 20261222.3 deploy, 478 and 5480764, succeeded at 11:55 UTC.", false],
    [cost, "Each compaction costs about 1 dollar and 75 cents at list: 1 dollar for Opus to write the summary and 75 cents to cache the new context.", true],
    [cost, "Each compaction costs about 1 dollar and 57 cents at list: 1 dollar for Opus to write the summary and 75 cents to cache the new context.", false],
  ]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(original, { priority: "p1" }), accepted ? said : "fallback " + original);
    for (const label of labels) assert.ok(sent.includes(label), label + ": " + sent);
  }
});

test("end-to-end, merged-too revisions and measured gaps survive the edit", async () => {
  for (const [original, said, accepted, label] of [
    ["The PR adds a web E2E job with 9 entries.", "The pull request adds a web end-to-end job with 9 entries.", true],
    ["The PR adds a web E2E job with 9 entries.", "The pull request adds a web end-to-end job.", false],
    ["The A2A docs list 2 agents.", "The agent-to-agent docs list agents.", false],
    ["**#854 has merged too (`33283661`)**, bringing a button.", "Number 854 has merged too, three three two eight, bringing a button.", true, "`three three two eight`"],
    ["**#854 has merged too (`33283661`)**, bringing a button.", "Number 854 has merged too, bringing a button.", false],
    ["- ✅ All 9 tests pass.\n1. ✅ **Lint** passes. The ✅ button works.", "All 9 tests pass. Lint passes. The check mark button works.", true, "- All 9 tests pass.\n1. **Lint** passes. The ✅ button"],
    ["| Host | Free | Live |\n|---|---|---|\n| a | — | ✅ |\n| b | 7 | ❌ |\n| c | – | ✅ 10:11 |", "Host a: no data, yes. Host b: 7, no. Host c: no data, 10:11.", true, "| a | no data | yes |\n| b | 7 | no |\n| c | no data | 10:11 |"],
    ["#855 merged (`20261222`).", "Number 855 merged, two zero two six.", false, "`20261222`"],
    ["£1,575.27 is unclaimed, and the fee is £0.75.", "1,575 pounds and 27 pence is unclaimed, and the fee is 75 pence.", true],
    ["£575.27 is still unclaimed.", "575 pounds and 72 pence is still unclaimed.", false],
    ["£575.27 is still unclaimed.", "575 pounds is still unclaimed.", false],
    ["We merged 12 (`33283661`) rows.", "We merged 12 rows, three three two eight.", false, "`33283661`"],
  ]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(original, { priority: "p1" }), accepted ? said : "fallback " + original);
    if (label) assert.ok(sent.includes(label), label + ": " + sent);
  }
});

test("a named task keeps its ID everywhere, and key symbols reach the editor as words", async () => {
  for (const [original, said, accepted, ...labels] of [
    ["- **`multi_apps/4e9f0faf` and `897e3b53`:** hit a setup error.", "multi_apps/4e9f0faf and 897e3b53: hit a setup error.", true, "`897e3b53`"],
    ["- **`multi_apps/4e9f0faf` and `897e3b53`:** hit a setup error.", "multi_apps/4e9f0faf and eight nine seven E: hit a setup error.", false],
    ["| Task | Steps |\n|---|---|\n| `48d05431` | 18 |\n\n`48d05431` passed.", "Task 48d05431, 18 steps. four eight D zero passed.", false],
    ["Fifteen tasks remain, starting with `eb303e01`.", "Fifteen tasks remain, starting with E B three zero.", false, "`eb303e01`"],
    ["`chrome/eb303e01` passed at commit `eb303e01`.", "chrome/eb303e01 passed at commit E B three zero.", true],
    ["Commit `15c3b339` and `dfac9ee8`. Keep `thunderbird/dfac9ee8`.", "Commit one five C three and D F A C. Keep thunderbird/dfac9ee8.", true],
    ["The F2–G♭3 climb and high G♯ last 46⅔ seconds, ⅔ of it held.", "The F2 to G flat 3 climb and high G sharp last 46 and two thirds seconds, two thirds of it held.", true, "F2–G flat 3 climb and high G sharp last 46 and two thirds seconds, two thirds of it"],
    ["The full `synthesis-ci` run for `94664007` passed.", "The full synthesis-ci run for nine four six six passed.", true, "`nine four six six` passed"],
    ["The run for `20261222` passed.", "The run for two zero two six passed.", false, "`20261222`"],
    ["The `synthesis-ci` run `94664007` passed.", "The synthesis-ci run nine four six six passed.", false, "`94664007`"],
    ["Do you use `cursive | pbcopy`? See how 6/18-tail was settled.", "Do you use cursive pipe pbcopy? See how 6 of 18 tail was settled.", true, "`cursive pipe pbcopy`", "how 6 of 18 tail was"],
    ["| `a` | `b` |\n|---|---|\n| `c` | 2 |", "a, b. c, 2.", true, "| `a` | `b` |"],
    ["**Approve Outbox draft `ob_7zhz38gw` r7 first,** then `ob_e9xa3p3j`.", "Approve Outbox draft seven Z H Z revision 7 first, then draft E nine X A.", true, "Outbox draft seven Z H Z revision 7 first,** then draft E nine X A."],
    ["Send `ob_a47qspkz` tonight.", "Send the draft tonight.", false, "Send draft A four seven Q tonight."],
    ["Call `ob_callback` in `drafts/ob_7zhz38gw.json`.", "Call ob callback in drafts/ob_7zhz38gw.json.", true, "`ob_callback` in `drafts/ob_7zhz38gw.json`"],
    ["The peak falls from 789/344 to 203/137. Up from 12/20 to 15/20. Crop 16/9 to 4/3.", "The peak falls from 789 and 344 to 203 and 137. Up from 12 of 20 to 15 of 20. Crop 16/9 to 4/3.", true, "from 789 and 344 to 203 and 137. Up from 12/20 to 15/20. Crop 16/9 to 4/3."],
    ["Merlin returned three 503s. The A–Z grid.", "Merlin returned three 503 responses. The A to Z grid.", true, "three 503 responses. The A to Z grid"],
    ["Pods are back on `20261222.5`, and the `.8` pod stopped.", "Pods are back on 20261222.5, and the point 8 pod stopped.", true, "and the point 8 pod stopped"],
    ["Harbour `.169` is out.", "Harbour .169 is out.", true, "Harbour `.169` is out."],
    ["No new 404s; the total is 620.", "No new 404 responses; the total is 620.", true, "No new 404 responses"],
    ["The deploy (`478/5503772`) matches.", "The deploy (478 slash 5503772) matches.", true, "deploy (478 slash 5503772) matches"],
    ["A separate 46⅔–53⅓-second window.", "A separate 46 and two thirds to 53 and one third second window.", true, "46 and two thirds to 53 and one third-second window"],
    ["Hold **⌃⌥Space** or Right ⌥, press ⇧Tab, ⌘K or ⌘ + click.", "Hold Control Option Space or Right Option, press Shift Tab, Command K or Command click.", true, "**Control Option Space** or Right Option, press Shift Tab, Command K or Command + click"],
  ]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(original, { priority: "p1" }), accepted ? said : "fallback " + original);
    for (const label of labels) assert.ok(sent.includes(label), label + ": " + sent);
  }
});

test("a timed domain task can lead a list of bare task IDs but not a later commit", async () => {
  for (const [original, full] of [
    ["Just passed `multi_apps/a74b607e` (`87.8 s`, 10 spans), `2b9493d7` (`68.3 s`, 5 spans), `510f64c8` (`52.9 s`, 10 spans), plus `libreoffice_writer/0a0faba3` scored `0.9994`.", "Just passed multi_apps/a74b607e (87.8 seconds, 10 spans), 2b9493d7 (68.3 seconds, 5 spans), 510f64c8 (52.9 seconds, 10 spans), plus libreoffice_writer/0a0faba3 scored 0.9994."],
    ["Just passed `multi_apps/a74b607e` (`87.8 s`, 10 spans), `2b9493d7` (`68.3 s`, 5 spans). Commit `510f64c8`.", "Just passed multi_apps/a74b607e (87.8 seconds, 10 spans), 2b9493d7 (68.3 seconds, 5 spans). Commit five one zero F."],
    ["Just passed `multi_apps/a74b607e` (`87.8 s`, 10 spans), commit `2b9493d7`.", "Just passed multi_apps/a74b607e (87.8 seconds, 10 spans), commit two B nine four."],
    ["Just passed `multi_apps/a74b607e` (`87.8 s`, 10 spans), `2b9493d7` (`68.3 s`, 5 spans). Fixed in `2b9493d7`.", "Just passed multi_apps/a74b607e (87.8 seconds, 10 spans), 2b9493d7 (68.3 seconds, 5 spans). Fixed in two B nine four."],
  ]) {
    for (const said of new Set([full, full.replace("2b9493d7", "two B nine four"), full.replace("510f64c8", "five one zero F")])) {
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: said }) });
      assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? full : "fallback " + original);
    }
  }
});

test("the merge is a commit; an identical run number or task ID is not", async () => {
  const merge = "Devices merged #5303 (`5617757873`, `bd-84821a`, help). Run `5617757873`.";
  const calc = "**2/3 `libreoffice_calc`**: `357ef137` + `abed40dc`. Fixed in `357ef137`.";
  const correct = "Devices merged number 5303 (five six one seven, bead 84821a, help). Run 5617757873.";
  const literal = "2 of 3 libreoffice calc: 357ef137 + abed40dc. Fixed in three five seven E.";
  const lookup = createCommitLookup(async () => [["56177578732b0d67ee82750035045f47dd45ce2f", "56177", "Name room shortcuts"]]);
  assert.deepEqual(await lookup("/repo", merge), { 5617757873: "Name room shortcuts" });
  assert.deepEqual(await lookup("/repo", "PR #5303, run `5617757873`, thread `5617757873`. Sample count `5617757873`."), {});
  for (const [input, expected, wrong] of [
    [merge, correct, correct.replace("five six one seven, ", "")],
    [merge, correct, correct.replace("Run 5617757873", "Run five six one seven")],
    [calc, literal, literal.replace("357ef137", "three five seven E")],
    [calc, literal, literal.replace("three five seven E", "357ef137")],
    ["Alt+↓ reaches the last room.", "Alt plus down arrow reaches the last room.", "Alt reaches the last room."],
    ["A report on `6/18` is due.", "A report on 6/18 is due.", "A report on 6 of 18 is due."],
    ["Keep `14/18..17/19`.", "Keep 14/18..17/19.", "Keep 14 of 18 through 17 of 19."],
  ]) {
    for (const said of [expected, wrong]) {
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: said }) });
      assert.equal(await w.rewrite(input, { priority: "p1" }), said === expected ? expected : "fallback " + input);
    }
  }
});

test("release jobs and queued patches keep numeric commit prefixes in real reports", async () => {
  for (const [input, hash, prefix] of [
    ["Queued `telepath-capabilities`’s **`bd-443869`** (`474915940`, `\"What’ll happen if I click it?\"` / `\"What's it going to do?\"` retain prior button: `1/18 → 18/18` correct, `18 → 0` screenshots, 2.6× faster `1,914 → 742 ms`) for `telepath-batch-143`.", "474915940", "four seven four nine"],
    ["### Merged\n- **[apple-utils#738](https://example.org/pull/738)** (`84531256`, no version bump) auto-merged.", "84531256", "eight four five three"],
    ["Two changes ready for batch 145:\n- **Voice-choice accuracy (`552314734`):** Done. Both commits have been sent to the release owner.", "552314734", "five five two three"],
    ["**`telepath-batch-144`** (`538115605`, job `b122` — 6 consolidated commits: UX `bd-a7feb1`).", "538115605", "five three eight one"],
    ["Paired main move `7922b5b14b` → **`1565170736`** (**PR `#15308`**, `62` files).", "1565170736", "one five six five"],
    ["Main moved to `1565170736` (#15308, not ours).", "1565170736", "one five six five"],
    ["Handled `.pipelines/env-exceptions.json` move at `15651707` (`#15308`). Projections clean on `15651707`: `#13768` (`3b71d4e4`).", "15651707", "one five six five"],
    ["Same `15651707` (`#15308`, `.pipelines/env-exceptions.json` unchanged).", "15651707", "one five six five"],
    ["Independent run on #793 (`15362888`), no warnings.", "15362888", "one five three six"],
    ["Integrated capabilities `bd-91dea9` (`758222926`, live AX geometry).", "758222926", "seven five eight two"],
    ["Only already-conflicting `p70-safe-roll` (`32897440`) added `synthesis/remotepop/main_test.go`.", "32897440", "three two eight nine"],
    ["Held local patch **`03980650`** would have eliminated 73.70 job-min. Held local patch `03980650`.", "03980650", "zero three nine eight"],
    ["Eliminated by held patch `03980650`. Held local patch `03980650`.", "03980650", "zero three nine eight"],
  ]) {
    const full = input.replaceAll(hash, prefix);
    for (const said of [full, full.replace(prefix, "")]) {
      let sent;
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
        sent = JSON.parse(options.body).input;
        return reply({ rewritten_text: said });
      } });
      assert.equal(await w.rewrite(input, { priority: "p2" }), said === full ? full : "fallback " + input);
      assert.ok(sent.includes(prefix) && !sent.includes(hash));
    }
  }
});

test("a pipeline run beside a shard and a dotted control path stay literal", async () => {
  const input = "Standing by for `649/5434624` (`b1`). Keep `plan_chain._rect/controls`, `logs/90m` and `/tmp/PT75M`.";
  const full = "Standing by for 649/5434624 (b1). Keep plan_chain._rect/controls, logs/90m and /tmp/PT75M.";
  for (const said of [full, full.replace("/", " of "), full.replace("plan_chain", "plan chain"), full.replace("90m", "90 minutes"), full.replace("PT75M", "75 minutes")]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), said === full ? full : "fallback " + input);
  }
});

test("a service reference and Writer task ID are not a tally or commit", async () => {
  const input = "CLEAR (`svc-hab-151/152`). 1st Writer pass `0810415c`.";
  const full = "CLEAR (svc-hab-151/152). 1st Writer pass 0810415c.";
  for (const said of [full, full.replace("/", " of "), full.replace("0810415c", "zero eight one zero")]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), said === full ? full : "fallback " + input);
  }
});

test("readiness failures aren't waits; method paths and pipeline lists are literal", async () => {
  const input = "4/8 hosted Web `/_edge/readyz` 401s. Waited 401s. `POST /visits/{visit_id}/brief`. 478/503/533/547/649 runs.";
  const full = "4 of 8 hosted Web /_edge/readyz 401 responses. Waited 401 seconds. POST /visits/{visit_id}/brief. 478/503/533/547/649 runs.";
  for (const said of [full, full.replace("responses", "seconds"), full.replace("visit_id", "visit id"), full.replace("478/503", "478 and 503")]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p2" }), said === full ? full : "fallback " + input);
  }
});

test("brief and chart errors must not turn into extra seconds", async () => {
  for (const label of ["morning brief", "morning brief `VerifyPatient`", "individual section/resource", "individual chart-section", "interactive", "`not_found`"]) {
    const input = label + " `404`s. Waited 404s.";
    const correct = label + " 404 responses. Waited 404 seconds.";
    for (const said of [correct, correct.replace("responses", "seconds")]) {
      const w = createSpeechRewriter({ settings, env, fetchImpl: async () => reply({ rewritten_text: said }) });
      assert.equal(await w.rewrite(input, { priority: "p1" }), said === correct ? correct : "fallback " + input);
    }
  }
});

test("counted status responses retain the route and are not durations", async () => {
  for (const said of ["3 GET /visits 503 seconds.", "3 GET 503 responses.", "3 GET /visits 503 responses."]) {
    const input = "3 GET /visits 503s.";
    const w = createSpeechRewriter({ settings, env, fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), said.includes("/visits 503 responses") ? said : "fallback " + input);
  }
});

test("transient errors and measured intervals cannot swap labels", async () => {
  for (const [input, wrong] of [
    ["All three transient `503`s.", "All three transient 503 seconds."],
    ["Observed 503s per loop.", "Observed 503 responses per loop."],
    ["HAB 5/18-tail is underway.", "HAB May 18 tail is underway."],
  ]) {
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: wrong }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), "fallback " + input);
  }
});

test("a pipeline build stays a single reference", async () => {
  const input = "Scheduled `541/5391109`.";
  for (const pair of ["541/5391109", "541 slash 5391109", "541 of 5391109", "541 and 5391109"]) {
    const said = "Scheduled " + pair + ".";
    const w = createSpeechRewriter({ settings, env, fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), /\/|slash/.test(pair) ? said : "fallback " + input);
  }
});

test("benchmark case scores and deltas keep their denominators", async () => {
  for (const [input, full] of [
    ["`appeals_denials/denial-hard-17` at `11.0/13.0`.", "`appeals_denials/denial-hard-17` at `11.0 of 13.0`."],
    ["Drifted-gaze `\"Explain how it works\"` `1 → 6/6`.", "Drifted-gaze `\"Explain how it works\"` `1 of 6 to 6 of 6`."],
    ["Connector capture: `240 → 300/300` fresh candidates.", "Connector capture: `240 of 300 to 300 of 300` fresh candidates."],
    ["3 → 12/12 correct prior button.", "3 of 12 to 12 of 12 correct prior button."],
    ["3 → 12/12 correct prior acronym.", "3 of 12 to 12 of 12 correct prior acronym."],
    ["Verified on GitHub Pages run `50694550720`; 3 clean.", "Verified on GitHub Pages; 3 clean."],
    ["Readback (job `156447061815`, tag `vharbour-0.12.1154`).", "Readback (tag `vharbour-0.12.1154`)."],
    ["Two seeds 91.695/91.403. On 1/5. 240 → 30/300.", "Two seeds 91.695/91.403. On 1/5. 240 → 30/300."],
  ]) {
    for (const said of [full, full.replace(/\d+(?:\.\d+)*/, "")]) {
      let sent;
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
        sent = JSON.parse(options.body).input;
        return reply({ rewritten_text: said });
      } });
      assert.equal(await w.rewrite(input, { priority: "p1" }), said === full ? full : "fallback " + input);
      assert.ok(sent.endsWith("<original>" + full + "</original>"));
    }
  }
});

test("spoken hardware fractions keep the correct numerator and denominator together", async () => {
  const original = '32×14×20 mm, 1/4" + 3/8" base.';
  const full = "32 by 14 by 20 millimeters, 1 quarter inch plus 3 eighths inch base.";
  for (const said of [full, full.replace("1 quarter", "1 eighth").replace("3 eighths", "3 quarters"), full.replace("14 by ", "")]) {
    const w = createSpeechRewriter({ settings, env, fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? full : "fallback " + original);
  }
});

test("Fn pairs, hardware units and compact QA reports survive the contextual edit", async () => {
  for (const [original, full, broken] of [
    ["Step with `←`/`→`, `Alt+[`/`]`.", "Step with left arrow or right arrow, Alt plus left bracket or Alt plus right bracket.", "Step with left arrow or right arrow, Alt plus left bracket or right bracket."],
    ["Step with ←/→.", "Step with left arrow or right arrow.", "Step with right arrow or left arrow."],
    ["Home/End (`Fn ←`/`→`).", "Home/End (Fn plus left arrow or Fn plus right arrow).", "Home/End (Fn left)."],
    ["Fn ←/→", "Fn plus left arrow or Fn plus right arrow", "Fn plus right arrow or Fn plus left arrow"],
    ["Clamp 32×14×20 mm, 1/4\" + 3/8\" base.", "Clamp 32 by 14 by 20 mm, 1/4 inch + 3/8 inch base.", "Clamp 32 by 14 mm, 1/4 inch + 3/8 inch base."],
    ['Clamp 1/4" + 3/8" (£10.49)', "Clamp 1/4 inch + 3/8 inch (£10.49)", "Clamp 1/4 inch + 3/8 inch"],
    ["MIDI: 3/3/0 stk.", "MIDI: 3 note-on events, 3 note-off events, 0 stuck notes.", "MIDI: 3 note-on events, 3 note-off events."],
    ["full suite passed 6,963/0.", "full suite passed, 6,963 tests run, 0 failures.", "full suite passed, 6,963 tests run."],
    ["Jedi-7B/3B", "Jedi-7B/3B", "Jedi-7B out of 3B"],
  ]) {
    for (const said of [full, broken]) {
      let sent;
      const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
        sent = JSON.parse(options.body).input;
        return reply({ rewritten_text: said });
      } });
      assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? full : "fallback " + original);
      assert.ok(sent.endsWith("<original>" + full + "</original>"));
    }
  }
});

test("a duration inside a marked relative filename isn't a measurement", async () => {
  const input = "48 h rollup: `ci-610/post-15590-48h-rollup.md`.";
  const full = "48 hours rollup: ci-610/post-15590-48h-rollup.md.";
  for (const said of [full, full.replace("-48h-", "-48 hours-")]) {
    const w = createSpeechRewriter({ settings, env, fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), said === full ? full : "fallback " + input);
  }
});

test("a numeric revision must survive all four stages of the batch report", async () => {
  for (const original of [
    "Improved indirect label reading in `266252290`.",
    "The release owner is integrating `266252290` into batch 120 for combined validation.",
    "Pulled **`bd-23f40c`** (`266252290`, 6.4× faster) cleanly into `telepath-batch-120`.",
    "`266252290` passed **426/426 isolated Linux tests**.",
  ]) {
    const full = original.replace("`266252290`", "two six six two").replaceAll("**", "");
    for (const said of [full, full.replace("two six six two", "").trim()]) {
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
        assert.match(JSON.parse(options.body).input, /two six six two/);
        return reply({ rewritten_text: said });
      } });
      assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? full : "fallback " + original);
    }
  }
});

test("preserve glob patterns, recording names and Bazel targets literally", async () => {
  for (const path of ["Sources/**/*.swift", "synthesis/docs/**/*.md", "//envs/tenantpool-k8s:pool_up", "vs_code-0ed39f63.mp4"]) {
    const original = "Check `" + path + "`.";
    const full = "Check " + path + ".";
    for (const said of [full, full.replace(/\*\*|_/, " ")]) {
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async () => reply({ rewritten_text: said }) });
      assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? full : "fallback " + original);
    }
  }
});

test("ratios, UTC and CI annotations are normalized before checking the numbers", async () => {
  for (const [original, full] of [
    ["gear ratio from 96/36 to 96/72.", "gear ratio from 96 over 36 to 96 over 72."],
    ["Retry `214617z`. Keep `264617z` and `run-214617z`.", "Retry 21:46:17 UTC. Keep `264617z` and `run-214617z`."],
    ["Every PR check since `#5233` (`50683220050`, `50683739903`) failed.", "Every PR check since `#5233` failed."],
    ["Tests and lint run `50688876894` job `156411212738`, 7 failures.", "Tests and lint, 7 failures."],
    ["Lint (run `50688876894` / job `156411212738`, 7 failures).", "Lint (7 failures)."],
    ["213 failures (`NullPointerException` starting at run `50683220050`).", "213 failures (`NullPointerException`)."],
    ["Run `50688876894` tests.", "Run `50688876894` tests."],
  ]) {
    for (const said of [full, full.replace(/\d+/, "")]) {
      const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
        assert.ok(JSON.parse(options.body).input.endsWith("<original>" + full + "</original>"));
        return reply({ rewritten_text: said });
      } });
      assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? full : "fallback " + original);
    }
  }
});

test("a numeric subject stays audible in successive release updates", async () => {
  for (const original of [
    "Optimized **“No, the other one”** in `99810207`.",
    "`99810207` passed **412/412 offline Linux tests**.",
    "`99810207` is included in batch 104. Combined release validation is underway.",
  ]) {
    const full = original.replace("`99810207`", "nine nine eight one").replaceAll("**", "");
    for (const said of [full, full.replace("nine nine eight one", "").trim()]) {
      const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
        assert.match(JSON.parse(options.body).input, /nine nine eight one/);
        return reply({ rewritten_text: said });
      } });
      assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? full : "fallback " + original);
    }
  }
});

test("merge reports and revision tables keep each numeric hash, including repeats", async () => {
  const original = "**Merged:** **[repo#676](https://example.org/pull/676)** (`38964363`, no version bump).\n#676 merged as `38964363`.\n| Latest main | #676 · `38964363` |";
  const full = "Merged: repo number 676 (three eight nine six, no version bump). 676 merged as three eight nine six. Latest main: 676, three eight nine six.";
  for (const said of [full, full.replace("three eight nine six", ""), full.replace("676", "")]) {
    let sent;
    const w = createSpeechRewriter({ settings, env, lookup: async () => ({}), fetchImpl: async (_, options) => {
      sent = JSON.parse(options.body).input;
      return reply({ rewritten_text: said });
    } });
    assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? full : "fallback " + original);
    assert.equal(sent.match(/three eight nine six/g)?.length, 3);
  }
});

test("paired readings aren't impossible scores and 3p vendors aren't quantities", async () => {
  const input = "3p vendor. `10/5 → 9/6` on paired 36-icon sample. 8/8 → 6/8 on missing controls.";
  const full = "third-party vendor. `10 and 5 to 9 and 6` on paired 36-icon sample. 8/8 → 6/8 on missing controls.";
  let sent;
  const w = createSpeechRewriter({ settings, env, fetchImpl: async (_, options) => {
    sent = JSON.parse(options.body).input;
    return reply({ rewritten_text: full });
  } });
  assert.equal(await w.rewrite(input, { priority: "p1" }), full);
  assert.ok(sent.endsWith("<original>" + full + "</original>"));
});

test("spaced scope totals preserve all digits and visual target pairs repeat both totals", async () => {
  const original = "Blocks dropped from **`523 → 39 / 6,460`**. Visual targets — `23→32/32` & `31→32/32` exact. Keep 2 → 3 / 4.";
  const full = "Blocks dropped from 523 of 6,460 to 39 of 6,460. Visual targets — 23 of 32 to 32 of 32 and 31 of 32 to 32 of 32 exact. Keep 2 to 3 / 4.";
  for (const said of [full, full.replace("523 of 6,460", "523"), full.replace("31 of 32", "31")]) {
    const w = createSpeechRewriter({ settings, env, fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(original, { priority: "p1" }), said === full ? full : "fallback " + original);
  }
});

test("a short build label next to a commit cannot turn into another commit", async () => {
  const input = "Queued commit `876eca85`. Waiting on `b90` (90 tests).";
  for (const label of ["b90", "commit b90", "commit B nine zero", "90"]) {
    const said = "Queued commit eight seven six E. Waiting on " + label + " (90 tests).";
    const w = createSpeechRewriter({ settings, env, fetchImpl: async () => reply({ rewritten_text: said }) });
    assert.equal(await w.rewrite(input, { priority: "p1" }), label === "b90" ? said : "fallback " + input);
  }
});

test("local history cache is lazy, bounded by cwd and time and requires an unambiguous hash", async t => {
  let calls = 0, now = 1;
  const lookup = createCommitLookup(async () => {
    calls++;
    return [["abcde123", "abcde1", "One"], ["abcde456", "abcde4", "Two"], ["12345678", "12345", "Three"]];
  }, () => now);
  assert.deepEqual(await lookup("/one", "bd-abcde1 and PR #12345"), {});
  assert.equal(calls, 0);
  await Promise.all(["abcde", "abcde1", "abcde4"].map(ref => lookup("/one", ref)));
  assert.equal(calls, 1);
  assert.deepEqual(await lookup("/one", "abcde and abcde1 at 123456"), { abcde1: "One", "123456": "Three" });
  await lookup("/two", "abcde4");
  now += 180_001;
  await lookup("/two", "abcde4");
  assert.equal(calls, 3);
  const cwd = mkdtempSync(join(tmpdir(), "speech-commits-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Add new tab button");
  const ref = git("rev-parse", "--short=8", "HEAD");
  assert.deepEqual(await createCommitLookup()(cwd, `commit ${ref}`), { [ref]: "Add new tab button" });
});

test("P0 can pass an unfinished edit, but not existing local playback; ordinary lines retain order", { timeout: 4000 }, async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers(), edited = Promise.withResolvers(), finish = Promise.withResolvers();
  const heard = [];
  const speech = createAgentSpeechController({ env: speechTestEnv({}), initialConfig: { provider: "azure", backend: "pulse", interrupt: false },
    player: { async play() { if (heard.length === 1) { started.resolve(); await release.promise; } return {}; } },
    rewrite: async text => { if (text === "slow") { edited.resolve(); await finish.promise; } return text; },
    synthesize: async (text, opts) => { assert.equal(opts.rewriteInfo, undefined); heard.push(text); return Buffer.alloc(4); },
  });
  const first = speech.speak("playing");
  await started.promise;
  const slow = speech.speak("slow", { rewriteInfo: { model: true } });
  await edited.promise;
  const next = speech.speak("next", { rewriteInfo: { model: true } });
  const fast = speech.speak("alert", { rewriteInfo: { urgent: true } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(heard, ["playing"]);
  release.resolve();
  await fast;
  assert.deepEqual(heard, ["playing", "alert"]);
  finish.resolve();
  await Promise.all([first, slow, next]);
  assert.deepEqual(heard, ["playing", "alert", "slow", "next"]);
});
