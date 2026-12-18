"""Cầu nối dịch cho YT Dub: nhận chunk transcript từ extension, gọi Claude Code (`claude -p`)
bằng tài khoản Claude đã đăng nhập (gói Pro/Max), trả bản dịch về.

POST /translate  {"system": "...", "user": "...", "model": "sonnet"}  -> {"translations": [...], "usage": {...}}
GET  /health                                                          -> {"ok": true, "claude": "...", "cache_dir": "..."}
GET  /cache?stem=...                -> {"file": "...", "data": {...}}  hoặc 404
GET  /cache/video?video=...&target=vi&ver=v6 -> {"hits": [{"file", "stem", "mtime", "data"}, ...]}
PUT  /cache?stem=...&title=...&keep=1  body JSON -> {"file": "...", "existed": bool}

Chỉ nghe trên 127.0.0.1. Mỗi request chạy một tiến trình `claude -p` tối giản:
system prompt riêng (không dùng prompt mặc định của Claude Code), không tool, không MCP,
không đọc settings/CLAUDE.md, không lưu session -> ít token nhất có thể.
Chạy:  .\\start.ps1                 (mặc định port 59126, model sonnet)
       .\\start.ps1 --model haiku   (tốn ít usage hơn)
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

SCHEMA = json.dumps({
    "type": "object",
    "properties": {"translations": {"type": "array", "items": {"type": "string"}}},
    "required": ["translations"],
    "additionalProperties": False,
})


def find_claude():
    p = shutil.which("claude")
    if p:
        return p
    guess = os.path.join(os.path.expanduser("~"), ".local", "bin", "claude.exe")
    return guess if os.path.exists(guess) else None


class Bridge:
    def __init__(self, exe, model, effort, concurrency, timeout):
        self.exe, self.model, self.effort, self.timeout = exe, model, effort, timeout
        self.sem = threading.Semaphore(concurrency)
        # Chạy trong thư mục trống để Claude Code không nhặt CLAUDE.md / settings của project nào.
        self.cwd = tempfile.mkdtemp(prefix="ytdub-bridge-")

    def translate(self, system, user, model=None, schema=None):
        cmd = [
            self.exe, "-p",
            "--output-format", "json",
            "--model", model or self.model,
            "--effort", self.effort,
            "--system-prompt", system,
            "--json-schema", json.dumps(schema) if schema else SCHEMA,
            "--tools", "",
            "--strict-mcp-config",
            "--setting-sources", "",
            "--disable-slash-commands",
            "--no-session-persistence",
        ]
        with self.sem:
            r = subprocess.run(cmd, input=user, capture_output=True, text=True, encoding="utf-8",
                               errors="replace", cwd=self.cwd, timeout=self.timeout)
        try:
            out = json.loads(r.stdout)
        except ValueError:
            loi = (r.stderr or r.stdout).strip()[:500] or "không in gì (thường là chưa đăng nhập: mở terminal, chạy `claude`, gõ /login)"
            print(f"[bridge] LỖI claude exit {r.returncode}: {loi}", flush=True)
            raise RuntimeError(f"claude exit {r.returncode}: {loi}")
        if out.get("is_error"):
            loi = out.get("result") or out.get("subtype")
            if "authenticate" in str(loi).lower() or "login" in str(loi).lower():
                loi = f"{loi}. Claude Code hết đăng nhập: mở terminal, chạy `claude`, gõ /login rồi thử lại."
            print(f"[bridge] LỖI {loi}", flush=True)
            raise RuntimeError(f"claude: {loi}")
        data = out.get("structured_output")
        if data is None:  # phòng khi bản CLI trả JSON trong result
            data = json.loads(out.get("result") or "{}")
        return {
            **data,
            "translations": data.get("translations") or [],
            "usage": out.get("usage"),
            "cost_usd": out.get("total_cost_usd"),
            "ms": out.get("duration_ms"),
        }


class FileCache:
    """Bản dịch lưu thành file JSON trong một thư mục (vd thư mục Google Drive for desktop để tự đồng bộ).
    Tên file: "<tiêu đề> [<stem>].json"; stem do extension tạo từ videoId, ngôn ngữ, engine, hash cài đặt."""

    def __init__(self, folder):
        self.dir = os.path.abspath(os.path.expanduser(folder))
        os.makedirs(self.dir, exist_ok=True)

    @staticmethod
    def _clean(text, keep=r"\w.\-"):
        return re.sub(rf"[^{keep}]+", "_", text or "").strip("_. ")

    def find(self, stem):
        tail = f"[{self._clean(stem)}].json"
        for name in os.listdir(self.dir):
            if name.endswith(tail):
                return os.path.join(self.dir, name)
        return None

    def get(self, stem):
        path = self.find(stem)
        if not path:
            return None
        with open(path, encoding="utf-8") as f:
            return {"file": path, "data": json.load(f)}

    def by_video(self, video, target, ver):
        """Mọi bản dịch của video sang ngôn ngữ đích, bất kể engine/glossary, file mới nhất trước."""
        video, target, ver = self._clean(video), self._clean(target), self._clean(ver)
        hits = []
        for name in os.listdir(self.dir):
            m = re.search(r"\[([^\[\]]+)\]\.json$", name)
            stem = m and m.group(1)
            if not stem or not stem.startswith(video + ".") or not stem.endswith("." + ver) or f"-{target}." not in stem:
                continue
            path = os.path.join(self.dir, name)
            try:
                with open(path, encoding="utf-8") as f:
                    hits.append({"file": path, "stem": stem, "mtime": os.path.getmtime(path), "data": json.load(f)})
            except (OSError, ValueError):
                continue  # file hỏng hoặc đang được Drive ghi dở
        return sorted(hits, key=lambda h: -h["mtime"])

    def put(self, stem, title, data, keep=False):
        old = self.find(stem)
        if old and keep:
            return {"file": old, "existed": True}
        title = re.sub(r'[<>:"/\\|?*\x00-\x1f\s]+', " ", title or "").strip(" .")[:80] or "video"
        path = os.path.join(self.dir, f"{title} [{self._clean(stem)}].json")
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
        if old and os.path.normcase(old) != os.path.normcase(path):  # tiêu đề đổi -> bỏ file cũ cùng stem
            os.remove(old)
        return {"file": path, "existed": False}


def make_handler(bridge, cache):
    class Handler(BaseHTTPRequestHandler):
        def _origin_ok(self):
            """Chặn trang web gọi vào server: chỉ nhận extension (hoặc công cụ cục bộ không gửi Origin),
            và Host phải là chính máy này (chống DNS rebinding)."""
            port = self.server.server_address[1]
            origin = self.headers.get("Origin")
            return (self.headers.get("Host") in (f"127.0.0.1:{port}", f"localhost:{port}")
                    and (origin is None or origin.startswith(("chrome-extension://", "moz-extension://"))))

        def _cors(self):
            origin = self.headers.get("Origin")
            if origin and self._origin_ok():
                self.send_header("Access-Control-Allow-Origin", origin)

        def _send(self, code, obj):
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self._cors()
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            if not self._origin_ok():
                return self._send(403, {"error": "forbidden"})
            self.send_response(204)
            self._cors()
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
            self.end_headers()

        def do_GET(self):
            if not self._origin_ok():
                return self._send(403, {"error": "forbidden"})
            u = urlparse(self.path)
            if u.path == "/health":
                return self._send(200, {"ok": True, "claude": bridge.exe, "model": bridge.model, "cache_dir": cache.dir})
            if u.path == "/cache/video":
                q = parse_qs(u.query)
                video, target, ver = ((q.get(k) or [""])[0] for k in ("video", "target", "ver"))
                if not (video and target and ver):
                    return self._send(400, {"error": "missing video/target/ver"})
                return self._send(200, {"hits": cache.by_video(video, target, ver)})
            if u.path == "/cache":
                stem = (parse_qs(u.query).get("stem") or [""])[0]
                if not stem:
                    return self._send(400, {"error": "missing stem"})
                try:
                    hit = cache.get(stem)
                except Exception as e:  # noqa: BLE001 - file hỏng thì coi như chưa có
                    return self._send(500, {"error": f"đọc cache lỗi: {e}"})
                return self._send(200, hit) if hit else self._send(404, {"error": "miss"})
            self._send(404, {"error": "not found"})

        def do_PUT(self):
            if not self._origin_ok():
                return self._send(403, {"error": "forbidden"})
            u = urlparse(self.path)
            if u.path != "/cache":
                return self._send(404, {"error": "not found"})
            q = parse_qs(u.query)
            stem = (q.get("stem") or [""])[0]
            if not stem:
                return self._send(400, {"error": "missing stem"})
            try:
                n = int(self.headers.get("Content-Length", 0))
                data = json.loads(self.rfile.read(n) or b"{}")
                res = cache.put(stem, (q.get("title") or [""])[0], data, (q.get("keep") or [""])[0] == "1")
                if not res["existed"]:
                    print(f"[bridge] đã lưu {res['file']}", flush=True)
                self._send(200, res)
            except Exception as e:  # noqa: BLE001
                self._send(500, {"error": f"ghi cache lỗi: {e}"})

        def do_POST(self):
            if not self._origin_ok():
                return self._send(403, {"error": "forbidden"})
            if self.path != "/translate":
                return self._send(404, {"error": "not found"})
            try:
                n = int(self.headers.get("Content-Length", 0))
                req = json.loads(self.rfile.read(n) or b"{}")
                if not req.get("system") or not req.get("user"):
                    return self._send(400, {"error": "missing system/user"})
                res = bridge.translate(req["system"], req["user"], req.get("model") or None, req.get("schema"))
                u = res.get("usage") or {}
                print(f"[bridge] {len(res.get('items') or res['translations'])} dòng, {res.get('ms')} ms, "
                      f"in={u.get('input_tokens')} cache_read={u.get('cache_read_input_tokens')} "
                      f"cache_write={u.get('cache_creation_input_tokens')} out={u.get('output_tokens')}", flush=True)
                self._send(200, res)
            except subprocess.TimeoutExpired:
                self._send(504, {"error": "claude -p quá thời gian"})
            except Exception as e:  # noqa: BLE001 - trả lỗi về cho extension hiển thị
                self._send(500, {"error": str(e)})

        def log_message(self, fmt, *args):
            sys.stderr.write("[bridge] " + (fmt % args) + "\n")

    return Handler


def main():
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=59126)
    ap.add_argument("--model", default="sonnet", help="mặc định khi extension không chỉ định: sonnet / haiku / opus / tên đầy đủ")
    ap.add_argument("--effort", default="low")
    ap.add_argument("--concurrency", type=int, default=2, help="số tiến trình claude chạy cùng lúc")
    ap.add_argument("--timeout", type=int, default=300)
    ap.add_argument("--claude", default=find_claude(), help="đường dẫn claude.exe")
    ap.add_argument("--cache-dir", default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "script"),
                    help="thư mục lưu bản dịch (trỏ vào thư mục Google Drive để đồng bộ)")
    a = ap.parse_args()
    if not a.claude:
        sys.exit("Không tìm thấy claude.exe (cài Claude Code hoặc truyền --claude)")
    bridge = Bridge(a.claude, a.model, a.effort, a.concurrency, a.timeout)
    try:
        cache = FileCache(a.cache_dir)
    except OSError as e:
        sys.exit(f"Không tạo được thư mục cache {a.cache_dir!r}: {e.strerror}. "
                 "Ổ đĩa có tồn tại không (Google Drive for desktop đã chạy chưa)?")
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), make_handler(bridge, cache))
    print(f"YT Dub Claude bridge: http://127.0.0.1:{a.port}  (claude: {a.claude}, model: {a.model})  Ctrl+C để dừng", flush=True)
    print(f"Cache bản dịch: {cache.dir}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
