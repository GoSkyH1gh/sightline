// Guard for `tauri build` / `pnpm build` (wired into tauri.conf.json's
// beforeBuildCommand). The release exe statically imports python310.dll
// (PyO3), and the NSIS bundler only packages the exe plus the resources
// declared in tauri.bundle.json. Those resources (pyembed/, backend/, the
// runtime DLLs) are staged by scripts/build-release.ps1, so a bare
// `cargo tauri build` without staging produces an installer whose exe dies
// before main() with "python310.dll was not found". Fail the build loudly
// instead of shipping that installer.
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pyDir = path.join(root, "src-tauri", "pyembed", "python");
const rootDllDir = path.join(root, "src-tauri", "pyembed", "root");
const rootDlls = [
  "python310.dll",
  "python3.dll",
  "vcruntime140.dll",
  "vcruntime140_1.dll",
  "vcruntime140_threads.dll",
];

const missing = [];
if (!existsSync(pyDir) || !statSync(pyDir, { throwIfNoEntry: false })?.isDirectory()) {
  missing.push("src-tauri/pyembed/python/ (embedded Python runtime)");
} else if (process.platform === "win32" && !existsSync(path.join(pyDir, "python310.dll"))) {
  missing.push("src-tauri/pyembed/python/python310.dll");
}
if (process.platform === "win32") {
  for (const dll of rootDlls) {
    if (!existsSync(path.join(rootDllDir, dll))) {
      missing.push(`src-tauri/pyembed/root/${dll} (copy next to sightline.exe)`);
    }
  }
}
if (!existsSync(path.join(root, "src-tauri", "backend", "main.py"))) {
  missing.push("src-tauri/backend/main.py (backend source copy)");
}

if (missing.length > 0) {
  console.error(
    "error: the embedded Python runtime is not staged, so `tauri build` would bundle an exe that cannot start\n" +
      "(the exe statically imports python310.dll; the bundler only ships what tauri.bundle.json declares).\n" +
      "missing:\n  " +
      missing.join("\n  ") +
      "\nBuild a working installer with: powershell -File scripts/build-release.ps1\n" +
      "(it stages src-tauri/pyembed + src-tauri/backend, then runs cargo tauri build --config tauri.bundle.json)"
  );
  process.exit(1);
}
