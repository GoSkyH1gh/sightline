"""Hardware probes must never flash console/GUI windows at startup."""

import os
import subprocess

import hardware


def test_window_hiding_kwargs():
    kw = hardware._no_window_kwargs()
    if os.name == "nt":
        assert kw["creationflags"] == subprocess.CREATE_NO_WINDOW
        si = kw["startupinfo"]
        assert si.dwFlags & subprocess.STARTF_USESHOWWINDOW
        assert si.wShowWindow == subprocess.SW_HIDE
    else:
        assert kw == {}


def test_powershell_probe_runs_hidden(monkeypatch):
    sentinel_startupinfo = object()
    expected = {"creationflags": 1234, "startupinfo": sentinel_startupinfo}
    monkeypatch.setattr(hardware, "_no_window_kwargs", lambda: expected)
    seen = {}

    class Result:
        returncode = 0
        stdout = '[{"a": 1}]'
        stderr = ""

    def fake_run(cmd, **kw):
        seen["cmd"] = cmd
        seen["kw"] = kw
        return Result()

    monkeypatch.setattr(hardware.subprocess, "run", fake_run)
    assert hardware._ps_json("x") == [{"a": 1}]
    assert seen["cmd"][0] == "powershell"
    assert seen["kw"]["creationflags"] == 1234
    assert seen["kw"]["startupinfo"] is sentinel_startupinfo


def test_dxdiag_probe_runs_hidden(monkeypatch):
    sentinel_startupinfo = object()
    expected = {"creationflags": 1234, "startupinfo": sentinel_startupinfo}
    monkeypatch.setattr(hardware, "_no_window_kwargs", lambda: expected)
    seen = {}

    class Result:
        returncode = 0

    def fake_run(cmd, **kw):
        seen["cmd"] = cmd
        seen["kw"] = kw
        return Result()

    monkeypatch.setattr(hardware.subprocess, "run", fake_run)
    assert hardware._dxdiag_vram() == {}
    assert seen["cmd"][0] == "dxdiag"
    assert seen["kw"]["creationflags"] == 1234
    assert seen["kw"]["startupinfo"] is sentinel_startupinfo
