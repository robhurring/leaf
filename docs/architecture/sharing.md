# Sharing: the host and the viewer page

A share lets other people read one of the host's tabs, live, in a browser. Three pieces take part: the host's app, which owns the files and answers every question about them; the relay, a public server that forwards between them ([relay.md](relay.md)); and the viewer's page, the ordinary reader running in a browser. This document covers the host's side in `crates/leaf-app` and the viewer-only parts of the page in `packages/ui/src/share/`.

## The idea

A viewer is just another engine session. The engine in `crates/leaf-core/src/engine.rs` already serves a window, a WebSocket, or a relay peer the same way ("whatever delivers the messages is someone else's problem"), so sharing adds a transport, not a second reader. Each viewer gets its own session on the tab's engine: their own subscriptions, their own position in the tree, the same `changed` pushes when a file changes on disk. That is why viewers browse the tab independently of the host and of each other, and why the page follows the host's edits without extra work.

The host only ever connects out to the relay, so no port is opened on the host's machine.

## Where the pieces are

| File                                   | What it does                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `crates/leaf-app/src/sharing.rs`       | The host link: one outbound WebSocket per share, viewer sessions, the read-only checks, raw fetches. No Tauri. |
| `crates/leaf-app/src/tabbed_share.rs`  | A share per tab: the Share button, the native Share menu, and the bookkeeping of handles                       |
| `crates/leaf-app/src/recent_shares.rs` | Shares whose tab closed, remembered so the same folder can take the same link back                             |
| `crates/leaf-protocol/src/relay.rs`    | The host↔relay envelope and `Peer`, `ShareInfo`, `ShareMode`                                                   |
| `packages/ui/src/share/`               | The share path, banner, Run gate, avatars, presence helpers and the pointers store                             |
| `packages/ui/src/chrome/`              | The title row's Share button and the shared mark on a tab                                                      |

## A share per tab

A share covers one tab: the tab's engine, and so every document under the tab's root. A tab opened on a single file shares that file and nothing beside it (below). `AppState` (`crates/leaf-app/src/app.rs`) keeps `shares`, a map from tab id to `ShareHandle`, plus `recent` (a `RecentShares`) and the host's display `name`. The name comes from `LEAF_NAME`, then `USER`, then `LOGNAME`, else "Host" (`sharing::host_name`).

There is a Share button only when the app has a relay to share through: `LEAF_RELAY_URL` or `--relay-url` (read by `leaf-core`'s config; see [core.md](core.md)). The chrome asks `leaf_active_share`, which returns `None` without a relay, and the title row then shows no button.

## The host link

`sharing::start_checked` (`crates/leaf-app/src/sharing.rs`) turns the relay URL into `wss://…/host` or `ws://…/host` following its scheme, connects, sends `share` with the protocol versions, the host's name, the tab's `RootInfo` and `ShareMode::ReadOnly`, and waits up to 10 seconds for `shared`. A refusal the relay means for good (`version`, `bad-key`, `unknown-share`) comes back as a `StartError` with `permanent: true`, so callers can tell it apart from an unreachable relay, which is worth retrying.

On success it returns a `ShareHandle`: the id, the host key, the web and app URLs, and two `watch` receivers, one for the current viewers and one for the `LinkStatus` (`Connected`, `Reconnecting`, `Ended`). The handle's methods send commands to the link's task: `set_path` (what the host is reading), `set_git`, and `end`. Dropping the handle without `end()` only closes the link; the relay keeps the share for its grace period, and the same id can be resumed with the key.

The link's task (`Link::run`) loops over connected stretches. While connected it forwards to the socket: queued replies from viewer sessions and fetches, engine pushes addressed to one of its viewers' sessions (it subscribes to `Engine::pushes` and picks out its own), the handle's commands (`path`, and the presence sends below), and the latest pending pointer. It answers `ping` with `pong`, and treats 40 seconds without hearing anything (`SILENT_FOR`) as a dead link: the relay pings every 25, and 40 is inside the relay's default grace of 60, so a host that notices late still resumes its share instead of finding it ended.

When the socket goes, `link_lost` reports `Reconnecting`, aborts every raw fetch (the relay forgets them too), and keeps the viewer replies already queued so they go first on the next link. `reconnect` then retries with backoff of 1, 2, 4, 8, 8, … seconds, each time sending `share` with `resume {id, hostKey}`. Back in, it calls `keep_only` with the `viewers` list from `shared`, dropping sessions for viewers the relay no longer has (a restarted relay forgot them and will never send their `left`), and re-sends the current `path`, and the slide and canvas when the relay takes them (`Link::resend`). A permanent refusal ends the share.

## Viewer sessions

On `joined` the link opens a fresh engine session (`Engine::connect`) and spawns `serve_viewer` with an inbox. A `joined` for a viewer id it already holds drops the old session first: a restarted relay counts viewer ids from scratch, so a held id is stale. Each `fromViewer` message goes to that viewer's inbox, and the task handles them in order through `answer`, sending each reply back as `toViewer`. On `left`, or when the share finishes, the session is disconnected and the task aborted.

## What a viewer may do

The host is the authority on what a viewer may read; the relay passes file messages through unread. `answer` in `sharing.rs` applies these rules before and after the engine:

- **Read-only messages only.** `allowed` admits `hello`, `list`, `read`, `subscribe`, `unsubscribe`, `search`, `searchText` and `blame`, the `READ_ONLY` list for `ShareMode::ReadOnly`. Anything else gets a `bad_request` error, "not allowed in a shared tab".
- **No preferences.** A viewer's `preferences` message is dropped silently, and `preferences` is removed from the `welcome` the engine sends back, so a viewer neither sees nor changes the host's settings. The relay removes it too.
- **Nothing outside the root.** A path with `..` in any component, a leading `/` or `\`, or a drive letter is refused with `outside_root`, and the viewer is then expelled: the host sends it `shareStatus {state: "ended", reason: "forbidden-path"}`, which the relay turns into a close. An `outside_root` error from the engine itself has the same result.
- **No overlong paths.** A path over 1024 bytes or 64 segments (`MAX_PATH_BYTES`, `MAX_PATH_DEPTH`) is refused with `bad_request`, "path too long", before the ignore rules walk its segments. The viewer stays.
- **Nothing beside a single file.** When the tab's root is one file, any other path is answered as `not_found` (`outside_share`). The engine reads beside that file for the host (its images, the links it follows), but its folder is not what the host chose to share, so viewers get no sibling images or pages.
- **Nothing ignored.** A path the tab's ignore rules hide (`Source::hides`) is answered as `not_found`, and the viewer stays. The code explains the difference: expelling would only make the page reconnect and ask again, and the reader itself asks for ignored data files and follows a document's links.

A `search` or `searchText` walks the whole tree, so viewers' searches take turns: two run at once across the app (`SEARCHES`), and the rest wait.

### Git history stays with the host

Each share starts with git history hidden. While it is off, `answer` strips `git` (the last commit) from every `file` reply and refuses `blame` as not allowed, so the host's commit messages, authors and dates stay on the host's machine. **Include git history** in the Share menu flips `ShareHandle::set_git`, an `AtomicBool` the viewer tasks read on each message, so it applies from the viewer's next request.

## Raw fetches

Images and media reach viewers over HTTP through the relay (see [relay.md](relay.md) for that side). On `fetch {req, path, range}` the link spawns `serve_fetch`, which locates the file through the engine's source (so the same root and ignore rules apply, as do the path cap and the single-file rule above; a refused path is a 404), opens it with `crate::raw::open` (the same range handling as the app's `leaf-raw://` URLs), sends `fetched` with the status and headers, then reads the file in `CHUNK_BYTES` (256 KiB) pieces, each a binary frame prefixed with the 4-byte `req`, and ends with an empty frame. A `pause` from the relay makes it wait before the next read; `resume` lets it go on; `cancel` aborts it. The socket's outgoing queue holds 32 messages (`OUT_QUEUE`); when it is full, fetches wait, so file bytes never crowd out replies.

## Presence on the host

When the relay's `shared` lists the `presence` capability (checked at start and again after each resume), the handle sends the host's live state as well as its path. Each send is one-way and silent on an older relay, so a new app on an old relay sends nothing it would not understand:

- `set_slide` and `set_stage`: the deck slide and the canvas the host has open, or none. The link remembers both and sends them again after a reconnect.
- `pointer`: where the host's pointer is on its open canvas. Pointers are coalesced, latest wins: the handle holds one pending value in a `watch` channel, and the link sends whatever is newest when the socket is free, so a pointer waiting behind a large file never queues up a backlog. Whatever was pending while the link was away is discarded on reconnect, since a pointer goes stale.
- `ink`, `inking`, `ink_undo`, `ink_clear`: a finished stroke, the points added to one still being drawn, or taking back one (by `strokeId`, or the latest) or all of the host's strokes on one block. Ink sent while the link is away is not kept.

These come from the host's own tab. Its reader sends `slide`, `stage`, `pointer`, `ink`, `inking`, `inkUndo` and `inkClear` as ordinary client messages through `leaf_send`; `tabbed_share::host_bound` picks them out before they reach the engine, and `from_host_tab` hands them to the tab's `ShareHandle`. A tab that is not shared drops them, except that the app remembers its slide and canvas in `AppState::presentation` (a `Presentation`, forgotten when the tab closes), so a share that starts later announces them at once.

The other way, the link has an inbox for the host's tab. `RelayToHost::Presence` becomes a `presence` server message with the host as `you` (so the host never sees its own avatar), and `RelayToHost::Pointer`, `Ink`, `Inking`, `InkUndo` and `InkClear` become the matching server messages with that viewer as `peer`. `forward_inbox` pushes them all to the tab through the same `emit` path as the engine's replies, so the host's reader stores them exactly as a viewer's page would. When the share finishes, the link sends one last, empty `presence`, or the host's tab would keep the last viewers' avatars after the share ended.

## The Share button and menu

The Share button sits in the window's title row, where a share covering the whole tab belongs. The chrome page calls `leaf_share_button` (`tabbed_share.rs`). For an idle tab it starts a share straight away; otherwise it pops up the app's own native menu at the pointer, because a dropdown in the page would be cut off by the title row's 44-pixel height. While the tab is shared the button shows its viewers as avatars, up to three and then "+N".

`menu_items` builds the menu from the tab's `TabShare`, and the tests in `tabbed_share.rs` show it as a reader sees it:

- While live or reconnecting: Copy app link, Copy web link, Open web link, a check item for Include git history, End session, and then, disabled, the name of each viewer.
- After the tab's previous share was closed and can still be resumed: Resume sharing and Share this tab.
- Idle: nothing, since the button starts a share.

Menu clicks arrive through the app's menu handler (`app.rs`), which offers each id to `tabbed_share::on_menu`. Copying puts the link on the clipboard and emits `leaf://share-copied/<window>` so the button can show a check. Starting and resuming run in the background (`begin`); a failure shows in an error dialog titled "Sharing".

The title row learns about changes through `leaf://share/<window>` events carrying `{tab, share}`. `watch_share` sends one whenever the handle's viewers or status change, and when the relay ends the share it removes the handle and tells the tab row, whose `shared` flag marks shared tabs. When the tab's reader reports a new document through `leaf_tab_state` (`tabbed.rs`), the app calls `set_path` on the tab's share, so viewers' banners say what the host is reading.

## Resume after a tab closes

Closing a tab, or its window, releases the share rather than ending it (`tabbed_share::release`): the handle is dropped, the link closes, and the relay holds the share in grace. `RecentShares` remembers the tab's root, id and host key, one per root, for 60 seconds, fixed in `AppState`'s setup to match the relay's default grace. A new tab on the same root sees `resumable` in its `TabShare`, and the Share menu offers Resume sharing. `resume_tab` takes the entry and starts a share with `resume`; if that fails for good the entry is dropped, and if it fails transiently it is put back with its original deadline, so it never outlives the relay's grace period.

## The viewer's page

The viewer runs the same reader as the app (see [ui.md](ui.md)), served by the relay. A few pieces apply only there:

- `share/path.ts` reads the share id from `/s/<id>/…`, makes `/s/<id>` the router's base, and builds the socket URL. A `?ws=` override of that URL is honoured only on loopback or in a dev build: anywhere else a link could use it to show another server's documents under the relay's origin. `main.tsx` passes the saved name (`leaf.share.name` in `localStorage`) to `WsSource`, which sends it in every hello. When the relay named a viewer who came without one, the documents store saves that name for next time.
- The store keeps `share` (from the patched `welcome`), `presence` and `shareStatus`. `ShareBanner.tsx` shows a line above the document naming the host, the share id, the avatars of the other viewers, and a link to what the host is reading; while the host is away it says "Reconnecting to …"; when the share ends, or the relay never let the page in, it takes the document's place with the reason (`host`, `host-gone`, `forbidden-path`, `unknown`, `full`, `outdated`).
- Each time the viewer opens a document, and again after a reconnect (which gives it a fresh viewer id), the store sends `at` with its path. Before it does, it drops the remote ink it holds for that document (`clearRemoteFor`): the relay then sends the document's kept strokes again, and they are the whole truth, while the page's copy may still hold strokes that were undone or cleared while the viewer was elsewhere.
- `WsSource` stops reconnecting once the share is over: an `ended` status, a full share or a protocol mismatch (`share/refusal.ts` tells the two apart), or the relay's 4404 close for an unknown share, which it reports to the page as `ended` with reason `unknown`. While its socket is down it drops pointers and `inking` frames instead of queueing them.
- Images and media use the welcome's `rawBase` rather than `file.url`, which names the host's own `leaf-raw://` URL (`viewers/fileUrl.ts`).

### The Run gate

Live animation blocks and notebook HTML outputs run code from the document. In someone else's share that code is the host's, so it runs only when the viewer asks. `share/RunGate.tsx` stands in for the pane with two buttons: **Run** runs that one block, and **Allow for this session** runs every block of that share. Both choices last for the page load and are not saved (`share/ran.ts` keeps them in memory). `LivePane` and `NotebookView` load the gate lazily, only when the document is shared, and the live pane does not create its frame until the gate opens. A Run is for the exact code approved. A live block's key is its document path, its kind and the whole of its code, and a notebook output's is its place in the document and the whole of its HTML, never a short hash, which a host could make collide with code the viewer already ran. The gate asks its current key on every render, so when the host saves over a block that is running, the pane goes back behind the gate and asks again. A share allowed for the session runs changed code without asking.

The gate applies only where the store has a `share`, which is set only from a relay's patched welcome; the host's own tabs run blocks as usual.

## Not yet

The code has room for more than it does today. `leaf share` prints that it is not yet available. The app link (`leaf://relay/<relay>/s/<id>`) is handed out, but the README says it opens in leaf only once `leaf connect` ships. Following the host is limited to slides: opening files moves no one else. The Run gate's "allow" is not saved.

## Tests

`crates/leaf-app/tests/sharing.rs` runs the host link against a real relay and engine on a temporary folder: a viewer reads a shared folder, preferences are dropped, a path outside the share ends the viewer, an ignored path is not found and the viewer stays, a tab on one file shares that file and nothing beside it, an overlong path is refused, a raw fetch streams from disk, two shares on one engine stay independent, the host reconnects and keeps its id, and git history stays hidden until included, the host hears where viewers are while viewers hear the host's slide, and pointers and ink cross the relay both ways. The page side is covered by `packages/ui/test/shareViewer.test.tsx`, `runGate.test.tsx`, `sharePath.test.ts`, `shareRawUrls.test.tsx` and `chromeShare.test.tsx`.
