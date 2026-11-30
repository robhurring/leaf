# The desktop app

`crates/leaf-app` builds one binary, `leaf`: the command people type and the macOS app that shows reader windows. Its library (`src/lib.rs`) holds serve mode, the window layer, and the CLI helpers; the Tauri app lives in the binary (`src/app.rs`, `src/tabbed.rs`, `src/tabbed_share.rs`), so tests never link the webview. Paths below are relative to the crate. See [core.md](core.md) for the engine, [protocol.md](protocol.md) for the messages, and [ui.md](ui.md) for the pages.

## Entry and routing

`src/main.rs` decides what kind of process this is. A bundle binary started with no arguments (from Finder or the Dock, or to deliver a link) is the app. A first argument of `__app` is internal and marks the process `leaf open` spawned to be the app. A `leaf://` link in argv stands in for the path. Arguments are parsed by `leaf_core::config::load`; `src/cli.rs` holds only `HELP_TEXT`, which usage errors print under the complaint.

`launch::route` in `src/launch.rs` turns the parsed command into a `Route`:

| Invocation                | Route           | What happens                                                        |
| ------------------------- | --------------- | ------------------------------------------------------------------- |
| `leaf [open] <path>`      | `LaunchApp`     | spawn the app detached (or hand off to the running one) and return  |
| `leaf open -l <level> …`  | `AppForeground` | run the app in this process with logs on the terminal               |
| `leaf __app <path>`       | `AppForeground` | this process is the app                                             |
| `leaf open --browser <p>` | `Browser`       | reuse or start a detached server, print its URL, open a browser tab |
| `leaf serve <path>`       | `Serve`         | a foreground server until ctrl-c, SIGTERM, or idle                  |
| `leaf relay start`        | `Relay`         | `relay::run`, described in [relay.md](relay.md)                     |
| `leaf share`              | `Share`         | not yet available; exits 2                                          |

`launch_app` in `main.rs` prefers the installed app's binary (`~/Applications/leaf reader.app/Contents/MacOS/leaf`, or `LEAF_APP`), because macOS then knows the running app is that app and hands it `leaf://` links directly. Its output goes to `<config-dir>/logs/leaf.log`, rotated past 5 MiB, and the command returns at once.

The browser route, `run_command`, logs to stderr because its stdout is its result, the URL. `launch::find_running` reads the instance files `src/instances.rs` keeps (one JSON file per server under `<config-dir>/instances`), drops entries whose pid is dead or whose `/healthz` does not answer, and picks the server whose root holds the target most deeply. With none, `launch_detached` starts `leaf serve <target> --no-open` detached and waits for it to write its URL to the file named by `LEAF_READY_FILE`.

## Links and the single instance

A `leaf://open/<path>` link names an absolute path (or `~/…`, or `?path=`), optionally `?root=<folder>` to show the file inside that folder, `&browser`, and `#heading`; `launch::parse_deep_link` reads it into a `DeepLink`. The bundle's `Info.plist`, written by `scripts/bundle.sh` (`just bundle`), registers the scheme (see [build-and-release.md](build-and-release.md)).

The running app takes later launches through `tauri_plugin_single_instance`, set up in `app::run`. A second launch's argv either carries a link, which goes to `open_link`, or names a target after `__app`, which `launch::target_from_argv` resolves. Two launches in the same moment would both become the app, so `run` first takes `launch::startup_lock`, an `flock` on `leaf-app-startup.lock` in the temp directory, held until the end of setup; the second waits, then finds the first and hands over. Links clicked while the app runs arrive as `RunEvent::Opened`. `open_link` brings forward a tab already covering the target, or opens one; a link asking for the browser goes to a fresh `leaf <link>` process.

## The welcome page

When macOS starts the app with nothing to open, setup waits 750 ms, because a link macOS is delivering arrives just after launch and opens itself. If no window has appeared by then, `src/welcome.rs` writes `Welcome to leaf.md` under `<config-dir>/welcome` and the app opens it like any file. The page says how to open things and whether the `leaf` command is installed; since an app started from Finder has only the system's `$PATH`, `app::login_path` asks the person's login shell. When the command is missing the page carries `leaf://install-cli`, which `leaf_open_url` intercepts to symlink the binary to `/usr/local/bin/leaf` through an administrator-privileged AppleScript, then rewrites the page.

## Windows, tabs, and the chrome

Every app window is a plain Tauri window holding child webviews: one chrome, loading `chrome.html`, and one reader per tab, loading `index.html`. Each reader has its own session in the core.

```
window "w3"  (title bar overlaid on macOS)
+------------------------------------------------------+
| webview "w3-chrome"  chrome.html                     |  TITLE = 44 px
|   title row: back/forward, title, Appearance, Share  |
|   tab row, only with 2+ tabs or a tab dragged over   |  + ROW = 32 px
+------------------------------------------------------+
| webview "t4"  index.html   (shown)                   |
| webview "t7"  index.html   (hidden)                  |
+------------------------------------------------------+
```

`src/tabs.rs` keeps the model as plain data: which window holds which tabs, in what order, which is active, and each tab's `Workspace` (its id, which is also its webview label, its roots, and the document a cloned tab opened on). `src/tabbed.rs` applies the model to webviews. `new_window` builds a hidden window with its chrome; `add_tab` registers the tab with the core, injects `__LEAF_WINDOW__`, `__LEAF_TAB__` and the first route as an initialization script, and adds the webview under the chrome; `select` shows one tab, hides the rest, and sets the window title; `relayout` runs on every resize. Windows open hidden so they never flash blank: the reader calls `leaf_ready` once it has painted, and a 1.5 s fallback shows the window anyway. New targets open as a tab in the front window or in a new window, as the `open_in` preference says.

Tabs drag between windows. On macOS a borderless `ghost` window follows the pointer; it is parked off screen between drags rather than hidden, because showing a window on macOS makes it key and ends the drag. Other platforms get no ghost. A deck's speaker view (`leaf_open_speaker`) is a separate window labelled `s<n>`, with one reader, no chrome, and no new tabs.

## How the webviews talk

Pages reach Rust through Tauri commands registered in `app::run`; Rust reaches pages through events addressed by label.

```mermaid
flowchart LR
  R[reader t4] -- "leaf_send" --> A[app.rs]
  A -- "Windows::send" --> E[Engine session]
  A -- "leaf://message/t4" --> R
  R -- "leaf_tab_state" --> T[tabbed.rs]
  T -- "leaf://tab-state/w3" --> C[chrome w3-chrome]
  C -- "leaf_tab_command, leaf_select_tab, ..." --> T
  M[native menu] -- "on_menu" --> T
  T -- "leaf://command" --> R
```

`packages/ui/src/source/TauriSource.ts` is the reader's `DocumentSource`: it listens on `leaf://message/<label>`, sends `hello` once listening, and sends each message with `invoke('leaf_send', …)`. The protocol is the one the WebSocket carries, with one detour: `leaf_send` hands the tab's slide, canvas, pointer and ink messages to its share instead of the engine (`tabbed_share::host_bound`; see [sharing.md](sharing.md)). `packages/ui/src/chrome/bridge.ts` is the one place the chrome touches Tauri: commands such as `leaf_tabs` and `leaf_reorder`, and the events `leaf://tabs`, `leaf://hover` and `leaf://tab-state/<window>`. Each reader reports what the title row shows with `leaf_tab_state`; the app keeps the last report per tab in `AppState::tab_state`, forwards it to the chrome when that tab is active, and sets the window's own theme from it.

`src/window.rs` sits under this without Tauri, so it is testable. Tabs opened on the same file or folder share one `Engine` and one watcher; a forwarder task routes each push only to the tab it belongs to, and the last tab on a folder releases the engine.

## Menus

`app::build_menu` builds the menu bar. Its Window menu lists the front window's tabs with ⌘1 to ⌘8 and ⌘9 for the last, so the menu is rebuilt when tabs change or another window comes to the front. `tab:*` ids are tab actions parsed by `tabs::menu_action`; `cmd:*` and `appearance:*` ids become a `{name, arg}` payload on `leaf://command` to the focused window's active tab. Find is Cmd+F on macOS only, because elsewhere ctrl-f stays the reader's page-down key. The title row's Appearance button and a tree's Open in New Tab use the app's own popup menus, since a dropdown would be cut off by the title row.

Sharing hooks in at the same places: the Share button in the title row calls `leaf_share_button` and `leaf_active_share`, `tabbed_share::on_menu` takes its menu ids, and closing a tab calls `tabbed_share::release`. [sharing.md](sharing.md) covers those modules along with `src/sharing.rs` and `src/recent_shares.rs`.

## Places and session restore

`src/window_state.rs` remembers where each file or folder's window was, in `<config-dir>/windows.json`. A window of several tabs is remembered under one key, `/(leaf tabbed window)`, as Safari and Finder keep one place for the last tabbed window. A new window takes its target's place, else the last one, steps 28 px down and right while another window sits there, and is kept on a screen. Full screen is a mode, not a place, so it is not recorded.

`src/session.rs` saves windows and tabs to `<config-dir>/tabs.json` on quit when "Reopen my tabs when leaf starts" is on, once, though the app may hear it is quitting more than one way. On start, `restorable` drops tabs whose root is gone and windows left empty, keeping the showing tab in range; restored tabs open before whatever the launch names.

## The raw-file path

Images and media of any size do not travel inside messages. In the app, `src/raw.rs` answers the `leaf-raw://` scheme (`http://leaf-raw.localhost/` on Windows, whose WebView2 reaches custom schemes over http), which the engine is given as its `raw_base`. Each request is resolved through `Windows::locate` for the requesting tab, so a tab reads only inside what it opened; replies support byte ranges for media and are sandboxed unless their type is inert (an image other than SVG, audio, video, PDF or plain text; `http::inert`).

## Serve mode

`src/serve.rs` binds HTTP and WebSocket over one `Engine` from `build_engine`, which app tabs use too. A taken default port (4321) falls back to a free one; an explicit port must be free. `src/http.rs` serves `/healthz`, `/raw/<path>` streamed from disk and sandboxed by the same rule, and the UI embedded at compile time with `rust-embed`, falling back to `index.html` so the router owns the URL. Every request's Host header must name this machine, a guard against DNS rebinding. `src/ws.rs` gives each WebSocket its own engine session and refuses foreign origins.

`src/idle.rs` ends a server nobody is looking at. `IdleGuard` has a startup grace while the browser is still opening (at least 120 s, from `main.rs`) and a short grace once the last client leaves, long enough for a reload to reconnect and short enough that a closed tab stops the process. `leaf open --browser` defaults to 10 s, `leaf serve` to never, and zero disables both.

## Logging

`src/log.rs` writes one event per line to stdout, in the 12-factor style: text for people (`[HH:MM:SS] LEVEL: msg {fields}`) or JSON for pipes, chosen by `--log-format`. The level comes from `-l`/`--log-level` or `LOG_LEVEL` and defaults to warn; info shows the traffic, and debug every payload, which the engine logs as it receives and sends. The browser route logs to stderr instead, a detached process writes to `<config-dir>/logs/leaf.log`, and `-l` on the command line keeps `leaf open` in the foreground.

## Configuration and build

`tauri.conf.json` names the product `leaf reader` (`dev.leaf.reader`), points `frontendDist` at `packages/ui/dist/app`, declares no windows (the app makes them all), and leaves Tauri's bundler off for `scripts/bundle.sh`. `capabilities/default.json` gives every window the core and event defaults, window dragging, and `dialog:default`. Navigation is limited in code: each webview's `on_navigation` calls `launch::navigation_allowed`, which loads only the app's own pages and frames it builds itself (srcdoc, blob, data), so a block in a document cannot send a request by pointing its frame somewhere. Clicked links go to `leaf_open_url`, which opens only schemes allowed in Settings and never `javascript`, `file`, `data`, `blob`, `vbscript` or `about`.

`build.rs` stops with "build the ui first (just build)" when `packages/ui/dist/app/index.html` is missing, because the UI is embedded at compile time, then runs `tauri_build::build()`.

## Tests

The integration tests in `tests/` never open a webview. `cli.rs` runs the real binary for help, routing, flag forwarding, log rotation, and an `open --browser` that starts a server, reuses it, and stops when the last client leaves. `serve.rs` drives serve mode on a temp folder over HTTP and WebSocket. `window.rs` checks that tabs on one folder share an engine and that a link finds the window already showing it. `window_state.rs` and `idle.rs` cover placement and the timers, and unit tests sit beside the code in `src/`.
