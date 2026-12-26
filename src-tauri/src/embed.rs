//! In-process Python backend.
//!
//! Instead of spawning `backend/main.py` as a sidecar child process (spawn /
//! supervise / respawn / kill-on-exit), this module embeds CPython into the app
//! via PyO3 and runs the FastAPI app with uvicorn on a dedicated Python thread,
//! bound to 127.0.0.1 only. There is no second process: if the app dies, the
//! backend dies with it, and there is nothing to orphan or respawn.
//!
//! The frontend contract is unchanged: `backend_base_url` / `backend_token`
//! commands plus plain HTTP with the per-launch bearer token. The token slot is
//! only filled once the readiness probe (`GET /status` echoing this launch's
//! boot id) succeeds, so the UI still waits on the boot screen during model load.
//!
//! Python stdout/stderr are captured into a bounded ring buffer (shown by the
//! in-app error screen via `backend_log_tail`) and teed to backend.log.

use std::collections::VecDeque;
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::TcpStream;
#[cfg(unix)]
use std::os::unix::io::AsRawFd;
#[cfg(windows)]
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use pyo3::prelude::*;
use pyo3::types::{PyDict, PyModule};
use rand::Rng;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner()) // survive poisoning from a panicking thread
}

// Best-effort terminal output: a release build uses the Windows GUI subsystem
// and normally has no console attached, so stdout/stderr writes fail. Ignore
// the error rather than letting println!/eprintln! panic the app on startup.
// Redirected output (the headless smoke test) still works.
pub fn out_line(msg: &str) {
    let _ = writeln!(std::io::stdout(), "{msg}");
}

pub fn err_line(msg: &str) {
    let _ = writeln!(std::io::stderr(), "{msg}");
}

// ---------------------------------------------------------------- log capture

pub struct LogRing {
    cap: usize,
    lines: Mutex<VecDeque<String>>,
    file: Mutex<Option<File>>,
    bytes: AtomicU64,
}

impl LogRing {
    pub fn new(cap: usize, file: Option<File>) -> Self {
        Self { cap, lines: Mutex::new(VecDeque::with_capacity(cap + 1)), file: Mutex::new(file), bytes: AtomicU64::new(0) }
    }
    pub fn push_line(&self, line: &str) {
        {
            let mut q = lock(&self.lines);
            if q.len() >= self.cap {
                q.pop_front();
            }
            q.push_back(line.to_owned());
        }
        // ring lock released before touching the file (fixed lock order)
        let mut g = lock(&self.file);
        if let Some(f) = g.as_mut() {
            let _ = writeln!(f, "{line}"); // unbuffered File: survives a crash
            let _ = f.flush();
            // rotate during the session too, not only at startup: a long
            // session would otherwise grow backend.log without bound
            let n = line.len() as u64 + 1;
            if self.bytes.fetch_add(n, Ordering::Relaxed) + n > 5 * 1024 * 1024 {
                let _ = f.set_len(0);
                let _ = f.seek(SeekFrom::Start(0));
                self.bytes.store(0, Ordering::Relaxed);
            }
        }
    }
    pub fn tail(&self, n: usize) -> String {
        let q = lock(&self.lines);
        let start = q.len().saturating_sub(n);
        q.iter().skip(start).cloned().collect::<Vec<_>>().join("\n")
    }
    /// The newest `[progress] phase|pct|message` line, if any (backend boot
    /// progress; the stream tags are `[stdout] `/`[stderr] `).
    /// The newest `n` captured lines (for surfacing startup errors).
    pub fn last_lines(&self, n: usize) -> Vec<String> {
        let q = lock(&self.lines);
        q.iter().rev().take(n).cloned().collect::<Vec<_>>().into_iter().rev().collect()
    }

    pub fn last_progress(&self) -> Option<String> {
        let q = lock(&self.lines);
        q.iter().rev().find_map(|l| l.split_once("[progress] ").map(|(_, rest)| rest.to_string()))
    }
}

/// Parse a `phase|pct|message` progress payload (already stripped of the
/// `[progress] ` marker). Returns None on malformed input.
pub fn parse_progress(raw: &str) -> Option<(String, i32, String)> {
    let mut parts = raw.splitn(3, '|');
    let phase = parts.next()?.to_string();
    let pct = parts.next()?.parse().ok()?;
    let message = parts.next().unwrap_or("").to_string();
    if phase.is_empty() {
        return None;
    }
    Some((phase, pct, message))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_progress_payload() {
        assert_eq!(
            parse_progress("download|42|Downloading the model: 300 MB of 700 MB"),
            Some(("download".into(), 42, "Downloading the model: 300 MB of 700 MB".into()))
        );
        assert_eq!(parse_progress("load-model|-1|Loading the model"), Some(("load-model".into(), -1, "Loading the model".into())));
        assert_eq!(parse_progress("ready|100|Ready"), Some(("ready".into(), 100, "Ready".into())));
        assert_eq!(parse_progress("bad"), None);
        assert_eq!(parse_progress("|5|x"), None);
        assert_eq!(parse_progress("phase|notanumber|x"), None);
    }

    #[test]
    fn ring_returns_latest_progress_line() {
        let ring = LogRing::new(10, None);
        ring.push_line("[stdout] hello");
        ring.push_line("[stdout] [progress] start|0|Starting");
        ring.push_line("[stderr] [progress] download|55|Downloading");
        ring.push_line("[stdout] noise");
        assert_eq!(ring.last_progress().as_deref(), Some("download|55|Downloading"));
        let (phase, pct, msg) = parse_progress(&ring.last_progress().unwrap()).unwrap();
        assert_eq!((phase.as_str(), pct, msg.as_str()), ("download", 55, "Downloading"));
    }

    #[test]
    fn hard_exit_terminates_a_child_promptly() {
        const CHILD_ENV: &str = "SIGHTLINE_HARD_EXIT_TEST_CHILD";
        if std::env::var_os(CHILD_ENV).is_some() {
            hard_exit(7);
        }
        let exe = std::env::current_exe().unwrap();
        let mut child = std::process::Command::new(exe)
            .arg("hard_exit_terminates_a_child_promptly")
            .arg("--nocapture")
            .env(CHILD_ENV, "1")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                assert_eq!(status.code(), Some(7));
                return;
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("hard_exit child did not terminate promptly");
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn armed_watchdog_terminates_a_stalled_child() {
        const CHILD_ENV: &str = "SIGHTLINE_EXIT_WATCHDOG_TEST_CHILD";
        if std::env::var_os(CHILD_ENV).is_some() {
            arm_hard_exit(Duration::from_millis(100), 9);
            thread::sleep(Duration::from_secs(60));
            std::process::exit(1);
        }
        let exe = std::env::current_exe().unwrap();
        let mut child = std::process::Command::new(exe)
            .arg("armed_watchdog_terminates_a_stalled_child")
            .arg("--nocapture")
            .env(CHILD_ENV, "1")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                assert_eq!(status.code(), Some(9));
                return;
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("stalled child was not terminated by the exit watchdog");
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

/// sys.stdout/sys.stderr replacement: splits arbitrary write chunks into lines
/// and feeds the ring + log file. Called from any Python thread with the GIL.
#[pyclass(frozen)]
struct PyLogWriter {
    ring: Arc<LogRing>,
    tag: &'static str,
    fd: i32,
    pending: Mutex<String>,
}

#[pymethods]
impl PyLogWriter {
    fn write(&self, data: &str) -> PyResult<usize> {
        let mut pending = lock(&self.pending);
        pending.push_str(data);
        let buf = std::mem::take(&mut *pending);
        if let Some(i) = buf.rfind('\n') {
            for line in buf[..=i].split_inclusive('\n') {
                let l = line.strip_suffix('\n').unwrap_or(line);
                self.ring.push_line(&format!("[{}] {}", self.tag, l));
            }
            *pending = buf[i + 1..].to_owned();
        } else {
            *pending = buf;
        }
        Ok(data.len())
    }
    fn writelines(&self, lines: Bound<'_, PyAny>) -> PyResult<()> {
        for item in lines.try_iter()? {
            self.write(item?.extract::<&str>()?)?;
        }
        Ok(())
    }
    fn flush(&self) {}
    fn isatty(&self) -> bool {
        false
    }
    fn fileno(&self) -> i32 {
        self.fd
    }
    #[getter]
    fn encoding(&self) -> &'static str {
        "utf-8"
    }
}

/// Install the writers immediately after interpreter init and BEFORE importing
/// uvicorn/FastAPI, so their logging handlers bind to our sys.stderr.
fn install_log_capture(py: Python<'_>, ring: Arc<LogRing>) -> PyResult<()> {
    let sys = PyModule::import(py, "sys")?;
    for (attr, tag, fd) in [
        ("stdout", "stdout", 1i32),
        ("stderr", "stderr", 2i32),
        ("__stdout__", "stdout", 1i32),
        ("__stderr__", "stderr", 2i32),
    ] {
        let w = Py::new(py, PyLogWriter { ring: ring.clone(), tag, fd, pending: Mutex::new(String::new()) })?;
        sys.setattr(attr, w)?;
    }
    Ok(())
}

/// Python -> Rust channel so the uvicorn thread can report fatal errors
/// (with traceback, which also lands in the log ring via stderr).
#[pyclass]
struct Reporter {
    tx: Mutex<Option<Sender<Result<(), String>>>>,
    ptx: Mutex<Option<Sender<u16>>>,
}

#[pymethods]
impl Reporter {
    fn report(&self, ok: bool, msg: &str) {
        if let Some(tx) = lock(&self.tx).take() {
            let _ = tx.send(if ok { Ok(()) } else { Err(msg.to_string()) });
        }
    }

    /// Bound-port notification: the backend reports the OS-assigned port
    /// directly, so readiness doesn't depend on scraping uvicorn's log line.
    fn report_port(&self, port: u16) {
        if let Some(tx) = lock(&self.ptx).take() {
            let _ = tx.send(port);
        }
    }
}

// ---------------------------------------------------------------- backend state

pub struct BackendState {
    pub port: u16,
    pub base_url: String,
    /// Filled only after the readiness probe passes; the frontend polls
    /// backend_token until then (boot screen shows meanwhile).
    pub token: Option<String>,
    pub error: Option<String>,
    server: Option<Py<PyAny>>, // uvicorn Server, for graceful shutdown
}

impl BackendState {
    /// Placeholder while the backend boots on its own thread: no port yet, so
    /// the frontend stays on the boot screen and polls token/error.
    pub fn starting() -> Self {
        Self {
            port: 0,
            base_url: String::new(),
            token: None,
            error: None,
            server: None,
        }
    }

    /// State used when the backend never started (e.g. no free port), so the
    /// frontend commands still have something to read.
    pub fn failed(port: u16, error: String) -> Self {
        Self {
            port,
            base_url: format!("http://127.0.0.1:{port}"),
            token: None,
            error: Some(error),
            server: None,
        }
    }
}

fn with_state<R>(state: &Arc<Mutex<BackendState>>, f: impl FnOnce(&mut BackendState) -> R) -> R {
    let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut g)
}

// ---------------------------------------------------------------- helpers

/// Security-sensitive random strings (bearer token, boot id): OsRng
/// (CSPRNG) — never thread_rng, which is a ChaCha PRNG not meant for tokens.
pub fn random_string(len: usize) -> String {
    rand::rngs::OsRng
        .sample_iter(&rand::distributions::Alphanumeric)
        .take(len)
        .map(char::from)
        .collect()
}

/// Minimal HTTP/1.1 GET over a raw socket (no extra deps).
pub fn http_get(port: u16, path: &str, token: &str) -> Option<String> {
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

// ---------------------------------------------------------------- start/stop

/// Paths the embedded interpreter needs. Dev: repo backend + its uv venv.
/// Release: pyembed/python runtime + backend code bundled next to the exe.
pub struct PythonPaths {
    pub backend_dir: PathBuf,
    pub site_packages: PathBuf,
    pub python_exe: PathBuf,
}

#[cfg(debug_assertions)]
pub fn dev_python_paths() -> PythonPaths {
    let backend = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../backend");
    let venv = backend.join(".venv");
    PythonPaths {
        backend_dir: backend,
        site_packages: venv.join("Lib").join("site-packages"),
        python_exe: venv.join("Scripts").join("python.exe"),
    }
}

pub fn python_paths() -> PythonPaths {
    #[cfg(debug_assertions)]
    {
        dev_python_paths()
    }
    #[cfg(not(debug_assertions))]
    {
        release_python_paths()
    }
}

#[cfg(not(debug_assertions))]
pub fn release_python_paths() -> PythonPaths {
    // bundle.resources layout: the Windows resource root is the exe's own dir,
    // so the runtime lands at <exe dir>/pyembed/python and the backend code at
    // <exe dir>/backend (fallback: a resources/ subdir, older bundler layouts)
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));
    let base = [exe_dir.clone(), exe_dir.join("resources")]
        .into_iter()
        .find(|d| d.join("pyembed").join("python").join("python.exe").exists())
        .unwrap_or(exe_dir);
    let py = base.join("pyembed").join("python");
    PythonPaths {
        backend_dir: base.join("backend"),
        site_packages: py.join("Lib").join("site-packages"),
        python_exe: py.join("python.exe"),
    }
}

/// Set all backend env vars and PYTHON* path vars. Must run BEFORE the first
/// pyo3 attach (the interpreter snapshots the environment at init, and main.py
/// reads its config from os.environ at import).
fn set_backend_env(data_dir: &Path, port: u16, token: &str, boot_id: &str, paths: &PythonPaths) {
    std::env::set_var("PYTHONUNBUFFERED", "1");
    std::env::set_var("SIGHTLINE_DATA_DIR", data_dir);
    std::env::set_var("SIGHTLINE_HOST", "127.0.0.1");
    std::env::set_var("SIGHTLINE_PORT", port.to_string());
    std::env::set_var("SIGHTLINE_TOKEN", token);
    std::env::set_var("SIGHTLINE_BOOT_ID", boot_id);
    // embedded mode: the backend must not write the token to disk
    std::env::set_var("SIGHTLINE_EMBED", "1");
    // PYTHONPATH gets the backend code; the venv site-packages is added via
    // site.addsitedir in the bootstrap (so .pth files there are processed)
    std::env::set_var("PYTHONPATH", &paths.backend_dir);
    #[cfg(debug_assertions)]
    {
        // dev: the DLLs are copied next to the exe, but the stdlib Lib/ is not;
        // point the interpreter at the real base install
        std::env::set_var("PYTHONHOME", env!("PYO3_BASE_DIR"));
        // Tauri WebView origins are already allowlisted in main.py; add the
        // vite dev servers so `tauri dev` works against the in-process backend
        // too. Release builds must NOT allow these origins (any local web app
        // on those ports would get CORS access). An explicit
        // SIGHTLINE_ALLOWED_ORIGINS from the environment wins (tests).
        if std::env::var("SIGHTLINE_ALLOWED_ORIGINS").is_err() {
            std::env::set_var("SIGHTLINE_ALLOWED_ORIGINS", "http://localhost:5173,http://localhost:5174");
        }
    }
    #[cfg(not(debug_assertions))]
    {
        // release: python-build-standalone runtime bundled next to the exe;
        // PYTHONHOME = the dir containing python.exe (owns Lib/ and DLLs/)
        if let Some(py_dir) = paths.python_exe.parent() {
            std::env::set_var("PYTHONHOME", py_dir);
        }
    }
}

/// Start the embedded backend. Returns shared state; the token field flips to
/// Some once the readiness probe succeeds (or error is set on failure).
pub fn start(
    data_dir: &Path,
    paths: &PythonPaths,
    log_ring: Arc<LogRing>,
) -> Result<Arc<Mutex<BackendState>>, String> {
    let state = Arc::new(Mutex::new(BackendState::starting()));
    start_with_state(data_dir, paths, log_ring, state.clone())?;
    Ok(state)
}

/// Boot the backend on the current thread into an existing shared state
/// (start_async runs this on a dedicated thread).
pub fn start_with_state(
    data_dir: &Path,
    paths: &PythonPaths,
    log_ring: Arc<LogRing>,
    state: Arc<Mutex<BackendState>>,
) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("create data dir: {e}"))?;
    let token = random_string(43);
    let boot_id = random_string(16);
    // port 0: the OS assigns a free port when the backend binds its own socket,
    // so there is no bind-release-rebind race at all (passing a pre-bound fd is
    // not portable: uvicorn's fd= path is Unix-only and this Windows Python lacks
    // AF_UNIX). The backend reports the assigned port over the ptx channel; the
    // readiness thread falls back to uvicorn's log line if that is missed.
    set_backend_env(data_dir, 0, &token, &boot_id, paths);

    let (tx, rx) = channel::<Result<(), String>>();
    let (ptx, prx) = channel::<u16>();

    // One attach: install log capture, then import the app and spawn the
    // uvicorn thread. The attach ends immediately; the event loop lives in
    // the Python thread and takes the GIL only while running Python.
    // catch_unwind: a failed interpreter init (bad PYTHONHOME etc.) panics
    // inside pyo3's auto-initialize, and that must become an app error, not
    // a hard crash with no log.
    let attach_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        Python::attach(|py| -> PyResult<Py<PyAny>> {
            install_log_capture(py, log_ring.clone())?;
            let reporter = Py::new(py, Reporter { tx: Mutex::new(Some(tx)), ptx: Mutex::new(Some(ptx)) })?;
            let globals = PyDict::new(py);
            globals.set_item("REPORTER", reporter)?;
            globals.set_item("BACKEND_DIR", paths.backend_dir.to_string_lossy().as_ref())?;
            globals.set_item("VENV_SITE", paths.site_packages.to_string_lossy().as_ref())?;
            globals.set_item("VENV_PY", paths.python_exe.to_string_lossy().as_ref())?;
            globals.set_item("PORT", 0)?;
            let code = CString::new(
                r#"
import os, sys, site, threading, traceback
site.addsitedir(VENV_SITE)
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)
sys.executable = VENV_PY
# resolve extension-module DLLs explicitly instead of relying on CPython's
# implicit <PYTHONHOME>/DLLs probing (the release bundle layout)
for _d in (sys.prefix, os.path.join(sys.prefix, "DLLs")):
    if os.path.isdir(_d):
        try:
            os.add_dll_directory(_d)
        except (OSError, AttributeError):
            pass
import socket
import uvicorn
import main as backend_main  # FastAPI app; __main__ guard prevents auto-start
# bind ourselves and report the OS-assigned port directly: scraping it from
# uvicorn's log line can miss the marker if the ring scrolls past it mid-import
_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
_sock.bind(("127.0.0.1", 0))
_sock.listen(128)
REPORTER.report_port(_sock.getsockname()[1])
server = uvicorn.Server(uvicorn.Config(
    backend_main.app, host="127.0.0.1", port=0, loop="asyncio", http="auto", workers=1,
))
def _run():
    try:
        import asyncio
        asyncio.run(server.serve(sockets=[_sock]))  # signal handlers auto-skipped off the main thread
        REPORTER.report(True, "")
    except BaseException:
        REPORTER.report(False, traceback.format_exc())
threading.Thread(target=_run, name="uvicorn", daemon=True).start()
"#,
            )
            .map_err(|e| pyo3::PyErr::new::<pyo3::exceptions::PyValueError, _>(format!("bootstrap code: {e}")))?;
            py.run(&code, Some(&globals), None)?;
            let server = globals
                .get_item("server")?
                .ok_or_else(|| pyo3::PyErr::new::<pyo3::exceptions::PyRuntimeError, _>("no server in globals"))?;
            Ok(server.unbind())
        })
    }));
    let server = match attach_result {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return Err(format!("python bootstrap failed: {e}")),
        Err(e) => {
            let detail = e
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string()))
                .unwrap_or_else(|| "unknown panic".to_string());
            let msg = format!(
                "embedded Python interpreter failed to initialize: {detail} (check PYTHONHOME/PYTHONPATH)"
            );
            log_ring.push_line(&format!("[stderr] {msg}"));
            return Err(msg);
        }
    };

    with_state(&state, |st| st.server = Some(server));

    // Readiness probe on its own thread: only accept a /status response that
    // carries this launch's boot id, so a foreign process on the port can't
    // impersonate the backend. Fills the token slot => frontend unlocks.
    {
        let state = state.clone();
        let token = token.clone();
        let boot_id = boot_id.clone();
        let ring = log_ring.clone();
        thread::Builder::new()
            .name("backend-readiness".into())
            .spawn(move || {
                let prx = prx;
                // generous ceiling for a slow first-run model download; on
                // timeout the error is shown but the loop keeps polling, so a
                // backend that comes up late still unlocks the app
                let deadline = Instant::now() + Duration::from_secs(30 * 60);
                let mut timed_out = false;
                loop {
                    match rx.try_recv() {
                        Ok(Err(e)) => {
                            with_state(&state, |st| st.error = Some(format!("backend thread died:\n{e}")));
                            return;
                        }
                        Ok(Ok(())) => {
                            // include the captured log tail so the real cause (e.g. the
                            // data-dir lock message) is visible, not a generic line
                            let tail = ring.last_lines(15).join("\n");
                            with_state(&state, |st| {
                                st.error = Some(if tail.is_empty() {
                                    "backend server exited before becoming ready".into()
                                } else {
                                    format!("backend server exited before becoming ready:\n{tail}")
                                })
                            });
                            return;
                        }
                        Err(_) => {}
                    }
                    let port = with_state(&state, |st| {
                        if st.port == 0 {
                            // primary: the backend reports the bound port directly;
                            // fallback: uvicorn's startup log line in the ring
                            match prx.try_recv() {
                                Ok(p) if p > 0 => {
                                    st.port = p;
                                    st.base_url = format!("http://127.0.0.1:{p}");
                                }
                                Ok(_) => {} // port 0 is not a real port; keep polling
                                Err(_) => {
                                    const MARKER: &str = "Uvicorn running on http://127.0.0.1:";
                                    for line in ring.last_lines(400) {
                                        if let Some(idx) = line.find(MARKER) {
                                            let rest = &line[idx + MARKER.len()..];
                                            let digits: String = rest
                                                .chars()
                                                .take_while(|c| c.is_ascii_digit())
                                                .collect();
                                            if let Ok(p) = digits.parse::<u16>() {
                                                if p > 0 {
                                                    st.port = p;
                                                    st.base_url = format!("http://127.0.0.1:{p}");
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        st.port
                    });
                    if port > 0 {
                        if let Some(body) = http_get(port, "/status", &token) {
                            if body.contains(&boot_id) {
                                with_state(&state, |st| st.token = Some(token.clone()));
                                out_line(&format!("[backend] in-process server is up on port {port}"));
                                return;
                            }
                        }
                    }
                    if Instant::now() > deadline && !timed_out {
                        timed_out = true;
                        with_state(&state, |st| {
                            st.error = Some(
                                "Startup is taking unusually long; Sightline is still working on it. Keep waiting or restart the app. See the log for details.".into(),
                            )
                        });
                    }
                    thread::sleep(Duration::from_millis(500));
                }
            })
            .map_err(|e| format!("spawn readiness thread: {e}"))?;
    }

    Ok(())
}

/// Start the backend on a dedicated thread so the UI thread stays responsive:
/// interpreter init + the backend import block for seconds on a cold machine,
/// and the setup hook runs before the event loop starts pumping. Returns the
/// shared state immediately; the frontend stays on the boot screen until the
/// readiness probe fills `token`.
pub fn start_async(
    data_dir: PathBuf,
    paths: PythonPaths,
    log_ring: Arc<LogRing>,
) -> Arc<Mutex<BackendState>> {
    let state = Arc::new(Mutex::new(BackendState::starting()));
    let state2 = state.clone();
    let spawned = thread::Builder::new()
        .name("backend-boot".into())
        .spawn(move || {
            if let Err(e) = start_with_state(&data_dir, &paths, log_ring, state2.clone()) {
                err_line(&format!("[backend] start failed: {e}"));
                with_state(&state2, |st| st.error = Some(e));
            }
        });
    if spawned.is_err() {
        return Arc::new(Mutex::new(BackendState::failed(
            0,
            "could not start the backend thread".into(),
        )));
    }
    state
}

/// Graceful stop: ask uvicorn to exit its loop. Never call Py_Finalize — the
/// process is exiting anyway and finalizing with live Python threads can hang.
pub fn stop(state: &Arc<Mutex<BackendState>>) {
    let server = with_state(state, |st| st.server.take());
    if let Some(server) = server {
        Python::attach(|py| {
            let _ = server.bind(py).setattr("should_exit", true);
        });
    }
}

static EXIT_WATCHDOG_ARMED: AtomicBool = AtomicBool::new(false);

/// Terminate the process without running C-runtime atexit handlers or DLL
/// detach notifications. Normal process teardown (`std::process::exit`) can
/// hang with the embedded PyTorch/DirectML/WebView2 DLLs loaded, leaving an
/// invisible process holding the data-dir lock and GBs of RAM. SQLite WAL and
/// the persistent queue tolerate an abrupt exit: the next launch resets a
/// running job to pending and resumes it.
pub fn hard_exit(code: i32) -> ! {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentProcess() -> *mut core::ffi::c_void;
            fn TerminateProcess(process: *mut core::ffi::c_void, exit_code: u32) -> i32;
        }
        // TerminateProcess returns only on failure.
        unsafe {
            let _ = TerminateProcess(GetCurrentProcess(), code as u32);
        }
    }
    // Fallback (and non-Windows): the ordinary exit path.
    std::process::exit(code);
}

/// Last-resort watchdog for shutdown stalls after the exit event (for example
/// inside Tauri cleanup): the process is killed by force after `grace`.
pub fn arm_hard_exit(grace: Duration, code: i32) {
    if EXIT_WATCHDOG_ARMED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = thread::Builder::new()
        .name("exit-watchdog".into())
        .spawn(move || {
            thread::sleep(grace);
            hard_exit(code);
        });
}

/// Headless mode for testing without a display: SIGHTLINE_EMBED_TEST=1 cargo run
/// starts the embedded backend, prints EMBED_READY <url> once /status answers,
/// then parks until killed.
pub fn run_headless() -> i32 {
    let data_dir = std::env::var("SIGHTLINE_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_default())
                .join("com.sightline.app")
                .join("index_data")
        });
    let paths = python_paths();
    fs::create_dir_all(&data_dir).expect("create data dir");
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(data_dir.join("backend.log"))
        .ok();
    let ring = Arc::new(LogRing::new(400, log_file));
    let state = match start(&data_dir, &paths, ring) {
        Ok(s) => s,
        Err(e) => {
            err_line(&format!("EMBED_ERROR {e}"));
            return 2;
        }
    };
    let deadline = Instant::now() + Duration::from_secs(600);
    loop {
        let (ready, base_url, err) = {
            let st = state.lock().unwrap_or_else(|e| e.into_inner());
            (st.token.is_some(), st.base_url.clone(), st.error.clone())
        };
        if ready {
            out_line(&format!("EMBED_READY {base_url}"));
            break;
        }
        if let Some(e) = err {
            err_line(&format!("EMBED_ERROR {e}"));
            return 3;
        }
        if Instant::now() > deadline {
            err_line("EMBED_TIMEOUT");
            return 4;
        }
        thread::sleep(Duration::from_millis(200));
    }
    loop {
        thread::sleep(Duration::from_secs(3600));
    }
}
