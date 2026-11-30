# Build and release

leaf is two workspaces in one repository: a Cargo workspace in `crates/` and an npm workspace in `packages/`. The Rust binary embeds the built UI, so every build runs the npm side first and Cargo last. The recipes in the `justfile` encode that order, and CI and the release workflow call the same recipes.

## The justfile

`just` lists every recipe. The short ones are written in the `justfile` itself; the long ones (`bundle`, `package`, `release`, `demo-live`, and the cap on `target/`) are bash scripts in `scripts/` that the recipes call. Every script runs under `set -euo pipefail` from the repository root.

| Recipe           | What it does                                                                                      | Environment                                 |
| ---------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `just setup`     | Checks for node, npm and cargo; `npm install`; creates `.env`; installs Playwright's browsers.    |                                             |
| `just dev`       | Runs `leaf serve` (default `docs/examples`) and Vite on 5173; `-o` opens the browser.             | `PORT` (4321); sets `LEAF_OPEN=false`       |
| `just run`       | Runs the `leaf` CLI from source: `cargo run -q -p leaf-app -- "$@"`.                              |                                             |
| `just test-unit` | Builds the protocol and UI, then runs the Rust and Vitest unit tests.                             |                                             |
| `just test`      | `just test-unit`, `just build`, then the Playwright smoke test on three engines.                  | sets `LEAF_BIN` for the smoke test          |
| `just lint`      | `npm run lint`, `cargo fmt --check`, and clippy with warnings as errors.                          |                                             |
| `just build`     | Protocol, schema export, UI, size budget, the cap on `target/`, the release build, relink, app.   | `LEAF_BUNDLE` (`0`), `LEAF_TARGET_CAP`      |
| `just bundle`    | (macOS) Builds `~/Applications/leaf reader.app` and registers it for `leaf://` links.             | `LEAF_APP`, `LEAF_ICON`                     |
| `just install`   | `LEAF_BUNDLE=1 just build`, then symlinks `target/release/leaf` into a bin directory on `PATH`.   | `LEAF_BIN_DIR`                              |
| `just uninstall` | Removes that link and (macOS) the app.                                                            | `LEAF_BIN_DIR`                              |
| `just clean`     | Deletes `target/`, `dist/` directories and test reports; `just clean-all` adds `node_modules`.    |                                             |
| `just package`   | (macOS) The release app as a `.dmg`, a `.zip` and a `.sha256` in `dist/release/`.                 | `LEAF_TARGETS`, `LEAF_SIGN_IDENTITY`, Apple |
| `just release`   | Bumps the version, runs the checks, commits and tags on main, and pushes.                         |                                             |
| `just demo-live` | Writes made-up traffic into `docs/examples/live/` twice a second for `docs/examples/realtime.md`. |                                             |

`just test-unit` builds the protocol and UI before Cargo because the binary embeds the UI, and runs `cargo test --workspace --release` so tests share compiled dependencies with `just build`: one tree in `target/release`, not two. `just build` builds the whole workspace for the same reason. It exports the JSON Schema because that export is the contract the Rust core is tested against. It runs `packages/ui/scripts/check-entry-size.mjs` so that opening leaf stays fast: the script fails the build when the gzipped scripts and styles `index.html` loads at startup pass 245 kB of JS or 16 kB of CSS, and its comment says to raise the budget only on purpose, with a reason, never to make a build pass. Before Cargo runs, `scripts/cap-target.sh` holds `target/` under `LEAF_TARGET_CAP` gigabytes (6 by default, `0` for no cap): over it, scratch files, the per-architecture trees from `just package`, the debug tree and last the release tree are deleted. If `leaf` on `PATH` is a symlink into this checkout, `just build` points it at the new binary. On macOS it rebuilds the app every time, because the app runs a copy of the binary and Finder and `leaf://` links should open what was just built; `LEAF_BUNDLE=0` skips that.

`just bundle` copies the binary rather than linking it, because macOS knows a running app by where its binary lives. It writes an `Info.plist` with the bundle id `dev.leaf.reader` and the `leaf` URL scheme, and compiles the Icon Composer icon from `crates/leaf-app/icons/app` with Xcode's `actool`, which gives light, dark and tinted looks; without Xcode it uses the light `.icns`. `LEAF_ICON` picks `leaf-mark` (the default), `vein-arrow` or `page`. It touches the bundle afterwards because Finder and the Dock cache icons by its change date, then signs it ad hoc. `--remove` unregisters and deletes the app, and `--no-register` skips claiming `leaf://` links. Outside macOS it prints a note and exits successfully.

`just install` links into `LEAF_BIN_DIR`, or else the first of `~/.local/bin` and `~/bin` on `PATH`; `just uninstall` removes the link and the app. `just dev` hands the server an absolute path and prefixes the two processes' output with `[server]` and `[ui]`. `just demo-live` adds `docs/examples/live/` to git's local exclude list rather than `.gitignore`, because leaf reads `.gitignore` files and would otherwise hide the demo's output from itself.

## The Cargo workspace

`Cargo.toml` makes every directory under `crates/` a member, shares edition 2024, the version and the MIT license through `[workspace.package]`, and shares `serde`, `serde_json`, `tokio` and `tracing` through `[workspace.dependencies]`. The crates are `leaf-protocol` (the message types, with `jsonschema` as a dev dependency), `leaf-core` (config, disk source, watcher, git, preferences and the transport-free engine, with a `testing` feature for in-memory fakes), and `leaf-app` (the `leaf` binary, built on axum, rust-embed and Tauri 2). [core.md](core.md) and [app.md](app.md) describe them.

The profiles come from disk space: debug info for about 400 dependencies (Tauri and the WebKit bindings) made `target/` 9 GB, and nobody steps through this code in a debugger. So `[profile.dev]` sets `debug = false`, and `[profile.release]` sets `strip = true`, `lto = "thin"` and `codegen-units = 4`. The comment does not give a reason for the LTO and codegen settings.

## The npm workspaces

The root `package.json` is private, requires Node 22 or newer, lists `packages/*` as workspaces, and pins React and React DOM to 19 through `overrides`. Its `test` script is `vitest run`, which `vitest.config.ts` turns into one run over `packages/*/vitest.config.ts`: the `protocol` project and the `ui` project, which runs in happy-dom. Its `lint` script builds the protocol, type-checks `packages/ui` with `tsc`, and runs `prettier --check .`.

`@leaf/protocol` holds the zod schemas; its `build` compiles them with `tsc` into `dist/`, and `schema` runs `scripts/schema.ts`. `@leaf/ui` holds the React reader; `dev` is Vite, `build` is `vite build` with a 4 GB Node heap, and `e2e` is Playwright. Both TypeScript configs extend `tsconfig.base.json` (strict, ES2022, NodeNext modules); the UI's switches to bundler resolution and `react-jsx` and emits nothing. [ui.md](ui.md) covers the UI.

`.prettierrc` sets single quotes, a print width of 100 and trailing commas. `.prettierignore` skips build output, `node_modules`, `package-lock.json`, the generated `packages/protocol/schema`, the fixtures in `crates/leaf-protocol/tests/fixtures`, `target`, `crates/leaf-app/gen`, and `*.icon/` directories, which Icon Composer writes and are kept as it writes them.

## How the UI gets into the binary

`packages/ui/vite.config.ts` builds into `packages/ui/dist/app` from two entry pages: `index.html`, the reader, and `chrome.html`, the app window's chrome over its tabs (the title row and tab row). `packages/ui/public/ghost.html` is not an entry: Vite copies its default public directory, `packages/ui/public/`, into `dist/app` as is, which is how the tab-drag ghost window's page gets there.

`crates/leaf-app/build.rs` panics with "build the ui first (just build)" when `packages/ui/dist/app/index.html` is missing, asks Cargo to rerun when that directory changes, and calls `tauri_build::build()`. It reads `CARGO_MANIFEST_DIR` at run time so a moved checkout never sees a stale path.

The directory is embedded twice, once for each way leaf shows a page. For serve mode and the relay, `crates/leaf-app/src/http.rs` derives `RustEmbed` on `../../packages/ui/dist/app/` and serves it with an SPA fallback: a real file is cached as immutable for a year, and any other path gets `index.html` with `no-cache`. Under the relay's `/s/<id>` prefix the prefix is stripped before the lookup. For the window, `crates/leaf-app/tauri.conf.json` sets `frontendDist` to the same directory, `tauri::generate_context!()` in `crates/leaf-app/src/app.rs` embeds it, and `crates/leaf-app/src/tabbed.rs` opens `chrome.html`, `index.html` and `ghost.html` as app pages. `tauri.conf.json` sets `bundle.active` to `false`; `just bundle` and `just package` make the app instead of Tauri's bundler.

## The protocol schema export

`packages/protocol/scripts/schema.ts` writes one JSON Schema per message, plus the `client` and `server` unions, into `packages/protocol/schema/`, so a server in any language can implement the protocol. The schemas are committed. `crates/leaf-protocol/tests/schema.rs` checks that each fixture in `crates/leaf-protocol/tests/fixtures` satisfies its schema, loads into the Rust types, comes back unchanged, and satisfies its union. [protocol.md](protocol.md) covers this in depth.

## CI

`.github/workflows/ci.yml` runs on every push and pull request, on `macos-latest` and `ubuntu-latest` with `fail-fast` off. It sets up Node 22 with the npm cache, stable Rust with rustfmt and clippy, and `Swatinem/rust-cache`. On Linux it installs the WebKitGTK, GTK, librsvg, appindicator and OpenSSL development packages the Tauri window needs. It runs `npm ci`, installs the three Playwright browsers with their system dependencies, builds the protocol and UI because the binary embeds the UI, and runs `just lint` and `just test`; `taiki-e/install-action` installs `just`.

## Releases

`just release` releases the next minor version (0.1.0 becomes 0.2.0) or a given `X.Y.Z`. The version must be plain, without leading zeros, which is what Cargo, npm and the Homebrew cask all accept, and newer than the current one, with no existing tag. The script refuses to run off `main`, with a dirty tree, or when `main` differs from `origin/main`. It rewrites the first `version =` in `Cargo.toml` and the version in every `package.json`, refreshes both lockfiles, runs `npm run lint` and `just test-unit` unless given `--skip-checks`, commits `leaf X.Y.Z`, tags `vX.Y.Z`, and pushes both. `--dry-run` only prints the new version.

The tag starts `.github/workflows/release.yml`, one job on `macos-latest`. It checks that the tag matches the version in `Cargo.toml`, installs Rust with both Apple targets, and, when the `APPLE_CERTIFICATE` secret is set, imports the certificate into a temporary keychain. The job computes `HAS_SIGNING` and `HAS_TAP` as environment variables because secrets cannot be read in a step's `if`. Then it runs `just package`.

`just package` builds the protocol and UI, builds `leaf-app` for each target in `LEAF_TARGETS` (by default `aarch64-apple-darwin` and `x86_64-apple-darwin`; empty builds for the current Mac only), and joins them with `lipo` into a universal `target/release/leaf`, where `just bundle` looks for it. It makes the app with `scripts/bundle.sh --no-register` and `LEAF_APP` pointing into `dist/release/`. With `LEAF_SIGN_IDENTITY` it signs with the hardened runtime and a timestamp, which is what notarization asks for, and with `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID` it also notarizes and staples; otherwise the app stays signed ad hoc. It writes `leaf-<version>-macos-<arch>.zip`, a `.dmg` holding the app beside a link to Applications, and their SHA-256 sums. It retries `hdiutil` up to four times because it sometimes fails on CI runners with "Resource busy".

On a tag push the workflow publishes a GitHub release with generated notes and the three files. When `HOMEBREW_TAP_TOKEN` is set it clones `robhurring/homebrew-tap`, sets `version` and `sha256` in `Casks/leaf.rb` to the new version and the `.zip` checksum, and pushes, so `brew install --cask robhurring/tap/leaf` follows each release. Run by hand from the Actions tab, the workflow is a dry run: it attaches the packages to the run and publishes nothing.

## Containers and configuration

The `Dockerfile` runs a relay (`leaf relay start`) on Heroku's container stack or anywhere else, built in three stages. A `node:22` stage builds the protocol and UI; a `rust:1-bookworm` stage builds `leaf-app` against the Tauri window libraries, which the binary links even though the relay never opens a window; and a `debian:bookworm-slim` stage carries the binary and the shared libraries it loads at startup. `heroku.yml` builds the `web` process from the `Dockerfile`, `Procfile` declares `web: leaf relay start`, and `.dockerignore` keeps build output, `node_modules`, `.git`, `.env` and test reports out of the build context. [relay.md](relay.md) covers deployment and [sharing.md](sharing.md) what the relay carries.

`docker-compose.yml` is unrelated to the relay: it starts a local PlantUML server on port 8180, which `PLANTUML_URL` in `.env` can name.

`.env.example` documents every setting, all commented out, with the precedence CLI flags, then environment, then `.env`, then defaults, from `HOST` and `PORT` through the logging and `LEAF_*` settings. `just setup` and `just dev` copy it to `.env` when there is none.
