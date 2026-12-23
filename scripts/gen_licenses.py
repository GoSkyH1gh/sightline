#!/usr/bin/env python3
"""Generate frontend/src/licenses.json — the third-party license inventory
shown in Settings > About.

Run from anywhere with the backend env active:

    cd backend && uv run python ../scripts/gen_licenses.py

Inventories:
  - backend: runtime Python packages only (uv export --no-dev), licenses from
    the installed dist metadata
  - frontend: production npm dependency closure (pnpm list --prod), licenses
    read from the pnpm store package.json files
  - shell: normal (non-dev) Rust crate closure of src-tauri (cargo metadata)
  - model: the CLIP embedding weights (static entry, MIT)

Re-run this after changing dependencies and commit the result.
"""

import glob
import json
import os
import re
import subprocess
import sys
from collections import Counter
from datetime import date
from importlib import metadata as importlib_metadata

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BACKEND = os.path.join(ROOT, "backend")
FRONTEND = os.path.join(ROOT, "frontend")
SHELL = os.path.join(ROOT, "src-tauri")
OUT = os.path.join(FRONTEND, "src", "licenses.json")


def run(cmd, cwd):
    # cargo metadata output can contain non-UTF-8 bytes; never crash on decode
    try:
        out = subprocess.run(cmd, cwd=cwd, capture_output=True, check=True).stdout
    except FileNotFoundError:
        sys.exit(f"error: '{cmd[0]}' was not found on PATH; install it and re-run (see AGENTS.md)")
    except subprocess.CalledProcessError as e:
        sys.exit(f"error: {' '.join(cmd)} failed ({e.returncode}): {e.stderr.decode(errors='replace')[:500]}")
    return out.decode("utf-8", errors="replace")


def norm_license(lic):
    """Normalize messy license strings to a short SPDX-ish label."""
    if not lic:
        return "Unknown"
    l = lic.strip()
    low = l.lower()
    if "affero" in low or "agpl" in low:
        return "AGPL-3.0"
    if "lgpl" in low:
        return l  # keep raw; LGPL needs case-by-case review
    if "gpl" in low:
        return "GPL"
    if low in ("mit", "mit license", "mit/x11", "x11", "expat"):
        return "MIT"
    if "apache" in low:
        return "Apache-2.0"
    if "bsd-2" in low or "2-clause" in low or "simplified" in low:
        return "BSD-2-Clause"
    if "bsd-3" in low or "3-clause" in low or low == "bsd" or "bsd license" in low or "new bsd" in low:
        return "BSD-3-Clause"
    if low in ("isc", "isc license"):
        return "ISC"
    if "unlicense" in low:
        return "Unlicense"
    if "mpl-2" in low or "mpl-2.0" in low:
        return "MPL-2.0"
    if "psf" in low or "python-2" in low:
        return "PSF-2.0"
    if "cc-by" in low or "creative commons" in low:
        return l
    if "unicode-3" in low or "unicode-dfs" in low:
        return "Unicode-3.0"
    if low == "zlib":
        return "Zlib"
    if "0bsd" in low:
        return "0BSD"
    if "cc0" in low:
        return "CC0-1.0"
    return l  # dual licenses like "MIT OR Apache-2.0" stay as-is


def dist_license(name):
    try:
        d = importlib_metadata.distribution(name)
    except importlib_metadata.PackageNotFoundError:
        return "Unknown"
    m = d.metadata
    lic = m.get("License-Expression") or ""
    if not lic:
        lic = m.get("License") or ""
        if len(lic) > 80:
            lic = ""
    if not lic:
        cls = [c.split(" :: ")[-1] for c in (m.get_all("Classifier") or []) if c.startswith("License")]
        lic = "; ".join(cls)
    if not lic and m.get_all("License-File"):
        lic = "see " + ", ".join(m.get_all("License-File"))
    return norm_license(lic)


def backend_items():
    reqs = run(["uv", "export", "--no-dev", "--no-hashes", "--format", "requirements-txt"], BACKEND)
    names = []
    for line in reqs.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or line.startswith("-"):
            continue
        name = re.split(r"[<>=!~;\[]", line, 1)[0].strip()
        if name:
            names.append(name)
    items = []
    for name in sorted(set(names), key=str.lower):
        try:
            ver = importlib_metadata.version(name)
        except importlib_metadata.PackageNotFoundError:
            continue  # locked for other platforms (e.g. nvidia-* on Windows); not shipped here
        items.append({"name": name, "version": ver, "license": dist_license(name)})
    return items


def frontend_items():
    # Index the pnpm store: every package.json under .pnpm (dir names can be
    # truncated with hash suffixes, so key by the real package name instead).
    pnpm_dir = os.path.join(FRONTEND, "node_modules", ".pnpm")
    by_name = {}  # name -> list of (version, license, deps)
    for pkg_json in glob.glob(os.path.join(pnpm_dir, "*", "node_modules", "*", "package.json")) + \
                    glob.glob(os.path.join(pnpm_dir, "*", "node_modules", "*", "*", "package.json")):
        try:
            with open(pkg_json, encoding="utf-8", errors="replace") as f:
                pj = json.load(f)
        except Exception:
            continue
        name = pj.get("name")
        if not name:
            continue
        lic = pj.get("license") or pj.get("licenses")
        if isinstance(lic, list):
            lic = "; ".join(x.get("type", "") for x in lic if isinstance(x, dict))
        if isinstance(lic, dict):
            lic = lic.get("type", "")
        by_name.setdefault(name, []).append(
            (pj.get("version", ""), norm_license(lic or ""), pj.get("dependencies") or {})
        )

    # BFS the production dependency closure starting at package.json dependencies.
    with open(os.path.join(FRONTEND, "package.json"), encoding="utf-8") as f:
        root_pkg = json.load(f)
    seen = {}
    stack = list((root_pkg.get("dependencies") or {}).items())
    while stack:
        name, spec = stack.pop()
        cands = by_name.get(name, [])
        if not cands:
            seen[(name, "")] = "Unknown"
            continue
        want = re.split(r"[<>=!~^\s]", spec or "", 1)[0].strip()
        ver, lic, deps = next((c for c in cands if c[0] == want), cands[0])
        if (name, ver) in seen:
            continue
        seen[(name, ver)] = lic
        stack.extend(deps.items())
    items = [
        {"name": n, "version": v, "license": lic}
        for (n, v), lic in sorted(seen.items(), key=lambda kv: kv[0][0].lower())
    ]
    return items


def shell_items():
    meta = json.loads(run(["cargo", "metadata", "--format-version", "1"], SHELL))
    by_id = {p["id"]: p for p in meta["packages"]}
    root = next(p for p in meta["packages"] if p["name"] == "sightline")
    graph = {n["id"]: n for n in meta["resolve"]["nodes"]}
    # closure over normal (non-dev, non-build) dependencies of the root crate
    seen = set()
    stack = [d["pkg"] for d in graph[root["id"]]["deps"] if d.get("kind") is None]
    while stack:
        pid = stack.pop()
        if pid in seen:
            continue
        seen.add(pid)
        for d in graph[pid]["deps"]:
            if d.get("kind") is None:
                stack.append(d["pkg"])
    items = [
        {"name": by_id[pid]["name"], "version": by_id[pid]["version"],
         "license": norm_license(by_id[pid].get("license") or "")}
        for pid in seen
    ]
    items.sort(key=lambda r: r["name"].lower())
    return items


def main():
    groups = [
        {
            "id": "model",
            "title": "Embedding model",
            "items": [
                {
                    "name": "CLIP ViT-L-14 (OpenCLIP weights, loaded via transformers CLIPModel)",
                    "version": "laion/CLIP-ViT-L-14",
                    "license": "MIT",
                    "url": "https://github.com/mlfoundations/open_clip",
                }
            ],
        },
        {"id": "frontend", "title": "Web interface (npm, bundled)", "items": frontend_items()},
        {"id": "backend", "title": "Indexing backend (bundled with the app)", "items": backend_items()},
        {"id": "shell", "title": "Desktop shell (Rust crates)", "items": shell_items()},
    ]
    for g in groups:
        g["summary"] = dict(Counter(i["license"] for i in g["items"]).most_common())
    data = {"generated": date.today().isoformat(), "groups": groups}
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1, ensure_ascii=False)
        f.write("\n")
    total = sum(len(g["items"]) for g in groups)
    print(f"wrote {OUT}: {total} components in {len(groups)} groups")
    for g in groups:
        print(f"  {g['title']}: {len(g['items'])} — {g['summary']}")
    risky = [i for g in groups for i in g["items"] if i["license"] not in
             ("MIT", "MIT-CMU", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Unlicense",
              "MPL-2.0", "PSF-2.0", "Unicode-3.0", "Zlib", "0BSD", "CC0-1.0", "Unknown")
             and " OR " not in i["license"] and "/" not in i["license"] and " AND " not in i["license"]
             and not i["license"].startswith("see ")]
    if risky:
        print("  REVIEW (copyleft/unusual):", risky, file=sys.stderr)


if __name__ == "__main__":
    main()
