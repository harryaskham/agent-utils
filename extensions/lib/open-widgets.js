// Widgets that stay in view (docs/widgets.md, "What stays in view"): two things an agent can say as it
// makes or shows one, `asks` and `keep`, which the widgets server knows nothing of.
//
// - `asks` makes a question of it, in pi-daemon's own document for one (`pi-daemon.input`), on a
//   background task: the widget is its answer sheet. So it is in every client's list of what waits for
//   the person, and it ends as a question does: a press in the widget answers it (pi-daemon does that, in
//   the commit that takes the press), so do words, and the agent can take it back.
// - `keep` lists it in the session's UI slot `widgets`, for clients to show until the agent ends that.
//
// Plain objects only: no pi-durable import.
import { INPUT_DOC, waitForAnswer } from "./durable-choice.js";
import { submitBackground } from "./durable-call.js";
import { inputOrigin } from "./input-origin.js";
import { UI_DOC } from "./voice-slot.js";

export const WIDGETS_SLOT = "widgets";
export const WIDGETS_OWNER = "agent-utils/widgets";
export const WIDGETS_KIND = "open-widgets";
export const WIDGET_TASK = "agent-utils.widget-question";
/** Which question asks for which widget, by the widget's id: a tool cannot look through tasks. */
export const WIDGETS_DOC = {
  definition: { kind: "agent-utils.widgets", version: 1, scope: "session", initial: () => ({ asking: {} }), checkpointWhen: () => false },
};
const MAX_WORDS = 400;
/** As much as pi-daemon passes on with a question. */
const MAX_RESULT = 4 * 1024;
const MAX_ASKS = 300;
/** A slot is 16 KiB at most. */
const MAX_BYTES = 15 * 1024;

const record = (value) => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined);
const text = (value) => (typeof value === "string" && value.trim() !== "" ? value : undefined);
const line = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

const PARAMETERS = {
  asks: {
    type: "string",
    description: "What you need from them, in one line, where you wait for them to fill it in or choose: \"Say where and when you'd like to go\". It is then a question: in their Inbox, and above the message field until they press what sends it, which comes to you as their message. Give it one Event button, the one that sends; if it has more, make that one primary.",
  },
  keep: {
    type: "boolean",
    description: "true keeps it in view above the message field, for one that you or they go on changing: a status, a list, a game. false ends that, and takes back what it asks. Left out, it stands in the chat alone and scrolls away.",
  },
};

/** What a client needs to show the widget of a call: where it is, and what its page is given. */
export function widgetOf(result, call) {
  const details = record(result?.details);
  const shown = record(details?.structured);
  if (result?.isError === true || !text(details?.server) || !text(shown?.id) || !text(shown?.title)) return undefined;
  const surface = (record(details.a2ui)?.messages ?? []).map((message) => record(message?.createSurface)).find(Boolean);
  const parts = record(details.a2ui)?.uri ?? record(surface?.metadata)?.extensions?.agent_utils_shared?.uri;
  if (!text(parts) && !text(details.page)) return undefined;
  const words = (Array.isArray(result.output) ? result.output : []).flatMap((block) => (block?.type === "text" ? [block.text] : [])).join("\n").trim();
  const sends = sendsOf(surface?.components);
  return {
    id: shown.id,
    server: details.server,
    name: line(shown.title, 200),
    ...(call === undefined ? {} : { call }),
    // (One of native parts has a page too, for a client that draws none.)
    ...(text(parts) ? { parts } : {}),
    // (More than this of its result a page asks its server for: what is said here goes to everybody who follows the session.)
    ...(text(details.page) ? { page: details.page, ...(JSON.stringify(shown).length <= MAX_RESULT ? { result: shown } : {}) } : {}),
    ...(words === "" ? {} : { words: words.slice(0, MAX_WORDS) }),
    ...(sends === undefined ? {} : { sends }),
  };
}

/** The events that send it, where not every one does: those of its primary buttons, if it has other buttons too. */
export function sendsOf(components) {
  const buttons = (Array.isArray(components) ? components : []).flatMap((part) => {
    const name = part?.component === "Button" ? text(part.action?.event?.name) : undefined;
    return name === undefined ? [] : [{ name, primary: part.variant === "primary" }];
  });
  const primary = buttons.filter((button) => button.primary);
  return primary.length > 0 && primary.length < buttons.length ? [...new Set(primary.map((button) => button.name))] : undefined;
}

/** Leave the slot with `open` in it, or without it. */
async function showOpen(tx, open, at) {
  const ui = await tx.doc(UI_DOC);
  const shown = ui.slots[WIDGETS_SLOT];
  if (shown && shown.owner !== WIDGETS_OWNER) return;
  if (open.length === 0) {
    if (shown) { ui.rev += 1; delete ui.slots[WIDGETS_SLOT]; }
    return;
  }
  const size = (each) => Buffer.byteLength(JSON.stringify(each));
  const fitting = size(open) <= MAX_BYTES ? open : open.map(({ words, ...each }) => each);
  if (size(fitting) > MAX_BYTES) throw new Error(`${open.length} widgets are kept in view, and no more fit. End one with show and keep: false.`);
  ui.rev += 1;
  ui.slots[WIDGETS_SLOT] = { kind: WIDGETS_KIND, open: fitting, owner: WIDGETS_OWNER, rev: ui.rev, updatedAt: new Date(at).toISOString() };
}

/** The question a widget asks: it waits for a press or for words. */
export function createWidgetTask() {
  const over = async (tx, runtime, id) => {
    const { asking } = await tx.doc(WIDGETS_DOC);
    if (asking[id] === String(runtime.taskId)) delete asking[id];
  };
  return {
    definition: {
      name: WIDGET_TASK,
      version: 1,
      initial: () => ({ phase: "wait" }),
      phases: {
        async wait(task, runtime, context) {
          const { id, name } = task.input;
          const settled = await waitForAnswer(runtime, (change) => runtime.commit(change, context), runtime.taskId, context, { signal: runtime.signal });
          const { pressed } = (await runtime.snapshot(INPUT_DOC, runtime.taskId, context)) ?? {};
          if (settled.status === "answered" && pressed !== true) {
            // Answered in words, where the widget was not drawn: nobody has told the agent yet.
            const conversation = await runtime.conversation(runtime.conversationId, context);
            const entry = inputOrigin("tool");
            entry.data.tool = { from: name };
            const content = `${settled.answer}\n\n${JSON.stringify({ widget: name, event: "answered in words" })}`;
            if (conversation) await submitBackground(runtime, conversation, { type: "input", content, whenBusy: "steer", requestId: `widget:${runtime.taskId}`, entry }, context);
          }
          await runtime.commit(async (tx) => {
            await over(tx, runtime, id);
            return { status: "terminal", outcome: { status: "completed", result: { status: settled.status } } };
          }, context);
        },
      },
      async abort(task, runtime, context) {
        await runtime.commit(async (tx) => {
          await over(tx, runtime, task.input.id);
          return { status: "terminal", outcome: { status: "aborted", reason: "the widget's question was withdrawn" } };
        }, context);
      },
    },
  };
}

/** Take back what a widget asks, if it waits. */
async function withdraw(tx, id) {
  const { asking } = await tx.doc(WIDGETS_DOC);
  const before = asking[id];
  if (before === undefined) return;
  delete asking[id];
  const question = await tx.doc(INPUT_DOC, Number(before));
  if (question.status === "pending") question.status = "cancelled";
}

/** `make` and `show` of the server called `server` in the profile, with `asks` and `keep`. */
export function widgetWraps({ server = "widgets", task = createWidgetTask(), now = Date.now } = {}) {
  const wrap = (tool) => Object.assign(Object.create(Object.getPrototypeOf(tool)), tool, {
    parameters: { ...tool.parameters, properties: { ...tool.parameters.properties, ...PARAMETERS } },
    async execute({ asks, keep, ...args }, api, context) {
      const result = await tool.execute(args, api, context);
      const widget = widgetOf(result, api.callId);
      if (widget === undefined) return result;
      const question = text(asks) && line(asks, MAX_ASKS);
      const conversation = String(api.conversationId);
      const done = await api.commit(async (tx) => {
        const slot = (await tx.doc(UI_DOC)).slots[WIDGETS_SLOT];
        const open = slot?.owner === WIDGETS_OWNER ? JSON.parse(JSON.stringify(slot.open)) : [];
        const place = open.findIndex((each) => each.id === widget.id);
        const { sends, ...shown } = widget;
        const kept = keep ?? place >= 0;
        if (kept || place >= 0) {
          // (One that is shown again keeps its place among them.)
          if (kept) open.splice(place < 0 ? open.length : place, 1, { ...shown, conversation, at: place < 0 ? now() : open[place].at });
          else open.splice(place, 1);
          await showOpen(tx, open, now());
        }
        const { asking } = await tx.doc(WIDGETS_DOC);
        if (question === undefined && keep !== false) {
          // What it asks goes on, of the widget as it is now.
          if (asking[widget.id] === undefined) return { kept };
          const waiting = await tx.doc(INPUT_DOC, Number(asking[widget.id]));
          if (waiting.status === "pending") waiting.widget = { ...shown, ...(sends === undefined ? {} : { sends }) };
          return { kept, question: asking[widget.id] };
        }
        await withdraw(tx, widget.id);
        if (question === undefined) return { kept };
        const id = await tx.createTask(task, { id: widget.id, name: widget.name }, { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true });
        const asked = await tx.doc(INPUT_DOC, id);
        Object.assign(asked, { question, blocking: false, widget: { ...shown, ...(sends === undefined ? {} : { sends }) } });
        asking[widget.id] = String(id);
        return { kept, question: String(id) };
      }, context);
      if (!done.kept && done.question === undefined) return result;
      const said = [
        ...(question === undefined ? [] : ["It waits for them. What they send comes to you as their message: go on, or end your turn."]),
        ...(keep === true ? ["It is kept in view until you call show with keep: false."] : []),
      ];
      return {
        ...result,
        output: [...result.output, ...said.map((words) => ({ type: "text", text: words }))],
        details: { ...result.details, structured: { ...result.details.structured, ...(done.kept ? { kept: true } : {}), ...(done.question === undefined ? {} : { question: done.question }) } },
      };
    },
  });
  return ["make", "show"].map((name) => ({ kind: "tool", tool: `mcp__${server}__${name}`, wrap }));
}
