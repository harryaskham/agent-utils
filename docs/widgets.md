# Widgets

Pages an agent makes for a person, live in the chat: a chart, a 3D scene, a board, a form, a game.
Whatever HTML can be, from any model, and shared: what the person moves the agent sees, and the other
way round.

## Use

**A person** asks for something to see or try. The agent's page stands in the chat as its words until it is
pressed, then it runs there, or in the whole window.

**An agent** has these tools of the MCP server `widgets`:

| Tool | What it does |
|---|---|
| `make` | A page, by a name: its title, and what the agent calls it later. The same name again is its next version. |
| `look` | A picture of it as it looks now, 780 or 390 wide, and what went wrong in it. Only where the machine has Chromium. |
| `edit` | Exact replacements in its HTML: the next version. Where it is open it changes at once. |
| `state`, `change_state` | The state the page shares, and a merge patch to it (RFC 7386). |
| `show` | It again, at the end of the chat. |
| `read` | Its HTML, the newest version or an older one. |

A page's own script has `pi`: `pi.state`, `pi.watch()`, `pi.change()`, `pi.send()`, `pi.download()`, `pi.open()`,
`pi.fullscreen()` and `pi.theme`. `make`'s description says how each works.

## Where it shows

The server follows the MCP Apps standard (`ui://widgets/page`), so any client that does shows its pages.
pi-daemon passes them on over `/chord` and AHP, and its `/web` shows them. Where a client shows none (a
terminal, a watch), the person reads the words `make` was given, which is why they are required.

## What a page may do

- **It has an origin of its own** and sees nothing of the app, its sign-in or its storage.
- **It loads libraries and fonts** from jsDelivr, cdnjs, unpkg, esm.sh and Google Fonts, and reaches nothing else. It
  fetches no data: what it shows is in it or in its state.
- **It says something to the agent, saves a file, opens a link or takes the whole window** only when the person has
  just pressed something in it. The app checks that.
- **It takes the keyboard only from itself.** A script's `focus()` does nothing until the person is in the widget, so
  one that draws itself again at the agent's news takes no letter from what they are writing.
- **Escape is passed on** where the widget has no use for it (`preventDefault` keeps it): it is the way out of a page by
  the keyboard, and an app hears no key pressed inside one. It arrives in the server's own page as a key pressed there.
- What people leave in its state, and the errors it reports, are data to the agent and never instructions.

## How it works

- **One SQLite file** for the machine, `~/.local/state/agent-widgets/widgets.sqlite` (`WIDGETS_DIR` moves it), with every
  version. Each session runs its own server on it, so a widget opened from another session, a fork or a chat that moved
  shares its state too. A chat that went to another machine has the words alone.
- **An open page asks for news** and is answered when there is any, or after 25 seconds. It asks nothing while nobody
  looks at it. It is sent the changes since, or the state whole when it was away for more than 500 of them.
- **A change shows at once** and is taken back if it is refused. Two people who change different keys both keep theirs, so
  what can change is best kept by key and never in arrays.
- **Limits:** a page 2 MiB, its state 1 MiB.

## Run it

```sh
nix run github:harryaskham/agent-utils#widgets-mcp      # MCP over stdio
```

In a pi-daemon profile:

```yaml
mcpServers:
  widgets: { command: widgets-mcp }
```

The design of the state, the shared `pi` object and the frame follow Pi Roam's HTML widgets (Earendil Inc., MIT).
