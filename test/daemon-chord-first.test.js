import assert from "node:assert/strict";
import test from "node:test";

import { connectChord } from "../extensions/lib/daemon-chord.js";

/** A fake /chord socket: `answer(request, send)` replies to each request the client sends. */
function fakeSocket(answer) {
  const sent = [];
  class FakeSocket extends EventTarget {
    constructor() {
      super();
      setTimeout(() => this.dispatchEvent(new Event("open")), 0);
    }
    send(text) {
      const request = JSON.parse(text);
      sent.push(request);
      answer(request, (message) => setTimeout(() => this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(message) })), 0));
    }
    close() {}
  }
  return { FakeSocket, sent };
}

test("first() returns a watch's first value and ends the watch, whichever arrives first", async () => {
  for (const valueFirst of [true, false]) {
    const { FakeSocket, sent } = fakeSocket((request, send) => {
      if (request.method === "unsubscribe") return send({ id: request.id, result: null });
      const value = { sub: 7, items: [{ type: "value", value: { docs: { "pi.agent": { model: { provider: "p", modelId: "m" } } } } }] };
      if (valueFirst) send(value);
      send({ id: request.id, result: { sub: 7 } });
      if (!valueFirst) send(value);
    });
    const client = await connectChord({ url: "ws://fake:7463", token: "t", WebSocketImpl: FakeSocket });
    const view = await client.first("conversation.watch", { sessionId: "s", tail: { entries: 1, bytes: 1 } });
    assert.deepEqual(view.docs["pi.agent"].model, { provider: "p", modelId: "m" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(sent.map((request) => request.method), ["conversation.watch", "unsubscribe"]);
    assert.deepEqual(sent[1].params, { sub: 7 });
    client.close();
  }
});

test("first() fails on an error answer and times out on a watch that sends nothing", async () => {
  const { FakeSocket, sent } = fakeSocket((request, send) => {
    if (request.method === "unsubscribe") return send({ id: request.id, result: null });
    if (request.params.sessionId === "missing") return send({ id: request.id, error: { code: "not_found", message: "session not found" } });
    send({ id: request.id, result: { sub: 9 } });
  });
  const client = await connectChord({ url: "ws://fake:7463", token: "t", WebSocketImpl: FakeSocket });
  await assert.rejects(client.first("conversation.watch", { sessionId: "missing" }), /session not found/);
  await assert.rejects(client.first("conversation.watch", { sessionId: "silent" }, { timeoutMs: 30 }), /sent no value in time/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(sent.filter((request) => request.method === "unsubscribe").map((request) => request.params.sub), [9], "a watch that timed out is still ended");
  client.close();
});
