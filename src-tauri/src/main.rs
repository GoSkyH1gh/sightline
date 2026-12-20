//! Sightline desktop shell.
//!
//! Spawns the Python indexing backend as a local sidecar process bound to
//! 127.0.0.1, waits for its per-launch bearer token, and exposes it to the
//! frontend through the `backend_token` command. Enforces single instance and
//! provides a tray icon with Show/Quit.

use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::Manager;

struct AppState {
    child: Mutex<Option<Child>>,
    token: Mutex<Option<String>>,
}

#[tauri::command]
fn backend_token(state: tauri::State<'_, AppState>) -> Result<String, String> {
    state
        .token
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "backend not ready yet".to_string())
}

/// Locate the backend directory: env override, repo checkout in dev, or a
/// bundled resource next to the executable in production.
fn backend_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(p) = std::env::var("SIGHTLINE_BACKEND_DIR") {
        return PathBuf::from(p);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(root) = exe
            .ancestors()
            .find(|p| p.join("backend").join("main.py").exists())
        {
            return root.join("backend");
        }
    }
    app.path()
        .resource_dir()
        .map(|r| r.join("backend"))
        .unwrap_or_else(|_| PathBuf::from("backend"))
}

fn spawn_sidecar(app: &tauri::AppHandle) -> Option<Child> {
    let backend = backend_dir(app);
    let data_dir = app.path().app_data_dir().ok()?.join("index_data");
    fs::create_dir_all(&data_dir).ok()?;

    // Prefer the project's uv venv; fall back to PATH python.
    let venv_python = backend.join(".venv").join("Scripts").join("python.exe");
    let python = if venv_python.exists() {
        venv_python
    } else {
        PathBuf::from("python")
    };

    let mut cmd = Command::new(python);
    cmd.arg(backend.join("main.py"))
        .current_dir(&backend)
        .env("SIGHTLINE_DATA_DIR", &data_dir)
        .env("SIGHTLINE_HOST", "127.0.0.1")
        .env("SIGHTLINE_PORT", "8000")
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let child = cmd.spawn().ok()?;
    println!("[sidecar] spawned backend in {}", backend.display());

    // Poll for the token file the backend writes once it is up. The UI polls
    // `backend_token`, so startup never blocks on model loading.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let deadline = Instant::now() + Duration::from_secs(180);
        while Instant::now() < deadline {
            if std::net::TcpStream::connect("127.0.0.1:8000").is_ok() {
                if let Ok(t) = fs::read_to_string(data_dir.join(".token")) {
                    let t = t.trim().to_string();
                    if !t.is_empty() {
                        if let Ok(mut slot) = handle.state::<AppState>().token.lock() {
                            *slot = Some(t);
                        }
                        println!("[sidecar] backend is up");
                        return;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        eprintln!("[sidecar] backend did not report ready within 180s");
    });

    Some(child)
}

fn kill_sidecar(app: &tauri::AppHandle) {
    if let Ok(mut slot) = app.state::<AppState>().child.lock() {
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            child: Mutex::new(None),
            token: Mutex::new(None),
        })
        .setup(|app| {
            if let Some(child) = spawn_sidecar(app.handle()) {
                if let Ok(mut slot) = app.state::<AppState>().child.lock() {
                    *slot = Some(child);
                }
            } else {
                eprintln!("[sidecar] failed to spawn backend process");
            }

            let show = tauri::menu::MenuItemBuilder::with_id("show", "Show Sightline").build(app)?;
            let quit = tauri::menu::MenuItemBuilder::with_id("quit", "Quit").build(app)?;
            let menu = tauri::menu::MenuBuilder::new(app).items(&[&show, &quit]).build()?;
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))
                .map_err(|e| format!("tray icon: {e}"))?;
            let _tray = tauri::tray::TrayIconBuilder::with_id("main")
                .menu(&menu)
                .tooltip("Sightline")
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        kill_sidecar(app.app_handle());
                        app.exit(0);
                    }
                    _ => {}
                })
                .icon(tray_icon)
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                kill_sidecar(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![backend_token])
        .run(tauri::generate_context!())
        .expect("error while running Sightline");
}
