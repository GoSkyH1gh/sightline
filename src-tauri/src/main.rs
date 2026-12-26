#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Sightline desktop shell.
//!
//! Runs the Python indexing backend in-process (see embed.rs): no sidecar
//! child process, no watchdog, no pid files, nothing to orphan or respawn.
//! The frontend learns the per-launch base URL + bearer token through the
//! `backend_token` / `backend_base_url` commands; the token slot is only filled
//! once the backend answers /status with this launch's boot id, so the UI
//! stays on the boot screen while the model loads. `backend_error` surfaces a
//! startup crash (with traceback, via `backend_log_tail`) instead of letting
//! the boot screen spin until its deadline. Single instance + tray.

mod clipboard;
mod embed;

use std::fs::{self, OpenOptions};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tauri::Manager;

struct AppState {
    backend: Arc<Mutex<embed::BackendState>>,
    logs: Arc<embed::LogRing>,
    data_dir: PathBuf,
}

#[tauri::command]
fn backend_token(state: tauri::State<'_, AppState>) -> Result<String, String> {
    let st = state.backend.lock().unwrap_or_else(|e| e.into_inner());
    match &st.token {
        Some(t) => Ok(t.clone()),
        // if the backend failed to start, say why instead of "not ready yet"
        // so the boot screen can show the real error immediately
        None => Err(st.error.clone().unwrap_or_else(|| "backend not ready yet".to_string())),
    }
}

/// Startup error of the embedded backend (Python traceback etc.), if any.
/// Null while the backend is still starting or once it is up.
#[tauri::command]
fn backend_error(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    Ok(state.backend.lock().unwrap_or_else(|e| e.into_inner()).error.clone())
}

#[tauri::command]
fn backend_base_url(state: tauri::State<'_, AppState>) -> Result<String, String> {
    Ok(state
        .backend
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .base_url
        .clone())
}

/// Latest backend boot progress as `phase|pct|message` (pct -1 = indeterminate),
/// or null when the backend hasn't emitted any yet. The boot screen polls this
/// to show real progress while the model downloads/loads at startup.
#[tauri::command]
fn boot_progress(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    // filter through parse_progress so a malformed line never reaches the UI
    Ok(state.logs.last_progress().filter(|raw| embed::parse_progress(raw).is_some()))
}

/// Last `lines` lines of the backend log, so the in-app error screen can show
/// the actual crash instead of a generic "not responding".
#[tauri::command]
fn backend_log_tail(state: tauri::State<'_, AppState>, lines: Option<usize>) -> Result<String, String> {
    let n = lines.unwrap_or(80).clamp(1, 400);
    let tail = state.logs.tail(n);
    if !tail.is_empty() {
        return Ok(tail);
    }
    // log capture may not have been installed (interpreter failed to init):
    // fall back to the log file on disk
    let content = fs::read_to_string(state.data_dir.join("backend.log")).map_err(|e| e.to_string())?;
    let mut tail: Vec<&str> = content.lines().rev().take(n).collect();
    tail.reverse();
    Ok(tail.join("\n"))
}

fn main() {
    // Headless verification mode (no window): start the embedded backend and
    // print EMBED_READY <url> once it answers /status. Used by smoke tests.
    if std::env::var("SIGHTLINE_EMBED_TEST").is_ok() {
        std::process::exit(embed::run_headless());
    }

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
        .setup(|app| {
            // local (non-roaming) data dir: the index + thumbnails can be many GB.
            // Failures here (unwritable/redirected LOCALAPPDATA, AV blocking) must
            // surface on the boot screen, not panic the whole app.
            let data_dir = match app.path().app_local_data_dir() {
                Ok(d) => d.join("index_data"),
                Err(e) => {
                    let msg = format!("Sightline couldn't find its data folder: {e}");
                    embed::err_line(&format!("[setup] {msg}"));
                    app.manage(AppState {
                        backend: Arc::new(Mutex::new(embed::BackendState::failed(0, msg))),
                        logs: Arc::new(embed::LogRing::new(400, None)),
                        data_dir: PathBuf::new(),
                    });
                    return Ok(());
                }
            };
            if let Err(e) = fs::create_dir_all(&data_dir) {
                let msg = format!(
                    "Sightline can't create its data folder {}: {e}",
                    data_dir.display()
                );
                embed::err_line(&format!("[setup] {msg}"));
                app.manage(AppState {
                    backend: Arc::new(Mutex::new(embed::BackendState::failed(0, msg))),
                    logs: Arc::new(embed::LogRing::new(400, None)),
                    data_dir: data_dir.clone(),
                });
                return Ok(());
            }
            // artifacts of the old sidecar design (pid file, its log) are dead
            // weight now that the backend runs in-process; remove them once
            let _ = fs::remove_file(data_dir.join(".sidecar.pid"));
            let _ = fs::remove_file(data_dir.join("sidecar.log"));
            // backend output goes to a log file (kept across launches, capped at
            // 5 MB) and into the in-memory ring the error screen reads
            let log_path = data_dir.join("backend.log");
            if fs::metadata(&log_path)
                .map(|m| m.len() > 5 * 1024 * 1024)
                .unwrap_or(false)
            {
                let _ = fs::remove_file(&log_path);
            }
            let log_file = OpenOptions::new().create(true).append(true).open(&log_path).ok();
            let ring = Arc::new(embed::LogRing::new(400, log_file));
            let paths = embed::python_paths();
            let backend = embed::start_async(data_dir.clone(), paths, ring.clone());
            app.manage(AppState { backend: backend.clone(), logs: ring, data_dir });

            // the tray is nice-to-have: if the icon/menu can't be built, keep
            // going without it instead of failing setup
            let tray = (|| -> Result<(), String> {
                let show = tauri::menu::MenuItemBuilder::with_id("show", "Show Sightline")
                    .build(app)
                    .map_err(|e| e.to_string())?;
                let quit = tauri::menu::MenuItemBuilder::with_id("quit", "Quit")
                    .build(app)
                    .map_err(|e| e.to_string())?;
                let menu = tauri::menu::MenuBuilder::new(app)
                    .items(&[&show, &quit])
                    .build()
                    .map_err(|e| e.to_string())?;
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
                            let st = app.state::<AppState>();
                            embed::stop(&st.backend);
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .icon(tray_icon)
                    .build(app)
                    .map_err(|e| e.to_string())?;
                Ok(())
            })();
            if let Err(e) = tray {
                embed::err_line(&format!("[setup] tray unavailable, continuing without it: {e}"));
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                let st = window.app_handle().state::<AppState>();
                embed::stop(&st.backend);
            }
        })
        .invoke_handler(tauri::generate_handler![backend_token, backend_base_url, backend_error, backend_log_tail, boot_progress, clipboard::copy_image_to_clipboard])
        .build(tauri::generate_context!())
        .expect("error while building Sightline");

    // run_return lets us finish Tauri cleanup and then terminate with
    // hard_exit. App::run ends in std::process::exit, whose CRT atexit/DLL
    // detach teardown can hang while the embedded Python/PyTorch/DirectML
    // stack is loaded — the window closes but an invisible process keeps
    // holding the data-dir lock and GBs of RAM until killed.
    let exit_code = app.run_return(|app, event| {
        // also clean up on paths that skip CloseRequested
        if let tauri::RunEvent::Exit = event {
            let st = app.state::<AppState>();
            embed::stop(&st.backend);
            // if cleanup before run_return itself stalls, kill after a grace period
            embed::arm_hard_exit(std::time::Duration::from_secs(2), 0);
        }
    });
    embed::hard_exit(exit_code);
}
