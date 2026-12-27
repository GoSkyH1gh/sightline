"""Hardware detection and model recommendation.

Everything here is best-effort and cached: on a non-Windows machine or when a
query fails we simply report what we know (CPU cores / RAM) and recommend the
safe CPU option. Nothing leaves the machine — the GPU query is a local CIM call.
"""

import base64
import functools
import json
import os
import re
import subprocess

from settings import MODEL_OPTIONS


def _ram_gb() -> float | None:
    try:
        import ctypes

        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        s = MEMORYSTATUSEX()
        s.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s))
        return round(s.ullTotalPhys / (1024 ** 3), 1)
    except Exception:
        try:
            return round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / (1024 ** 3), 1)
        except Exception:
            return None


def _no_window_kwargs() -> dict:
    """Hide child helper windows on Windows.

    The desktop app runs under the GUI subsystem, so spawning a console
    process such as PowerShell opens a visible console window unless
    CREATE_NO_WINDOW is passed. dxdiag is a GUI process and also needs
    STARTF_USESHOWWINDOW + SW_HIDE. Elsewhere this is a no-op.
    """
    if os.name != "nt":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = subprocess.SW_HIDE
    return {
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0),
        "startupinfo": si,
    }


def _ps_json(script: str, timeout: int = 10) -> list | None:
    """Run a PowerShell snippet (base64-encoded to avoid quoting issues).
    Tries Windows PowerShell first, then PowerShell 7 (pwsh) - some systems
    only have one of them."""
    enc = base64.b64encode(script.encode("utf-16-le")).decode()
    for exe in ("powershell", "pwsh"):
        try:
            out = subprocess.run(
                [exe, "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", enc],
                capture_output=True, text=True, timeout=timeout,
                **_no_window_kwargs(),
            )
            if out.returncode != 0:
                continue
            data = json.loads(out.stdout or "null")
            return data if isinstance(data, list) else ([data] if data else None)
        except Exception:
            continue
    return None


def _dxdiag_vram() -> dict:
    """True display memory per adapter from dxdiag (runs only when needed).

    Win32_VideoController.AdapterRAM silently caps at 4 GB on bigger cards and
    some drivers leave the registry qwMemorySize empty, so when the best value
    we have is <= 4 GB we ask dxdiag, which reports the real amount.
    """
    import re
    import subprocess
    import tempfile
    try:
        with tempfile.NamedTemporaryFile(suffix=".txt", delete=False) as f:
            tmp = f.name
        try:
            subprocess.run(["dxdiag", "/t", tmp], capture_output=True, timeout=45,
                           **_no_window_kwargs())
            with open(tmp, encoding="utf-8", errors="ignore") as f:
                text = f.read()
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass
    except Exception:
        return {}
    out = {}
    for block in text.split("---------------"):
        m_name = re.search(r"Card name\s*:\s*(.+)", block)
        if not m_name:
            continue
        name = m_name.group(1).strip()
        # Dedicated Memory is the VRAM; Display Memory adds shared system
        # memory on AMD cards and over-reports
        m_ded = re.search(r"Dedicated Memory\s*:\s*(\d+)\s*MB", block)
        m_disp = re.search(r"Display Memory\s*:\s*(\d+)\s*MB", block)
        m_mem = m_ded or m_disp
        if m_mem:
            out[name] = round(int(m_mem.group(1)) / 1024, 1)
    return out


def _norm_gpu_name(name: str) -> str:
    """Merge key for adapter names across sources: drop vendor prefixes and
    trademark markers so dxdiag/CIM/registry names land on the same adapter."""
    n = re.sub(r"\((tm|r|c)\)", "", str(name), flags=re.I)
    n = re.sub(r"^((?:amd|nvidia|intel|radeon|geforce)\s+)+", "", n, flags=re.I)
    return " ".join(n.split()).lower()


def _gpu() -> dict | None:
    """Largest video adapter on Windows; None elsewhere.

    VRAM comes from the driver registry key (HardwareInformation.qwMemorySize,
    a 64-bit value) because Win32_VideoController.AdapterRAM caps at 4 GB on
    larger cards. Falls back to the CIM value when the registry key is empty
    (e.g. some virtualized GPUs).
    """
    reg = _ps_json(
        "$b='HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';"
        "Get-ChildItem $b -EA SilentlyContinue | ForEach-Object {"
        "$p=Get-ItemProperty $_.PSPath -EA SilentlyContinue;"
        "if ($p.DriverDesc) { $v=0; if ($p.HardwareInformation.qwMemorySize) {"
        "$v=[math]::Round($p.HardwareInformation.qwMemorySize/1GB,1) };"
        "[PSCustomObject]@{name=$p.DriverDesc; vram=$v} }}"
        "| ConvertTo-Json"
    ) or []
    cim = _ps_json(
        "Get-CimInstance Win32_VideoController | ForEach-Object {"
        "[PSCustomObject]@{name=$_.Name; vram=[math]::Round($_.AdapterRAM/1GB,1)} } | ConvertTo-Json"
    ) or []
    by_key: dict[str, dict] = {}
    def add(name, vram):
        # merge across sources by normalized name so 'AMD Radeon (TM) RX
        # 9070 XT' (dxdiag) and 'Radeon RX 9070 XT' (registry) are one adapter
        key = _norm_gpu_name(name or "GPU")
        cur = by_key.setdefault(key, {"name": str(name or "GPU"), "vram_gb": 0})
        cur["vram_gb"] = max(cur["vram_gb"], float(vram or 0))
    for d in cim:
        add(d.get("name"), d.get("vram") or 0)
    for d in reg:  # registry wins: accurate VRAM
        add(d.get("name"), d.get("vram") or 0)
    if not by_key:
        return None
    # AdapterRAM caps at 4 GB; if nothing better was found, ask dxdiag once
    if max(g["vram_gb"] for g in by_key.values()) <= 4:
        for name, vram in _dxdiag_vram().items():
            add(name, vram)
    return max(by_key.values(), key=lambda g: g["vram_gb"])


def _directml_available() -> bool:
    try:
        import onnxruntime
        if "DmlExecutionProvider" not in set(onnxruntime.get_available_providers()):
            return False
    except Exception:
        return False
    # CLIP runs on DirectML through torch-directml while OCR uses onnxruntime;
    # require both so "directml" never resolves when embeddings would silently
    # stay on the CPU.
    try:
        import torch_directml
        return bool(torch_directml.is_available())
    except Exception:
        return False


@functools.lru_cache(maxsize=1)
def detect() -> dict:
    return {
        "cpu_cores": os.cpu_count(),
        "ram_gb": _ram_gb(),
        "gpu": _gpu(),
        "directml": _directml_available(),
    }


_HW_CACHE_FILE = "hardware.json"
_HW_TTL_S = 24 * 3600
_HW_KEYS = ("cpu_cores", "ram_gb", "gpu", "directml")


def _hw_cache_path() -> "Path":
    from pathlib import Path
    return Path(os.environ.get("SIGHTLINE_DATA_DIR") or Path(__file__).resolve().parent / "index_data") / _HW_CACHE_FILE


def _hw_from_cache() -> dict | None:
    if os.environ.get("SIGHTLINE_NO_HW_CACHE") == "1":
        return None
    try:
        import time
        data = json.loads(_hw_cache_path().read_text(encoding="utf-8"))
        if time.time() - float(data.get("ts", 0)) < _HW_TTL_S and all(k in data for k in _HW_KEYS):
            return {k: data[k] for k in _HW_KEYS}
    except (OSError, ValueError, TypeError):
        pass
    return None


def _write_hw_cache(hw: dict) -> None:
    if os.environ.get("SIGHTLINE_NO_HW_CACHE") == "1":
        return
    try:
        import time
        f = _hw_cache_path()
        f.parent.mkdir(parents=True, exist_ok=True)
        # dot-prefixed (boot GC removes .*.tmp leftovers) and unique per writer,
        # so two concurrent refreshes can't install a mixed/corrupt cache file
        tmp = f.with_name(f".{f.name}.{os.getpid()}-{time.time_ns()}.tmp")
        try:
            tmp.write_text(json.dumps({**hw, "ts": time.time()}), encoding="utf-8")
            # On Windows, replace fails with a sharing violation while another
            # thread has the cache open for reading; retry briefly so concurrent
            # refreshes still leave a valid cache file behind.
            last_err = None
            for attempt in range(6):
                try:
                    tmp.replace(f)
                    last_err = None
                    break
                except OSError as e:
                    last_err = e
                    time.sleep(0.02 * (attempt + 1))
            if last_err is not None:
                raise last_err
        except OSError:
            # drop our own tmp so it doesn't linger
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
    except OSError:
        pass


@functools.lru_cache(maxsize=1)
def _detect_cached_once() -> dict:
    hw = _hw_from_cache()
    if hw is None:
        hw = detect()
        _write_hw_cache(hw)
    return hw


def detect_cached(refresh: bool = False) -> dict:
    """detect() with a 24h disk cache + in-process memo: the CIM/dxdiag probes
    can take ~10s on some machines and the hardware doesn't change per launch.
    refresh=True re-probes and rewrites the cache."""
    if refresh:
        hw = detect()
        _write_hw_cache(hw)
        _detect_cached_once.cache_clear()
        return _detect_cached_once()
    return _detect_cached_once()


def recommend(hw: dict | None = None) -> dict:
    """Pick a model + device for this machine. Conservative by default."""
    hw = hw or detect_cached()
    gpu = hw.get("gpu")
    ram = hw.get("ram_gb") or 0
    vram = (gpu or {}).get("vram_gb") or 0
    if hw.get("directml") and gpu and vram >= 12 and ram >= 24:
        return {
            "model": MODEL_OPTIONS[2]["id"], "device": "directml",
            "reason": (f"Strong GPU detected ({gpu['name']}, {round(vram)} GB VRAM) with {round(ram)} GB RAM. "
                       "The highest-quality model runs fast here."),
        }
    if hw.get("directml") and gpu:
        return {
            "model": MODEL_OPTIONS[1]["id"], "device": "directml",
            "reason": f"GPU detected ({gpu['name']}). The balanced model runs well on it.",
        }
    if gpu:
        return {
            "model": MODEL_OPTIONS[1]["id"] if ram >= 16 else MODEL_OPTIONS[0]["id"],
            "device": "cpu",
            "reason": (f"GPU detected ({gpu['name']}), but GPU acceleration isn't available right now, "
                       "so indexing runs on the CPU. "
                       + (f"With {round(ram)} GB RAM the balanced model is fine." if ram >= 16 else "The fast model keeps it snappy.")),
        }
    if ram >= 16:
        return {
            "model": MODEL_OPTIONS[1]["id"], "device": "cpu",
            "reason": (f"No GPU detected, but there is {round(ram)} GB RAM. The balanced model works "
                       "on CPU, just slower on large folders."),
        }
    return {
        "model": MODEL_OPTIONS[0]["id"], "device": "cpu",
        "reason": "No GPU and limited RAM. The fast model keeps indexing snappy on CPU.",
    }


def resolve_device(pref: str, hw: dict | None = None) -> str:
    """Map a device preference to what onnxruntime can actually use."""
    hw = hw or detect_cached()
    if pref == "cpu":
        return "cpu"
    if pref == "directml":
        return "directml" if hw.get("directml") else "cpu"
    return "directml" if hw.get("directml") else "cpu"


def device_label(resolved: str, hw: dict | None = None) -> str:
    hw = hw or detect_cached()
    if resolved == "directml" and hw.get("gpu"):
        return f"GPU: {hw['gpu']['name']}"
    if resolved == "directml":
        return "GPU"
    cores = hw.get("cpu_cores") or 0
    return f"CPU: {cores} cores"
