# The relay

`leaf relay start` runs the sharing relay: a small public server that joins one host (a leaf app sharing a tab) to many viewers (browsers at `/s/<id>`). It lives in `crates/leaf-app/src/relay/` and ships in the same `leaf` binary as the app. This document covers what it does, the envelope it speaks with hosts, how it keeps one slow socket from stalling the rest, how to configure and deploy it, and what to look at when something goes wrong. The host's side of the same conversation is in [sharing.md](sharing.md); the messages inside the envelope are in [protocol.md](protocol.md).

## What it is and is not

The relay forwards leaf protocol messages between a host and its viewers inside a small envelope, and does not read the ones about files. It acts on a few itself: it patches each viewer's `welcome`, it keeps track of who is reading where (presence), and it carries the host's slide and open canvas to the viewers, and everyone's pointers and ink to the others on the same document, the host included (below). The module comment in `relay/mod.rs` states the rest of its contract: memory only, so a restart ends every share and hosts come back with their keys.

That gives it a short list of things it does not do:

- It stores nothing durable. There is no database and no disk; files pass through as messages and byte streams and are not kept or cached. What it does hold, in memory and only while the share lasts, is the latest of each piece of live state: each viewer's path, the host's path, slide and open canvas, and everyone's sticky strokes.
- It holds no documents of its own. Every answer a viewer gets was produced by the host's engine, on the host's machine, from the host's disk.
- It does not decide what a viewer may read. The host is the authority on that (read-only messages, nothing outside the root, nothing ignored); see [sharing.md](sharing.md).
- It does not authenticate viewers. The share id is all a viewer needs to join, which is why ids are drawn from a large word list and why guessing is rate-limited.

Each host WebSocket carries exactly one share: the first frame on `/host` is a `share`, and the connection serves that share until it closes. A host that shares two tabs opens two links.

The host only ever connects out to the relay, so sharing opens no port on the host's machine and works from behind NAT and firewalls.

## Shape

```mermaid
flowchart LR
  subgraph Host machine
    E[Engine for the tab] --- L[Host link<br/>sharing.rs]
  end
  subgraph Relay
    H["/host"] --- S[Share state<br/>relay/share.rs]
    S --- V1["/s/&lt;id&gt;/ws"]
    S --- V2["/s/&lt;id&gt;/ws"]
    S --- R["/s/&lt;id&gt;/raw/…"]
  end
  L -- "WebSocket out (envelope)" --> H
  V1 --- B1[Browser viewer]
  V2 --- B2[Browser viewer]
  R --- B1
```

The files divide the work this way:

| File                       | What it holds                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| `relay/mod.rs`             | Options and defaults, the axum router, the host and viewer socket loops, the raw HTTP handler |
| `relay/share.rs`           | `Relay` and `Share`: every share's state behind one lock, and every transition on it          |
| `relay/hostkey.rs`         | Host keys: HMAC-SHA256 of the share id under the relay secret                                 |
| `relay/limits.rs`          | The join limit that refuses addresses guessing at share ids                                   |
| `relay/words.rs`           | The word list and the three-word share ids                                                    |
| `leaf-protocol` `relay.rs` | The envelope types `HostToRelay` and `RelayToHost`, plus `Peer`, `ShareInfo` and `ShareMode`  |

## Routes

`relay::start` builds one router (`relay/mod.rs`):

| Route                     | What it serves                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /healthz`            | `ok`, for the platform's health check                                                           |
| `GET /host`               | The host link's WebSocket upgrade                                                               |
| `GET /s/{id}`             | The viewer page: the embedded UI's `index.html`                                                 |
| `GET /s/{id}/ws`          | A viewer's WebSocket upgrade                                                                    |
| `GET /s/{id}/healthz`     | `200 ok` while the share is live or in grace, `404` otherwise                                   |
| `GET /s/{id}/raw/{*path}` | A file's bytes, fetched from the host and streamed through                                      |
| `GET /s/{id}/{*rest}`     | The embedded UI with the `/s/{id}` prefix stripped: an asset when one exists, else `index.html` |
| anything else             | The embedded UI at the root                                                                     |

The UI is the same build the app and `leaf serve` use, embedded with `rust-embed` from `packages/ui/dist/app/` (`crates/leaf-app/src/http.rs`). `static_file_at` strips the share prefix before the lookup, so `/s/<id>/assets/x.js` is the asset and any other path under the share is `index.html`, which lets the reader's router own the rest of the URL. Hashed assets are served `immutable`; `index.html` is `no-cache`. Every HTML response from these routes carries `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY` (`unframed`): the viewer page has a Run button, and a page framed under someone else's is how a click on it is stolen.

`/s/{id}/healthz` and `/s/{id}/raw/…` refuse any request the browser marks `Sec-Fetch-Site: cross-site` with 403, before the share is looked up (`cross_site`). Such a request counts for nothing: any page could otherwise spend a visitor's misses against the join limit and lock them out of joining.

## The host link envelope

The host and relay exchange JSON text frames tagged by `type`, defined in `crates/leaf-protocol/src/relay.rs`, plus binary frames for file bytes. The envelope has its own version, `RELAY_PROTOCOL` (currently 1), apart from the page protocol's `PROTOCOL_VERSION`.

What the host sends (`HostToRelay`):

| Message                                                      | Meaning                                                                                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `share {protocol, relayProtocol, name, root, mode, resume?}` | The first frame: start a share, or take one back with `resume {id, hostKey}`                                                          |
| `toViewer {viewer, msg}`                                     | A leaf `ServerMessage` for one viewer                                                                                                 |
| `path {path?}`                                               | What the host is reading now, for presence                                                                                            |
| `fetched {req, status, headers}`                             | The head of a raw fetch's reply; the body follows in binary frames                                                                    |
| `end`                                                        | End the share for everyone and free the id                                                                                            |
| `pong`                                                       | The answer to the relay's `ping`                                                                                                      |
| `slide {slide?}`, `stage {stage?}`                           | The host's deck slide and the canvas it has open (absent: none); kept and carried in `presence`                                       |
| `pointer {pointer?}`                                         | Where the host's pointer is on its open canvas (absent: it left)                                                                      |
| `ink {stroke}`, `inking {stroke}`, `inkUndo`, `inkClear`     | A finished stroke, the points added to one in progress, or taking back the last or all of the host's strokes on one (document, block) |

What the relay sends (`RelayToHost`):

| Message                                                           | Meaning                                                                                        |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `shared {id, hostKey, webUrl, appUrl, viewers, capabilities}`     | The share is accepted; `viewers` is who is in it now (it matters on a resume)                  |
| `joined {viewer, name, color}`                                    | A viewer said hello                                                                            |
| `left {viewer}`                                                   | A viewer left or was dropped                                                                   |
| `fromViewer {viewer, msg}`                                        | A viewer's message, untouched, starting with its `hello`                                       |
| `fetch {req, path, range?}`                                       | A viewer's browser asked for a file's bytes                                                    |
| `cancel {req}`                                                    | Stop that fetch: its client left or fell too far behind                                        |
| `pause {req}` / `resume {req}`                                    | Backpressure on a fetch's bytes                                                                |
| `ping`                                                            | Every 25 seconds; the host answers `pong`                                                      |
| `error {code, message}`                                           | A refusal before closing: `version` or `bad-key`                                               |
| `presence {viewers}`                                              | Every viewer with where each is reading, whenever that changes                                 |
| `pointer {viewer, pointer?}`                                      | A viewer's pointer on a canvas the host may have open                                          |
| `ink {viewer, stroke}`, `inking {viewer, stroke}`                 | A viewer's finished stroke, or the points added to one in progress                             |
| `inkUndo {viewer, docPath, blockHash, strokeId?}`, `inkClear {…}` | A viewer took back one stroke (the one named, or its last), or all of its strokes, on a canvas |

`shared.capabilities` names what a relay can carry beyond the basics. This relay lists `presence`, meaning it understands `slide`, `stage`, `pointer` and the ink messages and sends `presence`, `pointer` and viewers' ink to the host; an older relay names none, and the host then sends none of them (see [sharing.md](sharing.md)), so the relay and the app can be updated in either order. Both `viewers` and `capabilities` default to empty when absent, so a host can read an older relay's `shared` (the round-trip test in `relay.rs` checks exactly that).

Binary frames carry raw file bytes from host to relay: a 4-byte big-endian `req`, then at most `CHUNK_BYTES` (256 KiB) of data. An empty payload after the `req` ends that fetch's body.

The first frame must arrive within 10 seconds (`FIRST_FRAME_TIMEOUT`) and must be a `share` whose `protocol` and `relayProtocol` both match the relay's; anything else gets `error {code: "version"}` with a message naming the version the relay runs and how to update, then a close.

## Share ids and host keys

A new share gets three distinct words from `relay/words.rs` joined by `-`, such as `brisk-otter-lantern`. The id is all a viewer needs, so the comment asks for a large list of plain words: lowercase, three to seven letters, common nouns and adjectives, nothing offensive, nothing that sounds like another word on the list. The list holds about 1,600 words (its test requires at least 1,500), which gives roughly four billion ordered triples. The list stays sorted, one word per line, so diffs stay readable. The relay retries until the id is not already in use.

The `hostKey` in `shared` is the lowercase hex HMAC-SHA256 of the id under the relay secret (`relay/hostkey.rs`), checked in constant time. Because the key is derived rather than stored, a relay that restarts with the same `LEAF_RELAY_SECRET` can verify a returning host's key without remembering anything. When a `share` arrives with `resume` and a valid key for an id the relay no longer has (it restarted), the relay recreates the share under that same id, so the host's links keep working. With a different secret the key fails and the host hears `bad-key`.

## Joining as a viewer

A browser opening `https://<relay>/s/<id>` gets the reader page. `packages/ui/src/share/path.ts` reads the id from the path, makes `/s/<id>` the router's base, and points `WsSource` at `/s/<id>/ws`. The relay's `viewer_upgrade` then checks, in order:

1. The page's `Origin` must name this relay (same host as the `Host` header); clients with no `Origin` are allowed. A foreign origin is refused with 403.
2. The client address must not be over the join limit (below); otherwise 429.
3. The share must exist, live or in grace. If it doesn't, the upgrade completes and the socket closes at once with code 4404, `unknown share`, and the miss counts against the address.

The viewer's first frame must be a `hello` with the right `protocol`, within 10 seconds. A wrong first message or protocol gets a `bad_request` error (replying to the hello's `id`) and a close; `WsSource` treats "this share runs leaf protocol" and "this share is full" as final and stops reconnecting. A share already holding `max_viewers` (100) refuses the next with "this share is full".

On a good hello, `Relay::join` assigns a viewer id (`v1`, `v2`, … from one counter for the whole relay), takes the hello's `name` (cut to 64 characters, `MAX_NAME_CHARS`, as the host's name is) or makes one up from two capitalised words ("Brisk Otter"), and picks a colour from a twelve-hue palette by hashing the name (FNV-1a), so the same name always gets the same colour. It sends the host `joined` and then the hello itself as `fromViewer`. The host opens an engine session for the viewer and replies with a `welcome` in `toViewer`.

That `welcome` is the one message the relay changes. In `Relay::to_viewer` it inserts `share` (the `ShareInfo`: id, host peer, mode, web and app URLs), removes `preferences` (a viewer must not see or write the host's settings), and sets `capabilities.rawUrls` to true with `rawBase` at `<public url>/s/<id>/raw/`, so the viewer's page loads images and media through the relay rather than from the host's `leaf-raw://` URLs. Everything else passes through as the host sent it.

## Presence

The relay keeps the latest of who is where, not a history, and `Share::presence` sends it whenever it changes: on a join, a leave, a drop, an expel, the host's `path`, `slide` or `stage`, a viewer's `at`, and a resume. Each viewer gets a `presence` message with the host as a `Peer`, `hostPath`, every viewer in join order with their `path`, `you` (the receiving viewer's own id), and the host's `slide` and `stage` when it has them. The host gets `RelayToHost::Presence {viewers}` at the same moments, which its app turns into a `presence` for the host's own tab ([sharing.md](sharing.md)).

### Viewer paths

A viewer says which document it is on with an `at {path}` frame. The relay handles `at` itself and never forwards it to the host's engine. `Relay::viewer_at` keeps the path only if `clean_share_path` accepts it: relative, with no `..`, no backslash, no leading `/`, at most 1024 bytes (`MAX_PATH_LEN`), and joined again without empty or `.` parts. A path the viewer is already on is skipped. Any other is stored at once, so the viewer's pointer and ink there count from that moment and it is sent the document's kept strokes; only the telling is thinned. If everyone was told where this viewer is less than 250 ms ago (`AT_MIN_GAP`, four a second), a timer sends presence when the gap is over, with wherever the viewer is by then (`announce_at`), so a viewer flicking through files cannot flood everyone with presence. A missing or rejected path changes nothing. The check is the spec's anti-goal in code: a viewer's report must not reveal a path the host did not share.

### The host's slide and canvas

`slide {path, index}` says which slide of which deck the host is on, and `stage {docPath, blockHash}` which block or file canvas the host has open large; each without a value means none. The relay keeps the latest of each on the share and carries them in every `presence`, so a viewer who joins late, or opens the deck later, lands on the host's slide and knows which block the host is looking at. A `path`, `slide`, `stage` or `pointer` from the host that names a path or hash over 1024 bytes is ignored whole.

### Pointers

Pointers are forwarded and forgotten. A host `pointer` goes to the viewers whose path is the pointer's document, as a `pointer {peer: "host", pointer}` server message; a pointer without a value (it left) goes to every viewer. A viewer's `pointer` frame is handled by `Relay::viewer_pointer` and is accepted only on the document that viewer last reported with `at`, with a path and block hash of at most 1024 bytes. Frames closer together than 50 ms (`POINTER_MIN_GAP`, twenty a second) are dropped, except a gone pointer, which always goes through so it does not linger on the others' screens. It is sent to the other viewers on that document, never back to its sender, and to the host as `RelayToHost::Pointer` only when the host is connected and its queue is at least half free. The code gives the reason: a pointer is never buffered for a host that is away, and a burst of them must never fill the queue so that the next real frame marks the host behind.

Every pointer and stroke to a viewer goes out with `offer_drop`: when the viewer's queue is full the frame is dropped, and the viewer is neither marked behind nor dropped. Presence traffic must never slow file traffic.

### Ink

Everyone draws. A peer's `ink {stroke}` goes to the viewers on the stroke's document as `ink {peer, stroke}`, never back to the sender. Every stroke must pass `stroke_ok`, whoever drew it: an id, path and hash of at most 1024 bytes, a colour of at most 32 bytes (`MAX_COLOR_LEN`), a width above zero and at most 64 (`MAX_STROKE_WIDTH`), and at most 4096 points from a viewer (`MAX_STROKE_POINTS`) or four times that from the host (`MAX_HOST_STROKE_POINTS`); one out of bounds is dropped. A viewer's ink is handled by `Relay::viewer_ink` and accepted only on the document it last reported with `at`, and no more than one finished stroke per 50 ms (`INK_MIN_GAP`). It reaches the host as `RelayToHost::Ink` only while the host is here with half its queue free, like a pointer: ink is never buffered for an away host and never marks it behind. A host that comes back on a new link is sent the viewers' kept strokes instead (`send_kept_to_host`); its own it still has. When a stroke is sticky the relay keeps it with who drew it, per (document, block), within hard totals (`Share::keep`): at most 128 strokes on a canvas (`MAX_STICKY_STROKES`) and 192 on a document (`MAX_DOC_KEPT`), everyone's together; at most 100 for one viewer (`MAX_VIEWER_KEPT`) and 128 for all viewers together, here or gone (`MAX_VIEWERS_KEPT`), across the share; and at most 50 canvases with the host's strokes (`MAX_STICKY_CANVASES`, the oldest of them going whole). The totals are fractions of the 256-frame queue, so a document's kept strokes fit an arriving viewer's queue and the viewers' fit a returning host's. Room is made by dropping the oldest stroke that is not the host's, and the host's own oldest only for the host: a viewer's stroke is not kept where the host's fill the canvas or the document. When a viewer's `at` lands on a document, `send_kept` sends that viewer the kept strokes of every canvas on it, each with its `peer`, so a viewer arriving late sees what everyone left; a viewer too far behind to take them all is dropped rather than left showing a canvas with strokes missing. Fading strokes are forwarded and not kept. `inkUndo {docPath, blockHash, strokeId?}` removes the sender's stroke by id (or its last kept one on the canvas) and `inkClear` removes all of the sender's, or every peer's when the host clears: a viewer's id changes when it reconnects, so only the host can always wipe a canvas. Both are passed on with the `peer` and, for undo, the `strokeId`, so every page takes back the same strokes. Kept strokes last as long as the share, grace included, and go with it.

A stroke is also shown while it is drawn. `inking {stroke}` carries the points added since the sender's last frame for that stroke id (from a viewer at most 256, `MAX_INKING_POINTS`, and at most one frame per 30 ms, `INKING_MIN_GAP`, or the frame is dropped); the relay passes it to the viewers on the document with `offer_drop`, to the host only with half its queue free, and keeps nothing. The finished `ink` that follows replaces it on every screen.

### Names

When the relay named a viewer who came without a name, the viewer's page saves that name in `localStorage` (`leaf.share.name`) and sends it in later hellos.

## Ending, expelling, and leaving

The host's `end` removes the share at once: each viewer gets `shareStatus {state: "ended", reason: "host"}` and a close, and the id is free.

The host can expel one viewer by sending it `shareStatus {state: "ended"}` in `toViewer`. The relay delivers it, closes that viewer's socket, removes the viewer, tells the host `left`, and sends presence to the rest. The host does this when a viewer asks for a path outside the share (`reason: "forbidden-path"`).

A viewer whose socket closes is removed, the host hears `left`, and the others get presence.

## Grace and resume

A host link can drop without `end`: the socket closes or errors, the host misses a pong (it has 10 seconds, `PONG_WITHIN`, after each ping), or its outgoing queue overflows. In each case `begin_grace` runs:

- The share stays, but with no host. Every viewer gets `shareStatus {state: "reconnecting"}`.
- Raw fetches in flight end with an error, since a returning host knows nothing of them.
- A timer starts for the grace period (`LEAF_RELAY_GRACE`, 60 seconds by default).
- Messages viewers send while the host is away are buffered per viewer, the newest 64 each (`BUFFER_PER_VIEWER`); older ones are dropped.
- New viewers can still join; they are told `reconnecting` straight away, and their `joined` and hello wait in the buffer.

A host that comes back sends `share` with `resume {id, hostKey}`. If the key verifies and the share is still in grace, the relay cancels the timer, attaches the new link, sends `shared` (listing the share's current viewers, so the host can drop sessions for any it no longer should hold), then replays the buffered frames in viewer join order before anything else queued, and tells viewers `live` and presence. It also forgets the host's path, slide and canvas: what the host had open when its link went may be closed by now, and the host says again what it has. If the old link is somehow still attached (the host came back on a new network before the relay noticed the old link drop), the new link takes over and the old one is closed.

If the timer runs out first, the share is removed and each viewer gets `shareStatus {state: "ended", reason: "host-gone"}` and a close.

The host's side retries on its own with backoff of 1, 2, 4, then 8 seconds, and treats 40 seconds without hearing from the relay as a dead link, short enough to resume inside the default grace; [sharing.md](sharing.md) covers that and how a closed tab can take its share back.

## Raw fetches

Images, media, and other files too large to send inline reach viewers over plain HTTP at `/s/<id>/raw/<path>`, so the browser can stream them, seek in them with `Range`, and cache them as it would any URL. The relay has no bytes of its own, so it asks the host:

1. `share_raw` refuses a cross-site request, checks the join limit, then calls `Relay::start_fetch_when_free`. No such share is 404 (and counts as a miss); a share in grace is 503 with `Retry-After: 5`. A share already running `MAX_FETCHES` (8) fetches does not refuse the next one: it waits for a slot, up to 15 seconds (`FETCH_HEAD_TIMEOUT`), and only then answers 503 with `Retry-After: 5`. The code gives the reason: a page with many pictures asks for more than eight at once, and an `<img>` that is refused is never asked for again.
2. The relay sends the host `fetch {req, path, range}` with a fresh per-share `req` number.
3. The host answers `fetched {req, status, headers}`. If that doesn't come within another 15 seconds (the same `FETCH_HEAD_TIMEOUT`) the client gets 504; if the host goes away first, 502.
4. The body follows as binary frames for `req`, streamed to the client as they come, and an empty frame ends it. If no frame arrives for 30 seconds (`FETCH_IDLE_TIMEOUT`) the body ends with an error, as it does if the stream closes without that empty frame. A client that takes none of the body for 60 seconds (`FETCH_STALL_TIMEOUT`) has its fetch cut and its slot freed (`watch_for_stall`); a paused video is cut too, and the player asks again, by range, on play.

Only five of the host's headers are passed on: `Content-Type`, `Content-Range`, `Content-Length`, `Accept-Ranges`, and `Cache-Control`. The relay always adds `X-Content-Type-Options: nosniff`, and adds `Content-Security-Policy: sandbox; default-src 'none'` (`RAW_SANDBOX` in `http.rs`) unless both the host's content type and the path's own type are inert (`http::inert`): an image other than SVG, audio, video, `application/pdf` or `text/plain`. Every other type (HTML, SVG, any XML, whatever is new tomorrow) is sandboxed; an SVG still draws in an `<img>`, where a response's policy does not apply. A `Content-Type` that is not exactly one `type/subtype` is not passed on at all: the response goes out as `application/octet-stream` with `Content-Disposition: attachment`, sandboxed. The reason is in the code: these bytes are served on the relay's origin, which also runs the viewer page, so a shared HTML or SVG file must not be able to act as that page.

When the HTTP side is done with a fetch (the client left, the head never came, or the body finished), a `FetchGuard` drops and frees it, and the host hears `cancel` if it hadn't finished. Frames that arrive later for a closed `req` are dropped.

### Backpressure

A viewer on a slow connection must not make the host link, which every viewer of the share depends on, wait. Each fetch's body sits in a bounded queue of 96 chunks (`FETCH_CHUNKS`, so at most 24 MiB at 256 KiB a chunk):

- When 16 chunks are waiting (`PAUSE_AT`), the relay sends the host `pause {req}`, and the host stops reading that file.
- When the client's reader has drained it to 8 (`RESUME_AT`), the relay sends `resume {req}`.
- A host that keeps sending anyway until the queue is full has that fetch cut off with `cancel`, rather than stalling the link for everyone. The room between the two marks is for what a host that obeys has already sent when `pause` reaches it: the 32 messages of its out-queue, the chunk in its hand, and as many again in the sockets between.

## Queues and drop rules

All share state sits behind one mutex in `Relay`, and every transition is synchronous (`relay/share.rs`). Each socket has its own task and a bounded outgoing queue of 256 frames (`QUEUE_FRAMES`) that the state feeds with `try_send`, so nothing awaits while the lock is held and the frames for one socket keep their order. A socket whose queue is full is not waited for:

- A viewer that falls that far behind is dropped as if it had left: the host hears `left` and the others get presence.
- A host that falls that far behind is treated as dropped, and its share goes into grace. Its frames are kept in the per-viewer buffer, so nothing is lost if it resumes in time.

Pointers and strokes are the exception: they are offered with `offer_drop` and simply dropped for a full viewer queue, and a viewer's pointer reaches the host only while the host's queue is at least half free (see Presence above).

What a viewer has forwarded to the host is metered, so only the relay's own frames can ever fill the host's queue. `Relay::from_viewer` takes one token from the viewer's bucket for each message it forwards: 400 at once (`FORWARD_BURST`), refilled at 40 a second (`FORWARD_PER_SEC`). A viewer with none left is closed with code 1008, `too many messages`. Forwarded messages also never go into the last quarter of the host's queue (`HOST_RESERVE`, 64 frames), which is left for what the relay itself must tell the host (who joined and left, presence, fetches); a viewer whose message would is closed with 1013, `the host is busy`. Either way the viewer's page connects again. `at`, pointers and ink are handled by the relay and take no tokens.

`Relay::settle` finishes each change: it drops the viewers whose queues were full, sends presence again, and repeats until no queue overflowed, then starts grace if the host's queue did. The unit tests at the end of `share.rs` exercise both cases.

## Limits

| Limit                             | Value                                                    | Where                                                                                     | What happens                                                            |
| --------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Viewers per share                 | 100                                                      | `share::MAX_VIEWERS`                                                                      | The next join gets "this share is full"                                 |
| Raw fetches per share             | 8 at once                                                | `share::MAX_FETCHES`                                                                      | The next waits up to 15 s for a slot, then 503 "too many files at once" |
| Raw body queue                    | 96 chunks                                                | `share::FETCH_CHUNKS`                                                                     | The fetch is cut off with `cancel`                                      |
| Raw client taking nothing         | 60 s                                                     | `FETCH_STALL_TIMEOUT`                                                                     | The fetch is cut and its slot freed                                     |
| Outgoing queue                    | 256 frames                                               | `share::QUEUE_FRAMES`                                                                     | The socket is dropped (viewer) or goes into grace (host)                |
| Buffer while away                 | 64 per viewer                                            | `share::BUFFER_PER_VIEWER`                                                                | The oldest frame is dropped                                             |
| Viewer frame                      | 1 MiB                                                    | `MAX_VIEWER_FRAME`                                                                        | The socket is closed                                                    |
| Host frame                        | 4 MiB                                                    | `MAX_HOST_FRAME`                                                                          | Room for a file at leaf's 2 MiB inline limit, base64'd, in its envelope |
| First frame                       | 10 s                                                     | `FIRST_FRAME_TIMEOUT`                                                                     | The socket is closed                                                    |
| Ping / pong                       | 25 s / 10 s                                              | `PING_EVERY`, `PONG_WITHIN`                                                               | A host that misses its pong is treated as dropped                       |
| Unknown ids per address           | 10 per 60 s                                              | `limits::MAX_FAILURES`, `WINDOW`                                                          | Viewer joins, share health and raw fetches get 429                      |
| Viewer's forwarded messages       | 400 at once, 40 per second                               | `share::FORWARD_BURST`, `FORWARD_PER_SEC`                                                 | The viewer is closed with 1008                                          |
| Host queue kept from viewers      | 64 frames                                                | `share::HOST_RESERVE`                                                                     | A viewer whose message would go there is closed with 1013               |
| Viewer `at`                       | one telling per 250 ms                                   | `share::AT_MIN_GAP`                                                                       | The path is kept at once; presence waits for the gap                    |
| Viewer pointer                    | one per 50 ms                                            | `share::POINTER_MIN_GAP`                                                                  | Faster frames are dropped (a gone pointer always passes)                |
| Path, hash or stroke id           | 1024 bytes                                               | `share::MAX_PATH_LEN`                                                                     | The message is ignored, a viewer's or the host's                        |
| Name                              | 64 characters                                            | `share::MAX_NAME_CHARS`                                                                   | A longer name is cut                                                    |
| Stroke                            | 4096 points (host 16384), colour 32 bytes, width 64      | `share::MAX_STROKE_POINTS`, `MAX_HOST_STROKE_POINTS`, `MAX_COLOR_LEN`, `MAX_STROKE_WIDTH` | The stroke is dropped                                                   |
| Viewer ink                        | one stroke per 50 ms; `inking` 256 points, one per 30 ms | `share::INK_MIN_GAP`, `MAX_INKING_POINTS`, `INKING_MIN_GAP`                               | The frame is dropped                                                    |
| Kept sticky ink                   | 128 per canvas, 192 per document                         | `share::MAX_STICKY_STROKES`, `MAX_DOC_KEPT`                                               | The oldest stroke that is not the host's is dropped                     |
| Kept ink of viewers               | 100 for one, 128 for all                                 | `share::MAX_VIEWER_KEPT`, `MAX_VIEWERS_KEPT`                                              | The oldest of that viewer's, or of any viewer's, is dropped             |
| Canvases with the host's kept ink | 50                                                       | `share::MAX_STICKY_CANVASES`                                                              | The oldest canvas is dropped                                            |

The join limit in `relay/limits.rs` counts an address that keeps asking for share ids that don't exist, which is what guessing looks like. A miss counts once per address and id per window: a page that keeps asking for one ended share learns nothing new from the same id again and again, while walking the id space takes distinct ids. (Today's page stops asking once it is told the share is unknown.) Addresses whose misses have all aged out are dropped from the map so it cannot grow without bound.

The address is the TCP peer, or with `LEAF_RELAY_TRUST_PROXY` set, the last hop of `X-Forwarded-For`: the one the proxy appended. Earlier hops are the client's own say-so, and without a trusted proxy the header is ignored entirely, so a client cannot spoof its way past the limit.

## Configuration

The relay reads leaf's usual configuration (flags, then the environment, then a `.env` in the working directory; see [core.md](core.md)) for where to listen and how to log, and four variables of its own in `relay::run`:

| Variable                         | Default                | What it does                                                                                                                                                                                                                                                       |
| -------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PORT` / `-p`, `--port`          | `4321`                 | The port to listen on. Unlike `leaf serve`, the relay does not fall back to a free port: a busy port is an error and exit code 1.                                                                                                                                  |
| `HOST` / `-H`, `--host`          | `0.0.0.0`              | The address to bind. For `relay start` the default is all interfaces, because a relay is a server for others and Heroku sets only `PORT`; an explicit `HOST` still wins.                                                                                           |
| `LEAF_RELAY_PUBLIC_URL`          | `http://<host>:<port>` | Where viewers reach the relay; the base of `webUrl` and `appUrl`, and of each viewer's `rawBase`. Set it in any real deployment: the fallback with the default host is `http://0.0.0.0:4321`, which no viewer can open, and the relay warns at startup without it. |
| `LEAF_RELAY_SECRET`              | 32 random bytes        | The key for host keys. Without it the relay warns at startup, and hosts lose their links when it restarts.                                                                                                                                                         |
| `LEAF_RELAY_GRACE`               | `60`                   | Seconds a share waits for its host to come back. Anything but a whole number of seconds exits with code 2.                                                                                                                                                         |
| `LEAF_RELAY_TRUST_PROXY`         | off                    | Trust the last `X-Forwarded-For` hop for the client address. Read as leaf reads booleans: anything but `false`, `0`, `no`, `off`, or empty is on. Only behind a proxy that appends the header, as Heroku's router does.                                            |
| `LOG_LEVEL` / `-l`, `LOG_FORMAT` | `warn`, `text`         | As for the rest of leaf.                                                                                                                                                                                                                                           |

`LEAF_RELAY_URL` is the other end: the app's setting naming the relay its Share button uses. The app reads it; the relay does not.

The app's own memory of closed shares (`RecentShares`, see [sharing.md](sharing.md)) keeps them for a fixed 60 seconds, matching the relay's default grace. A relay configured with a different `LEAF_RELAY_GRACE` does not change that; this is what the code does, and whether the two should be linked is not stated.

## Deployment

The relay is the ordinary `leaf` binary, so any build of leaf can run one. The repository carries what a platform needs:

- `Dockerfile` builds in three stages: the UI with Node 22 (`npm run build` for `@leaf/protocol` and `@leaf/ui`), then the binary with `cargo build --release -p leaf-app` on `rust:1-bookworm`, then a `debian:bookworm-slim` image running `leaf relay start`. Its comments explain the WebKit and GTK packages in both later stages: `leaf-app` links the Tauri window libraries even though the relay never opens a window, so the runtime image needs the shared libraries the binary loads at startup. The last stage runs as a system user of its own (`leaf`), since the relay needs no privileges and writes no files. `.dockerignore` keeps build output and `node_modules` out of the context.
- `heroku.yml` points Heroku's container stack at that `Dockerfile` for the `web` process.
- `Procfile` (`web: leaf relay start`) is for platforms that build from source instead.
- `docker-compose.yml` is not the relay; it runs a local PlantUML server for development.

On Heroku the `README.md` gives the steps: create the app, `heroku stack:set container`, set `LEAF_RELAY_SECRET` (for example from `openssl rand -hex 32`), `LEAF_RELAY_TRUST_PROXY=1` and `LEAF_RELAY_PUBLIC_URL=https://<app>.herokuapp.com`, and push. Locally, `LEAF_RELAY_PUBLIC_URL=http://localhost:4321 leaf relay start` and then `LEAF_RELAY_URL=http://localhost:4321 leaf open docs/` shares through it.

The relay holds everything in memory, so it runs as a single process; there is no shared state for a second instance to read. Behind TLS the host link is `wss://`, since the host turns the relay URL's `https://` into `wss://…/host` (`sharing.rs`).

On SIGINT or SIGTERM the relay forgets every share without a grace period and stops. Hosts then reconnect with backoff, and once a relay with the same secret is listening again they resume under their old ids; viewers' pages reconnect on their own and rejoin.

## Logging

The relay logs through `crate::log` like the rest of leaf: one event per line on stdout, text or JSON. Its URL is printed with `println!` at startup, so it shows at every log level, as serve mode's does. Every share event carries the `share` id as a field.

The default level is `warn`, which shows only trouble: hosts refused (`host refused`, with the code), foreign origins, addresses over the join limit, `viewer fell behind; dropped`, `host fell behind; treating it as dropped`, `host missed its pong`, `host did not answer a fetch`, `host went quiet mid-body`, `raw client fell behind; fetch cut off`, `raw client stopped reading; fetch cut off`, `raw fetch gave up waiting for a slot`, `viewer closed` (with the reason, for one over its allowance), invalid messages, and the warnings for a missing secret or public URL. Run with `LOG_LEVEL=info` to see the life of each share: `relay listening`, `shared`, `viewer joined` and `viewer left` with the count, `host away; waiting`, `host resumed`, `ended by the host`, `host did not come back; share ended`, and `shutting down`. `debug` adds each raw fetch, pause, resume, and cancel, and host messages the relay ignores or finds out of bounds.

## From `leaf relay start` to a viewer reading

1. `leaf relay start` parses configuration, binds `HOST:PORT`, builds the router, logs `relay listening`, and prints its public URL.
2. Someone runs the app with `LEAF_RELAY_URL` set; the tab's title row shows a Share button. They press it.
3. The app opens a WebSocket to `<relay>/host` and sends `share` with its protocol versions, the host's name (`LEAF_NAME`, `USER` or `LOGNAME`), the tab's root, and mode `read-only`.
4. The relay checks the versions, picks a fresh three-word id, stores the share, and answers `shared` with the id, the host key, `https://<relay>/s/<id>` and `leaf://relay/<relay>/s/<id>`. The app keeps the key and shows the links in the Share menu.
5. The host copies the web link to someone, who opens it in a browser. The relay serves the reader page under `/s/<id>`.
6. The page opens `/s/<id>/ws`. The relay checks the origin, the join limit, and that the share exists, then waits for the page's `hello`.
7. The relay gives the viewer an id and a colour, sends the host `joined` and the hello as `fromViewer`, and sends everyone presence, the host included.
8. The host opens an engine session for the viewer, answers the hello with a `welcome`, and sends it back in `toViewer`. The relay adds the share's info, takes out preferences, points `rawBase` at itself, and delivers it.
9. The page asks for the tree and a document; each message goes to the host as `fromViewer`, the host checks it is allowed and inside the share, and the engine's replies come back as `toViewer`. When the file changes on the host's disk, the engine's `changed` push follows the same way.
10. The page also sends `at` with the document's path. The relay checks and records it, sends everyone presence (the avatars on that file in every tree move), and sends the viewer the sticky strokes kept for that document.
11. The document has an image. The browser requests `/s/<id>/raw/pics/a.png`; the relay sends the host `fetch`, the host answers `fetched` and streams the file in binary frames, and the relay streams them to the browser.
12. The host switches documents; the app sends `path`, and every viewer's banner says what the host is reading.
13. The host opens a deck. The app sends `slide`; the relay keeps it and sends presence, and a viewer on that deck moves to the host's slide.
14. The host opens a diagram large and draws on it. The app sends `stage`, then the host's coalesced `pointer` positions and each finished `ink` stroke; the relay keeps the canvas in presence, sends pointer and ink to the viewers on that document, keeps the sticky strokes, and passes the viewers' own pointers on that document to each other and to the host.
15. The host chooses End session. The app sends `end`; the relay tells every viewer the share ended and frees the id.

## Troubleshooting

**The app has no Share button.** The app has no relay: set `LEAF_RELAY_URL` (or `--relay-url`) where the app reads its configuration.

**Viewers get links to `0.0.0.0` or the wrong host.** `LEAF_RELAY_PUBLIC_URL` is unset or wrong. The links in `shared` and each viewer's `rawBase` are built from it.

**Sharing fails with a message about the leaf protocol.** The app and the relay are different versions of leaf. The relay refuses any host whose `protocol` or `relayProtocol` differs from its own; update whichever is older.

**Hosts lose their links whenever the relay restarts or redeploys.** `LEAF_RELAY_SECRET` is unset, so each start uses a new random secret and old host keys fail with `bad-key`. Set a fixed secret.

**Viewers see "Reconnecting to …" for a while, then the share ends.** The host link dropped and didn't come back within the grace period. Look for `host away; waiting` and `host missed its pong` or `host fell behind` at `info` and `warn`. A host on a slow upstream link can fall 256 frames behind; that is treated as a drop. Viewers' own messages stop short of the last quarter of the host's queue, so busy viewers are closed with 1013 and reconnect rather than push the host over.

**Viewers get 429 "too many tries".** Their address asked for ten different unknown share ids within a minute. Behind a proxy without `LEAF_RELAY_TRUST_PROXY`, every viewer has the proxy's address, so one person mistyping links can lock out everyone; set it when the proxy appends `X-Forwarded-For`, and never otherwise.

**A viewer's socket is refused with 403 "forbidden origin".** The page that opened `/s/<id>/ws` isn't on the relay's own origin, or a proxy rewrites `Host` so it no longer matches the browser's `Origin`.

**Images or media fail to load for viewers.** Check the raw responses: 503 means the host is reconnecting, 504 means the host didn't answer `fetch` within 15 seconds, 503 with "too many files at once" means eight fetches were already running for the share and no slot came free within 15 seconds, 429 means the address is over the join limit, and 403 "cross-site request" means another site's page asked. A body that ends early with `host went quiet mid-body` means the host stopped sending for 30 seconds; `raw client stopped reading` means the browser took nothing for 60.

**No avatars, no slide following, no pointers.** The relay is older than presence and lists no `presence` capability in `shared`, so the host sends none of it. Update the relay; files still work either way.

**A viewer page keeps reconnecting to a share that ended.** It shouldn't: `WsSource` stops on an `ended` status, a full share, a protocol refusal, or the 4404 close of an unknown share, and the page says which. Repeated asks for that one id count as a single miss, so an older page that keeps trying doesn't trip the join limit.

**A viewer's page drops and reconnects while it works.** Look for `viewer closed` at `warn`: `too many messages` is a viewer over 400 forwarded messages at once or 40 a second, and `the host is busy` is a host whose queue is nearly full.

## Tests

`crates/leaf-app/tests/relay.rs` drives a real relay over sockets and HTTP: ids and URLs, the patched welcome, version refusal, expelling, ending, grace and resume with buffered replay, a host replacing its own link, a restarted relay accepting the same key, the viewer cap, silent and oversized sockets, the join limit with and without a trusted proxy, raw fetches with cancel, pause and resume, header filtering, the sandbox on every type that is not inert, a content type that is not one type becoming a download, a request past the cap waiting for a slot, a client that stops reading losing its fetch, cross-site requests refused, the page refusing to be framed, and a host going quiet mid-body. The unit tests in `relay/share.rs` cover presence: `at` reaching everyone and the host, an `at` outside the share ignored, an `at` stored at once with only its announcement thinned, the slide and canvas reaching a late viewer and forgotten on a resume, pointers reaching only the viewers on a document and dropped rather than queued for a full viewer, the bounds on names, paths and strokes, the kept ink totals, and a flooding viewer closed without the host ever marked behind. `crates/leaf-app/tests/sharing.rs` runs the host link against a real relay and engine. The unit tests in `relay/share.rs`, `relay/hostkey.rs`, `relay/limits.rs` and `relay/words.rs` cover the drop rules, keys, limits and the word list.
