# leaf's architecture

These documents describe how leaf is put together, one subsystem each, for anyone about to change it. They are written from the code and its comments; when the two disagree, the code is right and the document needs fixing. For installing and using leaf, see the [README](../../README.md); for a page per feature to try by hand, see [docs/examples](../examples/README.md).

## Three parts

leaf is three parts that only meet at well-defined seams.

1. **The UI** (`packages/ui`) is a React reader that knows nothing about files or sockets. Everything it shows arrives as protocol messages from a `DocumentSource`, and everything it wants it asks for the same way.
2. **The backend** is whatever answers those messages, and it is pluggable. The same Rust engine (`crates/leaf-core`) sits behind three transports: Tauri commands and events in the desktop app, a WebSocket in a browser against `leaf serve`, and a relay that carries a share's messages to the host's engine. The page picks its source at startup and is otherwise the same in all three.
3. **The documents** are plain files in a folder on disk. leaf reads them, watches them, and renders them; it never writes them (the disk source advertises `write: false`). Themes change how the document reads, not the window around it: the chrome's look is fixed, and a theme only sets the document's tokens ([ui.md](ui.md)).

The protocol between the first two parts is defined once in zod (`packages/protocol`) and mirrored by serde types (`crates/leaf-protocol`) that are tested against its JSON Schema export, so neither side can drift from the other.

```mermaid
flowchart LR
  subgraph Page["UI (packages/ui)"]
    R[Reader] --- St[documents store] --- Src{DocumentSource}
  end
  Src -- "Tauri events" --> App[leaf-app window]
  Src -- "WebSocket /ws" --> Srv[leaf serve]
  Src -- "WebSocket /s/id/ws" --> Rel[relay] -- "host link" --> Host[host's leaf-app]
  App --> E[(Engine, leaf-core)]
  Srv --> E
  Host --> E
  E --> D[DiskSource] --> F[(files on disk)]
  W[Watcher] --> E
  F -. "OS events" .-> W
```

## From disk to the screen

Opening `leaf open docs/` in the app goes like this; the browser and share paths differ only in the transport.

1. `crates/leaf-app/src/main.rs` parses configuration (`leaf-core`'s `config.rs`) and routes the command; for `open` it starts or hands off to the app ([app.md](app.md)).
2. The app finds or builds an `Engine` for the folder, with a `DiskSource`, a `PreferencesStore`, and a `Watcher` ([core.md](core.md)), and opens a window: a chrome webview for the title and tab rows over one reader webview per tab.
3. The reader page starts a `TauriSource`, which sends `hello`. The engine opens a session for the tab and answers `welcome` with the root, settings, capabilities, and preferences ([protocol.md](protocol.md)).
4. The page asks `list` for the tree and `read` for a document, and `subscribe`s to it. The disk source confines the path to the root, applies the ignore rules, classifies the file, and returns it inline as text, as base64 when small, or as a URL for its bytes; images and media load from `leaf-raw://` URLs that read straight from disk.
5. The documents store holds the reply; `DocumentView` picks a viewer by extension, MIME type, or kind; the markdown viewer runs the render pipeline, and each fenced block picks its own viewer ([ui.md](ui.md)).
6. When the file changes, the watcher debounces the OS events into a `changed` push to every session subscribed to that path, and the page reads the file again and updates in place.

## Boundaries

- `leaf-core` has no transport: no sockets, windows, or HTTP. Anything that delivers messages is a session to it.
- `leaf-protocol` is types only, with no behaviour beyond small helpers for the envelope.
- `leaf-app`'s library (`src/lib.rs`) holds serve mode, the relay, the host link, and the window model without Tauri, so tests can drive them; the Tauri app itself lives in the binary's modules.
- The UI talks to the outside world only through its `DocumentSource`, and to the app's window only through the commands and events its sources and the chrome bridge name.
- In a share, the host is the authority on what a viewer may read; the relay forwards file messages without reading them, patches each viewer's `welcome`, and handles presence itself.

## The documents

The set below follows the code's own divisions. Sharing is split in two, because the host's side lives in the app and the relay is a separate server with its own deployment and failure modes.

- **[protocol.md](protocol.md)**: the message protocol between page and backend. Message families, the `id`/`inReplyTo` envelope, how zod, the JSON Schema export, and the serde types are kept in step, the presence messages and how their schemas are named, the versioning rules, and how to add a message.
- **[core.md](core.md)**: `crates/leaf-core`. The engine and its sessions, the `Source` trait and the disk source, paths and classification, ignore rules, the watcher, search, git info and blame, configuration from flags, environment, and `.env`, and preferences.
- **[app.md](app.md)**: the desktop side of `crates/leaf-app`. CLI routing, `leaf://` links and the single instance, windows and tabs, the chrome webview over the tab webviews and how they talk, menus, session restore, the raw-file path, serve mode, and logging.
- **[ui.md](ui.md)**: `packages/ui`. The reader's components, the stores and sources, the render pipeline and viewer registry, lazy chunks, the Stage, decks, live blocks and their sandbox, notebooks, charts, maps, themes, keyboard and commands, the page's part in a share (avatars, following the host's slide, pointers and ink), and how the UI is tested.
- **[sharing.md](sharing.md)**: the host's side of sharing and the viewer-only parts of the page. A share per tab, the host link, viewer sessions on the host's engine, the read-only rules, git history kept back, the host's presence sends and inbox, resume after a tab closes, the Share button and menu, and the Run gate.
- **[relay.md](relay.md)**: the relay server. What it does and does not do, the host↔relay envelope, joining, presence (viewer paths, the host's slide and canvas, pointers, kept sticky ink), grace and resume with host keys, raw fetches and backpressure, limits, configuration, deployment, logging, and troubleshooting.
- **[build-and-release.md](build-and-release.md)**: the `bin/` scripts, the Cargo and npm workspaces, how the UI is embedded in the binary, CI, the tag-triggered release, and the Homebrew cask.
