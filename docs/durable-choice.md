# Choices in pi-daemon sessions

`extensions/durable/choice.mjs` gives pi-daemon sessions agent-utils' choice tools, and
`extensions/durable/choice-client.js` is their part in pi-client. Needs pi-daemon 1.14.

## The daemon plugin: `choice.mjs`

List it in a pi-daemon profile's `extensions:`. The agent gets:

- `interactive_choice`: ask, and wait for the answer (as `ask_user`).
- `async_choice`: ask one or more questions and keep working; each answer arrives later as a
  steering message (`[async_choice answer] …`).
- `async_choice_status` and `async_choice_cancel`.

Questions are pi-daemon's question documents on their tasks (non-blocking ones marked so), so
they survive restarts and need no client open. Every client sees them: pi-client, `/web`, and
AHP clients such as Culture's choice inbox. When the session has a Cacophony identity (a managed
agent's `session.env`, or a visiting registration), each question is mirrored to Cacophony too,
both ways: the first answer wins.

A question's `context` keeps the caller's line breaks and indentation, so a list or several paragraphs arrive as written. Other runs of spaces become one space, and runs of blank lines one blank line. A choice's `summary` is written twice. It is folded into the question's `context` as
`label: summary` lines after the caller's own context, which every host shows. It is also
written apart: `summaries`, keyed by each choice's shown label, and `callerContext`, the
caller's context alone. A host that reads `summaries` shows each one under its own choice
(an AHP option's `description`) and shows `callerContext` as the context, so nothing shows
twice (pi-daemon bd-f254b2).

`/answer`, which pi-client's `/choices` sends for an answer picked, is not kept as a chat entry
on a host that keeps idle command runs (pi-daemon #598): the answer reaches the chat on its own.
The same goes for the commands other client parts send for a person: `/ptt talk`, `send` and
`cancel` (each push-to-talk press), `/tts overlay` (local voice input starting and stopping) and
`/git lane apply` (a fork's lane record). A command typed by hand is kept.

## The client part: `choice-client.js`

List it in pi-client's `client.extensions`. Questions that wait without blocking show behind a
line, `◇ N questions for you · /choices`, in the focused pane; `/choices` lists every waiting
question (blocking ones first) and asks the one picked; Escape leaves it pending. It replaces
pi-client's built-in `/choices`. In TUI Pi it does nothing.
