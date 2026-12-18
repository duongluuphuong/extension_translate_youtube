"""Server TTS cục bộ cho YT Dub, chạy Piper offline (gói piper-tts).

POST /tts  {"text": "..."}  -> audio/wav
GET  /health               -> {"ok": true, "model": "..."}

Chỉ nghe trên 127.0.0.1. Model load một lần khi khởi động.
Chạy:  .\\start.ps1                      (tự tìm voices/*.onnx cạnh file này)
       .\\start.ps1 --model voices\\xxx.onnx --port 59125
"""
import argparse
import io
import json
import os
import sys
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    from piper_tts import PiperVoice
except ImportError:  # piper-tts < 1.9
    from piper import PiperVoice

HERE = os.path.dirname(os.path.abspath(__file__))


class Tts:
    def __init__(self, model, length_scale):
        self.model = model
        self.voice = PiperVoice.load(model)
        try:
            from piper_tts import SynthesisConfig
        except ImportError:
            from piper import SynthesisConfig
        # length_scale > 1 = đọc chậm hơn (vais1000 mặc định khá nhanh)
        self.cfg = SynthesisConfig(length_scale=length_scale)
        self.lock = threading.Lock()  # một voice, synth tuần tự

    def synth(self, text):
        buf = io.BytesIO()
        with self.lock, wave.open(buf, "wb") as wf:
            self.voice.synthesize_wav(text, wf, syn_config=self.cfg)
        return buf.getvalue()


def make_handler(tts):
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

        def _send(self, code, body, ctype):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self._cors()
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            if not self._origin_ok():
                return self._send(403, b"forbidden", "text/plain")
            self.send_response(204)
            self._cors()
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.end_headers()

        def do_GET(self):
            if not self._origin_ok():
                return self._send(403, b"forbidden", "text/plain")
            if self.path == "/health":
                body = json.dumps({"ok": True, "model": os.path.basename(tts.model)}).encode()
                return self._send(200, body, "application/json")
            self._send(404, b"not found", "text/plain")

        def do_POST(self):
            if not self._origin_ok():
                return self._send(403, b"forbidden", "text/plain")
            if self.path != "/tts":
                return self._send(404, b"not found", "text/plain")
            try:
                n = int(self.headers.get("Content-Length", 0))
                text = (json.loads(self.rfile.read(n) or b"{}").get("text") or "").strip()
                if not text:
                    return self._send(400, b"missing text", "text/plain")
                self._send(200, tts.synth(text[:2000]), "audio/wav")
            except Exception as e:  # noqa: BLE001 - trả lỗi về cho extension hiển thị
                self._send(500, str(e).encode("utf-8"), "text/plain; charset=utf-8")

        def log_message(self, fmt, *args):
            sys.stderr.write("[piper-server] " + (fmt % args) + "\n")

    return Handler


def default_model():
    d = os.path.join(HERE, "voices")
    if os.path.isdir(d):
        for name in sorted(os.listdir(d)):
            if name.endswith(".onnx"):
                return os.path.join(d, name)
    return None


def main():
    for stream in (sys.stdout, sys.stderr):  # console Windows cp1252 không in được tiếng Việt
        stream.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=default_model())
    ap.add_argument("--port", type=int, default=59125)
    ap.add_argument("--length-scale", type=float, default=1.15, help="1.0 = tốc độ gốc, lớn hơn = chậm hơn")
    a = ap.parse_args()
    if not a.model or not os.path.exists(a.model):
        sys.exit("Không tìm thấy model .onnx (đặt vào thư mục voices/ hoặc truyền --model)")
    tts = Tts(a.model, a.length_scale)
    tts.synth("Xin chào.")  # chạy nóng để câu đầu không bị chậm
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), make_handler(tts))
    print(f"Piper TTS server: http://127.0.0.1:{a.port}  (model: {os.path.basename(a.model)})  Ctrl+C để dừng", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
