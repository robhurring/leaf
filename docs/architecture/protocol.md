# The protocol

Everything the reader page knows, it learns through one small message protocol: a hello, a file tree, a file, a change. The page never touches a disk; it sends `ClientMessage`s and receives `ServerMessage`s, and whatever is on the other side (the app's core, `leaf serve`, or a host through a relay) answers them. This document covers the message families, the envelope, how the TypeScript and Rust definitions are kept identical, versioning, and how to add a message.

## Where it lives

The protocol has two definitions, one per language, held to each other through a JSON Schema export:

| Path                                      | What it is                                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| `packages/protocol/src/`                  | The zod schemas: `common.ts`, `client.ts`, `server.ts`, `relay.ts`. The source of truth. |
| `packages/protocol/scripts/schema.ts`     | Writes one JSON Schema per message, plus the `client` and `server` unions                |
| `packages/protocol/schema/`               | The export, checked in. Prettier leaves it alone (`.prettierignore`).                    |
| `crates/leaf-protocol/src/`               | The serde types: `common.rs`, `client.rs`, `server.rs`, `relay.rs`                       |
| `crates/leaf-protocol/tests/schema.rs`    | Holds the Rust types to the export, using the fixtures in `tests/fixtures/`              |
| `packages/protocol/test/messages.test.ts` | The zod side's own tests                                                                 |

The UI imports `@leaf/protocol`; the Rust crates import `leaf_protocol`. Neither hand-writes message shapes anywhere else.

## Transports

The same messages travel three ways, and the page picks one through a `DocumentSource` (see [ui.md](ui.md)):

- **In the app**, `TauriSource` calls the `leaf_send` command with a message and listens for replies on its window's event channel, `leaf://message/<window>`. The app hands each message to the tab's engine session and emits the replies (`crates/leaf-app/src/app.rs`; see [app.md](app.md)).
- **In a browser**, `WsSource` speaks JSON text frames over a WebSocket at `/ws` (`crates/leaf-app/src/ws.rs`): one engine session per socket.
- **In a share**, the viewer's `WsSource` talks to the relay at `/s/<id>/ws`, and the relay wraps each message in the host-link envelope for the host's engine ([relay.md](relay.md), [sharing.md](sharing.md)).

Large file bytes do not travel as messages when they don't have to. A `file` message carries text in `content` with `encoding: "utf8"`, small binaries as base64, or `encoding: "none"` and a `url` to fetch. The welcome's `capabilities.rawUrls` and `rawBase` say where those bytes are: `/raw/` in serve mode, `leaf-raw://localhost/` in the app, `<relay>/s/<id>/raw/` in a share.

## Message families

Client messages (`packages/protocol/src/client.ts`, `ClientMessage` in `client.rs`):

| Family    | Messages                                                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Handshake | `hello {protocol, name?}`                                                                                                                                                             |
| Reading   | `list {path?}`, `read {path}`, `subscribe {path}`, `unsubscribe {path}`                                                                                                               |
| Searching | `search {q, limit?}` (names), `searchText {q, limit?}` (lines of text)                                                                                                                |
| Git       | `blame {path}`                                                                                                                                                                        |
| Settings  | `preferences {preferences}`: a patch of reader settings for the server to keep                                                                                                        |
| Presence  | `at {path?}`, `slide {slide?}`, `stage {stage?}`, `pointer {pointer?}`, `ink {stroke}`, `inking {stroke}`, `inkUndo {docPath, blockHash, strokeId?}`, `inkClear {docPath, blockHash}` |

Server messages (`server.ts`, `ServerMessage` in `server.rs`):

| Family    | Messages                                                                                                                                                                                                         |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Handshake | `welcome {protocol, root, config, capabilities, participant, preferences?, share?}`                                                                                                                              |
| Reading   | `tree {path, entries}`, `file {…}`                                                                                                                                                                               |
| Pushes    | `changed {path, change, from?}`: created, modified, deleted, renamed                                                                                                                                             |
| Searching | `matches {q, entries}`, `textMatches {q, hits}`                                                                                                                                                                  |
| Git       | `blameHunks {path, hunks, repoUrl?}`                                                                                                                                                                             |
| Sharing   | `presence {host, hostPath?, viewers, you, slide?, stage?}`, `shareStatus {state, reason?}`, `pointer {peer, pointer?}`, `ink {peer, stroke}`, `inking {peer, stroke}`, `inkUndo {peer, …}`, `inkClear {peer, …}` |
| Errors    | `error {code, message, path?}` with `code` one of `not_found`, `outside_root`, `unsupported`, `bad_request`, `internal`                                                                                          |

### Presence messages

The presence messages carry live state in a share and are never answered. Who handles them depends on where they are sent:

- A viewer's page sends `at {path}` when it opens a document, `pointer` while its pointer is over a canvas, and `ink`, `inking`, `inkUndo` and `inkClear` as it draws there. The relay handles all of these itself and never passes them to the host's engine ([relay.md](relay.md)).
- The host's own tab sends `slide`, `stage`, `pointer`, `ink`, `inking`, `inkUndo` and `inkClear`. The app picks them out before the engine and hands them to the tab's share, which sends them to the relay inside the host-link envelope ([sharing.md](sharing.md)).
- Anywhere else (the engine in an unshared browser session, say) they are accepted and say nothing back: `Engine::handle` returns no replies for them.

The shapes they use live in `common.ts` and `common.rs`. `Slide {path, index}` is a deck and the slide's position in it. `StageRef {docPath, blockHash}` names a block opened large, or a whole-file canvas, by its document and content hash. `PointerAt {docPath, blockHash, x, y}` is a position in that block's own content coordinates, so it lands on the same part of the picture at any zoom. `Stroke` is the annotations store's own shape: points in content coordinates, a colour (`red`, `green`, `blue`), a width, `sticky`, and `createdAt`. Each message without its value means none: `slide {}` when the host leaves the deck, `pointer {}` when a pointer leaves the canvas.

Server-side, `presence` lists the host and every viewer as a `Peer {id, name, color, path?}`, where `path` is the document that peer last reported; `hostPath` is the host's; `you` is the receiving page's own peer id (`host` in the host's own tab), so no one is shown their own avatar; and `slide` and `stage` are the host's, when it has them. `pointer {peer, pointer?}` says whose pointer moved, and `ink`, `inking`, `inkUndo` and `inkClear` carry a `peer` the same way (`host` for the host's). An `inking` frame's `points` are only those added since the sender's last frame for that stroke id.

### Naming the schemas

Five server messages share their `type` literal with a client message: `pointer`, `ink`, `inking`, `inkUndo` and `inkClear`. The zod constants keep them apart by direction, `PointerMessage` for the client's and `PointerFromMessage` for the server's (and likewise `InkFromMessage`, `InkingFromMessage`, `InkUndoFromMessage`, `InkClearFromMessage`), and the schema export follows: `pointer.json` and `pointerFrom.json`, `ink.json` and `inkFrom.json`, and so on, with fixtures of the same names in `crates/leaf-protocol/tests/fixtures/`. In Rust no suffix is needed, since `ClientMessage::Pointer` and `ServerMessage::Pointer` already live in different enums. The `type` on the wire is the same both ways; which union a message belongs to is given by which way it travels.

`FileKind` is an open string rather than an enum, so viewers can add kinds of their own; `FILE_KINDS` lists the built-in ones.

## The envelope

Every client message may carry an `id`. A reply carries `inReplyTo` set to that `id`, which is how a client matches answers to questions when several are in flight. Pushes, such as `changed`, have no `inReplyTo`. In zod this is the spread of `envelope` (`{ id? }`) into client messages and `replyEnvelope` (`{ id?, inReplyTo? }`) into server messages (`common.ts`). In Rust each variant has an optional `id` or `in_reply_to`; `ClientMessage::id()` reads it and `ServerMessage::in_reply_to()` returns the same message marked as a reply, so the engine and the relay both answer with `ServerMessage::error(…).in_reply_to(id)`.

The presence client messages carry no `id`: they are statements, not questions.

## The handshake

The first message on a session must be `hello`. The engine (`crates/leaf-core/src/engine.rs`) closes a session whose first message is anything else ("first message must be hello") or whose `protocol` isn't its own, replying with a `bad_request` error either way. Its `welcome` gives the root, the server's `config` (PlantUML, mention and topic URLs, the entry cap, the relay URL), its `capabilities`, the `participant`, and, where the server keeps them, the person's `preferences`; the client then sends its changes back with `preferences`. `share` appears only in a welcome a relay has patched.

## Keeping zod, the schema, and serde in step

The zod schemas are the source of truth. `npm run schema -w @leaf/protocol` runs `scripts/schema.ts`, which converts every message and the two unions to JSON Schema with `zod-to-json-schema` and writes them to `packages/protocol/schema/`. `just build` runs it on every build, because, in the justfile's words, the export is the contract other implementations are tested against.

On the Rust side, `crates/leaf-protocol/tests/schema.rs` takes one hand-written fixture per message from `tests/fixtures/` and checks three things: the fixture satisfies its own schema, it loads into the Rust type, and serialising it again gives exactly the fixture and satisfies the union. A field the Rust type drops, renames, or adds breaks the round trip; a field the zod schema doesn't allow fails validation. The serde attributes do the shaping: `#[serde(tag = "type", rename_all = "camelCase")]` on the enums, and `skip_serializing_if = "Option::is_none"` on optional fields so absent stays absent rather than becoming `null`.

A few constants exist on both sides and are checked against each other: `PROTOCOL_VERSION`, and `DEFAULT_LINK_SCHEMES`, whose Rust list `messages.test.ts` reads out of `common.rs` and compares to the TypeScript one.

## Versioning

`PROTOCOL_VERSION` is 1, defined in `packages/protocol/src/common.ts` and `crates/leaf-protocol/src/lib.rs`, and `hello` declares it as a zod literal, so a page on another version fails to parse. The engine refuses a hello with any other version, and the relay refuses both hosts and viewers whose version differs from its own. The relay's host link has a separate version, `RELAY_PROTOCOL` (also 1, in `crates/leaf-protocol/src/relay.rs`), so the envelope can change without the page protocol and the other way round.

Within a version, changes are additive. The code shows the rules it follows:

- New fields are optional, in zod (`.optional()`) and in serde (`Option` with `skip_serializing_if`, or `#[serde(default)]` for lists). The `shared` envelope message's `viewers` and `capabilities` default to empty so a host can read an older relay; `relay.rs` has a test for exactly that.
- Capabilities announce what a server can do rather than clients assuming it: `rawUrls` absent means fetch assets over the socket.
- Unknown messages are dropped, not fatal. `ws.rs` logs an unknown client type and carries on; both page sources log an unreadable server message and drop it.

A change that breaks old clients or servers (a removed or retyped field, a new required field) would need the version raised on both sides, and the relay's refusal message tells people to update.

## How to add a message

1. Define it in zod, in `client.ts` or `server.ts` (shared pieces in `common.ts`), spread `envelope` or `replyEnvelope` into it, add it to the `ClientMessage` or `ServerMessage` discriminated union, and export its type.
2. Add it to the `singles` map in `packages/protocol/scripts/schema.ts`, then run `npm run schema -w @leaf/protocol` and commit the new and changed files in `packages/protocol/schema/`.
3. Add the variant to the Rust enum in `client.rs` or `server.rs` with camelCase field names and `skip_serializing_if` on optional fields. For a client message, add it to `CLIENT_MESSAGE_TYPES` and to `ClientMessage::id()`; for a server message, to `ServerMessage::in_reply_to()`. The compiler will point at every exhaustive match, including `Engine::handle`.
4. Write a fixture in `crates/leaf-protocol/tests/fixtures/<name>.json` and add the name to the list in `tests/schema.rs`. Add a parse test to `packages/protocol/test/messages.test.ts`.
5. Handle it: in `Engine::handle` for a client message, and in the documents store (`packages/ui/src/store/documents.ts`) for a server message. If a shared viewer may send it, decide whether it belongs in the read-only list in `crates/leaf-app/src/sharing.rs`; anything not on that list is refused. A message the host's tab sends to its share rather than to the engine belongs in `tabbed_share::host_bound`, and one the relay should handle itself in `Relay::from_viewer`.

`just test` then runs both test suites against the result (see [build-and-release.md](build-and-release.md)).
