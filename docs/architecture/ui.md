# The reader UI

`packages/ui` is the reader: a React library whose main export is `<Reader source>`, and the app shell that the leaf CLI serves and the desktop app loads. It knows nothing about files or sockets directly. Everything it shows arrives as protocol messages from a `DocumentSource`, so the same code runs in the app's webview, in a browser against `leaf serve`, and as a share's viewer behind the relay. The messages themselves are described in [protocol.md](protocol.md).

```
  DocumentSource ──ServerMessage──▶ store/documents ──▶ Reader ──▶ DocumentView ──▶ viewer.Rich
  (WsSource, TauriSource,  ◀──ClientMessage──┘          │                              │
   createSource)                                       TopBar, Tree, Outline,     markdown viewer
                                                       GoTo, FindBar, Settings    └▶ render/pipeline
                                                                                     └▶ fences → viewer.Inline
```

## Entry points

`packages/ui/src/main.tsx` is the app. It picks a source (a `TauriSource` when `inTauri()` is true, otherwise a `WsSource` on the URL from `share/path.ts`), mounts one `Reader`, and starts loading the syntax highlighter while the first document is still on its way. `packages/ui/src/index.ts` is the library surface for host apps: the sources, both stores, `Reader`, the standalone `Markdown` component, `renderMarkdown`, the render and viewer registries, `createRouter`, the token lists and the icons.

`packages/ui/vite.config.ts` builds two pages into `dist/app`: `index.html` (the reader) and `chrome.html` (the desktop window's title and tab rows). In development Vite serves the page on port 5173 and proxies `/ws` and `/raw` to the leaf server, so the server code path is the same as in production.

`packages/ui/src/router.ts` maps the URL to `{ path, slug }` under a `base` (a share's page lives under `/s/<id>`), numbering its history entries so back and forward know where they stand.

## Sources

`packages/ui/src/source/DocumentSource.ts` defines the interface: `send`, `onMessage`, `onStatus`, `close`, and an optional `check`. Its header calls it the frontend's only dependency on the outside world. There are three implementations.

`WsSource.ts` talks over a WebSocket. It sends `hello` on every open, queues sends while disconnected, reconnects with backoff, and polls `/healthz` every two seconds (and on `check()`, at each navigation), because a socket can look open long after the server went away. A share that has ended, is unknown to the relay (close code 4404), is full, or speaks another protocol version stops it for good, since asking again would only be refused again. A `pointer` or `inking` message is worth nothing late, so those are dropped, not queued, while the socket is down.

`TauriSource.ts` is the app's source: messages go to the Rust core through a Tauri command and come back as events on `leaf://message/<window>`. It also exports the small helpers the UI uses to ask the app for things (`inTab`, `reportTabState`, `openInNewTab`, `treeMenu`, link handling). The Rust side is in [app.md](app.md).

`createSource.ts` builds a source from a plain `handle(msg, emit)` function, for host apps and tests. It behaves like a socket that just opened: the `hello` goes out once a listener is attached, and `push` lets the host emit unsolicited messages such as `changed`.

## Stores

State lives in zustand stores under `packages/ui/src/store/`. `documents.ts` holds everything known about the tree and open files and is fed only by the source: `attach(source)` subscribes to its messages and dispatches on `welcome`, `tree`, `file`, `changed`, `matches`, `blameHunks`, `textMatches`, `presence`, `shareStatus` and `error`. Components call its actions (`open`, `expand`, `search`, `watch`, `requestBlame`) and never talk to a source themselves.

`ui.ts` holds sticky preferences persisted to `localStorage` under `leaf.ui`, and `preferences.ts` mirrors a subset of them to the server when it stores preferences. The smaller stores are `assets.ts` (images fetched over the socket when the source has no `/raw` URLs), `stage.ts`, `annotations.ts` (ink, session only), `deckMode.ts` and `notice.ts` (the one-line message at the foot of the window).

## The reader's components

`packages/ui/src/components/Reader.tsx` composes the window: `TopBar` (title row, back and forward, the Go to field, the Share button and `ThemeMenu`), `Tree` (the lazy file sidebar with a filter box), `Properties` (the file header with path, size, dates, last commit and frontmatter, plus a slot where a viewer puts its controls), `DocumentView`, `Outline` (nested headings with numbering and current-heading tracking), `FindBar` and `Settings`, which is opened rarely and so loads the first time it is asked for, not with the page. Controlled props passed to `Reader` win over the sticky store, so a host can own any of that state. When the page runs in a tab of an app window (`inTab()`), the window's chrome page draws the title row instead.

`GoTo.tsx` is the ⌘K field: one query finds headings in the open document, files in the folder and text in the document, and in an app tab it lists the window's other tabs first. `FindBar.tsx` is ⌘F; the matching in `src/find.ts` paints ranges with the CSS Custom Highlight API, so the DOM React owns is never touched. `DocumentView.tsx` picks the viewer for the open file (below) and intercepts in-document navigation.

## Keyboard and commands

Every control is a named command, listed in `COMMANDS` in `packages/ui/src/commands.ts`. A native menu item, a keyboard shortcut and a button all invoke the same name through `runCommand`, so which surface owns a control is a choice that never touches the UI's logic. `Reader` installs the live table with `registerCommands`. `packages/ui/src/shortcuts.ts` maps keys to those commands (⌘K, ⌘O, ⌘F, ⌘,, ⌘[ and ⌘], j and k, ctrl-d and ctrl-u, ctrl-n and ctrl-p) and ignores keys while the person is typing in a field. To add a control, add its name to `COMMANDS`, implement it in the table in `Reader.tsx`, and bind it wherever it should appear.

## The render pipeline

`packages/ui/src/render/pipeline.ts` turns a markdown string into a React element and is pure: no store, no network. It runs unified with remark (GFM, frontmatter, math, gemoji, alerts, table options), converts to rehype, sanitizes with an extended `rehype-sanitize` schema, and then runs leaf's own plugins: `rehypePos` (source positions as `data-pos`), `rehypeHeadings`, `rehypeCodeBlocks` and `rehypeInline`. `rehype-raw` and KaTeX load only when the source contains HTML or a `$`.

Markdown tables render through `render/components/Table.tsx`. A click on a header sorts the rows by it (ascending, descending, then as written), and a header's right edge drags to set its column's width (`render/columnResize.ts`: a click on the edge puts the column back, a double-click fits it to what it holds). A table with `<!--table:filter-->` on the line before it also gets a filter bar; `remarkTableOptions` reads the comment, and still accepts `<!--table:sort-->`, which changes nothing now that every table sorts. Rows are reordered and hidden in place, so cells keep their markdown.

Three registries in `packages/ui/src/render/registries/` extend it. The block registry maps fence languages (a string or a RegExp) to renderers; `rehypeCodeBlocks` resolves each fence through host handlers, then the block registry, then an unknown-block handler, then shiki. The inline registry holds regex matchers over text outside code, links and `kbd` (mentions and topics are built in); a matcher's pattern must have the `g` flag. The parser registry appends extra remark or rehype plugins in registration order. Rendered blocks are placed through a context of slots read by one stable `LeafNode` component, so a re-render of the document updates a diagram or live pane in place instead of mounting it again.

## Viewers

A viewer (`packages/ui/src/viewers/types.ts`) renders one kind of content in two sizes: `Inline`, inside a document such as a fenced block, and `Rich`, the whole-file view that the Stage also shows on zoom-in. It declares what it `matches` (extensions, fence languages, MIME types, file kinds), optional `stage` capabilities (`pan`, `zoom`, `draw`, `sheet`), whether it has `source` text to flip to, and extra `actions`.

`packages/ui/src/viewers/registry.ts` chooses a viewer for a file by extension first, then MIME type (with `type/*` wildcards), then the protocol's file kind, falling back to `binary`. `forLang` chooses for a fence. `packages/ui/src/viewers/index.ts` registers the built-ins in order and, for every language a viewer claims, registers a block renderer that wraps `viewer.Inline` in `BlockFrame`, the hover toolbar with copy, zoom into the Stage, copy as image and download. `DocumentView` adds one special case: a markdown file whose frontmatter says `marp: true` (`viewers/deck/detect.ts`) is shown with the deck viewer.

| Viewer       | Files                               | Fences                       |
| ------------ | ----------------------------------- | ---------------------------- |
| `markdown`   | `.md`, `.markdown`                  |                              |
| `mermaid`    | `.mmd`, `.mermaid`                  | `mermaid`                    |
| `plantuml`   | `.puml`, `.plantuml`, `.iuml`       | `plantuml`, `puml`           |
| `excalidraw` | `.excalidraw`                       | `excalidraw`                 |
| `csv`        | `.csv`, `.tsv`                      | `csv`, `tsv`                 |
| `live`       | `.three`, `.sketch`                 | `three`, `canvas`            |
| `chart`      | `.chart`                            | `chart`                      |
| `map`        | `.geojson`, `.topojson`             | `geojson`, `topojson`, `map` |
| `draw`       | `.draw`                             | `draw`                       |
| `deck`       | `.marp`, markdown with `marp: true` | `marp`                       |
| `notebook`   | `.ipynb`                            | `ipynb`, `notebook`          |
| `code`       | any other text file                 | (shiki, via the pipeline)    |
| `image`      | `image/*`                           |                              |
| `media`      | PDF, audio, video                   |                              |
| `binary`     | everything else                     |                              |

To add a viewer, create `packages/ui/src/viewers/<name>/index.tsx` exporting a `Viewer`, add it to the list in `viewers/index.ts` ahead of the general viewers (`code`, `image`, `media`, `binary`), and give it a test in `packages/ui/test`. If it claims fence languages, it renders those blocks with no further wiring.

Mermaid memoizes on a content hash (`viewers/hash.ts`), so edits elsewhere never re-render a diagram. PlantUML renders through the server in the `plantumlUrl` config. CSV feeds `components/DataTable.tsx`, a sortable, filterable table whose columns resize the same way as a markdown table's; a cell that is a URL or a `[text](url)` link renders as a link, and sorts and filters by what it shows (`render/cells.ts`). Charts (Chart.js) and maps (SVG over a bundled world outline, no tiles, no network) can read rows from a data file beside the document through `src/data/useDataFile.ts`. Notebooks show the outputs saved in the file, since there is no kernel, and run HTML outputs in a sandboxed frame like a live pane.

## Lazy chunks

Only small stubs load with leaf. Heavy viewers (`chart`, `map`, `deck`, `notebook`, `live`) use `React.lazy` around a dynamic import, as do `Settings`, the share banner and the speaker view in `Reader.tsx`, and others (`mermaid`, `excalidraw`, the PlantUML encoder, the CodeMirror editor, Marp, `rehype-raw`, KaTeX) import their engine when first needed. Each import is wrapped in `track()` from `render/progress.ts`, which drives the thin progress bar, and `load()` from `render/connection.ts`, which waits for the server and retries when a chunk failed to download during an outage, reloading the page at most once a minute because Safari remembers a failed module and never asks for it again. `packages/ui/test/lazy.test.ts` checks that these modules are not imported statically.

## The Stage

`packages/ui/src/stage/Stage.tsx` puts a viewer's `Rich` component on a pan and zoom layer with the toolbox (`Toolbox.tsx`: hand, pencil, the shapes of `shapes.ts` (a rectangle, an ellipse, an arrow, each kept as a stroke), zoom, ink colors and brushes) and, when the viewer allows, a drawing layer. `StageCanvas` is the working part; `Stage` is the zoom-in pop-up that `BlockFrame` opens through the stage store, and a whole diagram file shows a `StageCanvas` inline. The math is pure in `viewport.ts`; `wheel.ts` tells a pinch from a mouse wheel from two-finger scrolling, since browsers do not say which device sent the event, and `usePinch.ts` lets a pinch zoom a block while a two-finger scroll stays with the page. `Draw.tsx` commits strokes to `store/annotations.ts`: plain ink fades and is dropped after three seconds, while sticky ink stays for the session and is marked stale when the diagram's content hash changes. `image.ts` rasterizes the picture with its ink for copy and download. In a share, `StageCanvas` also carries everyone's pointers and ink (see Sharing in the page, below).

## Decks

Decks use Marp's own renderer (`viewers/deck/marp.ts`) with raw HTML and Marp's browser script off, and draw slides into a shadow root (`slides.ts`) so a Marp theme cannot restyle leaf. `DeckView.tsx` has a full mode (keys, overview, Present) and a mini mode for a deck inside a document. The speaker window is the reader opened with `?speaker`, which renders only `SpeakerView.tsx`: the current and next slide, notes and timers. `sync.ts` keeps the two on the same slide over the app's event bus in Tauri, where each window is its own webview, and over a `BroadcastChannel` named for the file in a browser. In a share, a full-mode deck also sends or follows the host's slide (see Sharing in the page, below).

## Live blocks and their sandbox

`three` and `canvas` fences run in `viewers/live/LivePane.tsx`, an iframe with `sandbox="allow-scripts"` and a `srcdoc` built by `frame.ts`. The frame has no origin of its own, so everything it needs is written into it: a Content Security Policy that blocks the network, the block's code as JSON, the three.js bundle, and the harness. `harness.ts` is injected as `harness.toString()`, so it must stay self-contained, with no imports. It sets up the canvas or the three.js scene, drives `onFrame`, pauses on request, and reports errors with the block's line number by `postMessage`. `packages/ui/three-bundle.ts` is a Vite plugin that serves `virtual:leaf-three`, three.js and `OrbitControls` built by esbuild into one classic script, because the frame cannot load modules from leaf; `libs.ts` fetches it the first time a three block renders. A pane runs only while it is on screen, the window is visible, it is not paused, and the same block is not open in the Stage.

## Themes and appearance

`packages/ui/src/styles/tokens.ts` states the contract, checked by `test/themes.test.ts`: the chrome tokens are fixed in `styles/leaf.css` and look the same in every theme, and a theme defines only how the document reads, through the document tokens, for light and dark. The themes in `styles/themes/` are `github`, `glass`, `card` and `paper`, chosen in `ThemeMenu`, plus `native`, which the Reader applies whenever it runs in the app. `applyTheme` in `store/ui.ts` sets `data-theme` and `data-appearance` on the root element. `viewers/appearance.ts` tells a viewer whether to render light or dark: an explicit prop first (the Stage asks for light on its white canvas), then the `AppearanceContext` the Reader provides, then the root's `data-appearance` for embedders that set it themselves.

## The chrome page

`chrome.html` loads `packages/ui/src/chrome/main.tsx`, a small separate entry for the desktop window's chrome, which sits over the window's tab webviews. `Chrome.tsx` draws the title row (the active tab's back and forward, Go to, and the window-wide controls) over `TabRow.tsx`, which shows with two or more tabs or while a tab dragged from another window is over this one. `useTabDrag.ts` and `drag.ts` turn a press on a tab into a click, a reorder, or a drag out of the row. `bridge.ts` is the one place the chrome touches Tauri; `Chrome` takes the bridge as a prop, and `test/chrome.test.tsx` passes a fake one. `public/ghost.html` is the page the app shows under the pointer while a tab is dragged between windows. The Rust side is in [app.md](app.md).

## Sharing in the page

`packages/ui/src/share/` holds what the page adds in a share; [sharing.md](sharing.md) covers the host's side and [relay.md](relay.md) the relay's. `path.ts` reads the share id from `/s/<id>/…` to choose the router's base and the socket URL; a `?ws=` override of that URL counts only on loopback or in a dev build. `ShareBanner.tsx` names the host and shows the other viewers, and shows a notice when the share ends or the relay never let the page in (`refusal.ts` reads a full share or a protocol mismatch out of the relay's error). `RunGate.tsx` holds back document code (live panes, notebook HTML) in someone else's share until the viewer chooses Run or Allow for this session; a Run is for the exact code approved, so a block the host saves over asks again. `ran.ts` remembers those choices for the page load, kept apart from the gate so panes can ask without loading it.

`live.ts` says what part the page plays: `liveRole` is `host` in an app tab (`inTab()`), `viewer` when the store has a share from a relay's welcome, and `null` otherwise. Every presence feature keys off it. The host's tab sends its messages whether or not the tab is shared; the app drops them for an unshared tab, so the page needs no idea of its share state.

### Avatars

`Avatar.tsx` draws a peer as a disc in their colour with their initials, and `AvatarStack` shows up to three, then "+N" with the rest's names in a tooltip. `presence.ts` holds the pure helpers over the last `presence` message: `initials` (the first letters of the first two words, "?" for no name), `peersOn(presence, path)` for who is reading a file, and `peersUnder(presence, dir)` for who is reading something inside a folder. Both count the host (at `hostPath`) and the viewers, and never `you`, so no one sees their own avatar. The avatars show on `Tree` rows (a file's readers, and a collapsed folder's readers inside it; an open folder shows none, since its files show their own), in the share banner, on the title row's Share button (`TopBar`, fed by the chrome with the share's viewers), and in a block's corner: `BlockFrame` wears the host's avatar on the block named by `presence.stage`, for a viewer, so they know where the host is looking.

### Slides, pointers and ink

`DeckView` in full mode sends `slide` with the deck path and index on every change when the role is `host`, and `slide` without a value when it unmounts. A viewer whose deck path equals `presence.slide.path` sets its index from it, on mount and on every change of the host's slide; it depends on the values rather than the message, so a repeat of the same slide does not pull back a viewer who moved on. Presenting stays local, and a deck inside a document (mini mode) does not follow.

`StageCanvas` in `stage/Stage.tsx` does the rest, except on a draw board (`embedded`). For the host it sends `stage` when a zoomable canvas mounts and `stage` without a value when it goes; for either role it sends `pointer` at most once per 50 ms (`POINTER_EVERY_MS`) in content coordinates while the pointer is over the canvas, and a gone pointer when it leaves or the canvas unmounts. Either role's strokes go out from `useDrawing` in `Draw.tsx`: while one is drawn, an `inking` frame every 50 ms (`INKING_EVERY_MS`, with a trailing frame after a pause) carries the points added since the last, and the finished stroke follows whole as `ink`; undo goes as `inkUndo` naming the stroke it took back (`strokeId`), and clear as `inkClear`. All of these go through the documents store's `tell`, a one-way send with no id. `stage/PeerDots.tsx` draws the other peers' pointers on the canvas as a dot and name tag in each peer's colour, inside the transformed layer so they sit on the same part of the picture for everyone, with their sizes divided by the layer's `scale` so they stay the same size on screen at any zoom. It shows only peers still in `presence`, and never `you`.

Incoming `pointer` messages go to their own store, `share/pointers.ts` (`usePointers`), kept apart from the documents store because pointers move many times a second. A pointer that has not moved for five seconds (`POINTER_STALE_MS`) is swept while any is showing, and the store is cleared when the source detaches. Incoming `inking` frames build a draft in `store/annotations.ts` keyed by (peer, stroke id), which `Draw` renders as live ink in the drawer's colour. A draft is dropped after three seconds without a frame (`INK_DRAFT_STALE_MS`, swept by a store-level timer while any draft exists, so a canvas need not be open), stops growing at 4096 points (`MAX_DRAFT_POINTS`), goes with its peer when `presence` no longer lists it, and is never started for a stroke already finished here, since on the host's path a last frame can arrive after the whole stroke. The `ink` that follows ends the draft and adds the stroke marked with its `peer`, with `createdAt` reset so fading runs on this page's clock. The page's own undo and clear touch only its own strokes; `undoRemote` takes a `peer` and the `strokeId` when the message names one, `clearRemote` takes a `peer` and touches only that peer's, except that the host's clear wipes the canvas for everyone, this page's own strokes included, and `clearRemoteFor` drops a document's remote strokes and drafts before the relay sends the kept ones again. So no viewer can erase another's ink, one person's undo never takes another's stroke, and the host can always clean a canvas.

## Testing

Unit and component tests live in `packages/ui/test` and run under vitest with happy-dom (`packages/ui/vitest.config.ts`, a project of the root `vitest.config.ts`), using `@testing-library/react`. `test/setup.ts` cleans up after each test, clears `localStorage` and resets the ui store to its defaults; tests that render a `Reader` also reset the documents store themselves. The usual fixture is `scripted()` from `test/helpers/scripted.ts`: a `createSource` over an in-memory file map that answers `hello`, `list`, `read`, `blame`, `search` and `searchText` as a server would, records every message the UI sends in `sent`, and lets the test `emit` server messages such as `changed`. Some tests read source text instead, as `lazy.test.ts` does to check for static imports.

`packages/ui/e2e/smoke.spec.ts` is the Playwright smoke test. `playwright.config.ts` starts the release `leaf` binary (`LEAF_BIN` overrides it) serving `docs/examples` with a scratch config directory, and runs every test in Chromium, WebKit and Firefox, since the UI runs in the app's WebKit webview and, as a share's viewer, in any browser. The tests check that the examples render without console errors and exercise the main viewers, the Stage and live update. `just test` runs it with `npm run e2e -w @leaf/ui`; see [build-and-release.md](build-and-release.md).
