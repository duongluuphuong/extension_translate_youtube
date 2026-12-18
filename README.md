# YT Dub (MVP)

Extension Chrome/Edge (MV3) lồng tiếng video YouTube **có phụ đề** (kể cả auto-gen).

## Cài
1. `chrome://extensions` (hoặc `edge://extensions`) → bật **Developer mode** → **Load unpacked** → chọn thư mục này.
2. Chuột phải icon → **Options**: dán Claude API key (bỏ trống = dùng Google Translate free), chọn ngôn ngữ đích, mức ducking.
3. Reload tab YouTube (inject.js phải chạy từ `document_start`).

## Dùng
Mở video → bấm icon extension hoặc **Alt+D**. Extension tự bấm CC để player tải transcript, dịch chunk đầu rồi phát luôn, các chunk sau dịch song song. Bản dịch được cache theo video trong `chrome.storage.local` và, nếu bridge đang chạy, ghi ra file trong thư mục cache (xem [Cache bản dịch ra thư mục](#cache-bản-dịch-ra-thư-mục)).

Mẹo: chạy trên **Edge** để `speechSynthesis` có sẵn giọng neural tiếng Việt (HoaiMy/NamMinh Online) — Chrome trên Windows thường chỉ có giọng hệ thống.

## Kiến trúc
| File | Việc |
|---|---|
| `inject.js` | Chạy ở page context, patch `fetch`/XHR, bắt response `/api/timedtext` (json3, có fallback XML) |
| `content.js` | Parse cue → gom thành câu → gửi dịch theo chunk 60 câu kèm 3 câu ngữ cảnh → schedule TTS theo `video.currentTime`, resync khi seek/đổi tốc độ, ducking, overlay phụ đề |
| `background.js` | Gọi Claude (structured output JSON, có `max_chars` theo thời lượng từng câu) hoặc Google Translate |
| `options.*` | Cài đặt |

## Giới hạn đã biết (chỗ để làm tiếp)
- Video không có CC: chưa hỗ trợ (cần `tabCapture` + offscreen document + STT).
- Câu dịch tràn slot: tăng tốc đến `maxRate` (mặc định 1.35x). Câu sau tới mà câu trước còn dở ≤ `maxLag` giây thì xếp hàng chờ, dở nhiều hơn thì cắt câu trước.
- Filler (uh, um, uhm, hmm…) và tag `[Music]`, `(Applause)` được lọc trước khi dịch.
- Seek giữa câu thì bỏ câu đó, đọc từ câu kế.
- Ducking set thẳng `video.volume`, thanh âm lượng của YouTube không cập nhật theo.
- `speechSynthesis.pause/resume` trên Chrome hơi chập chờn với một số giọng.
- Một giọng cho tất cả người nói.

## Log eval
Đang lồng tiếng, bấm **Alt+Shift+L** để tải `ytdub-log-<videoId>-<time>.json` (đổi phím tắt ở `chrome://extensions/shortcuts`).

- `meta`: video, engine (`google` / `claude:<model>`), giọng, cấu hình.
- `records` (mỗi câu đã tới lượt phát): `start`, `slot`, `src`, `tr`, `need` (giây cần ở rate 1), `overBudget` (>1 = bản dịch dài hơn slot), `rate`, `rateCapped`, `queuedBehind` (giây phải chờ câu trước), `cutPrev`, `lag` (video đã trôi bao xa khi giọng cất lên), `spoken` (giây đọc thật), `cut`, `measuredCps`.
- `summary`: `cutRate`, `queuedRate`, `rateCappedRate`, `overBudgetRate`, `rateAvg/P90`, `lagP50/P90`, `lengthRatioAvg`, `cpsFinal`.

So sánh kiểu A/B: cùng một video, chạy với Google rồi Claude (hoặc đổi prompt, đổi `maxRate`), so `overBudgetRate`, `cutRate`, `lagP90`. Chất lượng dịch thì đọc cột `src`/`tr` theo `start` để soi các câu sai.

Tốc độ đọc tự hiệu chỉnh: mỗi câu đọc xong sẽ đo ký tự/giây thật của giọng (`measuredCps`) và cập nhật ước lượng, lưu riêng theo từng giọng.

## Giọng neural trên mọi trình duyệt (Azure AI Speech)
Options → Giọng đọc → **Azure AI Speech neural**. Cần key của resource Speech trên Azure (gói F0 free 500k ký tự/tháng; video 30 phút tốn khoảng 20–30k ký tự).
1. Azure portal → Create a resource → **Speech** → chọn region (vd `southeastasia`) và pricing tier **Free F0**.
2. Vào resource → *Keys and Endpoint* → copy **Key 1** và **Location/Region** dán vào Options.

Với Azure, mỗi câu được tổng hợp trước 4 câu, extension biết **thời lượng audio thật** nên tính tốc độ phát chính xác (không phải đoán ký tự/giây), phát bằng `<audio>` với `preservesPitch` nên tăng tốc không bị méo giọng. Log có thêm lý do bỏ câu: `tts_error`, `tts_late` (audio về sau khi câu đã qua), `dropped`.

Không dùng endpoint "Read Aloud" nội bộ của Edge (kiểu edge-tts): endpoint đó chỉ chạy khi giả header Origin thành extension của Edge, là dùng dịch vụ không được phép.

## Giọng Piper (offline, miễn phí)
Piper là TTS mã nguồn mở chạy trên CPU (gói `piper-tts`), giọng `vi_VN-vais1000-medium`.
```
piper/
  start.ps1         chạy server (lần đầu tự tạo .venv + cài requirements.txt)
  piper_server.py   HTTP 127.0.0.1:59125: POST /tts {"text"} -> wav, GET /health
  requirements.txt  piper-tts 1.9.0, onnxruntime 1.20.1 (1.32 crash lúc import trên máy thiếu VC++ runtime mới)
  voices/           vi_VN-vais1000-medium.onnx + .onnx.json (huggingface.co/rhasspy/piper-voices)
```
Repo không kèm file giọng. Tải một lần (PowerShell, đứng ở thư mục gốc):
```powershell
New-Item -ItemType Directory -Force piper\voices
$u = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/vi/vi_VN/vais1000/medium/vi_VN-vais1000-medium.onnx'
Invoke-WebRequest $u -OutFile piper\voices\vi_VN-vais1000-medium.onnx
Invoke-WebRequest "$u.json" -OutFile piper\voices\vi_VN-vais1000-medium.onnx.json
```
`piper-tts` (giấy phép GPL) được cài qua pip, không đóng gói trong repo; xem thêm giấy phép của giọng trên Hugging Face.

1. Chạy `piper\start.ps1`, để cửa sổ đó mở trong lúc xem.
2. Options → Giọng đọc → **Piper offline**.

Tốc độ giọng: `.\start.ps1 --length-scale 1.25` (mặc định 1.15; lớn hơn = chậm hơn). Tạo một câu ~3 giây audio mất ~0.2 giây trên CPU.

## Dịch bằng Claude Code (tài khoản Claude, không cần API key)
`bridge/claude_bridge.py` là server cục bộ (127.0.0.1:59126, chỉ dùng thư viện chuẩn Python) nhận từng chunk transcript từ extension rồi chạy `claude -p` bằng tài khoản Claude đã đăng nhập. Usage tính vào giới hạn 5 giờ của gói Pro/Max.
1. Cài Claude Code, chạy `claude` một lần để đăng nhập.
2. Chạy `bridge\start.ps1` (hoặc `.\start.ps1 --model haiku`), để cửa sổ đó mở trong lúc xem.
3. Options → Dịch bằng → **Claude Code trên máy**, chọn model (haiku / sonnet / opus).

Mỗi lần gọi `claude -p` dùng system prompt riêng, không tool, không MCP, không đọc settings/CLAUDE.md, không lưu session, nên mỗi chunk chỉ tốn thêm khoảng 1.500 token ngoài nội dung. Cửa sổ bridge in số token của từng chunk (`in`, `cache_read`, `cache_write`, `out`).

### Cache bản dịch ra thư mục
`chrome.storage.local` mất khi gỡ extension hoặc xoá dữ liệu trình duyệt, nên bridge còn lưu mỗi bản dịch thành một file JSON:
- Mặc định ở thư mục `script/` trong thư mục extension. Đổi bằng `.\start.ps1 --cache-dir "G:\My Drive\YTDub-cache"`: trỏ vào thư mục của Google Drive for desktop là bản dịch tự đồng bộ lên Drive, máy khác cài Drive cũng dùng được.
- Tên file `<tiêu đề> [<videoId>.<ngôn ngữ CC>-<ngôn ngữ đích>.<engine>.<hash cài đặt>.<CACHE_VER>].json`, bên trong có câu gốc (`src`), bản dịch (`tr`), bản phiên âm (`say`) và thời gian từng câu.
- Dịch xong cả video, extension ghi file rồi hiện thông báo kèm đường dẫn. Bridge không chạy thì báo chỉ lưu trong extension.
- Mở video: dùng bản dịch đã có của video sang ngôn ngữ đích hiện tại, **bất kể engine/model, glossary hay bật/tắt phiên âm**. Thứ tự tìm: bản đúng cài đặt hiện tại trong `chrome.storage.local` → bản dùng gần nhất của video → file đúng cài đặt → file bất kỳ của video (mới nhất trước). Toast ghi rõ bản dịch của engine nào. File chỉ được dùng khi số câu và từng câu gốc khớp transcript hiện tại.
- Muốn dịch mới bằng cài đặt hiện tại: **Alt+Shift+R** (đổi ở `chrome://extensions/shortcuts`). Bản mới lưu thành file riêng theo cài đặt, file cũ của cài đặt khác vẫn giữ; trùng cài đặt thì ghi đè.
- Đổi ngôn ngữ đích là bản dịch khác, phải dịch mới; quay lại ngôn ngữ cũ thì dùng lại bản cũ.
- Video đã có cache trong extension từ trước mà chưa có file thì lần mở sau sẽ được ghi ra file.
- Chuyển video khi chưa dịch xong thì không lưu gì.

Cache file đi qua bridge, nên dịch bằng Google hay Claude API cũng cần bridge chạy thì mới ghi/đọc được thư mục.

### Ghép bản dịch theo số thứ tự câu
Claude trả `items: [{i, tr, say}]`, mỗi bản dịch kèm số thứ tự câu `i`, và extension ghép theo `i` chứ không theo vị trí. Claude bỏ sót hay gộp câu thì chỉ các câu thiếu bị gửi dịch lại (tối đa 2 lần), không làm lệch các câu còn lại; vẫn thiếu thì câu đó đọc nguyên văn. Console của service worker in `[ytdub] Claude bỏ sót…` khi có dịch lại.

### Bản phiên âm cho giọng đọc
Khi dịch bằng Claude (API hoặc Claude Code), mỗi câu Claude trả thêm trường `say`: cùng câu dịch nhưng chữ Anh, viết tắt, số, đơn vị được viết theo cách đọc tiếng Việt ("Tester tìm ra bug qua API" → "tét tơ tìm ra bấc qua ây pi ai", "10GB" → "mười gi ga bai"). Giọng đọc dùng bản này, phụ đề vẫn hiện bản dịch thường; log có thêm cột `say`. Tắt bằng checkbox trong Options (đỡ khoảng một nửa token đầu ra). Google Translate không có bản này.

## Glossary
Mặc định bật một danh sách thuật ngữ IT giữ nguyên tiếng Anh (model, tester, developer, QA, API, bug, deploy, prompt, token…) và vài mục dịch cố định (`weights = trọng số`). Danh sách nằm ở `DEFAULT_GLOSSARY` đầu `background.js`; glossary trong Options ghi đè mục trùng, tắt được bằng checkbox.
- Claude: các mục xuất hiện trong chunk được gửi kèm prompt.
- Google: thuật ngữ được thay bằng placeholder `XQ0Z` trước khi dịch rồi đổi lại sau, nên Google không dịch chúng.

## Bảo mật và dịch vụ bên ngoài
- Hai server cục bộ chỉ nghe trên 127.0.0.1, từ chối request từ trang web (kiểm tra `Origin` và `Host`). Extension khác trên cùng trình duyệt và chương trình chạy trên máy vẫn gọi được.
- Google Translate dùng endpoint không chính thức (`translate_a/single?client=gtx`), có thể bị giới hạn hoặc ngừng hoạt động bất cứ lúc nào.
- Bản dịch lưu trong `script/` chứa lời thoại của video gốc, không nên chia sẻ công khai.
- `api.py` và `index.html` là phần gắn vào một trang Tools cục bộ riêng (không có trong repo); dùng extension không cần hai file này.

## Giấy phép
MIT, xem [LICENSE](LICENSE).

## Trình duyệt
- **Edge**: ổn nhất, có sẵn giọng neural tiếng Việt.
- **Brave / Chrome**: thường không có giọng tiếng Việt. Cài giọng của Windows: Settings → Time & language → Language & region → Add a language → Tiếng Việt (tick *Speech*), hoặc Settings → Time & language → Speech → Add voices. Khởi động lại trình duyệt, extension sẽ dùng giọng "Microsoft An".
