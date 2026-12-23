# Goals (`/goal`) in pi-daemon sessions

`/goal` keeps an agent working toward a stated outcome until the agent itself says it is done. It is the smallest useful version of an "autonomous until finished" mode: a goal, a nudge whenever the agent stops, and a tool to end it.

| Command | Effect |
| --- | --- |
| `/goal all tests pass on main and CI is green` | Adds a goal to this conversation. A conversation can have several, as it can have several loops. |
| `/goal --max 20 ship the 3.6.5 release` | The same, with 20 nudges before this goal pauses (default 50, up to 1000). |
| `/goal` (`list`) | Lists the open goals: number, nudges so far, how long each has run, and whether it is paused. |
| `/goal done N` | Marks goal N done yourself. `/goal done all` marks all of this conversation's goals done. With one goal open, `/goal done` is enough. |
| `/goal stop N` (`off`, `clear`) | Stops goal N, or `all`. With one goal open, `/goal stop` is enough; with several it asks which. `/loop stop N` also stops goal N. |
| `/goal resume N` | Continues paused goal N now. `/goal resume` (or `all`) continues every paused goal of this conversation. One paused at its nudge limit starts its count again. |

The agent ends a goal with the `goal_done` tool: `{ "id": N, "summary": "…" }` once it is fully done and checked, or `{ "id": N, "summary": "why", "blocked": true }` if it cannot be done. `id` may be left out when only one goal is open.

### Showing the result

`goal_done` also takes optional `attachments`: up to 8 pictures, links or diffs to show with the summary.

```json
{ "id": 2, "summary": "Playback stays under your thumb.",
  "attachments": ["[Before](before.png)", "[After](/tmp/after.png)", "[PR 53](https://github.com/o/r/pull/53)", "fix.diff"] }
```

- **What each may be.** A PNG, JPEG, GIF or WebP file, a `.diff` or `.patch` file, or an `http(s)` URL; `[title](path or URL)` names it. A path is read in the session's directory. A file may be up to 2 MiB; a diff is cut at 64 KiB.
- **Never needed.** Without them the call and its result are what they always were, and nothing asks for them. One that cannot be shown is left out and the result says why. The goal ends either way.
- **What clients get.** Pictures and diffs are stored with the session and given as the tool result's resources, as `image_share` gives them, so every client shows the pictures today. `details.goalCard` is the whole card: `{ version: 1, goals: [{ number, prompt }], blocked, summary, attachments }`, each attachment `{ type: "image", uri, mimeType, size, title }`, `{ type: "link", url, title? }` or `{ type: "diff", text, title }`. An AHP client, which gets no `details`, can draw it from the call's own arguments and those resources.
- **From the next Pi update.** Agents are offered the parameter once pi-daemon runs a Pi newer than 1.10.0, because a changed tool list makes every live conversation send itself again in full. `AGENT_UTILS_NEXT_TOOLS=1` offers it at once.

## How it works

It lives in agent-utils' `loop.mjs` (pi-daemon profile extension), on the `/loop` machinery:

- Each goal is an entry in the session's loops document, numbered with its loops, `/after`s and `/cron`s. `/loop list` and `/loops` list it, and the loops chip counts it. `/loop stop all` stops schedules but not goals.
- One Durable background task per conversation nudges for all of its goals. It waits until the conversation is idle (the agent's own work and the operator's messages go first), then sends one nudge listing every open goal as a to-do list, with their ids. It waits for that run to end, and repeats while any goal is open. A goal added while others are open joins the same task; the task ends once none is left.
- A goal adds nothing to the system prompt. The agent knows its goals from the nudges alone, as it knows a loop from its ticks: each nudge lists every goal it is for, and one follows every run that ends with a goal open, so after a compaction the next nudge says them again. [Why](#why-a-goal-is-not-in-the-system-prompt).
- The task is durable: a daemon restart resumes it, and a nudge retried after a crash is the same submission, never a second one.

## What ends a goal, and what does not

A goal ends only when it is ended: the agent calls `goal_done`, or you run `/goal done`, `/goal stop` or `/loop stop N`. Nothing else ends one.

| What happens | The goal |
| --- | --- |
| **Its nudge limit** (`--max`, default 50; told when the goal is added) | Stays, **paused**, until you run `/goal resume N`, which starts its count again. The others go on. `/goal` and the loops chip say so, and the goal's last nudge tells the agent it is the last. Nothing else starts it again: any answered run would otherwise lift the limit (a loop's tick, a background job's notice). Only nudges whose run was answered count. |
| **You interrupt a nudged run** (Esc in a client, `conversation.abort`) | Stays, **paused**: the agent is not restarted at once. `/goal` and the loops chip say so. It is nudged again once a later run of the conversation is answered, so your next message is answered first and then the goal goes on. Adding a goal also starts the paused ones again, and so does `/goal resume`. |
| **A message of yours while it runs** (steered or queued) | Stays, and is not paused. |
| **A run fails** (a provider error, or the daemon restarted while the model answered) | Stays. The next nudge waits a minute, then twice as long after each further failure up to 30 minutes, for as long as it takes. |
| **Its task is lost** (it ended without ending the goal) | Stays, paused, as after an interruption. `/goal` and `/loop list` find it. |

How a pause ends by itself: the module's `onYield` hook (Durable asks it at each final answer) reads the loops document, and for a conversation with paused goals, other than ones at their nudge limit, asks for a small task that gives them a new goal task. Answers of conversations without paused goals are left alone.

## Why a goal is not in the system prompt

Until 11 Dec 2026 a `goal` system prompt section listed the open goals on every request. It changed whenever a goal was added, ended or paused.

- **What that cost.** Some models take no system message in the middle of a conversation: every Copilot Gemini and Grok, and some Claude and GPT models. For them Pi folds a later system entry into the leading prompt, so the request after it reads none of the conversation from the prompt cache. The whole conversation is sent, and billed, again.
- **What replaced it.** Nothing: a nudge is a user message at the end of the conversation, and already lists the goals.
- **What the agent no longer sees.** Its goals between a compaction and the next nudge, and a goal paused at its nudge limit. So the nudge that takes a goal to its limit says it is the last.
- **At the change.** A conversation that showed the section has it removed by one system entry at its next request: one such re-send, once.

## Where to see goals

- In the session: `/goal`, `/loops`, and the loops chip.
- Across the fleet: `ag loops` and the `ag dash` **Loops** tab list every live goal with its nudges.

Needs pi-daemon 1.10 or later (1.14 or later for stored sleeps between failed nudges; an earlier host pauses the goals at a failed run instead). TUI Pi has no `/goal`; its closest is `/endless`.
