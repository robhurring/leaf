//! The leaf reader app: one process, many windows, a native menu. Each window
//! loads the built UI, which talks to the core through `leaf_send` and listens on
//! its own event channel. A second `leaf open` hands its path to this process.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use leaf_core::config::Config;
use leaf_core::prefs::PreferencesStore;
use leaf_protocol::{ClientMessage, DEFAULT_LINK_SCHEMES, ServerMessage};
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, EventTarget, Manager, Webview, Wry};

use leaf_app::launch::{link_in_argv, parse_deep_link};
use leaf_app::raw;
use leaf_app::recent_shares::RecentShares;
use leaf_app::tabs::Tabs;
use leaf_app::welcome;
use leaf_app::window::Windows;
use leaf_app::window_state::{Geometry, Rect, WindowStates};

use crate::{tabbed, tabbed_share};

pub(crate) struct AppState {
    /// One core session per tab, keyed by the tab's id.
    pub(crate) windows: Arc<Windows>,
    pub(crate) runtime: tokio::runtime::Handle,
    pub(crate) next: AtomicU32,
    /// Where each file or folder's window was, kept in `<config-dir>/windows.json`.
    pub(crate) places: std::sync::Mutex<WindowStates>,
    pub(crate) places_file: PathBuf,
    /// A save is scheduled; moves and resizes come in bursts.
    save_pending: std::sync::atomic::AtomicBool,
    /// The stored preferences: which kinds of link open, where new things open.
    pub(crate) prefs: PreferencesStore,
    /// Which tabs each window holds.
    pub(crate) tabs: Mutex<Tabs>,
    /// What each tab last reported for the title row.
    pub(crate) tab_state: Mutex<HashMap<String, serde_json::Value>>,
    /// The window a dragged tab is over, and where in its row it would land.
    pub(crate) hovered: Mutex<Option<(String, usize)>>,
    /// The window focused last, where new tabs go.
    pub(crate) front: Mutex<Option<String>>,
    /// The live share of each shared tab, keyed by the tab's label.
    pub(crate) shares: Mutex<HashMap<String, leaf_app::sharing::ShareHandle>>,
    /// Shares whose tab closed, resumable for the relay's grace period.
    pub(crate) recent: Mutex<RecentShares>,
    /// The name viewers see for this host.
    pub(crate) name: String,
    /// The system clipboard, held once a Share link is copied (on X11 the copy lives
    /// only as long as this does).
    pub(crate) clipboard: Mutex<Option<arboard::Clipboard>>,
    /// Each tab's open slide and canvas, by tab label, for a share that starts later.
    pub(crate) presentation: Mutex<HashMap<String, crate::tabbed_share::Presentation>>,
}

/// How long after the last move or resize the window places are written.
const SAVE_AFTER: std::time::Duration = std::time::Duration::from_millis(500);

/// The screens' usable areas, in logical pixels.
pub(crate) fn screens(app: &AppHandle) -> Vec<Rect> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let area = m.work_area();
            let scale = m.scale_factor();
            Rect {
                x: area.position.x as f64 / scale,
                y: area.position.y as f64 / scale,
                width: area.size.width as f64 / scale,
                height: area.size.height as f64 / scale,
            }
        })
        .collect()
}

/// A window's geometry now, in logical pixels.
pub(crate) fn geometry_of(window: &tauri::Window) -> Option<Geometry> {
    let scale = window.scale_factor().ok()?;
    let pos = window.outer_position().ok()?.to_logical::<f64>(scale);
    let size = window.inner_size().ok()?.to_logical::<f64>(scale);
    Some(Geometry {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized: false,
    })
}

/// Remembers where `window` is, under what it opened, and schedules a save.
fn record_place(window: &tauri::Window) {
    let app = window.app_handle();
    let state = app.state::<AppState>();
    let Some(opened) = tabbed::place_key(app, window.label()) else {
        return;
    };
    // Full screen is a mode, not a place; a maximized window keeps its normal size
    // to come back to, marked maximized.
    if window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    {
        let mut places = state.places.lock().unwrap_or_else(|e| e.into_inner());
        let g = if maximized {
            match places.place(&opened, &[], &[]) {
                Some(prev) => Geometry {
                    maximized: true,
                    ..prev
                },
                None => return,
            }
        } else {
            match geometry_of(window) {
                Some(g) => g,
                None => return,
            }
        };
        places.record(&opened, g);
    }
    if state.save_pending.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    state.runtime.spawn(async move {
        tokio::time::sleep(SAVE_AFTER).await;
        let state = app.state::<AppState>();
        state.save_pending.store(false, Ordering::SeqCst);
        let places = state.places.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = places.save(&state.places_file) {
            tracing::warn!(error = %e, "could not save window places");
        }
    });
}

pub(crate) fn emit(app: &AppHandle, label: &str, msg: ServerMessage) {
    let target = EventTarget::AnyLabel {
        label: label.to_string(),
    };
    if let Err(e) = app.emit_to(target, &Windows::event_name(label), msg) {
        tracing::warn!(window = label, error = %e, "could not deliver to window");
    }
}

#[tauri::command]
async fn leaf_send(
    window: String,
    msg: ClientMessage,
    app: AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    if tabbed_share::host_bound(&msg) {
        tabbed_share::from_host_tab(&app, &window, msg);
        return Ok(());
    }
    for reply in state.windows.send(&window, msg).await {
        emit(&app, &window, reply);
    }
    Ok(())
}

/// A link clicked in a window opens in the app the system has for it (a browser, mail,
/// an editor), when its kind is one the person allows in Settings.
#[tauri::command]
async fn leaf_open_url(url: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    if url == welcome::INSTALL_LINK {
        install_cli().await;
        return Ok(());
    }
    let allowed: Vec<String> = match state.prefs.load().await.link_schemes {
        Some(list) => list,
        None => DEFAULT_LINK_SCHEMES.iter().map(|s| s.to_string()).collect(),
    };
    if !leaf_app::launch::link_allowed(&url, &allowed) {
        return Err(format!("not an allowed kind of link: {url}"));
    }
    open::that_detached(&url).map_err(|e| e.to_string())
}

/// Opens the speaker view for a deck shown in a tab, in a window of its own on the
/// same file. `path` is the deck's path within the tab's folder.
#[tauri::command]
fn leaf_open_speaker(webview: Webview<Wry>, path: String) -> Result<(), String> {
    let app = webview.app_handle().clone();
    let state = app.state::<AppState>();
    let opened = state
        .windows
        .opened(webview.label())
        .ok_or("this tab has nothing open")?;
    // The same folder as this tab, so the deck's path means the same thing there.
    let (folder, route) = leaf_app::launch::speaker_target(&opened, &path)?;
    tabbed::speaker_window(&app, &folder, route);
    Ok(())
}

/// Copies a GIF a live pane recorded. The webview can't put a GIF on the clipboard, so
/// the bytes (the request's raw body) go to a file in the temp folder, named by the
/// `leaf-name` header, and that file goes on the pasteboard: pasting into Slack or a
/// document attaches it. Each copy gets a folder of its own, so one not yet pasted is
/// never overwritten. macOS only; elsewhere the UI is told no and stops offering.
#[tauri::command]
fn leaf_copy_gif(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    /// Far beyond any 15 second, 640 pixel recording.
    const MAX_GIF_BYTES: usize = 64 << 20;
    static COPIES: AtomicU32 = AtomicU32::new(0);
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected the GIF's bytes".into());
    };
    if bytes.len() > MAX_GIF_BYTES {
        return Err("the GIF is too big to copy".into());
    }
    if !bytes.starts_with(b"GIF8") {
        return Err("not a GIF".into());
    }
    let name: String = (request.headers().get("leaf-name"))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("animation.gif")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    let name = if name.ends_with(".gif") && !name.starts_with('.') {
        name
    } else {
        "animation.gif".into()
    };
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let copy = COPIES.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir()
        .join("leaf-gifs")
        .join(format!("{stamp}-{copy}"));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(name);
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    file_to_pasteboard(&path)
}

#[cfg(target_os = "macos")]
fn file_to_pasteboard(path: &Path) -> Result<(), String> {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboard, NSPasteboardWriting};
    use objc2_foundation::{NSArray, NSString, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    let item: objc2::rc::Retained<ProtocolObject<dyn NSPasteboardWriting>> =
        ProtocolObject::from_retained(url);
    let board = NSPasteboard::generalPasteboard();
    board.clearContents();
    if board.writeObjects(&NSArray::from_retained_slice(&[item])) {
        Ok(())
    } else {
        Err("the pasteboard refused the GIF".into())
    }
}

#[cfg(not(target_os = "macos"))]
fn file_to_pasteboard(_path: &Path) -> Result<(), String> {
    Err("copying a GIF is only available on macOS".into())
}

/// A tab's UI has painted: show its window. Windows open hidden so they never flash blank.
#[tauri::command]
fn leaf_ready(webview: Webview<Wry>) {
    tabbed::show(&webview.window());
}

/// How long a window may stay hidden waiting for its UI before it is shown anyway.
pub(crate) const READY_FALLBACK: std::time::Duration = std::time::Duration::from_millis(1500);

/// Shows `target` (a folder, or a file inside its folder): in the tab already covering
/// it, else where the person's setting says new things open.
pub fn open_window(app: &AppHandle, target: &Path) {
    tabbed::open(app, target, None, None);
}

fn item(
    app: &AppHandle,
    id: &str,
    text: &str,
    accel: Option<&str>,
) -> tauri::Result<tauri::menu::MenuItem<Wry>> {
    let b = MenuItemBuilder::with_id(id, text);
    match accel {
        Some(a) => b.accelerator(a).build(app),
        None => b.build(app),
    }
}

pub(crate) fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let app_menu = SubmenuBuilder::new(app, "leaf reader")
        .about(None)
        .separator()
        .item(&item(
            app,
            "cmd:openSettings",
            "Settings…",
            Some("CmdOrCtrl+,"),
        )?)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&item(
            app,
            "open-folder",
            "Open Folder…",
            Some("CmdOrCtrl+Shift+O"),
        )?)
        .separator()
        .item(&item(app, "tab:new", "New Tab", Some("CmdOrCtrl+T"))?)
        .item(&item(app, "tab:close", "Close Tab", Some("CmdOrCtrl+W"))?)
        .item(&item(
            app,
            "tab:close-window",
            "Close Window",
            Some("CmdOrCtrl+Shift+W"),
        )?)
        .build()?;
    // Cmd only: on other platforms ctrl-f stays the reader's page-down key.
    let find_key = cfg!(target_os = "macos").then_some("Cmd+F");
    let edit = SubmenuBuilder::new(app, "Edit")
        .copy()
        .select_all()
        .separator()
        .item(&item(app, "cmd:openFind", "Find…", find_key)?)
        .item(&item(
            app,
            "cmd:openPalette",
            "Go To…",
            Some("CmdOrCtrl+K"),
        )?)
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item(app, "appearance:light", "Light", None)?)
        .item(&item(app, "appearance:dark", "Dark", None)?)
        .item(&item(app, "appearance:auto", "System", None)?)
        .separator()
        .item(&item(app, "cmd:toggleTree", "Files", None)?)
        .item(&item(app, "cmd:toggleOutline", "Outline", None)?)
        .item(&item(app, "cmd:toggleNumbering", "Number Headings", None)?)
        .separator()
        .item(&item(
            app,
            "cmd:textLarger",
            "Larger Text",
            Some("CmdOrCtrl+="),
        )?)
        .item(&item(
            app,
            "cmd:textSmaller",
            "Smaller Text",
            Some("CmdOrCtrl+-"),
        )?)
        .item(&item(
            app,
            "cmd:textReset",
            "Actual Text Size",
            Some("CmdOrCtrl+0"),
        )?)
        .build()?;
    let go = SubmenuBuilder::new(app, "Go")
        .item(&item(app, "cmd:goBack", "Back", Some("CmdOrCtrl+["))?)
        .item(&item(app, "cmd:goForward", "Forward", Some("CmdOrCtrl+]"))?)
        .build()?;
    let mut window = SubmenuBuilder::new(app, "Window")
        .item(&item(
            app,
            "tab:next",
            "Show Next Tab",
            Some("CmdOrCtrl+Shift+]"),
        )?)
        .item(&item(
            app,
            "tab:prev",
            "Show Previous Tab",
            Some("CmdOrCtrl+Shift+["),
        )?)
        .item(&item(app, "tab:move-out", "Move Tab to New Window", None)?)
        .separator()
        .minimize()
        .maximize()
        .separator()
        .fullscreen();
    // The front window's tabs, ⌘1…⌘9 to pick one.
    let tabs = tabbed::front_tabs(app);
    if !tabs.is_empty() {
        window = window.separator();
        for (id, text, key) in leaf_app::tabs::tab_menu_items(&tabs) {
            window = window.item(&item(app, &id, &text, key.as_deref())?);
        }
    }
    let window = window.build()?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &file, &edit, &view, &go, &window])
        .build()
}

/// Menu items name commands; the focused window runs them.
fn on_menu(app: &AppHandle, id: &str) {
    if tabbed::on_menu(app, id) || tabbed_share::on_menu(app, id) {
        return;
    }
    if id == "open-folder" {
        use tauri_plugin_dialog::DialogExt;
        let handle = app.clone();
        app.dialog().file().pick_folder(move |picked| {
            if let Some(path) = picked.and_then(|p| p.into_path().ok()) {
                open_window(&handle, &path);
            }
        });
        return;
    }
    let payload = if let Some(a) = id.strip_prefix("appearance:") {
        serde_json::json!({ "name": "setAppearance", "arg": a })
    } else if let Some(c) = id.strip_prefix("cmd:") {
        serde_json::json!({ "name": c })
    } else {
        return;
    };
    // The focused window's showing tab runs it.
    let focused = app
        .windows()
        .into_values()
        .find(|w| w.is_focused().unwrap_or(false));
    if let Some(tab) = focused.and_then(|w| tabbed::active_tab(app, w.label())) {
        tabbed::command_to(app, &tab, payload);
    }
}

/// Shows a `leaf://` link: in the window already showing that file or folder (brought
/// forward, and moved to the document), else in a new window. Browser links go to the
/// command, which knows how to start a server.
fn open_link(app: &AppHandle, url: &str) {
    // A bare scheme activates the reader. On a cold launch the welcome
    // timer below handles the case where no session was restored.
    if url == "leaf://" {
        if let Some(window) = tabbed::front_window(app) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        return;
    }
    let link = match parse_deep_link(url) {
        Ok(l) => l,
        Err(e) => return tracing::warn!(url, error = %e, "ignoring a leaf:// link"),
    };
    tracing::info!(url, "opening a link");
    if link.browser {
        return relaunch_with(url);
    }
    // Tab roots are canonical paths; a link may name /tmp for /private/tmp.
    let link = link.canonical();
    let (source, _) = link.opening();
    let covering = app
        .state::<AppState>()
        .tabs
        .lock()
        .unwrap()
        .covering(&link.target);
    match covering {
        Some(tab) => tabbed::show_in(app, &tab, &link.target, link.heading.clone()),
        None => tabbed::open(app, &source, Some(link.route()), None),
    }
}

/// Hands a link to a fresh `leaf <link>`, which opens the browser or the app as asked.
fn relaunch_with(url: &str) {
    use std::os::unix::process::CommandExt;
    match std::env::current_exe() {
        Ok(exe) => {
            if let Err(e) = std::process::Command::new(exe)
                .arg(url)
                .stdin(std::process::Stdio::null())
                .process_group(0)
                .spawn()
            {
                tracing::error!(url, error = %e, "could not open the link");
            }
        }
        Err(e) => tracing::error!(error = %e, "cannot find my own executable"),
    }
}

/// Writes the welcome page (with `error` from a failed install); returns its path.
fn welcome_page(error: Option<String>) -> Option<PathBuf> {
    let env: HashMap<String, String> = std::env::vars().collect();
    let home = PathBuf::from(env.get("HOME").cloned().unwrap_or_default());
    let path = login_path(&env);
    let cli = match welcome::find_cli(path.as_deref(), &home, |p| p.exists()) {
        Some(at) => welcome::Cli::Installed(at),
        None => welcome::Cli::Missing { error },
    };
    welcome::write(&leaf_core::config::default_config_dir(&env), &cli)
        .map_err(|e| tracing::error!(error = %e, "could not write the welcome page"))
        .ok()
}

/// The `$PATH` a terminal has: an app started from Finder gets only the system's, so
/// ask the person's login shell (interactive too, as zsh sets PATH in .zshrc).
fn login_path(env: &HashMap<String, String>) -> Option<String> {
    let shell = env.get("SHELL").map_or("/bin/zsh", String::as_str);
    let mut child = std::process::Command::new(shell)
        .args(["-ilc", welcome::PATH_PROBE])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    // A shell whose startup waits on something mustn't hold up the page.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while child.try_wait().ok()?.is_none() {
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            return None;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let mut out = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut out).ok()?;
    welcome::path_from_probe(&out)
}

/// The welcome page's install link: links the command (macOS asks for a password),
/// then rewrites the page, which the window showing it follows.
async fn install_cli() {
    let result = match std::env::current_exe() {
        Ok(exe) => tokio::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(welcome::install_script(&exe))
            .output()
            .await
            .map_err(|e| e.to_string())
            .and_then(|out| {
                if out.status.success() {
                    Ok(())
                } else {
                    // osascript says why, e.g. "User canceled. (-128)".
                    let why = String::from_utf8_lossy(&out.stderr);
                    let why = why.trim();
                    Err(why.rsplit_once(": ").map_or(why, |(_, w)| w).to_string())
                }
            }),
        Err(e) => Err(e.to_string()),
    };
    if let Err(e) = &result {
        tracing::warn!(error = %e, "the leaf command didn't install");
    }
    welcome_page(result.err());
}

// The app's config and assets, embedded once (the macro may appear only once per binary).
fn context() -> tauri::Context<Wry> {
    tauri::generate_context!()
}

/// Runs the app until its last window closes. Call on the main thread inside a
/// multi-thread tokio runtime: `run` blocks this thread for the event loop while
/// commands (`leaf_send`) run on the runtime's workers; a current-thread runtime
/// would deadlock them.
pub fn run(config: Config, link: Option<String>, welcome: bool) -> i32 {
    let runtime = tokio::runtime::Handle::current();
    tauri::async_runtime::set(runtime.clone());
    let first = config.target.clone();
    let welcome = welcome || link.as_deref() == Some("leaf://");
    // Two launches in the same moment would both become the app: the second waits here
    // until the first can take launches (end of setup), then hands its path to it.
    let starting =
        leaf_app::launch::startup_lock(&std::env::temp_dir().join("leaf-app-startup.lock"))
            .map_err(|e| tracing::warn!(error = %e, "no startup lock"))
            .ok();
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            if let Some(i) = link_in_argv(&argv) {
                return open_link(app, &argv[i]);
            }
            match leaf_app::launch::target_from_argv(&argv, Path::new(&cwd)) {
                Some(t) => open_window(app, &t),
                None => tracing::warn!(?argv, "second launch without a path"),
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        // A tab's images and media, any size, straight from disk (see raw.rs).
        .register_asynchronous_uri_scheme_protocol(raw::RAW_SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let label = ctx.webview_label().to_string();
            let range = request
                .headers()
                .get("range")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let path = raw::path_of(request.uri().path());
            let runtime = app.state::<AppState>().runtime.clone();
            runtime.spawn(async move {
                let state = app.state::<AppState>();
                let reply = match path {
                    Some(path) => match state.windows.locate(&label, &path).await {
                        Ok(abs) => raw::respond(&abs, &path, range.as_deref()).await,
                        Err(_) => raw::Reply {
                            status: 404,
                            headers: vec![("Content-Type", "text/plain".into())],
                            body: b"not found".to_vec(),
                        },
                    },
                    None => raw::Reply {
                        status: 400,
                        headers: vec![],
                        body: vec![],
                    },
                };
                let mut response = tauri::http::Response::builder().status(reply.status);
                for (k, v) in reply.headers {
                    response = response.header(k, v);
                }
                match response.body(reply.body) {
                    Ok(r) => responder.respond(r),
                    Err(e) => tracing::warn!(error = %e, "could not answer a leaf-raw request"),
                }
            });
        })
        .invoke_handler(tauri::generate_handler![
            leaf_send,
            leaf_ready,
            leaf_open_url,
            leaf_open_speaker,
            leaf_copy_gif,
            tabbed::leaf_tabs,
            tabbed::leaf_select_tab,
            tabbed::leaf_close_tab,
            tabbed::leaf_new_tab,
            tabbed::leaf_tab_command,
            tabbed::leaf_tab_state,
            tabbed::leaf_active_state,
            tabbed::leaf_reorder,
            tabbed::leaf_drag_move,
            tabbed::leaf_drag_end,
            tabbed::leaf_open_in_new_tab,
            tabbed::leaf_tree_menu,
            tabbed::leaf_window_tabs,
            tabbed::leaf_appearance_menu,
            tabbed_share::leaf_active_share,
            tabbed_share::leaf_share_button
        ])
        .menu(build_menu)
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) = event {
                record_place(window);
            }
            if let tauri::WindowEvent::Resized(_) = event {
                tabbed::relayout(window.app_handle(), window);
            }
            // The Window menu lists the front window's tabs: rebuilt as the front changes.
            if let tauri::WindowEvent::Focused(true) = event
                && window.label() != "ghost"
            {
                *window
                    .app_handle()
                    .state::<AppState>()
                    .front
                    .lock()
                    .unwrap() = Some(window.label().to_string());
                tabbed::refresh_menu(window.app_handle());
            }
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                tabbed::window_gone(app, window.label());
                // A window that is its own reader (the speaker view) has a session too.
                app.state::<AppState>().windows.close(window.label());
                tabbed::refresh_menu(app);
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let emit_handle = handle.clone();
            let windows = Arc::new(Windows::new(
                config.clone(),
                Arc::new(move |label: &str, msg: ServerMessage| emit(&emit_handle, label, msg)),
            ));
            let places_file = config.config_dir.join("windows.json");
            app.manage(AppState {
                windows,
                runtime: runtime.clone(),
                next: AtomicU32::new(1),
                places: std::sync::Mutex::new(WindowStates::load(&places_file)),
                places_file,
                save_pending: std::sync::atomic::AtomicBool::new(false),
                prefs: PreferencesStore::new(config.config_dir.join("preferences.json")),
                tabs: Mutex::new(Tabs::new()),
                tab_state: Mutex::new(HashMap::new()),
                hovered: Mutex::new(None),
                front: Mutex::new(None),
                shares: Mutex::new(HashMap::new()),
                recent: Mutex::new(RecentShares::new(std::time::Duration::from_secs(60))),
                name: leaf_app::sharing::host_name(&std::env::vars().collect()),
                clipboard: Mutex::new(None),
                presentation: Mutex::new(HashMap::new()),
            });
            // The tabs open at the last quit come back first (when asked for), then
            // what this launch names opens among them.
            tabbed::restore_session(&handle);
            match link.as_deref() {
                // Allow time for macOS to deliver a document URL after setup.
                _ if welcome => {
                    let handle = handle.clone();
                    runtime.spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(750)).await;
                        let page = tokio::task::spawn_blocking(|| welcome_page(None)).await;
                        let shown = handle.windows().keys().any(|l| l.starts_with('w'));
                        match page {
                            Ok(Some(page)) if !shown => open_window(&handle, &page),
                            _ if !shown => handle.exit(0),
                            _ => {}
                        }
                    });
                }
                Some(url) => open_link(&handle, url),
                None => open_window(&handle, &first),
            }
            drop(starting);
            Ok(())
        })
        .build(context())
        .map(|app| {
            // macOS can deliver Opened before setup installs AppState. Ready
            // follows setup, so hold cold-start URLs until then, in order.
            #[cfg(target_os = "macos")]
            let mut pending = Some(Vec::<tauri::Url>::new());
            app.run(move |app, event| {
                // Quitting keeps the open tabs for next time, when that's asked for.
                if let tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit = &event {
                    tabbed::save_session(app);
                }
                #[cfg(target_os = "macos")]
                for url in ready_urls(&mut pending, event) {
                    if url.scheme() == "leaf" {
                        open_link(app, url.as_str());
                    }
                }
                #[cfg(not(target_os = "macos"))]
                let _ = (app, event);
            })
        });
    match result {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("leaf: the app failed: {e}");
            1
        }
    }
}

#[cfg(target_os = "macos")]
fn ready_urls(pending: &mut Option<Vec<tauri::Url>>, event: tauri::RunEvent) -> Vec<tauri::Url> {
    match event {
        tauri::RunEvent::Opened { urls } => match pending {
            Some(queue) => {
                queue.extend(urls);
                Vec::new()
            }
            None => urls,
        },
        tauri::RunEvent::Ready => pending.take().unwrap_or_default(),
        _ => Vec::new(),
    }
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn cold_links_wait_for_setup_and_warm_links_arrive_immediately() {
    use tauri::RunEvent::{Opened, Ready};
    let mut pending = Some(Vec::new());
    let bare = tauri::Url::parse("leaf://").unwrap();
    let doc = tauri::Url::parse("leaf://open/tmp/notes.md").unwrap();
    let opened = |url| Opened { urls: vec![url] };
    for url in [bare.clone(), doc.clone()] {
        assert!(ready_urls(&mut pending, opened(url)).is_empty());
    }
    assert_eq!(ready_urls(&mut pending, Ready), [bare, doc.clone()]);
    assert_eq!(ready_urls(&mut pending, opened(doc.clone())), [doc]);
}
