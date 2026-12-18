# Bật Piper TTS server cho YT Dub (để cửa sổ này mở trong lúc xem video).
# Lần đầu: tạo .venv và cài requirements.txt nếu chưa có.
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$py = Join-Path $here '.venv\Scripts\python.exe'
if (-not (Test-Path $py)) {
  python -m venv (Join-Path $here '.venv')
  & $py -m pip install -r (Join-Path $here 'requirements.txt')
}
& $py (Join-Path $here 'piper_server.py') @args
