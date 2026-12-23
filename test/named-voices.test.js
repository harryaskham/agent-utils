import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyReadConfigValues, defaultReadConfig } from "../extensions/read-aloud.js";
import { namedVoice } from "../extensions/lib/named-voices.js";
import { applyAgentTtsConfig } from "../extensions/lib/tts-narration.js";
import { speechCredentialStatus, ttsSynthesisOptions } from "../extensions/lib/tts-provider-config.js";
import { synthesizeSpeechDirect } from "../extensions/lib/tts.js";
import { synthesizeOpenAiSpeech } from "../extensions/lib/tts-openai.js";

const LIST = [
  { name: "harper", provider: "azure", voice: "en-US-Harper", model: "MAI-Voice-2.1-Flash", "provider-voice": "en-US-Harper:MAI-Voice-2.1-Flash" },
  { name: "studio", provider: "azure", voice: "en-GB-Emily", lang: "en-GB", pitch: -1, "provider-voice": "en-GB-Emily:MAI-Voice-2.1", style: "narrator", styledegree: 0.92, speed: 1.01, finish: "studio" },
  { name: "reverb", provider: "openai", endpoint: "http://127.0.0.1:1242", model: "reverb", voice: "asmr", "provider-voice": "asmr", speed: 1 },
  { name: "keyed", provider: "openai", endpoint: "http://127.0.0.1:1243", "api-key-env": "OTHER_KEY", voice: "asmr", "provider-voice": "asmr" },
];
const env = { OPENAI_API_KEY: "usual-key", OPENAI_BASE_URL: "http://usual.invalid", OTHER_KEY: "other-key" };
const voices = () => LIST;
const apply = (current, values) => applyReadConfigValues(current, values, env, { voices });
const start = () => ({ ...defaultReadConfig(env), speed: 1.4 });

test("a name holds the provider's own voice, and what is typed beside it wins", () => {
  const harper = apply(start(), { voice: "harper" });
  assert.equal(harper.provider, "azure");
  assert.equal(harper.voice, "en-US-Harper:MAI-Voice-2.1-Flash");
  assert.equal(harper.embedding, null);
  assert.equal(harper.speed, 1.4, "the listener's speed stays");
  const studio = apply(harper, { voice: "studio", speed: "1.2" });
  assert.deepEqual([studio.voice, studio.style, studio.styleDegree, studio.speed], ["en-GB-Emily:MAI-Voice-2.1", "narrator", 0.92, 1.2]);
  assert.equal(apply(studio, { voice: "harper" }).style, null, "no style left behind");
  const spelled = apply(start(), { voice: "studio", style_degree: "1.2", speaker: "mine" });
  assert.deepEqual([spelled.styleDegree, spelled.embedding], [1.2, "mine"], "however it is spelled");
});

test("a voice takes its own speed, language and pitch with it when it goes", () => {
  const delivery = (c) => [c.speed, c.lang, c.pitch, c.style, c.styleDegree];
  const first = { ...start(), lang: "en-US", style: "hopeful", styleDegree: 1.5 };
  const studio = apply(first, { voice: "studio" });
  assert.deepEqual(delivery(studio), [1.01, "en-GB", -1, "narrator", 0.92]);
  assert.deepEqual(delivery(apply(studio, { voice: "harper" })), [1.4, "en-US", undefined, null, null]);
  assert.deepEqual(delivery(apply(studio, { voice: "en-US-Iris:MAI-Voice-2" })), delivery(first), "a voice not listed");
  const keyed = apply(studio, { voice: "keyed" });
  assert.deepEqual([keyed.speed, keyed.lang, keyed.pitch], [1.4, undefined, undefined], "on a second service");
  assert.deepEqual(delivery(apply(keyed, { voice: "harper" })).slice(0, 3), [1.4, "en-US", undefined], "and back");
  const faster = apply(studio, { speed: "2" });
  assert.equal(faster.speed, 2);
  assert.equal(apply(faster, { voice: "harper" }).speed, 2, "a speed typed meanwhile is the listener's");
});

test("a private server is never sent the usual key, and nothing of it stays behind", async () => {
  const reverb = apply(start(), { voice: "reverb" });
  assert.deepEqual([reverb.provider, reverb.model, reverb.voice, reverb.endpoint], ["openai", "reverb", "asmr", "http://127.0.0.1:1242"]);
  assert.equal(speechCredentialStatus(reverb, env), "api-key:not-sent");
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url: String(url), ...init }); return new Response(new Uint8Array([1, 0])); };
  const speak = (config) => synthesizeOpenAiSpeech("Hello.", { ...ttsSynthesisOptions(config), speakerProfileId: undefined, env, fetchImpl });
  await speak(reverb);
  await speak(apply(reverb, { voice: "keyed" }));
  await speak(apply(apply(reverb, { voice: "harper" }), { provider: "openai", voice: "alloy" }));
  assert.deepEqual(sent.map((s) => s.headers.Authorization), [undefined, "Bearer other-key", "Bearer usual-key"]);
  assert.ok(sent[0].url.startsWith("http://127.0.0.1:1242/"));
  assert.ok(sent[2].url.startsWith("http://usual.invalid/"));
  assert.equal("speed" in JSON.parse(sent[0].body), false, "Pocket refuses the field");
  assert.throws(() => applyReadConfigValues(start(), { voice: "keyed" }, {}, { voices }), /OTHER_KEY/);
});

test("in any order, a private server gets the line, its voice and the speed, and nothing of another voice", async () => {
  const session = { ...start(), lang: "en-US", pitch: 5, volume: 80, style: "hopeful", styleDegree: 1.5, role: "Girl", embedding: "session-embedding" };
  const names = LIST.map((voice) => voice.name);
  for (const first of names) for (const second of names) for (const third of ["reverb", "keyed"]) {
    const config = [first, second, third].reduce((c, voice) => apply(c, { voice }), session);
    let body;
    const fetchImpl = async (_, init) => { body = JSON.parse(init.body); return new Response(new Uint8Array([1, 0])); };
    await synthesizeSpeechDirect("Hello.", { ...ttsSynthesisOptions(config), env, fetchImpl });
    const { model, ...rest } = body, speed = third === "reverb" ? {} : { speed: 1.4 };
    assert.deepEqual(rest, { input: "Hello.", voice: "asmr", response_format: "pcm", ...speed }, `${first}, ${second}, ${third}`);
    const { beforeVoice, ...left } = apply(config, { voice: "en-US-Iris" });
    assert.deepEqual([beforeVoice, left.speed, left.style, left.embedding], [undefined, 1.4, "hopeful", "session-embedding"]);
  }
});

test("any other word goes to the provider as before, without asking tts", () => {
  let asked = 0;
  const list = () => { asked++; return LIST; };
  assert.equal(applyReadConfigValues(start(), { voice: "en-US-Iris:MAI-Voice-2" }, env, { voices: list }).voice, "en-US-Iris:MAI-Voice-2");
  assert.equal(applyReadConfigValues(start(), { speed: "2" }, env, { voices: list }).speed, 2);
  assert.equal(asked, 0);
  assert.equal(apply(start(), { provider: "openai", voice: "alloy" }).voice, "alloy");
  assert.equal(namedVoice("reverb", { env: { PATH: "/nonexistent" } }), undefined, "no tts, no names");
});

test("/tts asks the tts command", () => {
  const bin = mkdtempSync(join(tmpdir(), "named-voices-"));
  writeFileSync(join(bin, "tts"), `#!/bin/sh\n[ "$*" = "voices --json" ] && echo '${JSON.stringify({ voices: LIST })}'\n`);
  chmodSync(join(bin, "tts"), 0o755);
  const config = applyAgentTtsConfig(defaultReadConfig(env), { voice: "reverb" }, { ...env, PATH: `${bin}:${process.env.PATH}` });
  assert.deepEqual([config.provider, config.voice, config.streamName], ["openai", "asmr", "/tts"]);
});
