# ag for the Mac

A native window and a menu bar item on the live dashboard (`ag dash`): the same questions, sessions, switchboard, speech, mail, loops, pictures, clips, canvases and health as the web page and the Android app, from the same addresses.

## Setting it up

Open Settings (⌘,) and type the dash's address: `name`, `name:port` or a whole URL. A dash in token mode asks for its token, which is kept in the login keychain. Whoever sets a Mac up can give the address instead:

```sh
defaults write com.harryaskham.ag dash.default name:7795
```

One typed in Settings goes before it.

## Around the Mac

| Where | What |
| --- | --- |
| Menu bar | What waits on you, answered in place; agents that stopped, with Continue; who is listening, with mute and hang up. The jacks fill while something waits, and the cable is cut while the dash can't be reached. |
| Notifications | Each new question, with its options as buttons and a typed reply; agents that stop, when asked for. One answered elsewhere goes by itself. |
| ⌃⌥A | The questions, from any app. |
| Shortcuts, Spotlight and Siri | Get Waiting Questions, Message an Agent, Mute Every Call, Open a View. |
| Services menu | Message an Agent, with the words selected in any app. |
| Dock | The count of questions; its menu lists them. |
| Media keys | Play and pause a shared clip. |
| Drag, Quick Look, Share | Pictures, clips and canvases are files: drag them out, press Space, or share them. |
| Links | `ag://sessions/HOST/ID`, `ag://questions/ID`, `ag://switchboard/HOST/ID`, or the Android app's `ag://open?view=…&at=…` |

⌘1 to ⌘0 are the views, ⌘N a message, ⌘R a refresh, ⌘[ and ⌘] the questions. In a question, 1 to 9 choose.

It reads only what is on show. A window that is closed, covered or minimised, a locked screen and a sleeping display stop its streams; with the menu bar item or notifications on, the counts and open questions are followed while the screen is awake.

## How it is made

- `Packages/AgKit`: what the dash says and what can be asked of it, with no screen and no network. The plans behind the switchboard match `dash-switchboard.js`. Its tests run on Linux and on a Mac.
- `Sources/Ag`: SwiftUI and AppKit. `App/Dash.swift` holds everything read from the dash, `System/` the parts of macOS.
- `project.yml` becomes the Xcode project with xcodegen; the project is not committed. The version is `MARKETING_VERSION` there.

Built on Linux with apple-utils' cross-compiler, inside `apple-linux-exec`:

```sh
scripts/build-linux.sh OUT CACHE            # the core's tests, ag Preview.app and ag.app
```

`nix build .#ag-app` (Apple silicon) is the package that is installed.

The checks run on a Mac from what was built, with nothing on its screen. They use "ag Preview", which has its own identifier, and a dash with made-up data (`node scripts/ag-dash-demo.mjs`):

```sh
scripts/test-mac.sh OUT                                         # the core, on Apple's Foundation
scripts/try.sh "OUT/ag Preview.app" http://127.0.0.1:7798       # answers, messages, routes, undoes, reconnects
scripts/capture.sh "OUT/ag Preview.app" SHOTS http://127.0.0.1:7798   # every view, light and dark
```

Liquid Glass draws as nothing in a window that was never shown, so the pictures have the window's colour in its place, and the inspectors are drawn on their own.
