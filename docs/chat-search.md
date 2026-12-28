# Chat search

What was said in pi-daemon sessions, by people and by agents: in this chat before it was
compacted, in the other chats of this machine, and on every other machine.

## Use

**A person** types `/search` in any pi-daemon session, or runs `pi-fleet search` in a shell:

```text
/search battery quarter hours      messages with all of these words, best first
/search '"prompt cache" flush*'    words beside each other; words that begin so
/search relay --here --new         only this machine, newest first
```

| Option | Meaning | Default |
|---|---|---|
| `--host GLOB` | Only these machines (repeatable, or comma-separated). | every machine |
| `--here` | Only this machine. | |
| `--user` | Only what was written to the agents, not their answers. Other agents' messages count. | both |
| `--since 7d` | Only messages of this long (`12h`, `7d`, `2w`). | all |
| `--new` | Newest first. | best first |
| `--max N` | This many messages, at most 50. | 10 |
| `--json` | `pi-fleet search` only: the hits as JSON. | |

**An agent** has two tools, in the `chats` namespace. They are not declared: its prompt has one line
that says they are there, a script calls them, and `tool_search` loads them.

- `chats__search({ query, where?, hosts?, session?, role?, since?, until?, newest?, limit? })` answers
  `{ hits, more, incomplete? }`. `where` is `this machine` (default), `this chat` or `everywhere`.
  What the asking chat said since its last compaction is left out, as the agent still has it.
- `chats__read({ host?, session, entry, before?, after? })` reads the messages around a hit.

`incomplete` names the machines and sessions that were not searched, and why.

## How it works

- **Each machine searches its own chats.** One is asked in a process of its own, so nothing is held in
  a session's worker: `extensions/lib/chat-search-answer.js` here, `pi-fleet chats` over SSH elsewhere.
  What is asked goes in on standard input, never in a command.
- **The index** is SQLite's FTS5, in `plugins/chat-search/index.sqlite` of pi-daemon's state directory.
  It holds where each word is, not the text: an excerpt is read from the session's own store, which is
  only ever opened for reading. It can be deleted at any time.
- **It is brought up to date by a search**, from each session's last entry read, so nothing runs in
  between and a machine nobody searches has none. The first search reads everything there is, for at
  most 20 seconds at a time, and says so when it is not done.
- **A deleted session** leaves the index with the next search.
- **Words** are found by their stem (`battery` finds `batteries`), without case or accents.

On ms-dev-6 (50 sessions, 111,000 messages, 28 Dec 2026) the first search took 49 s and the index is
36 MB; one after that takes 0.1 to 0.4 s.

## Install

- **pi-daemon:** list `chats.mjs` of `packages.<system>.durable-extensions` in a profile's `extensions:`.
- **Other machines:** they need `pi-fleet` on their path, and SSH to them must work without a prompt.
- **A machine left out:** `"search": false` on its entry in `client.hosts` of Pi's `settings.json`, for
  a phone on its battery, say. It is then searched only when it is named.

## Limits

- Only what was said is found: not tool calls, their results, thinking or a compaction's summary.
- TUI Pi's sessions are not searched.
