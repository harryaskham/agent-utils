// Raw-audio voice input (bd-6d0132): insert=auto|audio|transcription|both on daemon (/call, /stt, /ptt)
// and local (/stt, /ptt in pi-client and standalone TUI Pi), audio encoding (ffmpeg Ogg/Opus with WAV
// fallback), audio-capable model detection (gpt-6.3-astra default), display-only transcript notices,
// and standalone TUI Pi before_provider_request rewriting.
import test from "node:test";
import { ASTRA_AUDIO_LIMITS, AudioRecovery } from "../extensions/lib/audio-budget.js";
import { installAudioRead } from "../extensions/lib/audio-file.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_VOICE_AUDIO_MODELS,
  LocalVoiceAudioStore,
  audioModelsFromSettings,
  buildVoiceTurnContent,
  daemonAttachmentText,
  downsamplePcm16,
  encodeVoiceAudio,
  formatTranscriptNotice,
  localAudioMarkerText,
  modelSupportsAudioInput,
  parseLocalAudioMarker,
  resolveVoiceInsertMode,
  rewriteLocalTuiAudioPayload,
} from "../extensions/lib/voice-audio-input.js";
import {
  isVoiceInsertModeValue,
  normalizeVoiceInsert,
  voiceInsertFromSettings,
  voiceTranscriptNoticeFromSettings,
} from "../extensions/lib/voice-settings.js";
import { planLocalVoice, splitLocalVoiceValues } from "../extensions/lib/local-voice.js";
import { LocalVadController } from "../extensions/lib/realtime-local-vad.js";
import {
  VOICE_DOC,
  createVoiceCommands,
  createVoiceTask,
  voiceSettings,
} from "../extensions/lib/durable-voice.js";
import realtimeExtension, { __setLocalVadHooksForTest } from "../extensions/realtime-agent.js";

const clone = (value) => JSON.parse(JSON.stringify(value ?? null));

function pcmTone(ms, amplitude = 12_000, sampleRate = 24_000) {
  const frames = Math.round((ms / 1000) * sampleRate);
  const buf = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude), i * 2);
  }
  return buf;
}

function pcmSilence(ms, sampleRate = 24_000) {
  return Buffer.alloc(Math.round((ms / 1000) * sampleRate) * 2);
}

function fakeCapture() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = (sig) => { proc.killed = sig || true; };
  proc.feed = (buf) => { proc.stdout.emit("data", buf); };
  return proc;
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("timed out waiting for condition");
}

function fakeDurableSession(sessionId, initialModel) {
  const docs = new Map();
  const tasks = [];
  const watchers = new Set();
  const submitted = [];
  let model = initialModel;
  let next = 0;
  const tx = {
    async doc(token) {
      if (!docs.has(token.definition.kind)) docs.set(token.definition.kind, token.definition.initial());
      return docs.get(token.definition.kind);
    },
    async createTask(task, input, options) {
      const id = `${sessionId}-t${++next}`;
      tasks.push({ record: { id, kind: task.definition.name, conversationId: options.conversationId, input, background: options.background, state: { status: "running", checkpoint: task.definition.initial(input) } } });
      return id;
    },
  };
  const doc = () => clone(docs.get(VOICE_DOC.definition.kind));
  const notify = () => { const v = doc(); for (const w of [...watchers]) w(v); };
  const commit = async (change) => { const r = await change(tx); notify(); return r; };
  const runtime = (record) => ({
    taskId: record.id,
    conversationId: record.conversationId,
    signal: new AbortController().signal,
    async commit(change) { const st = await change(tx, record); if (st) record.state = clone(st); notify(); },
    async watchDoc() {
      let fn;
      const entry = (v) => fn?.(v);
      return { value: doc(), start(cb) { fn = cb; watchers.add(entry); }, async stop() { watchers.delete(entry); } };
    },
    async snapshot(token) {
      if (token?.definition?.kind === "pi.agent") return model ? { model } : {};
      return clone(docs.get(token.definition.kind));
    },
    async conversation() {
      return {
        async submit(input) { submitted.push(input); },
        async abort() {},
      };
    },
  });
  return {
    tasks, commit, doc, runtime, submitted,
    setModel(m) { model = m; },
  };
}

function cmdCtx(store, sessionId) {
  const notices = [];
  return {
    notices,
    sessionId,
    conversationId: `${sessionId}-conv`,
    harness: { commit: store.commit, inspect: async () => ({ tasks: store.tasks }) },
    notify(text) { notices.push(text); },
  };
}

test("voice insert setting parsing disambiguates mode words from numeric VAD insert_silence_ms", () => {
  assert.equal(isVoiceInsertModeValue("audio"), true);
  assert.equal(isVoiceInsertModeValue("transcription"), true);
  assert.equal(isVoiceInsertModeValue("both"), true);
  assert.equal(isVoiceInsertModeValue("auto"), true);
  assert.equal(isVoiceInsertModeValue("250"), false);
  assert.equal(isVoiceInsertModeValue("300ms"), false);

  assert.equal(normalizeVoiceInsert("audio"), "audio");
  assert.equal(normalizeVoiceInsert("raw"), "audio");
  assert.equal(normalizeVoiceInsert("transcript"), "transcription");
  assert.equal(normalizeVoiceInsert("text"), "transcription");
  assert.equal(normalizeVoiceInsert("both"), "both");
  assert.equal(normalizeVoiceInsert("auto"), "auto");
  assert.throws(() => normalizeVoiceInsert("bogus"), /insert must be auto, audio, transcription, both/);

  assert.equal(voiceInsertFromSettings({}, {}), "auto");
  assert.equal(voiceInsertFromSettings({ voice: { insert: "both" } }, {}), "both");
  assert.equal(voiceInsertFromSettings({ voice: { insert: "both" } }, { PI_VOICE_INSERT: "audio" }), "audio");
  assert.equal(voiceTranscriptNoticeFromSettings({}, {}), true);
  assert.equal(voiceTranscriptNoticeFromSettings({ voice: { transcriptNotice: false } }, {}), false);
  assert.equal(voiceTranscriptNoticeFromSettings({ voice: { transcriptNotice: true } }, { PI_VOICE_TRANSCRIPT_NOTICE: "0" }), false);

  // Local voice split: word `insert=audio` becomes insert mode; numeric `insert=350` stays VAD stt setting.
  const wordSplit = splitLocalVoiceValues({ insert: "audio", energy: "0.02" });
  assert.equal(wordSplit.insert, "audio");
  assert.equal(wordSplit.stt.insert, undefined);
  assert.equal(wordSplit.stt.energy, "0.02");

  const numSplit = splitLocalVoiceValues({ insert: "350", voice_insert: "both", transcript_notice: "off" });
  assert.equal(numSplit.insert, "both");
  assert.equal(numSplit.transcriptNotice, false);
  assert.equal(numSplit.stt.insert, "350");

  // Plan with alias keeps insert= inside overlay, not session kept settings.
  const planned = planLocalVoice({ insert: "audio" }, { alias: "bt", aliasValues: { source: "mic.bt", insert: "both" } });
  assert.deepEqual(planned.kept, {});
  assert.equal(planned.overlay.insert, "audio");
  assert.equal(planned.overlay.mic.source, "mic.bt");

  // Daemon voiceSettings also disambiguates insert=word vs insert=ms.
  const wordDaemon = voiceSettings({ insert: "audio", commit: "400" });
  assert.equal(wordDaemon.insert, "audio");
  assert.equal(wordDaemon.vad.commitSilenceMs, 400);
  const numDaemon = voiceSettings({ insert: "320" });
  assert.equal(numDaemon.insert, "auto");
  assert.equal(numDaemon.vad.insertSilenceMs, 320);
});

test("modelSupportsAudioInput and resolveVoiceInsertMode detect gpt-6.3-astra and overrides", () => {
  assert.deepEqual(DEFAULT_VOICE_AUDIO_MODELS, ["gpt-6.3-astra"]);
  assert.equal(modelSupportsAudioInput({ provider: "github-copilot", id: "gpt-6.3-astra", api: "openai-responses" }), true);
  assert.equal(modelSupportsAudioInput({ provider: "github-copilot", modelId: "gpt-6.3-astra" }), true);
  assert.equal(modelSupportsAudioInput({ provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" }), false);
  assert.equal(modelSupportsAudioInput({ provider: "openai", id: "gpt-6.3-astra", api: "openai-completions" }), false);
  assert.equal(modelSupportsAudioInput({ provider: "custom", id: "voice-x", api: "openai-responses", input: ["text", "audio"] }, []), true);
  assert.equal(modelSupportsAudioInput({ provider: "github-copilot", id: "gpt-6.3-astra", api: "openai-responses" }, []), false);
  assert.equal(modelSupportsAudioInput({ provider: "openai", id: "gpt-7-voice", api: "openai-responses" }, ["openai/gpt-7-*"]), true);

  assert.deepEqual(audioModelsFromSettings({}, { PI_VOICE_AUDIO_MODELS: "none" }), []);
  assert.deepEqual(audioModelsFromSettings({ voice: { audioModels: ["gpt-6.3-*"] } }, {}), ["gpt-6.3-*"]);
  assert.equal(audioModelsFromSettings({}, {}), undefined);

  const astra = { provider: "github-copilot", modelId: "gpt-6.3-astra" };
  const claude = { provider: "anthropic", modelId: "claude-opus-4-6" };
  assert.equal(resolveVoiceInsertMode("auto", astra), "audio");
  assert.equal(resolveVoiceInsertMode("auto", claude), "transcription");
  assert.equal(resolveVoiceInsertMode("transcription", astra), "transcription");
  assert.equal(resolveVoiceInsertMode("audio", claude), "audio");
  assert.equal(resolveVoiceInsertMode("both", claude), "both");
});

test("encodeVoiceAudio encodes Ogg/Opus via ffmpeg when available and falls back to bounded WAV", async () => {
  const sample = pcmTone(250);
  // Real ffmpeg if installed, or WAV fallback if missing — either way valid & compact.
  const autoEncoded = await encodeVoiceAudio(sample);
  assert.ok(autoEncoded.mimeType === "audio/ogg" || autoEncoded.mimeType === "audio/wav");
  assert.ok(autoEncoded.bytes.length > 0);
  if (autoEncoded.mimeType === "audio/ogg") {
    assert.equal(autoEncoded.bytes.subarray(0, 4).toString("ascii"), "OggS");
    assert.ok(autoEncoded.bytes.length < sample.length);
  }

  // Forced WAV fallback (missing binary) produces a valid RIFF WAVE header.
  const wavOnly = await encodeVoiceAudio(sample, { ffmpeg: "/nonexistent/ffmpeg-missing" });
  assert.equal(wavOnly.mimeType, "audio/wav");
  assert.equal(wavOnly.extension, "wav");
  assert.equal(wavOnly.bytes.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wavOnly.bytes.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wavOnly.bytes.length, sample.length + 44);

  // Oversized PCM (> 2 MiB) downsamples cleanly in WAV fallback so it fits MAX_VOICE_AUDIO_BYTES.
  const big = Buffer.alloc(3 * 1024 * 1024);
  const down = downsamplePcm16(big, { sampleRate: 24_000, channels: 1, maxBytes: 1024 * 1024 });
  assert.ok(down.pcm.length <= 1024 * 1024);
  assert.equal(down.sampleRate, 8000);
  const fitted = await encodeVoiceAudio(big, { preferOpus: false });
  assert.equal(fitted.mimeType, "audio/wav");
  assert.ok(fitted.bytes.length <= 2 * 1024 * 1024);
});

test("LocalVadController with skipTranscribe skips STT and passes raw PCM audio on both VAD commit and PTT commitHeld", async () => {
  let sttCalls = 0;
  const turns = [];
  const vad = new LocalVadController({
    config: { energyThreshold: 0.01, insertSilenceMs: 100, commitSilenceMs: 200, minSpeechMs: 100 },
    skipTranscribe: () => true,
    transcribe: async () => { sttCalls += 1; return "should not run"; },
    sendTurn: (text, event) => turns.push({ text, bytes: event?.audio?.length ?? 0 }),
  });
  await vad.pushFrame(pcmTone(200));
  await vad.pushFrame(pcmSilence(300));
  await vad.flush();
  assert.equal(sttCalls, 0);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, "");
  assert.ok(turns[0].bytes > 0);
  vad.dispose();

  // PTT hold mode with skipTranscribe: never calls STT, delivers whole raw PCM hold on commitHeld.
  const pttTurns = [];
  const ptt = new LocalVadController({
    config: { energyThreshold: 0.01, insertSilenceMs: 100, commitSilenceMs: 200, minSpeechMs: 100 },
    holdCommits: true,
    skipTranscribe: () => true,
    transcribe: async () => { sttCalls += 1; return "nope"; },
    sendTurn: (text, event) => pttTurns.push({ text, bytes: event?.audio?.length ?? 0 }),
  });
  await ptt.pushFrame(pcmTone(300));
  await ptt.commitHeld();
  assert.equal(sttCalls, 0);
  assert.equal(pttTurns.length, 1);
  assert.equal(pttTurns[0].bytes, pcmTone(300).length);
  ptt.dispose();
});

test("daemon /call on gpt-6.3-astra defaults insert=auto to raw audio, skips blocking STT, and emits display-only transcript notice", async () => {
  const store = fakeDurableSession("s-astra", { provider: "github-copilot", modelId: "gpt-6.3-astra" });
  const storedClips = [];
  const emittedNotices = [];
  const fakeMedia = {
    async put(sid, bytes, mimeType) {
      const id = `${storedClips.length + 1}`.padStart(64, "a");
      const entry = { sid, id, uri: `ahp-session:/${sid}/content/${id}`, mimeType, size: bytes.length, bytes };
      storedClips.push(entry);
      return { id, uri: entry.uri, mimeType, size: entry.size };
    },
    attachmentText: daemonAttachmentText,
  };
  const fakeNotice = {
    async emit(sid, cid, event) { emittedNotices.push({ sid, cid, event }); },
  };
  let releaseBgStt;
  let sttStarted = 0;
  let capturedProc;
  const task = createVoiceTask({
    env: {},
    capture: () => { capturedProc = fakeCapture(); return capturedProc; },
    encodeAudio: async (pcm) => ({ bytes: Buffer.from(`OGG:${pcm.length}`), mimeType: "audio/ogg", extension: "ogg" }),
    sessionMedia: () => fakeMedia,
    sessionNotice: () => fakeNotice,
    transcribe: async () => {
      sttStarted += 1;
      await new Promise((r) => { releaseBgStt = r; });
      return "hello astra";
    },
  });
  const commands = createVoiceCommands({ task });
  const ctx = cmdCtx(store, "s-astra");

  await commands.call.run("energy=0.01 insert=100 commit=200 min_speech=100", ctx);
  const run = task.definition.phases.live(store.tasks[0].record, store.runtime(store.tasks[0].record), {});
  await waitFor(() => capturedProc);

  // Speak + silence: turn submits BEFORE background STT finishes!
  capturedProc.feed(pcmTone(200));
  capturedProc.feed(pcmSilence(300));
  await waitFor(() => store.submitted.length === 1);

  assert.equal(storedClips.length, 1);
  assert.equal(storedClips[0].mimeType, "audio/ogg");
  assert.ok(Array.isArray(store.submitted[0].content));
  assert.equal(store.submitted[0].content.length, 1);
  assert.match(store.submitted[0].content[0].text, /^\[Attachment "voice-turn-1\.ogg" \(audio\/ogg, \d+ bytes\): ahp-session:\/s-astra\/content\/a{63}1\]$/);

  // Background transcript notice arrives after submit, without touching conversation history.
  await waitFor(() => typeof releaseBgStt === "function");
  assert.equal(sttStarted, 1);
  releaseBgStt();
  await waitFor(() => emittedNotices.length === 1);
  assert.deepEqual(emittedNotices[0].event, { type: "notice", texts: ["🎙 hello astra"] });
  assert.equal(store.submitted.length, 1);

  await commands.call.run("hangup", ctx);
  await run;
});

test("daemon /call insert=both sends attachment + transcript, insert=transcription sends text only, and missing media bridge degrades to transcription", async () => {
  const store = fakeDurableSession("s-both", { provider: "anthropic", modelId: "claude-opus-4-6" });
  const clips = [];
  let mediaAvailable = true;
  const fakeMedia = {
    async put(sid, bytes, mimeType) {
      const id = `${clips.length + 1}`.padStart(64, "b");
      clips.push({ sid, id, mimeType, size: bytes.length });
      return { id, uri: `ahp-session:/${sid}/content/${id}`, mimeType, size: bytes.length };
    },
    attachmentText: daemonAttachmentText,
  };
  const procs = [];
  const task = createVoiceTask({
    env: {},
    capture: () => { const p = fakeCapture(); procs.push(p); return p; },
    encodeAudio: async (pcm) => ({ bytes: Buffer.from(`WAV:${pcm.length}`), mimeType: "audio/wav", extension: "wav" }),
    sessionMedia: () => (mediaAvailable ? fakeMedia : null),
    sessionNotice: () => null,
    transcribe: async () => "check this",
  });
  const commands = createVoiceCommands({ task });
  const ctx = cmdCtx(store, "s-both");

  // 1. insert=auto on Claude -> transcription only (no media stored).
  await commands.call.run("energy=0.01 insert=100 commit=200 min_speech=100", ctx);
  const run = task.definition.phases.live(store.tasks[0].record, store.runtime(store.tasks[0].record), {});
  await waitFor(() => procs.length === 1);
  procs[0].feed(pcmTone(200));
  procs[0].feed(pcmSilence(300));
  await waitFor(() => store.submitted.length === 1);
  assert.equal(store.submitted[0].content, "check this");
  assert.equal(clips.length, 0);

  // 2. Switch to insert=both -> sends [attachmentBlock, transcriptBlock].
  await commands.call.run("insert=both", ctx);
  await waitFor(() => procs.length === 2);
  procs[1].feed(pcmTone(200));
  procs[1].feed(pcmSilence(300));
  await waitFor(() => store.submitted.length === 2);
  assert.equal(clips.length, 1);
  assert.ok(Array.isArray(store.submitted[1].content));
  assert.equal(store.submitted[1].content.length, 2);
  assert.match(store.submitted[1].content[0].text, /^\[Attachment "voice-turn-2\.wav" \(audio\/wav, \d+ bytes\): ahp-session:\/s-both\/content\/b{63}1\]$/);
  assert.equal(store.submitted[1].content[1].text, "check this");

  // 3. Switch to insert=audio with NO daemon media bridge (older pi-daemon) -> degrades cleanly to transcription.
  mediaAvailable = false;
  await commands.call.run("insert=audio", ctx);
  await waitFor(() => procs.length === 3);
  procs[2].feed(pcmTone(200));
  procs[2].feed(pcmSilence(300));
  await waitFor(() => store.submitted.length === 3);
  assert.equal(store.submitted[2].content, "check this");

  await commands.call.run("hangup", ctx);
  await run;
});

test("LocalVoiceAudioStore and rewriteLocalTuiAudioPayload rewrite standalone TUI markers for audio models and leave non-user roles untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "au-voice-audio-"));
  try {
    const store = new LocalVoiceAudioStore(dir);
    const saved = await store.put(Buffer.from("OggS-test-payload"), "audio/ogg");
    const marker = localAudioMarkerText({ label: "voice-turn-1.ogg", id: saved.id, mimeType: saved.mimeType, size: saved.size });
    const parsed = parseLocalAudioMarker(marker);
    assert.deepEqual(parsed, { label: "voice-turn-1.ogg", id: saved.id, mimeType: "audio/ogg", size: saved.size });

    // Reopen store from disk (empty memory cache) to verify persistence across reloads.
    const reopened = new LocalVoiceAudioStore(dir);
    const payload = {
      model: "gpt-6.3-astra",
      input: [
        { role: "developer", content: [{ type: "input_text", text: marker }] },
        { role: "user", content: [{ type: "input_text", text: marker }, { type: "input_text", text: "extra" }] },
        { role: "assistant", content: [{ type: "output_text", text: marker }] },
      ],
    };
    const rewritten = await rewriteLocalTuiAudioPayload(payload, (id) => reopened.read(id));
    assert.notEqual(rewritten, payload);
    assert.equal(rewritten.input[0].content[0].type, "input_text"); // developer role untouched
    assert.equal(rewritten.input[1].content[0].type, "input_audio");
    assert.equal(rewritten.input[1].content[0].audio_url, `data:audio/ogg;base64,${Buffer.from("OggS-test-payload").toString("base64")}`);
    assert.equal(rewritten.input[1].content[1].text, "extra");
    assert.equal(rewritten.input[2].content[0].type, "output_text"); // assistant role untouched

    // Payload with no markers returns exact same reference.
    const plain = { model: "gpt-6.3-astra", input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }] };
    assert.equal(await rewriteLocalTuiAudioPayload(plain, (id) => reopened.read(id)), plain);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildVoiceTurnContent and formatTranscriptNotice handle all modes cleanly", () => {
  const ref = daemonAttachmentText({ label: "v.ogg", uri: "ahp-session:/s/content/1", mimeType: "audio/ogg", size: 12 });
  assert.deepEqual(buildVoiceTurnContent({ mode: "audio", attachmentBlockText: ref, transcriptText: "ignored" }), [{ type: "text", text: ref }]);
  assert.equal(buildVoiceTurnContent({ mode: "audio", attachmentBlockText: null, transcriptText: "fallback" }), "fallback");
  assert.deepEqual(buildVoiceTurnContent({ mode: "both", attachmentBlockText: ref, transcriptText: "hi" }), [{ type: "text", text: ref }, { type: "text", text: "hi" }]);
  assert.equal(buildVoiceTurnContent({ mode: "transcription", attachmentBlockText: ref, transcriptText: "hi" }), "hi");
  assert.equal(buildVoiceTurnContent({ mode: "transcription", attachmentBlockText: null, transcriptText: "" }), null);
  assert.equal(formatTranscriptNotice("  hello world  "), "🎙 hello world");
  assert.equal(formatTranscriptNotice("   "), "");
});

// Two Ogg pages with just enough header fields to test duration without ffmpeg.
function opus(ms, channels = 1) {
  const bytes = Buffer.alloc(75);
  bytes.write("OggS");
  bytes[26] = 1;
  bytes[27] = 19;
  bytes.write("OpusHead", 28);
  bytes[36] = 1;
  bytes[37] = channels;
  bytes.writeUInt16LE(312, 38);
  bytes.write("OggS", 47);
  bytes[52] = 4;
  bytes.writeBigUInt64LE(BigInt(ms * 48 + 312), 53);
  bytes[73] = 1;
  return bytes;
}

test("Astra applies one duration budget to voice, read and text follow-ups", async () => {
  const store = new Map();
  const input = [];
  const reply = { role: "assistant", content: [] };
  const follow = { role: "user", content: [{ type: "input_text", text: "continue" }] };
  const inline = (items) => items.flatMap((item) => item.content ?? []).filter((part) => part.type === "input_audio");
  function add(ms, read = false) {
    const bytes = opus(ms, read ? 2 : 1);
    const id = String(store.size + 1).padStart(64, "0");
    const mimeType = "audio/ogg";
    store.set(id, { bytes, mimeType });
    const text = localAudioMarkerText({ label: "clip", id, mimeType, size: bytes.length });
    if (read) input.push({ type: "function_call", name: "read", call_id: id }, { type: "function_call_output", call_id: id, output: text });
    else input.push({ role: "user", content: [{ type: "input_text", text }] });
  }
  const run = async () => (await rewriteLocalTuiAudioPayload({ input }, async (id) => store.get(id), ASTRA_AUDIO_LIMITS)).input;
  for (let i = 0; i < 13; i++) { add(90_000); input.push(reply); }
  add(228_100, true);
  const full = await run();
  assert.equal(inline(full).length, 14); // exact fit, including Opus pre-skip
  input.push(reply);
  add(10);
  const stepped = await run();
  assert.deepEqual(inline(stepped), inline(full).slice(-1).concat({ type: "input_audio", audio_url: "data:audio/ogg;base64," + opus(10).toString("base64") }));
  input.push(follow);
  assert.deepEqual(await run(), [...stepped, follow]);
  input.push(reply);
  add(1_200_000);
  assert.deepEqual(inline(await run()), inline(stepped)); // too long even alone
  input.length = 0;
  add(1_199_990);
  input.push(reply);
  add(198_110);
  assert.equal(inline(await run()).length, 2); // both limits at once
  assert.equal(inline(input).length, 0);
  input.length = 0;
  // Neither the old 16-clip guard nor the interim 128-clip guard should
  // evict short clips that still fit the time and byte budgets.
  for (let i = 0; i < 128; i++) { add(1000); input.push(reply); }
  const prefix = await run();
  assert.equal(inline(prefix).length, 128);
  add(1000, true);
  const extended = await run();
  assert.deepEqual(extended.slice(0, prefix.length), prefix);
  assert.equal(inline(extended).length, 129);
});

test("realtime-agent before_provider_request rewrites local voice markers only on audio-capable models", async () => {
  const dir = mkdtempSync(join(tmpdir(), "au-rt-bpr-"));
  try {
    const hooks = new Map();
    const pi = {
      on(name, fn) { hooks.set(name, fn); },
      registerCommand() {},
      registerTool() {},
      registerShortcut() {},
      registerProvider() {},
      registerMessageRenderer() {},
      sendUserMessage() {},
      events: { on() {}, off() {}, emit() {} },
    };
    realtimeExtension(pi);
    const bpr = hooks.get("before_provider_request");
    assert.equal(typeof bpr, "function");

    const store = new LocalVoiceAudioStore(join(dir, "voice-audio"));
    const saved = await store.put(Buffer.from("OggS-rt-test"), "audio/ogg");
    const marker = localAudioMarkerText({ label: "voice-turn-1.ogg", id: saved.id, mimeType: "audio/ogg", size: saved.size });
    const payload = { input: [{ role: "user", content: [{ type: "input_text", text: marker }] }] };

    // On Claude: returns undefined (untouched).
    const nonAudio = await bpr({ payload }, {
      model: { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" },
      sessionManager: { getSessionDir: () => dir },
    });
    assert.equal(nonAudio, undefined);

    // On gpt-6.3-astra: rewrites to input_audio.
    const onAstra = await bpr({ payload }, {
      model: { provider: "github-copilot", id: "gpt-6.3-astra", api: "openai-responses" },
      sessionManager: { getSessionDir: () => dir },
    });
    assert.ok(onAstra);
    assert.equal(onAstra.input[0].content[0].type, "input_audio");
    assert.equal(onAstra.input[0].content[0].audio_url, `data:audio/ogg;base64,${Buffer.from("OggS-rt-test").toString("base64")}`);
    const notices = [];
    const ctx = {
      model: { provider: "github-copilot", id: "gpt-6.3-astra", api: "openai-responses" },
      sessionManager: { getSessionDir: () => dir },
      ui: { notify: (text) => notices.push(text) },
    };
    const error = (errorMessage) => hooks.get("message_end")({ message: { role: "assistant", stopReason: "error", errorMessage } }, ctx);
    const ref = await store.put(opus(1200), "audio/ogg");
    const voice = { role: "user", content: [{ type: "input_text", text: localAudioMarkerText({ ...ref, label: "voice" }) }] };
    const input = [voice, { role: "assistant", content: [] }, voice];
    const count = async () => (await bpr({ payload: { input } }, ctx))?.input.filter((item) => item.content?.[0]?.type === "input_audio").length ?? 0;
    assert.equal(await count(), 2);
    error("400 Some other bad request");
    assert.equal(await count(), 2);
    error("400 The combined audio input is too large.");
    input.push({ role: "user", content: [{ type: "input_text", text: "follow up" }] });
    assert.equal(await count(), 1);
    error("400 The combined audio input is too large.");
    assert.equal(await count(), 0);
    assert.equal(await count(), 0);
    assert.match(notices[0], /newest clip/);
    assert.match(notices[1], /shorter excerpt/);
    input.push(voice);
    assert.equal(await count(), 1);
    const long = await store.put(opus(1_200_000), "audio/ogg");
    input.push({ role: "assistant", content: [] }, { role: "user", content: [{ type: "input_text", text: localAudioMarkerText({ ...long, label: "long" }) }] });
    assert.equal(await count(), 1);
    hooks.get("message_end")({ message: { role: "assistant", stopReason: "stop" } }, ctx);
    assert.match(notices[2], /single-clip limit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local /stt on gpt-6.3-astra uploads via /chord session.putMedia in pi-client and falls back to transcription on older daemon", async () => {
  const dir = mkdtempSync(join(tmpdir(), "au-rt-chord-"));
  const captures = [];
  const putCalls = [];
  let putSupported = true;
  let sttCalls = 0;
  let releaseBgStt;
  __setLocalVadHooksForTest({
    capture: () => { const p = fakeCapture(); captures.push(p); return p; },
    transcribe: async () => {
      sttCalls += 1;
      if (putSupported) await new Promise((r) => { releaseBgStt = r; });
      return "client voice turn";
    },
  });
  try {
    const commands = new Map();
    const sent = [];
    const notices = [];
    const pi = {
      on() {},
      registerCommand(name, spec) { commands.set(name, spec); },
      registerTool() {},
      registerShortcut() {},
      registerProvider() {},
      registerMessageRenderer() {},
      sendUserMessage(content, options) { sent.push({ content, options }); },
      events: { on() {}, off() {}, emit() {} },
    };
    realtimeExtension(pi);

    const ctx = {
      model: { provider: "github-copilot", id: "gpt-6.3-astra", api: "openai-responses" },
      sessionManager: { getSessionDir: () => dir },
      chord: {
        async call(method, params) {
          if (method === "session.putMedia") {
            if (!putSupported) throw new Error("unknown method: session.putMedia");
            putCalls.push(params);
            const id = `${putCalls.length}`.padStart(64, "c");
            const size = Buffer.from(params.data, "base64").length;
            return { id, uri: `ahp-session:/s-cli/content/${id}`, mimeType: params.mimeType, size };
          }
          return undefined;
        },
      },
      ui: {
        notify(msg, level) { notices.push({ msg, level }); },
        getEditorText() { return ""; },
        setEditorText() {},
        setStatus() {},
        setWidget() {},
      },
    };

    // 1. pi-client on astra with session.putMedia: uploads audio & sends attachment block immediately.
    await commands.get("stt").handler("energy=0.01 insert=100 commit=200 min_speech=100", ctx);
    await waitFor(() => captures.length === 1);
    captures[0].feed(pcmTone(200));
    captures[0].feed(pcmSilence(300));
    await waitFor(() => sent.length === 1);
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0].temporaryAudio, true);
    assert.ok(putCalls[0].mimeType === "audio/ogg" || putCalls[0].mimeType === "audio/wav");
    assert.ok(Array.isArray(sent[0].content));
    assert.match(sent[0].content[0].text, /^\[Attachment "voice-turn-\d+\.(ogg|wav)" \(audio\/(ogg|wav), \d+ bytes\): ahp-session:\/s-cli\/content\/c{63}1\]$/);

    // Background transcript notice arrives via ui.notify (never enters model context).
    await waitFor(() => typeof releaseBgStt === "function");
    releaseBgStt();
    await waitFor(() => notices.some((n) => n.msg === "🎙 client voice turn"));
    assert.equal(sent.length, 1);

    // 2. Older daemon without session.putMedia: falls back to transcription seamlessly.
    putSupported = false;
    captures[0].feed(pcmTone(200));
    captures[0].feed(pcmSilence(300));
    await waitFor(() => sent.length === 2);
    assert.equal(sent[1].content, "client voice turn");
    assert.ok(sttCalls >= 2);

    await commands.get("stt").handler("stop", ctx);
  } finally {
    __setLocalVadHooksForTest({});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone read hands a small FLAC over as Ogg/Opus, a small WAV as it is (bd-f70d3c)", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "audio-flac-"));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(cwd, { recursive: true, force: true }); });
  // Stands in for the encoder: says what it was given, as an Ogg stream.
  writeFileSync(join(cwd, "ffmpeg"), "#!/bin/sh\nprintf 'OggS from '\nexec cat\n", { mode: 0o755 });
  process.env.PATH = `${cwd}:${path}`;
  const wav = Buffer.concat([Buffer.from("RIFF$\0\0\0WAVEfmt "), Buffer.alloc(40)]);
  writeFileSync(join(cwd, "song.flac"), "fLaC and its frames");
  writeFileSync(join(cwd, "voice.wav"), wav);
  const stored = [];
  const store = { put: async (bytes, mimeType) => { stored.push([bytes.toString("latin1"), mimeType]); return { id: "a".repeat(64), mimeType, size: bytes.length }; } };
  let tool;
  const pi = { getActiveTools: () => ["read"], getAllTools: () => [{ name: "read", sourceInfo: { source: "builtin" } }], registerTool: (made) => { tool = made; } };
  const ctx = { cwd, model: { id: "gpt-6.3-astra", api: "openai-responses", input: ["text", "image"] } };
  await installAudioRead(pi, ctx, undefined, () => store, async () => ({ createReadToolDefinition: () => ({}) }));
  assert.match((await tool.execute("r", { path: "song.flac" })).content[0].text, /"song\.flac" \(audio\/ogg, 29 bytes\)/);
  await tool.execute("r", { path: "voice.wav" });
  assert.deepEqual(stored, [["OggS from fLaC and its frames", "audio/ogg"], [wav.toString("latin1"), "audio/wav"]]);
});

test("a FLAC stored before stays its marker, and a clip refused for its type is not sent again (bd-f70d3c)", async () => {
  const clips = new Map();
  const add = (mimeType) => {
    const id = String(clips.size + 1).padStart(64, "0");
    clips.set(id, { bytes: Buffer.from(`clip ${id}`), mimeType });
    return { role: "user", content: [{ type: "input_text", text: localAudioMarkerText({ label: "clip", id, mimeType, size: clips.get(id).bytes.length }) }] };
  };
  const reply = { role: "assistant", content: [] };
  const recovery = new AudioRecovery();
  const heard = async (input) => (await rewriteLocalTuiAudioPayload({ input }, async (id) => clips.get(id), {}, new Map(), recovery)).input.map((item) => item.content[0]?.type === "input_audio");
  const input = [add("audio/flac"), reply, add("audio/ogg"), reply, add("audio/webm")];
  assert.deepEqual(await heard(input), [false, false, true, false, true]);
  assert.match(recovery.finish({ stopReason: "error", errorMessage: "400: Invalid audio URL. Expected a raw base64 data URL with a supported audio MIME type." }), /refused the type of an audio clip/);
  input.push({ role: "user", content: [{ type: "input_text", text: "go on" }] });
  assert.deepEqual(await heard(input), Array(6).fill(false));
  input.push(reply, add("audio/ogg"));
  assert.deepEqual(await heard(input), [...Array(7).fill(false), true]);
});
