//! Sightline desktop shell.
//!
//! Spawns the Python indexing backend as a local sidecar bound to 127.0.0.1 on
//! a per-launch free port, passes its bearer token to the frontend via the
//! `backend_token` / `backend_base_url` commands, and supervises the process
//! (stale-PID kill at boot, log file, watchdog respawn, kill on exit).
//! Single instance + tray with Show/Quit.

use std::fs::{self, OpenOptions};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rand::Rng;
use tauri::Manager;

struct AppState {
    child: Mutex<Option<Child>>,
    token: Mutex<Option<String>>,
    base_url: Mutex<String>,
    data_dir: Mutex<Option<PathBuf>>,
    restarts: Mutex<u32>,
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

#[tauri::command]
fn backend_base_url(state: tauri::State<'_, AppState>) -> Result<String, String> {
    Ok(state.base_url.lock().map_err(|e| e.to_string())?.clone())
}

/// Bundled PyInstaller onefile, shipped via bundle.externalBin in release builds.
fn backend_exe(app: &tauri::AppHandle) -> Option<PathBuf> {
    let r = app.path().resource_dir().ok()?;
    let p = r.join("sightline-backend.exe");
    if p.exists() {
        Some(p)
    } else {
        None
    }
}

/// Locate the backend source directory: env override, or a repo checkout
/// containing backend/main.py next to the executable (dev).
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

/// Pick a free localhost port for this launch instead of hardcoding 8000, so an
/// orphaned sidecar from a previous run can never be mistaken for this one.
fn free_port() -> Option<u16> {
    TcpListener::bind("127.0.0.1:0")
        .ok()?
        .local_addr()
        .ok()
        .map(|a| a.port())
}

/// Kill a sidecar left behind by a previous run (app killed without cleanup).
fn kill_stale_sidecar(data_dir: &Path) {
    let pid_file = data_dir.join(".sidecar.pid");
    if let Ok(s) = fs::read_to_string(&pid_file) {
        if let Ok(pid) = s.trim().parse::<u32>() {
            #[cfg(windows)]
            {
                let _ = Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/F", "/T"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
            #[cfg(not(windows))]
            {
                let _ = Command::new("kill")
                    .arg(pid.to_string())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
            println!("[sidecar] killed stale sidecar pid {pid}");
        }
        let _ = fs::remove_file(&pid_file);
    }
}

fn start_sidecar(app: &tauri::AppHandle) -> bool {
    // local (non-roaming) data dir: the index + thumbnails can be many GB
    let data_dir = match app.path().app_local_data_dir() {
        Ok(d) => d.join("index_data"),
        Err(_) => return false,
    };
    let _ = fs::create_dir_all(&data_dir);
    kill_stale_sidecar(&data_dir);

    let port = match free_port() {
        Some(p) => p,
        None => return false,
    };
    // token is generated here and passed via env, so readiness never depends
    // on reading a (possibly stale) token file from a previous launch
    let token: String = rand::thread_rng()
        .sample_iter(&rand::distributions::Alphanumeric)
        .take(43)
        .map(char::from)
        .collect();

    let mut cmd = if let Some(exe) = backend_exe(app) {
        Command::new(exe)
    } else {
        let backend = backend_dir(app);
        let venv_python = backend.join(".venv").join("Scripts").join("python.exe");
        let python = if venv_python.exists() {
            venv_python
        } else {
            PathBuf::from("python")
        };
        let mut c = Command::new(python);
        c.arg(backend.join("main.py")).current_dir(&backend);
        c
    };

    // sidecar output goes to a log file: a missing python or an import crash
    // must be diagnosable instead of silently swallowed
    let log = match OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(data_dir.join("sidecar.log"))
    {
        Ok(f) => f,
        Err(_) => return false,
    };
    let log2 = match log.try_clone() {
        Ok(f) => f,
        Err(_) => return false,
    };

    cmd.env("SIGHTLINE_DATA_DIR", &data_dir)
        .env("SIGHTLINE_HOST", "127.0.0.1")
        .env("SIGHTLINE_PORT", port.to_string())
        .env("SIGHTLINE_TOKEN", &token)
        .stdout(Stdio::from(log2))
        .stderr(Stdio::from(log));

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[sidecar] spawn failed: {e}");
            return false;
        }
    };
    let pid = child.id();
    let _ = fs::write(data_dir.join(".sidecar.pid"), pid.to_string());
    println!("[sidecar] spawned pid {pid} on http://127.0.0.1:{port}");

    {
        let st = app.state::<AppState>();
        let mut slot = st.child.lock().unwrap();
        *slot = Some(child);
    }
    {
        let st = app.state::<AppState>();
        let mut slot = st.token.lock().unwrap();
        *slot = Some(token);
    }
    {
        let st = app.state::<AppState>();
        let mut slot = st.base_url.lock().unwrap();
        *slot = format!("http://127.0.0.1:{port}");
    }
    {
        let st = app.state::<AppState>();
        let mut slot = st.data_dir.lock().unwrap();
        *slot = Some(data_dir);
    }

    // Readiness: poll the chosen port until the backend accepts connections.
    // No short fixed deadline while the child is alive: the first launch
    // downloads the model and can exceed any reasonable cap.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let deadline = Instant::now() + Duration::from_secs(600);
        loop {
            if Instant::now() > deadline {
                eprintln!("[sidecar] not ready within 600s; see sidecar.log");
                return;
            }
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                println!("[sidecar] backend is up on port {port}");
                return;
            }
            if child_dead(&handle) {
                eprintln!("[sidecar] backend exited during startup; see sidecar.log");
                return;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });
    true
}

/// True if a child is running and has exited (try_wait reaped it).
fn child_dead(app: &tauri::AppHandle) -> bool {
    let st = app.state::<AppState>();
    let mut guard = match st.child.lock() {
        Ok(g) => g,
        Err(_) => return true,
    };
    match &mut *guard {
        Some(ch) => ch.try_wait().map(|s| s.is_some()).unwrap_or(true),
        None => false,
    }
}

/// Respawn the sidecar if it dies mid-session (crash, OOM), up to 2 restarts.
fn spawn_watchdog(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if !child_dead(&app) {
                continue;
            }
            let attempt = {
                let st = app.state::<AppState>();
                let mut r = st.restarts.lock().unwrap();
                *r += 1;
                *r
            };
            {
                let st = app.state::<AppState>();
                let guard = st.child.lock();
                if let Ok(mut slot) = guard {
                    *slot = None;
                }
            }

            if attempt <= 2 {
                println!("[sidecar] backend exited unexpectedly (restart {attempt}); respawning");
                start_sidecar(&app);
            } else {
                eprintln!("[sidecar] backend exited and respawn limit reached; see sidecar.log");
                let st = app.state::<AppState>();
                if let Ok(mut t) = st.token.lock() {
                    *t = None;
                }
                return;
            }
        }
    });
}

fn kill_sidecar(app: &tauri::AppHandle) {
    let data_dir = app
        .state::<AppState>()
        .data_dir
        .lock()
        .ok()
        .and_then(|d| d.clone());
    if let Ok(mut slot) = app.state::<AppState>().child.lock() {
        if let Some(mut child) = slot.take() {
            // jobs are durable in SQLite and resume on next boot, so an abrupt
            // kill here is safe; the PID file is removed so the next launch
            // doesn't try to kill an unrelated reused PID
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    if let Some(d) = data_dir {
        let _ = fs::remove_file(d.join(".sidecar.pid"));
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            child: Mutex::new(None),
            token: Mutex::new(None),
            base_url: Mutex::new(String::new()),
            data_dir: Mutex::new(None),
            restarts: Mutex::new(0),
        })
        .setup(|app| {
            if start_sidecar(app.handle()) {
                spawn_watchdog(app.handle().clone());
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
        .invoke_handler(tauri::generate_handler![backend_token, backend_base_url])
        .build(tauri::generate_context!())
        .expect("error while building Sightline");

    app.run(|app, event| {
        // also clean up on paths that skip CloseRequested (crash-safe exit)
        if let tauri::RunEvent::Exit = event {
            kill_sidecar(app);
        }
    });
}
