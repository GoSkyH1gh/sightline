"""Hardware detection and model recommendation.

Everything here is best-effort and cached: on a non-Windows machine or when a
query fails we simply report what we know (CPU cores / RAM) and recommend the
safe CPU option. Nothing leaves the machine — the GPU query is a local CIM call.
"""

import functools
import json
import os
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


def _gpu() -> dict | None:
    """Largest video adapter on Windows via a local CIM query; None elsewhere."""
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json"],
            capture_output=True, text=True, timeout=8,
        )
        data = json.loads(out.stdout or "null")
        if isinstance(data, dict):
            data = [data]
        best = None
        for d in data or []:
            try:
                ram = int(d.get("AdapterRAM") or 0)
            except (TypeError, ValueError):
                ram = 0
            if best is None or ram > best[1]:
                best = (d.get("Name") or "GPU", ram)
        if best and best[1] > 0:
            return {"name": best[0], "vram_gb": round(best[1] / (1024 ** 3), 1)}
    except Exception:
        pass
    return None


def _directml_available() -> bool:
    try:
        import onnxruntime
        return "DmlExecutionProvider" in set(onnxruntime.get_available_providers())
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


def recommend(hw: dict | None = None) -> dict:
    """Pick a model + device for this machine. Conservative by default."""
    hw = hw or detect()
    gpu = hw.get("gpu")
    ram = hw.get("ram_gb") or 0
    vram = (gpu or {}).get("vram_gb") or 0
    if hw.get("directml") and gpu and vram >= 12 and ram >= 32:
        return {
            "model": MODEL_OPTIONS[2]["id"], "device": "directml",
            "reason": (f"Strong GPU detected ({gpu['name']}, {vram} GB VRAM) with {ram} GB RAM "
                       "— the highest-quality model runs fast here."),
        }
    if hw.get("directml") and gpu:
        return {
            "model": MODEL_OPTIONS[1]["id"], "device": "directml",
            "reason": f"GPU detected ({gpu['name']}) — the balanced model runs on it via DirectML.",
        }
    if gpu:
        return {
            "model": MODEL_OPTIONS[1]["id"] if ram >= 16 else MODEL_OPTIONS[0]["id"],
            "device": "cpu",
            "reason": (f"GPU detected ({gpu['name']}), but the DirectML runtime is not available, "
                       "so indexing runs on the CPU" + (f" — with {ram} GB RAM the balanced model is fine" if ram >= 16 else " — the fast model keeps it snappy") + "."),
        }
    if ram >= 16:
        return {
            "model": MODEL_OPTIONS[1]["id"], "device": "cpu",
            "reason": (f"No GPU detected, but there is {ram} GB RAM — the balanced model works "
                       "on CPU, just slower on large folders."),
        }
    return {
        "model": MODEL_OPTIONS[0]["id"], "device": "cpu",
        "reason": "No GPU and limited RAM — the fast model keeps indexing snappy on CPU.",
    }


def resolve_device(pref: str, hw: dict | None = None) -> str:
    """Map a device preference to what onnxruntime can actually use."""
    hw = hw or detect()
    if pref == "cpu":
        return "cpu"
    if pref == "directml":
        return "directml" if hw.get("directml") else "cpu"
    return "directml" if hw.get("directml") else "cpu"


def device_label(resolved: str, hw: dict | None = None) -> str:
    hw = hw or detect()
    if resolved == "directml" and hw.get("gpu"):
        return f"GPU · {hw['gpu']['name']} (DirectML)"
    if resolved == "directml":
        return "GPU · DirectML"
    cores = hw.get("cpu_cores") or 0
    return f"CPU · {cores} cores"
