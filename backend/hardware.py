"""Hardware detection and model recommendation.

Everything here is best-effort and cached: on a non-Windows machine or when a
query fails we simply report what we know (CPU cores / RAM) and recommend the
safe CPU option. Nothing leaves the machine — the GPU query is a local CIM call.
"""

import base64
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


def _ps_json(script: str, timeout: int = 10) -> list | None:
    """Run a PowerShell snippet (base64-encoded to avoid quoting issues)."""
    enc = base64.b64encode(script.encode("utf-16-le")).decode()
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-EncodedCommand", enc],
            capture_output=True, text=True, timeout=timeout,
        )
        data = json.loads(out.stdout or "null")
        return data if isinstance(data, list) else ([data] if data else None)
    except Exception:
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
            subprocess.run(["dxdiag", "/t", tmp], capture_output=True, timeout=45)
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
        "if ($p.DriverDesc -and $p.HardwareInformation.qwMemorySize) {"
        "[PSCustomObject]@{name=$p.DriverDesc; vram=[math]::Round($p.HardwareInformation.qwMemorySize/1GB,1)} }}"
        "| ConvertTo-Json"
    ) or []
    cim = _ps_json(
        "Get-CimInstance Win32_VideoController | ForEach-Object {"
        "[PSCustomObject]@{name=$_.Name; vram=[math]::Round($_.AdapterRAM/1GB,1)} } | ConvertTo-Json"
    ) or []
    by_name = {}
    for d in cim:
        by_name[d.get("name") or "GPU"] = {"name": d.get("name") or "GPU", "vram_gb": d.get("vram") or 0}
    for d in reg:  # registry wins: accurate VRAM
        name = d.get("name") or "GPU"
        cur = by_name.get(name, {"name": name, "vram_gb": 0})
        cur["vram_gb"] = max(cur["vram_gb"], d.get("vram") or 0)
        by_name[name] = cur
    if not by_name:
        return None
    # AdapterRAM caps at 4 GB; if nothing better was found, ask dxdiag once
    if max(g["vram_gb"] for g in by_name.values()) <= 4:
        for name, vram in _dxdiag_vram().items():
            cur = by_name.get(name)
            if cur is None:
                by_name[name] = {"name": name, "vram_gb": vram}
            else:
                cur["vram_gb"] = max(cur["vram_gb"], vram)
    best = max(by_name.values(), key=lambda g: g["vram_gb"])
    return best if best["vram_gb"] > 0 else None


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
    if hw.get("directml") and gpu and vram >= 12 and ram >= 24:
        return {
            "model": MODEL_OPTIONS[2]["id"], "device": "directml",
            "reason": (f"Strong GPU detected ({gpu['name']}, {round(vram)} GB VRAM) with {round(ram)} GB RAM. "
                       "The highest-quality model runs fast here."),
        }
    if hw.get("directml") and gpu:
        return {
            "model": MODEL_OPTIONS[1]["id"], "device": "directml",
            "reason": f"GPU detected ({gpu['name']}). The balanced model runs on it via DirectML.",
        }
    if gpu:
        return {
            "model": MODEL_OPTIONS[1]["id"] if ram >= 16 else MODEL_OPTIONS[0]["id"],
            "device": "cpu",
            "reason": (f"GPU detected ({gpu['name']}), but the DirectML runtime is not available, "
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
    hw = hw or detect()
    if pref == "cpu":
        return "cpu"
    if pref == "directml":
        return "directml" if hw.get("directml") else "cpu"
    return "directml" if hw.get("directml") else "cpu"


def device_label(resolved: str, hw: dict | None = None) -> str:
    hw = hw or detect()
    if resolved == "directml" and hw.get("gpu"):
        return f"GPU: {hw['gpu']['name']} (DirectML)"
    if resolved == "directml":
        return "GPU: DirectML"
    cores = hw.get("cpu_cores") or 0
    return f"CPU: {cores} cores"
