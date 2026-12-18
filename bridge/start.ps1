# Chạy cầu nối dịch bằng Claude Code. Cần đã đăng nhập `claude` một lần.
# Ví dụ: .\start.ps1            .\start.ps1 --model haiku
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$py = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $py) { $py = (Get-Command py -ErrorAction Stop).Source }
& $py "$here\claude_bridge.py" @args
