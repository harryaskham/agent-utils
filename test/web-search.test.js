import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseFallbackModels,
  modelCandidates,
  isModelUnavailableError,
} from "../extensions/web-search-models.js";
import { copilotApiBaseFor, resolveWebSearchAuth, resolveWebSearchAuthConfig } from "../extensions/web-search-auth.js";
import webSearchExtension from "../extensions/web-search.js";
import {
  combineTimeoutSignal,
  resolveRequestTimeoutMs,
  DEFAULT_REQUEST_TIMEOUT_MS,
} from "../extensions/web-search-http.js";

const DEFAULT_FALLBACKS = ["gpt-5.3-codex", "gpt-5.5", "gpt-5.4"];

const AUTH_ENV = [
  "WEB_SEARCH_COPILOT_API_BASE",
  "WEB_SEARCH_COPILOT_TOKEN_FILE",
  "WEB_SEARCH_COPILOT_AUTH_JSON",
  "WEB_SEARCH_COPILOT_AUTH_JSON_KEY",
  "WEB_SEARCH_LITELLM_BASE_URL",
  "WEB_SEARCH_LITELLM_API_KEY",
  "WEB_SEARCH_MODEL",
  "WEB_SEARCH_FALLBACK_MODELS",
  "LITELLM_BASE_URL",
  "LITELLM_PROXY_URL",
  "LITELLM_MASTER_KEY",
];

/** Run `body` with only `env` of the web search variables set, and a directory for its files. */
async function withAuthEnv(env, body) {
  const saved = Object.fromEntries(AUTH_ENV.map((name) => [name, process.env[name]]));
  const dir = await mkdtemp(join(tmpdir(), "web-search-"));
  try {
    for (const name of AUTH_ENV) delete process.env[name];
    Object.assign(process.env, typeof env === "function" ? env(dir) : env);
    return await body(dir);
  } finally {
    for (const name of AUTH_ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test("a Copilot bearer goes to the API of its own login: the token's proxy-ep, else the enterprise domain", () => {
  // github.com logins: the token names its proxy, whose API is its sibling.
  assert.equal(copilotApiBaseFor("tid=1;exp=2;proxy-ep=proxy.business.githubcopilot.com;sku=x"), "https://api.business.githubcopilot.com");
  assert.equal(copilotApiBaseFor("proxy-ep=proxy.individual.githubcopilot.com", "microsoft.ghe.com"), "https://api.individual.githubcopilot.com");
  // A GitHub Enterprise Cloud login with data residency: no proxy-ep, a stamp of its own.
  assert.equal(copilotApiBaseFor("tid=1;exp=2;sku=copilot_enterprise_seat_quota;st=prod-cus-01", "microsoft.ghe.com"), "https://copilot-api.microsoft.ghe.com");
  assert.equal(copilotApiBaseFor("tid=1", "https://Microsoft.ghe.com/"), "https://copilot-api.microsoft.ghe.com");
  // Nothing said: the default base stays.
  assert.equal(copilotApiBaseFor("tid=1;exp=2"), undefined);
  assert.equal(copilotApiBaseFor("tid=1;exp=2", ""), undefined);
  assert.equal(copilotApiBaseFor("tid=1;exp=2", "github.com"), undefined);
  assert.equal(copilotApiBaseFor(undefined, undefined), undefined);
  // A proxy-ep that is no host name is not made into a URL.
  assert.equal(copilotApiBaseFor("proxy-ep=evil.example/path?x"), undefined);
});

test("direct mode resolves the API with the bearer: auth.json's enterprise login, an explicit base, a token file", async () => {
  const login = { access: "tid=1;exp=2;st=prod-cus-01", refresh: "ghu_x", enterpriseUrl: "microsoft.ghe.com" };
  await withAuthEnv(
    (dir) => ({ WEB_SEARCH_COPILOT_AUTH_JSON: join(dir, "auth.json") }),
    async (dir) => {
      await writeFile(join(dir, "auth.json"), JSON.stringify({ "github-copilot": login }));
      assert.deepEqual(await resolveWebSearchAuth(resolveWebSearchAuthConfig(process.env)), { token: login.access, apiBase: "https://copilot-api.microsoft.ghe.com" });

      // A github.com login without a proxy-ep keeps the default.
      await writeFile(join(dir, "auth.json"), JSON.stringify({ "github-copilot": { access: "tid=1;exp=2" } }));
      assert.deepEqual(await resolveWebSearchAuth(resolveWebSearchAuthConfig(process.env)), { token: "tid=1;exp=2", apiBase: "https://api.githubcopilot.com/v1" });

      // An explicit base is used as given.
      await writeFile(join(dir, "auth.json"), JSON.stringify({ "github-copilot": login }));
      process.env.WEB_SEARCH_COPILOT_API_BASE = "https://example.test/v1/";
      assert.deepEqual(await resolveWebSearchAuth(resolveWebSearchAuthConfig(process.env)), { token: login.access, apiBase: "https://example.test/v1" });
      delete process.env.WEB_SEARCH_COPILOT_API_BASE;

      // An explicit token file is another login: auth.json's enterprise domain is not its.
      await writeFile(join(dir, "token"), "tid=9;exp=2\n");
      process.env.WEB_SEARCH_COPILOT_TOKEN_FILE = join(dir, "token");
      assert.deepEqual(await resolveWebSearchAuth(resolveWebSearchAuthConfig(process.env)), { token: "tid=9;exp=2", apiBase: "https://api.githubcopilot.com/v1" });
      await writeFile(join(dir, "token"), "tid=9;proxy-ep=proxy.enterprise.githubcopilot.com\n");
      assert.equal((await resolveWebSearchAuth(resolveWebSearchAuthConfig(process.env))).apiBase, "https://api.enterprise.githubcopilot.com");
    },
  );
});

test("the proxy's key and base are used as they are", async () => {
  await withAuthEnv({ LITELLM_BASE_URL: "http://helsinki:4002", LITELLM_MASTER_KEY: "proxy-secret" }, async () => {
    assert.deepEqual(await resolveWebSearchAuth(resolveWebSearchAuthConfig(process.env)), { token: "proxy-secret", apiBase: "http://helsinki:4002/v1" });
  });
});

test("search_web posts an enterprise login's bearer to that enterprise's Copilot API", async () => {
  const login = { access: "tid=1;exp=2;st=prod-cus-01", enterpriseUrl: "microsoft.ghe.com" };
  let tool;
  webSearchExtension({ registerTool: (registered) => (tool = registered) });
  assert.equal(tool.name, "search_web");
  const realFetch = globalThis.fetch;
  const requests = [];
  try {
    await withAuthEnv(
      (dir) => ({ WEB_SEARCH_COPILOT_AUTH_JSON: join(dir, "auth.json") }),
      async (dir) => {
        await writeFile(join(dir, "auth.json"), JSON.stringify({ "github-copilot": login }));
        globalThis.fetch = async (url, init) => {
          requests.push({ url: String(url), authorization: init.headers.Authorization, body: JSON.parse(init.body) });
          // What api.githubcopilot.com says of such a bearer.
          if (!String(url).startsWith("https://copilot-api.microsoft.ghe.com/")) {
            return new Response('IDE authentication failed: bad request: IDE token is malformed: bad request: invalid token: unknown stamp "prod-cus-01"', { status: 400 });
          }
          return Response.json({
            id: "resp_1",
            status: "completed",
            model: "gpt-5.3-codex",
            output: [
              { type: "web_search_call" },
              { type: "message", content: [{ type: "output_text", text: "An answer.", annotations: [{ type: "url_citation", url: "https://example.com/a" }] }] },
            ],
          });
        };
        const result = await tool.execute("call-1", { query: "what is new" }, undefined);
        assert.equal(result.content[0].text, "An answer.\n\nSources:\n- https://example.com/a");
        assert.equal(result.details.authMode, "copilot");
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://copilot-api.microsoft.ghe.com/responses");
  assert.equal(requests[0].authorization, `Bearer ${login.access}`);
  assert.deepEqual(requests[0].body.tools, [{ type: "web_search", search_context_size: "high" }]);
});

test("web search prefers an authenticated managed LiteLLM proxy unless direct API is explicit", () => {
  const names = ["WEB_SEARCH_COPILOT_API_BASE", "WEB_SEARCH_LITELLM_BASE_URL", "WEB_SEARCH_LITELLM_API_KEY", "LITELLM_BASE_URL", "LITELLM_PROXY_URL", "LITELLM_MASTER_KEY"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.LITELLM_BASE_URL = "http://helsinki:4002";
    process.env.LITELLM_MASTER_KEY = "proxy-secret";
    const proxy = resolveWebSearchAuthConfig(process.env);
    assert.equal(proxy.authMode, "litellm");
    assert.equal(proxy.apiBase, "http://helsinki:4002/v1");
    assert.equal(proxy.proxyKey, "proxy-secret");

    process.env.WEB_SEARCH_COPILOT_API_BASE = "https://api.githubcopilot.com/v1";
    const direct = resolveWebSearchAuthConfig(process.env);
    assert.equal(direct.authMode, "copilot");
    assert.equal(direct.apiBase, "https://api.githubcopilot.com/v1");
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test("parseFallbackModels falls back to defaults for empty/blank input", () => {
  assert.deepEqual(parseFallbackModels(undefined), DEFAULT_FALLBACKS);
  assert.deepEqual(parseFallbackModels(""), DEFAULT_FALLBACKS);
  assert.deepEqual(parseFallbackModels("   "), DEFAULT_FALLBACKS);
  assert.deepEqual(parseFallbackModels(",, ,"), DEFAULT_FALLBACKS);
});

test("parseFallbackModels parses and trims a comma-separated override", () => {
  assert.deepEqual(parseFallbackModels("a, b ,c"), ["a", "b", "c"]);
  assert.deepEqual(parseFallbackModels("only-one"), ["only-one"]);
});

test("modelCandidates puts the requested/default model first, then fallbacks, deduped", () => {
  const config = { model: "gpt-5.3-codex", fallbackModels: ["gpt-5.5", "gpt-5.4"] };
  // No explicit request: default first.
  assert.deepEqual(modelCandidates(config), ["gpt-5.3-codex", "gpt-5.5", "gpt-5.4"]);
  // Explicit request goes first.
  assert.deepEqual(modelCandidates(config, "gpt-5.4"), ["gpt-5.4", "gpt-5.3-codex", "gpt-5.5"]);
  // Duplicate request (already in fallbacks) is not repeated.
  assert.deepEqual(modelCandidates(config, "gpt-5.5"), ["gpt-5.5", "gpt-5.3-codex", "gpt-5.4"]);
});

test("modelCandidates ignores blank/whitespace entries", () => {
  const config = { model: "  ", fallbackModels: ["", "  ", "gpt-5.5"] };
  assert.deepEqual(modelCandidates(config, "gpt-5.3-codex"), ["gpt-5.3-codex", "gpt-5.5"]);
});

test("isModelUnavailableError matches only model-availability 400s", () => {
  // Real Copilot error shapes that should trigger a model fallback.
  assert.equal(
    isModelUnavailableError(400, 'The requested model is not available for integrator "vscode-chat".'),
    true,
  );
  assert.equal(isModelUnavailableError(400, '{"error":{"code":"model_not_supported"}}'), true);
  assert.equal(isModelUnavailableError(400, '{"error":{"code":"unsupported_api_for_model"}}'), true);
  assert.equal(isModelUnavailableError(400, "model gpt-4.1 is not supported via Responses API."), true);

  // Non-model 400s and non-400s should NOT trigger a fallback.
  assert.equal(isModelUnavailableError(400, "invalid input: query too long"), false);
  assert.equal(isModelUnavailableError(401, "unauthorized"), false);
  assert.equal(isModelUnavailableError(429, "rate limited"), false);
  assert.equal(isModelUnavailableError(500, "internal error"), false);
});

test("resolveRequestTimeoutMs parses positive ints and falls back otherwise (bd-6cf0d6)", () => {
  assert.equal(resolveRequestTimeoutMs("5000"), 5000);
  assert.equal(resolveRequestTimeoutMs(undefined), DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(resolveRequestTimeoutMs(""), DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(resolveRequestTimeoutMs("0"), DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(resolveRequestTimeoutMs("-3"), DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(resolveRequestTimeoutMs("abc"), DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(resolveRequestTimeoutMs("nope", 42), 42);
});

test("combineTimeoutSignal: the timeout aborts the fetch signal and flags isTimeout (bd-6cf0d6)", () => {
  let fire = null;
  const setTimer = (fn) => { fire = fn; return 7; };
  let cleared = null;
  const clearTimer = (h) => { cleared = h; };
  const t = combineTimeoutSignal(null, 1000, { setTimer, clearTimer });
  assert.equal(t.signal.aborted, false);
  assert.equal(t.isTimeout(), false);
  fire(); // simulate the timeout firing
  assert.equal(t.signal.aborted, true, "timeout aborts the fetch signal");
  assert.equal(t.isTimeout(), true, "isTimeout discriminates a timeout from a cancel");
  t.cleanup();
  assert.equal(cleared, 7, "cleanup clears the timer");
});

test("combineTimeoutSignal: an incoming cancel forwards but is NOT flagged as a timeout (bd-6cf0d6)", () => {
  const incoming = new AbortController();
  const t = combineTimeoutSignal(incoming.signal, 1000, { setTimer: () => 1, clearTimer: () => {} });
  assert.equal(t.signal.aborted, false);
  incoming.abort();
  assert.equal(t.signal.aborted, true, "incoming cancel forwards to the fetch signal");
  assert.equal(t.isTimeout(), false, "a user cancel is not a timeout");
});

test("combineTimeoutSignal: an already-aborted incoming signal aborts immediately (bd-6cf0d6)", () => {
  const incoming = new AbortController();
  incoming.abort();
  const t = combineTimeoutSignal(incoming.signal, 1000, { setTimer: () => 1, clearTimer: () => {} });
  assert.equal(t.signal.aborted, true);
  assert.equal(t.isTimeout(), false);
});

test("combineTimeoutSignal: no timer is scheduled when the timeout is non-positive (bd-6cf0d6)", () => {
  let scheduled = 0;
  const t = combineTimeoutSignal(null, 0, { setTimer: () => { scheduled++; return 1; }, clearTimer: () => {} });
  assert.equal(scheduled, 0, "no timer for a 0/disabled timeout");
  assert.equal(t.signal.aborted, false);
  t.cleanup();
});
