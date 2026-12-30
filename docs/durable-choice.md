# Choices in pi-daemon sessions

`extensions/durable/choice.mjs` gives pi-daemon sessions agent-utils' choice tools, and
`extensions/durable/choice-client.js` is their part in pi-client. Needs pi-daemon 1.14.

## The daemon plugin: `choice.mjs`

List it in a pi-daemon profile's `extensions:`. The agent gets:

- `interactive_choice`: ask, and wait for the answer (as `ask_user`). From the next Pi update
  (pi-daemon running a Pi newer than 1.10.0), it and pi-daemon's own `ask_user` are one tool,
  `ask_user`: choices as plain labels or with more to say about each, or none for an answer in
  words, up to 16. Durable uses the last listed module's tool of a name, so list this module after
  pi-daemon's.
- `async_choice`: ask one or more questions and keep working; each answer arrives later as a
  steering message (`[async_choice answer] …`).
- `async_choice_status` and `async_choice_cancel`.

Questions are pi-daemon's question documents on their tasks (non-blocking ones marked so), so
they survive restarts and need no client open. Every client sees them: pi-client, `/web`, and
AHP clients such as Culture's choice inbox. When the session has a Cacophony identity (a managed
agent's `session.env`, or a visiting registration), each question is mirrored to Cacophony too,
both ways: the first answer wins. A question that ends here leaves a background task of its own
(`agent-utils.async-choice-decision`), which ends the Cacophony decision to match and tries again
until Cacophony confirms it (after 5 s, then three times as long each time, at most 5 minutes),
over restarts and updates of Cacophony too: each call finds the session's `caco` afresh. The agent gets its answer without waiting for that. What went wrong is written
once to the daemon's log, with the decision and the reason.

A question's `context` keeps the caller's line breaks and indentation, so a list or several paragraphs arrive as written. Other runs of spaces become one space, and runs of blank lines one blank line. A choice's `summary` is written twice. It is folded into the question's `context` as
`label: summary` lines after the caller's own context, which every host shows. It is also
written apart: `summaries`, keyed by each choice's shown label, and `callerContext`, the
caller's context alone. A host that reads `summaries` shows each one under its own choice
(an AHP option's `description`) and shows `callerContext` as the context, so nothing shows
twice (pi-daemon bd-f254b2).

### Something to show with a question

A question can carry pictures, links and diffs, each of its choices can carry its own, and it can
say which choice the agent recommends. All of it is optional, for `async_choice` and the tool
that waits alike:

```json
{ "question": "Which player bar should ship?", "recommended": "compact",
  "attachments": ["[Now](now.png)", "[PR 53](https://github.com/o/r/pull/53)"],
  "choices": [{ "label": "compact", "attachments": ["compact.png", "bar.diff"] }, { "label": "tall" }] }
```

- **What each may be** is as for [`goal_done`](goal.md#showing-the-result): up to 8 on the
  question and 4 on a choice, with a diff cut at 16,000 characters.
- **What is written:** `recommended` (a shown label), `attachments` and `choiceAttachments` (by
  shown label) on the question's document, each attachment `{ type: "image", uri, mimeType, size,
  title }`, `{ type: "link", url, title? }` or `{ type: "diff", text, title }`. A picture is stored
  with the session first, and `uri` is the session's own.
- **An older host ignores them** and shows the question as before, so its words must make sense
  alone. What cannot be shown is left out and said in the tool's result; the question is asked
  either way.
- **From the next Pi update.** Agents are offered these parameters once pi-daemon runs a Pi newer
  than 1.10.0, as a changed tool list makes every live conversation send itself again in full.
  `AGENT_UTILS_NEXT_TOOLS=1` offers them at once.

### Pictures and files in an answer

An answer can bring files, such as a screenshot, on a pi-daemon that takes them (its bd-35312d). They
reach the agent with the answer: in the tool's own result where it waited, and for `async_choice` in
the message with the answer, each answer's files after its line. Pictures are fitted to the
conversation's model first. Files alone are an answer too. Agents are offered nothing new.

`/answer`, which pi-client's `/choices` sends for an answer picked, is not kept as a chat entry
on a host that keeps idle command runs (pi-daemon #598): the answer reaches the chat on its own.
The same goes for the commands other client parts send for a person: `/ptt talk`, `send` and
`cancel` (each push-to-talk press), `/tts overlay` (local voice input starting and stopping) and
`/git lane apply` (a fork's lane record). A command typed by hand is kept.

### A question asked in prose goes back once

A reply that ends by asking the operator something, with no question tool called, is easily missed:
it is in no list and on no other device. With `agentUtils.choice.handBack` in `settings.json`, the
agent is told so once, and asks with `async_choice` or `ask_user`, or says that no answer is needed.

```json
{ "agentUtils": { "choice": { "handBack": ["~/yoneda"] } } }
```

`false` is the default, `true` is every session, and a list is the sessions in or below those
directories. It is read when a reply needs it, so a change needs no restart.

- **When:** one of the reply's last two sentences is a question put to its reader (code and
  quotations left out), and the run called none of `async_choice`, `ask_user` and
  `interactive_choice`, also not from a codemode script.
- **Never:** twice in a row; for a run that another agent or a tool started, whose question is
  theirs; or once the operator has spoken since.
- **How it reads:** a short run of its own after the reply, started by a system notification, not
  by a message that looks like the operator's.

## The client part: `choice-client.js`

List it in pi-client's `client.extensions`. Questions that wait without blocking show behind a
line, `◇ N questions for you · /choices`, in the focused pane; `/choices` lists every waiting
question (blocking ones first) and asks the one picked; Escape leaves it pending. A question with
something to show is asked with it: its pictures, links and diffs, the recommended choice marked,
and under the list what the highlighted choice shows. It replaces
pi-client's built-in `/choices`. In TUI Pi it does nothing.
