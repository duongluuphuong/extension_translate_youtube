"""Phần chạy trên máy của tool YT Dub: bật/tắt hai server mà extension cần (bridge Claude Code, Piper)."""
import json
import subprocess
import threading
import urllib.request
from pathlib import Path

GOC = Path(__file__).resolve().parent
SERVER = {
    "bridge": {"cong": 59126, "ps1": GOC / "bridge" / "start.ps1"},
    "piper": {"cong": 59125, "ps1": GOC / "piper" / "start.ps1"},
}
da_bat, khoa = {}, threading.Lock()  # {tên: Popen} của các server do trang này bật


def suc_khoe(cong):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{cong}/health", timeout=1.5) as r:
            return json.load(r)
    except (OSError, ValueError):
        return None


def pid_nghe(cong):
    """PID của tiến trình đang nghe cổng này (kể cả server bật tay bằng start.ps1)."""
    try:
        ra = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    for dong in ra.splitlines():
        cot = dong.split()
        if len(cot) >= 5 and cot[1].endswith(f":{cong}") and cot[3].upper() == "LISTENING":
            return int(cot[4])
    return None


def trang_thai():
    ra = {}
    for ten, s in SERVER.items():
        hk = suc_khoe(s["cong"])
        p = da_bat.get(ten)
        dang_mo = p is not None and p.poll() is None
        ra[ten] = {"chay": hk is not None, "khoi_dong": hk is None and dang_mo, "tin": hk or {}}
    return ra


def bat(ten):
    s = SERVER[ten]
    with khoa:
        p = da_bat.get(ten)
        if suc_khoe(s["cong"]) or (p and p.poll() is None):
            return
        # Cửa sổ PowerShell riêng, thu nhỏ: mở ra xem log (token mỗi chunk, lỗi). -NoExit để lỗi không biến mất.
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 7  # SW_SHOWMINNOACTIVE
        da_bat[ten] = subprocess.Popen(
            ["powershell", "-NoLogo", "-NoExit", "-ExecutionPolicy", "Bypass", "-File", str(s["ps1"])],
            cwd=s["ps1"].parent, creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=si)


def tat(ten):
    with khoa:
        p = da_bat.pop(ten, None)
        pid = p.pid if p and p.poll() is None else pid_nghe(SERVER[ten]["cong"])
        if pid:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], capture_output=True)


def xu_ly(viec, hoi):
    ten = hoi.get("ten")
    if viec in ("bat", "tat"):
        if ten not in SERVER and ten != "ca_hai":
            return 400, "application/json; charset=utf-8", b'{"loi":"Sai ten server"}'
        for t in (SERVER if ten == "ca_hai" else [ten]):
            (bat if viec == "bat" else tat)(t)
    elif viec != "trang_thai":
        return 404, "application/json; charset=utf-8", b'{"loi":"Khong co viec nay"}'
    return 200, "application/json; charset=utf-8", json.dumps(trang_thai(), ensure_ascii=False).encode("utf-8")
