use std::path::{Path, PathBuf};

fn main() {
    tauri_build::build();

    // Dev convenience: the exe statically imports python310.dll, which the Windows
    // loader resolves before main() runs (exe dir first). Copy the CPython runtime
    // DLLs next to the built exe so `cargo run` / `tauri dev` just work.
    // PYO3_PYTHON points at the venv; its Scripts/ dir has no DLLs (uv trampoline),
    // so resolve the base install via pyvenv.cfg's `home` line.
    #[cfg(target_os = "windows")]
    windows_copy_python_dlls();
}

#[cfg(target_os = "windows")]
fn windows_copy_python_dlls() {
    use std::fs;

    // PYO3_PYTHON comes from .cargo/config.toml [env] (relative = true), which
    // cargo resolves to an absolute path before running build scripts
    let Ok(pyo3_python) = std::env::var("PYO3_PYTHON") else {
        println!("cargo:warning=PYO3_PYTHON not set; python DLLs not copied");
        return;
    };
    let exe = PathBuf::from(pyo3_python);
    let base_dir = base_python_dir(&exe);
    // embed.rs (debug builds) points PYTHONHOME here: the copied DLLs sit next to
    // the exe, but the stdlib Lib/ only exists in the base install
    println!("cargo:rustc-env=PYO3_BASE_DIR={}", base_dir.display());
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    // OUT_DIR = target/<profile>/build/<pkg>-<hash>/out -> profile dir is 3 up
    let Some(profile_dir) = out_dir.ancestors().nth(3).map(|p| p.to_path_buf()) else {
        return;
    };
    for dll in [
        "python310.dll",
        "python3.dll",
        "vcruntime140.dll",
        "vcruntime140_1.dll",
        "vcruntime140_threads.dll",
        "zlib1.dll",
    ] {
        let src = base_dir.join(dll);
        if src.exists() {
            if let Err(e) = fs::copy(&src, profile_dir.join(dll)) {
                println!("cargo:warning=could not copy {dll}: {e}");
            }
        }
    }
}

/// The venv's python.exe is a trampoline; pyvenv.cfg (next to it, one level up
/// from Scripts/) has `home = <base install dir>` where the real DLLs live.
#[cfg(target_os = "windows")]
fn base_python_dir(venv_python: &Path) -> PathBuf {
    let venv_root = venv_python.parent().and_then(|p| p.parent()).unwrap_or_else(|| venv_python.parent().unwrap());
    let cfg = venv_root.join("pyvenv.cfg");
    if let Ok(text) = std::fs::read_to_string(&cfg) {
        for line in text.lines() {
            if let Some(home) = line.strip_prefix("home = ") {
                let home = PathBuf::from(home.trim());
                if home.join("python310.dll").exists() {
                    return home;
                }
            }
        }
    }
    venv_python.parent().unwrap().to_path_buf()
}
