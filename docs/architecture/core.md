# The core: `leaf-core`

`crates/leaf-core` holds everything leaf knows about a folder of documents and nothing about how those documents reach a screen. Its crate comment says it plainly: nothing in here knows about sockets, windows, or HTTP. The Tauri app, serve mode, and the sharing host in `crates/leaf-app` all sit on top of it and supply the transport (see [app.md](app.md)). The messages it reads and writes are the types in `crates/leaf-protocol`, described in [protocol.md](protocol.md).

```text
          leaf-app (windows, WebSocket, share host)
                 │ connect / handle / pushes
                 ▼
  ┌──────────────────────── Engine ────────────────────────┐
  │ sessions, hello, subscriptions, fan-out of changes      │
  └───────┬─────────────────────┬──────────────────┬───────┘
          │ Source trait        │ PreferencesStore │ feed_change
          ▼                     ▼                  │
     DiskSource            preferences.json     Watcher ◄── notify (OS events)
  paths · ignore · classify · git                  └── Ignorer
```

## The engine and sessions

`Engine` in `crates/leaf-core/src/engine.rs` is the transport-free heart. A window, a WebSocket, and a relay peer are all just sessions to it; whatever delivers the messages is someone else's problem. A transport calls `connect` to get a `SessionId`, passes each incoming `ClientMessage` to `handle`, which returns the replies in order, and calls `disconnect` when it is done. Every reply is stamped with `in_reply_to` set to the request's id.

The first message of a session must be `hello` with the engine's `PROTOCOL_VERSION`. Anything else, or a different version, earns a `bad_request` error and marks the session closed; from then on `handle` returns nothing and `is_closed` tells the transport to drop it. The `welcome` reply carries the source's root and capabilities, the `EngineConfig` values the page needs (PlantUML, mention and topic URLs, `max_entries`, the relay URL), a fixed local participant named "You", and the stored preferences. When `EngineConfig::raw_base` is set, the capabilities advertise it so the page fetches file bytes from the app's own URLs instead of the default `/raw/` path.

The other requests map one to one onto `Source` methods: `list` becomes `tree`, `read` becomes `file`, `search` becomes `matches`, `search_text` becomes `text_matches`, and `blame` becomes `blame_hunks`. A `preferences` message is merged into the store and gets no reply. Search results are capped at `max_entries` and text search at 200 lines, whatever limit the client asks for. The presence frames (`at`, `slide`, `stage`, `pointer`, `ink`, `inking`, and ink's undo and clear) are accepted and answered with nothing, because presence is the relay's and the page's business (see [sharing.md](sharing.md)).

Pushes travel separately. `subscribe` and `unsubscribe` edit a session's set of paths; a session is subscribed to a path when it named that path, a folder containing it, or `""` for everything. `feed_change` takes a `ChangeEvent` and sends a `changed` message, addressed by `SessionId`, on a broadcast channel to every greeted, open session subscribed to the path or, for a rename, to its old path. Transports read that channel through `pushes()` and forward only their own session's messages. In `crates/leaf-app/src/serve.rs`, `build_engine` wires a `DiskSource`, a `PreferencesStore` at `<config_dir>/preferences.json`, and a `Watcher` whose events it feeds to `feed_change`; app windows on the same folder share one engine and one watcher.

## Sources

`crates/leaf-core/src/source.rs` defines the `Source` trait, the seam between where bytes come from and everything else. It requires `root`, `capabilities`, `list`, `read`, and `search`, and gives defaults for the rest: `search_text` finds nothing, `blame` has no history, `hides` hides nothing, and `locate` reports `unsupported`. `hides` exists so a transport serving others, such as a shared tab, can refuse an ignored path before asking for it; `locate` lets a transport stream a file's bytes from disk without reading them through `read`. `FileData`, `Blame`, and `SourceError` (an `ErrorCode`, a message, and an optional path) are the trait's currency. The shared `text_hits` helper returns lines containing a lowercase needle and cuts long lines to a 200-character window that starts 60 characters before the match, counting characters rather than bytes because lowercasing can shift byte offsets.

`DiskSource` in `crates/leaf-core/src/disk.rs` is the only implementation today, and the only module that touches the filesystem on behalf of the protocol. Its target is a folder or a single file; for a file, the root is the parent folder, `list("")` returns just that file, and the file is never hidden from itself by the ignore rules. Listings are one level deep, folders first, sorted case-insensitively, with `has_children` computed against the ignore rules. Symlinks are followed only when they stay inside the root. Because a case-insensitive volume or an in-root symlink can give a file a different name from the one asked for, a path is hidden when either the requested name or its real name is ignored.

`read` classifies the file, sniffs the first 8 KiB of anything classified as binary to see whether it is really text, and looks up its last git commit. Markdown and text under `max_inline_bytes` come back as UTF-8; other small files ride along as base64 so a client with no HTTP path can still show them; anything larger has no inline content and the client fetches it by URL. The engine builds that URL by percent-encoding each path segment onto the raw base.

## Search

`DiskSource::search` walks the tree breadth first through `list`, so ignore rules apply, and matches entries whose path contains the query's characters in order (a subsequence match). `search_text` walks the same way, skips files over 1 MiB as logs or data rather than documents, skips files whose first 8 KiB do not look like text, and takes at most five lines per file so one noisy file cannot fill the results. Both stop after visiting `max_entries` entries or reaching the limit.

## Paths and classification

`crates/leaf-core/src/paths.rs` enforces confinement. Every protocol path is relative to the root with `/` separators, and `resolve_inside` refuses a NUL byte as invalid and an absolute path, a `..` segment, or a symlink that leaves the root as outside. For a path that does not exist yet, it resolves the nearest existing ancestor through symlinks and checks that. `parent_of` gives a protocol path's parent.

`crates/leaf-core/src/classify.rs` maps a path to a kind (which viewer shows it), a highlighting language, and a MIME type, without touching the disk. The kinds are `markdown`, `image`, `media`, `pdf`, `text`, and `binary`; the extension table mirrors the one the UI's viewers were built against (see [ui.md](ui.md)) and includes leaf's own `.chart`, `.marp`, `.three`, `.sketch`, and `.d3` files. Extensionless names such as `Dockerfile` and `Makefile` have their own table. `looks_like_text` accepts valid UTF-8 with no NUL bytes and no more than 5 percent stray control characters.

## Ignore rules

`Ignorer` in `crates/leaf-core/src/ignore.rs` combines `always` patterns, which apply everywhere, with each directory's `.gitignore`, read lazily, cached, and scoped to that directory, so a nested `.gitignore` sees paths relative to itself. Only real directories are remembered, since a path can name any number that don't exist. A bad pattern is treated as a configuration mistake and skipped rather than crashing. Paths outside the root are always ignored and never an error, so the watcher can safely ask about anything the OS reports.

## Watching

`Watcher` in `crates/leaf-core/src/watch.rs` turns raw `notify` events into protocol-shaped `ChangeEvent`s on a broadcast channel. It drops ignored paths; for a deleted path, which can no longer say whether it was a folder, it asks the ignore rules both ways so a folder-only rule like `build/` still hides it. Events are debounced per path for 60 ms, widened to 200 ms when a create or delete is pending because the other half of a rename can trail by about 100 ms, and never held longer than 500 ms from the first event of a batch. Within a batch a create after a modify stays a create, and a delete wins.

When a batch closes, `fold` pairs deletes with creates into `renamed` events carrying `from`, but only when unambiguous: first by matching basename (a move), then by a single delete and a single create in the same folder (a rename in place). When the deleted half looks temporary (a dotfile, a `~`, `.tmp`, `.swp`, or `.bak` suffix, or an all-digit name), the pair is an editor's safe-write save and is reported as a plain `modified` on the real path. On macOS, which coalesces a file's event history, a file born before watching started keeps reporting "created"; the watcher checks its birth time and calls it `modified`. `SETTLE_MS` is declared beside the other timings, but nothing in `src` uses it.

## Git info and blame

`GitInfoProvider` in `crates/leaf-core/src/git.rs` shells out to `git` as the person's own checkout would, and treats any failure (no git, not a repository, an untracked file, a timeout) as "no info". `last_commit` runs `git log -1` for a file with a three-second timeout; `blame` runs `git blame --incremental` with ten seconds, and `parse_incremental` returns hunks in line order, merging neighbours from the same commit and marking the all-zero commit as uncommitted. Both are cached per path and modification time. The repository root and the `origin` remote are looked up once, and `remote_to_web_url` turns scp-style, `ssh://`, and credentialed `https://` remotes into a plain `https://host/owner/repo` link for commits. Whether a share's viewers see this history is decided in the app, not here (see [sharing.md](sharing.md)).

## Configuration

`crates/leaf-core/src/config.rs` loads configuration 12-factor style: flags beat the environment, which beats a `.env` file in the working directory, which beats defaults. `load` takes argv, the environment as a map, and the working directory as arguments and never reads the process environment globally, so tests and the app stay deterministic. It returns a `Config` and a `Sources` struct recording where each value came from (`Default`, `Dotenv`, `Env`, or `Flag`), because callers need to tell an explicit value from a default; `crates/leaf-app/src/main.rs`, for example, substitutes its own idle timeout for `open` only when the setting is still the default.

The commands are `open` (the default), `serve`, `share`, and `relay start`, plus `-h`/`--help` and `-V`/`--version`. The target defaults to `.`, must exist, and is canonicalized. Errors name the variable and where its value came from.

| Setting            | Environment             | Flag                            | Default                                        |
| ------------------ | ----------------------- | ------------------------------- | ---------------------------------------------- |
| `host`             | `HOST`                  | `-H`, `--host`                  | `127.0.0.1` (`0.0.0.0` for `relay`)            |
| `port`             | `PORT`                  | `-p`, `--port`                  | `4321`                                         |
| `log_level`        | `LOG_LEVEL`             | `-l`, `--log-level`             | `warn` (error, warn, info, debug)              |
| `log_format`       | `LOG_FORMAT`            | `--log-format`                  | `text` (or `json`)                             |
| `plantuml_url`     | `PLANTUML_URL`          | `--plantuml-url`                | unset                                          |
| `relay_url`        | `LEAF_RELAY_URL`        | `-r`, `--relay-url`             | unset (no Share button)                        |
| `open`             | `LEAF_OPEN`             | `-o`, `--open`, `--no-open`     | `true`                                         |
| `ignore`           | `LEAF_IGNORE`           | `-i`, `--ignore`                | `.git,node_modules,.DS_Store`                  |
| `gitignore`        | `LEAF_GITIGNORE`        | `--gitignore`, `--no-gitignore` | `true`                                         |
| `max_entries`      | `LEAF_MAX_ENTRIES`      | none                            | `5000`                                         |
| `max_inline_bytes` | `LEAF_MAX_INLINE_BYTES` | none                            | `2097152` (2 MiB)                              |
| `mention_url`      | `LEAF_MENTION_URL`      | none                            | unset                                          |
| `topic_url`        | `LEAF_TOPIC_URL`        | none                            | unset                                          |
| `config_dir`       | `LEAF_CONFIG_DIR`       | `--config-dir`                  | `$XDG_CONFIG_HOME/leaf`, else `~/.config/leaf` |
| `idle_timeout_ms`  | `LEAF_IDLE_TIMEOUT`     | `--idle-timeout`                | `0` (never)                                    |

The relay binds all interfaces by default because it is a server for others and hosts such as Heroku set only `PORT`. Booleans are false for `false`, `0`, `no`, `off`, or empty; `ignore` is a comma-separated list; `relay_url` loses any trailing `/`; and the idle timeout accepts plain milliseconds or a number followed by `s`, `m`, or `h`.

## Preferences

`PreferencesStore` in `crates/leaf-core/src/prefs.rs` keeps reader preferences in one JSON file so they survive windows, ports, and relaunches. Saves are patches merged into what is stored, behind a lock so two patches cannot interleave their read-merge-write, and written to a temporary file that is then renamed into place. Untrusted input is cleaned field by field rather than discarded whole: unknown fields and invalid values are dropped, a text size outside 50 to 200 percent or a sidebar width outside 160 to 480 pixels is dropped rather than clamped, and link schemes are lowercased, validated, and deduplicated. A corrupt file reads as empty, with a warning, and is replaced on the next save.

## Testing helpers

The `testing` feature, enabled for this crate's own tests through a dev-dependency on itself, exposes `FakeSource` in `crates/leaf-core/src/testing.rs`: a `Source` over an in-memory map of path to text, so engine tests can run without a disk; the feature makes it available to crates built on the core as well, though today only `crates/leaf-core/tests/engine.rs` uses it. The integration tests in `crates/leaf-core/tests/` cover each module. `engine.rs` drives the handshake, replies, search caps, and subscription fan-out; `disk.rs` builds fixtures in a temporary folder, including git repositories, symlinks, and case-variant names; `watch.rs` exercises debouncing, renames, safe writes, and folder-only ignore rules against the real OS watcher; and `config.rs`, `prefs.rs`, `ignore.rs`, `paths.rs`, `classify.rs`, and `git.rs` test their modules directly.
