//! Sightline desktop shell.
//!
//! Spawns the Python indexing backend as a local sidecar bound to 127.0.0.1 on
//! a per-launch free port, passes its bearer token to the frontend via the
//! `backend_token` / `backend_base_url` commands, and supervises the process
//! (stale-PID kill at boot, log file, watchdog respawn, kill on exit).
//! Single instance + tray with Show/Quit.

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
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
    /// Launch port, chosen once per app run and reused across sidecar respawns
    /// so the frontend's learned base URL never goes stale mid-session.
    port: Mutex<Option<u16>>,
    /// Per-launch id passed to the sidecar and echoed by /status; lets the
    /// readiness probe tell our sidecar apart from a foreign process that
    /// happened to grab the port.
    boot_id: Mutex<String>,
    shutting_down: AtomicBool,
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

/// Last `lines` lines of the sidecar log, so the in-app error screen can show
/// the actual crash instead of a generic "not responding".
#[tauri::command]
fn sidecar_log_tail(state: tauri::State<'_, AppState>, lines: Option<usize>) -> Result<String, String> {
    let dir = state
        .data_dir
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "no data dir yet".to_string())?;
    let content = fs::read_to_string(dir.join("sidecar.log")).map_err(|e| e.to_string())?;
    let n = lines.unwrap_or(80).clamp(1, 400);
    let mut tail: Vec<&str> = content.lines().rev().take(n).collect();
    tail.reverse();
    Ok(tail.join("\n"))
}

/// Bundled PyInstaller onefile in a release build: looked up in the resource
/// dir (when bundled via bundle.externalBin) and next to the app executable
/// (when shipped side-by-side; see scripts/build-release.ps1).
fn backend_exe(app: &tauri::AppHandle) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(r) = app.path().resource_dir() {
        candidates.push(r.join("sightline-backend.exe"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("sightline-backend.exe"));
        }
    }
    candidates.into_iter().find(|p| p.exists())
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

/// Command line of a pid, for identity checks before killing (pid reuse can make
/// a stale pid file point at an unrelated process).
#[cfg(windows)]
fn process_cmdline(pid: u32) -> Option<String> {
    let ps = format!(
        "(Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" -ErrorAction SilentlyContinue).CommandLine"
    );
    let out = Command::new("powershell")
        .args(["-NoProfile", "-Command", &ps])
        .output()
        .ok()?;
    Some(String::from_utf8_lossy(&out.stdout).to_string())
}

#[cfg(not(windows))]
fn process_cmdline(pid: u32) -> Option<String> {
    fs::read_to_string(format!("/proc/{pid}/cmdline")).ok()
}

/// Kill a sidecar left behind by a previous run (app killed without cleanup) --
/// but only if the pid still belongs to a Sightline backend, never an unrelated
/// process that reused the pid.
fn kill_stale_sidecar(data_dir: &Path) {
    let pid_file = data_dir.join(".sidecar.pid");
    if let Ok(s) = fs::read_to_string(&pid_file) {
        if let Ok(pid) = s.trim().parse::<u32>() {
            let cmdline = process_cmdline(pid).unwrap_or_default();
            let is_ours = cmdline.contains("sightline-backend") || cmdline.contains("main.py");
            if is_ours {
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
        }
        let _ = fs::remove_file(&pid_file);
    }
}

fn random_string(len: usize) -> String {
    rand::thread_rng()
        .sample_iter(&rand::distributions::Alphanumeric)
        .take(len)
        .map(char::from)
        .collect()
}

/// Minimal HTTP/1.1 GET over a raw socket (no extra deps); returns the whole
/// response. `Connection: close` makes the body the tail of the stream.
fn http_get(port: u16, path: &str, token: &str) -> Option<String> {
    let mut s = TcpStream::connect(("127.0.0.1", port)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    s.set_write_timeout(Some(Duration::from_secs(2))).ok()?;
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    s.write_all(req.as_bytes()).ok()?;
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).to_string())
}

fn start_sidecar(app: &tauri::AppHandle) -> bool {
    let st = app.state::<AppState>();
    if st.shutting_down.load(Ordering::SeqCst) {
        return false;
    }
    // local (non-roaming) data dir: the index + thumbnails can be many GB
    let data_dir = match app.path().app_local_data_dir() {
        Ok(d) => d.join("index_data"),
        Err(_) => return false,
    };
    let _ = fs::create_dir_all(&data_dir);
    // stale-pid cleanup only on the first launch of this session; respawns know
    // their own child is already dead
    let first_launch = st.port.lock().map(|p| p.is_none()).unwrap_or(true);
    if first_launch {
        kill_stale_sidecar(&data_dir);
    }

    // choose the port once per app run and reuse it across respawns, so the
    // base URL handed to the frontend stays valid all session
    let port = {
        let mut p = match st.port.lock() {
            Ok(p) => p,
            Err(_) => return false,
        };
        match *p {
            Some(p) => p,
            None => match free_port() {
                Some(port) => {
                    *p = Some(port);
                    port
                }
                None => return false,
            },
        }
    };
    // token and boot id are generated here and passed via env, so readiness
    // never depends on reading (possibly stale) files from a previous launch
    let token = random_string(43);
    let boot_id = random_string(16);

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

    // sidecar output goes to a log file (kept across respawns, capped at 5 MB)
    // so a missing python or an import crash stays diagnosable
    let log_path = data_dir.join("sidecar.log");
    if fs::metadata(&log_path)
        .map(|m| m.len() > 5 * 1024 * 1024)
        .unwrap_or(false)
    {
        let _ = fs::remove_file(&log_path);
    }
    let log = match OpenOptions::new().create(true).append(true).open(&log_path) {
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
        .env("SIGHTLINE_BOOT_ID", &boot_id)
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
        let mut slot = st.child.lock().unwrap();
        *slot = Some(child);
    }
    // The token slot stays empty until the readiness probe below confirms the
    // sidecar actually answers: handing the token out at spawn made the
    // frontend treat "process started" as "backend up" and fire API calls
    // into a sidecar that is still loading the model. On a respawn the old
    // token is invalid anyway, so clear it up front and refill on readiness.
    {
        let mut slot = st.token.lock().unwrap();
        *slot = None;
    }
    {
        let mut slot = st.base_url.lock().unwrap();
        *slot = format!("http://127.0.0.1:{port}");
    }
    {
        let mut slot = st.data_dir.lock().unwrap();
        *slot = Some(data_dir);
    }
    {
        let mut slot = st.boot_id.lock().unwrap();
        *slot = boot_id.clone();
    }

    // Readiness: poll the chosen port with a real HTTP request and only accept a
    // response that carries this launch's boot id -- a bare TCP connect could
    // succeed against a foreign process that grabbed the port. No short fixed
    // deadline while the child is alive: the first launch downloads the model
    // and can exceed any reasonable cap.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let deadline = Instant::now() + Duration::from_secs(600);
        loop {
            if handle.state::<AppState>().shutting_down.load(Ordering::SeqCst) {
                return;
            }
            // a newer sidecar launch superseded this one; stop polling
            let current = handle
                .state::<AppState>()
                .boot_id
                .lock()
                .map(|b| b.clone())
                .unwrap_or_default();
            if current != boot_id {
                return;
            }
            if Instant::now() > deadline {
                eprintln!("[sidecar] not ready within 600s; see sidecar.log");
                return;
            }
            if let Some(body) = http_get(port, "/status", &token) {
                if body.contains(&boot_id) {
                    println!("[sidecar] backend is up on port {port}");
                    // only now is the backend truly serving: release the token
                    // to the frontend (backend_token waits on this slot)
                    if let Ok(mut t) = handle.state::<AppState>().token.lock() {
                        *t = Some(token.clone());
                    }
                    return;
                }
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

/// True if a child is running and has exited (try_wait reaped it), or no child
/// slot is set (a failed respawn must not look "alive" to the watchdog).
fn child_dead(app: &tauri::AppHandle) -> bool {
    let st = app.state::<AppState>();
    let mut guard = match st.child.lock() {
        Ok(g) => g,
        Err(_) => return true,
    };
    match &mut *guard {
        Some(ch) => ch.try_wait().map(|s| s.is_some()).unwrap_or(true),
        None => true,
    }
}

/// Respawn the sidecar if it dies mid-session (crash, OOM), up to 2 restarts.
/// The port is reused, so the frontend keeps talking to the same base URL.
fn spawn_watchdog(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let st = app.state::<AppState>();
            if st.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            if !child_dead(&app) {
                continue;
            }
            let attempt = {
                let mut r = st.restarts.lock().unwrap();
                *r += 1;
                *r
            };
            {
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
                if let Ok(mut t) = st.token.lock() {
                    *t = None;
                }
                return;
            }
        }
    });
}

fn kill_sidecar(app: &tauri::AppHandle) {
    // set first so the watchdog (and any in-flight respawn) stops instead of
    // spawning a new sidecar after this kill -- an orphaned sidecar would share
    // the data dir with the next launch's sidecar and corrupt the index
    app.state::<AppState>()
        .shutting_down
        .store(true, Ordering::SeqCst);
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
            // doesn't try to kill an unrelated reused PID.
            // A PyInstaller onefile sidecar is a bootloader parent with a python
            // child: child.kill() only kills the parent and orphans the real
            // backend, so kill the whole tree on Windows.
            #[cfg(windows)]
            {
                let pid = child.id();
                let killed_tree = Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/F", "/T"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if !killed_tree {
                    let _ = child.kill();
                }
                let _ = child.wait();
            }
            #[cfg(not(windows))]
            {
                let _ = child.kill();
                let _ = child.wait();
            }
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
            port: Mutex::new(None),
            boot_id: Mutex::new(String::new()),
            shutting_down: AtomicBool::new(false),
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
        .invoke_handler(tauri::generate_handler![backend_token, backend_base_url, sidecar_log_tail])
        .build(tauri::generate_context!())
        .expect("error while building Sightline");

    app.run(|app, event| {
        // also clean up on paths that skip CloseRequested (crash-safe exit)
        if let tauri::RunEvent::Exit = event {
            kill_sidecar(app);
        }
    });
}
