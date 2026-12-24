// Answer a spoken question by colour (ag's answers, `keys`). Before a question is read, its voice
// asks the dash whether the keys can show its choices. With colours, it names them and the keys
// light as it does; without, or when the dash doesn't answer in time, it reads as it always did.
//
// The dash decides and keeps the question; nothing is remembered here.

import { hostname } from "node:os";

const ASK_MS = 2_300;
/** A dash that couldn't be reached is not asked again for this long. */
const AWAY_MS = 60_000;

/** The question with a colour before each choice, and where in the text each colour is named. */
export function formatColourIntroduction(question, choices, colours) {
  const parts = [String(question ?? "").trim()].filter(Boolean);
  const starts = [];
  for (const [i, choice] of choices.entries()) {
    starts.push(parts.join(" ").length + (parts.length ? 1 : 0));
    const line = `${colours[i]}: ${choice.headline}${choice.summary ? `. ${choice.summary}` : ""}`;
    parts.push(/[.!?…]$/.test(line) ? line : `${line}.`);
  }
  const text = parts.join(" ");
  return { text, at: (ms) => starts.map((start) => Math.round((ms * start) / text.length)) };
}

/** `url`: the dash's address. Every failure is a quiet "no colours". */
export function createChoiceKeys({ url, fetchImpl = globalThis.fetch, host = hostname(), askMs = ASK_MS, now = Date.now } = {}) {
  const base = String(url ?? "").trim().replace(/\/+$/, "");
  let awayUntil = 0;
  const post = async (path, body) => {
    const reply = await fetchImpl(`${base}/api/answers/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ag-dash": "1" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(askMs),
    });
    return reply.ok ? reply.json() : null;
  };
  return {
    on: /^https?:\/\//.test(base),
    async ask(session, choices) {
      if (now() < awayUntil) return null;
      try {
        const said = await post("ask", { host, session, choices: choices.map((choice) => choice.label) });
        return said?.id && said.colours?.length === choices.length ? said : null;
      } catch {
        awayUntil = now() + AWAY_MS;
        return null;
      }
    },
    /** `at`: when each colour is named, in milliseconds from now; `stop`: it won't be heard. */
    async tell(id, body) {
      try { await post("telling", { id, ...body }); } catch {}
    },
  };
}
