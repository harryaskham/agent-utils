# Widgets

Things an agent makes for a person, live in the chat, from any model, and shared: what the person moves the
agent sees, and the other way round. A widget has one of two bodies:

- **A page**: a chart, a 3D scene, a board, a game, whatever HTML can be.
- **Native parts**: a form, a choice, a list to tick off, a status with buttons. Every app draws them in its own
  style, also where no page can be shown (a terminal, a watch). They are [A2UI 1.0](https://a2ui.org).

## Use

**A person** asks for something to see or try. A page stands in the chat as its words until it is pressed, then it
runs there, or in the whole window. Native parts run nothing of the agent's, so an app may draw them at once.

**An agent** has these tools of the MCP server `widgets`:

| Tool | What it does |
|---|---|
| `make` | A widget, by a name: its title, and what the agent calls it later. `ui` is native parts, `html` a page. The same name again is its next version. |
| `look` | A picture of it as it looks now, 780 or 390 wide, and what went wrong in it. Only where the machine has Chromium. |
| `edit` | Exact replacements in its `ui` or `html`: the next version. Where it is open it changes at once. |
| `state`, `change_state` | The state the widget shares, and values at paths to change in it: `{"/items/0/done": true}`. |
| `show` | It again, at the end of the chat. |
| `read` | Its `ui` or `html`, the newest version or an older one. |

A page's own script has `pi`: `pi.state`, `pi.watch()`, `pi.change()`, `pi.send()`, `pi.download()`, `pi.open()`,
`pi.fullscreen()` and `pi.theme`. `make`'s description says how each works.

Native parts are written in A2UI's short form (Express), which `make`'s description teaches with one example:

```
$/city = "Lisbon"
root = Column([
  TextField("City", $/city, checks=[?required("Where to?")]),
  Button(Text("Done"), action=Event("packed", {city: $/city}, userMessage="I have packed"), variant="primary")
])
```

The server makes A2UI's JSON of it, and refuses what a client could not draw, in words the agent can act on. A
Button is given the checks of the fields it sends: A2UI's own rule is that a field's check only says what is wrong,
and every model we tried expected the Button to wait.

**What a new version does to the state:** what it says anew is new, and the rest stays as people left it. An edit
that would undo what somebody changed since is refused, and says to use `change_state`.

## What stays in view

A widget stands where the agent made it, and scrolls away with the chat. With the extension
`extensions/durable/widgets.mjs` in a pi-daemon profile, `make` and `show` take two more things:

- **`asks: "Say where and when you'd like to go"`**: the agent waits for the person to fill it in. It is a question,
  so it is in every Inbox and count and gives a notification, and it stands above the message field until it is
  sent. A press on its button answers it. If it has a primary button and others too, only the primary ones do. Words
  answer it as well, from a watch for instance, and the agent gets them as
  `{"widget": name, "event": "answered in words"}` after what was said. The agent goes on meanwhile, or ends its turn.
- **`keep: true`**: it stays above the message field until the agent says `show` with `keep: false`, for a status, a
  list or a game. It counts as nothing. `keep: false` also takes back what it asks.

Both can hold: a board that is kept, and now and then asks. The page that runs in it goes on as it is answered. Asked
again, the question before it closes. Clients read what is kept in the session's UI slot `widgets`, as
[pi-daemon says](https://github.com/harryaskham/pi-daemon/blob/main/docs/protocol-reference.md#widgets-that-stay-in-view).

## Where it shows

The server follows the MCP Apps standard (`ui://widgets/page`), so any client that does shows its pages.
pi-daemon passes them on over `/chord` and AHP, and its `/web` shows them. Where a client shows none (a
terminal, a watch), the person reads the words `make` was given, which is why a page must have them. Native parts
are put into words by the server.

Native parts follow [A2UI's extension for MCP](https://github.com/a2ui-project/a2ui) beside it. A client that draws
them needs four things:

1. **What to draw** is in the call's result, `_meta["org.a2ui/ui"].messages`: one `createSurface`, with the state as it
   was then. One of more than 200 KiB is at `_meta["org.a2ui/ui"].resourceUri` instead.
2. **What it is now** is at `a2ui://widgets/<id>` (`resources/read`), again as one `createSurface`. An error there says
   that the widget is a page by now, or not on this machine.
3. **What stays the same for everybody** is in `createSurface.metadata.extensions.agent_utils_shared`: the `id`,
   the `uri` above, the `version` and `revision` it is at, and the names of two tools. `change` takes `{id, set}`, with
   a value for each path, and answers with the `revision`. `watch` takes `{id, version, revision}`, waits up to 25
   seconds, and answers with the new `version` and `revision` and A2UI `messages` that bring a surface there, its own
   changes among them. (Hold a change of your own on top of what comes until its revision is reached.)
4. **A press** (A2UI's `action`) is something the person says: `userMessage` or else the event's `name`, an empty line,
   and `{"widget": name, "event": name, …context}` as JSON.

**Pictures and sounds:** their addresses are the agent's, and a client would load them with no press. So load only
`data:`, the session's own media, and the places the server's page names in its `csp`. For anything else show the
description. The server refuses such an address in a new widget, and a later change of the state can still bring one.

A client that has only pages shows the server's page, which draws the same parts with A2UI's own web renderer in the
app's colours.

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
  what can change in a page is best kept by key and never in arrays. Native parts change one item of a list by its path.
- **Limits:** a page 2 MiB, its state 1 MiB.
- **Native parts are made and drawn by two built files**, `widgets/dist`, from A2UI's own packages
  (`widgets/native`, Apache-2.0). The server loads them when the first one is made. From a checkout, build them with
  `cd widgets/native && npm ci --ignore-scripts && npm run build`; without them the server offers pages alone.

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
