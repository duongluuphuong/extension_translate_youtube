// Service worker: gọi API dịch (tránh CORS ở content script) + nút toolbar.
const DEFAULTS = { apiKey: '', model: 'claude-opus-5-5', glossary: '', useDefaultGlossary: true,
  translator: 'auto', bridgeUrl: 'http://127.0.0.1:59126', bridgeModel: 'sonnet' };

// Glossary mặc định (tech/IT). "x = x" nghĩa là giữ nguyên tiếng Anh. Glossary của người dùng ghi đè.
const DEFAULT_GLOSSARY = `
model = model
AI = AI
API = API
LLM = LLM
GPU = GPU
CPU = CPU
bug = bug
test case = test case
tester = tester
developer = developer
dev = dev
QA = QA
QC = QC
deploy = deploy
code = code
coding = coding
framework = framework
library = library
prompt = prompt
token = token
dataset = dataset
fine-tune = fine-tune
fine-tuning = fine-tuning
benchmark = benchmark
frontend = frontend
backend = backend
server = server
database = database
cloud = cloud
app = app
website = website
startup = startup
feature = feature
release = release
sprint = sprint
agent = agent
chatbot = chatbot
pipeline = pipeline
commit = commit
merge = merge
pull request = pull request
repo = repo
open source = open source
model weights = trọng số model
weights = trọng số
training data = dữ liệu huấn luyện
machine learning = machine learning
deep learning = deep learning
neural network = mạng nơ-ron
adversarial examples = các mẫu đối kháng
adversarial example = mẫu đối kháng
adversarial attacks = các cuộc tấn công đối kháng
adversarial attack = tấn công đối kháng
adversarial = đối kháng
`;

function parseGlossary(text) {
  return (text || '').split('\n').map((l) => l.split('=')).filter((p) => p.length === 2)
    .map(([a, b]) => ({ src: a.trim(), dst: b.trim() })).filter((r) => r.src && r.dst)
    .map((r) => ({ ...r, keep: r.src.toLowerCase() === r.dst.toLowerCase() }));
}

// Gộp mặc định + người dùng (người dùng thắng), cụm dài trước để "model weights" khớp trước "weights"/"model".
function glossaryRules(s) {
  const map = new Map();
  for (const r of s.useDefaultGlossary ? parseGlossary(DEFAULT_GLOSSARY) : []) map.set(r.src.toLowerCase(), r);
  for (const r of parseGlossary(s.glossary)) map.set(r.src.toLowerCase(), r);
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...map.values()].sort((x, y) => y.src.length - x.src.length).map((r) => ({
    ...r,
    // biên chữ Unicode; cho phép số nhiều (testers, bugs) khi giữ nguyên
    re: new RegExp(`(^|[^\\p{L}\\p{N}])(${esc(r.src)}${r.keep ? '(?:e?s)?' : ''})(?=$|[^\\p{L}\\p{N}])`, 'giu'),
  }));
}
// Model hỗ trợ server-side fallback khi bị safety classifier từ chối.
const FALLBACK_MODELS = ['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5'];
const LANG_NAMES = { vi: 'Vietnamese', en: 'English', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', fr: 'French', es: 'Spanish', de: 'German' };

chrome.action.onClicked.addListener((tab) => {
  chrome.tabs.sendMessage(tab.id, { type: 'toggle' }).catch(() => {});
});

const COMMAND_MSG = { retranslate: 'retranslate', 'export-log': 'exportLog' };
chrome.commands.onCommand.addListener((command, tab) => {
  if (COMMAND_MSG[command] && tab) chrome.tabs.sendMessage(tab.id, { type: COMMAND_MSG[command] }).catch(() => {});
});

// Chuột phải icon extension: dùng được cả khi phím tắt bị Windows/bộ gõ nuốt (Alt+Shift đổi bàn phím).
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'retranslate', title: 'Dịch lại video này (bỏ bản đã lưu)', contexts: ['action'] });
    chrome.contextMenus.create({ id: 'export-log', title: 'Xuất log eval', contexts: ['action'] });
  });
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (COMMAND_MSG[info.menuItemId] && tab) chrome.tabs.sendMessage(tab.id, { type: COMMAND_MSG[info.menuItemId] }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'status' && sender.tab) {
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: msg.on ? 'ON' : '' });
  }
  if (msg.type === 'tts') {
    (msg.engine === 'piper' ? piperTts(msg) : azureTts(msg)).then(reply, (e) => reply({ error: String(e.message || e) }));
    return true;
  }
  if (msg.type === 'cacheGet' || msg.type === 'cachePut' || msg.type === 'cacheVideo') {
    fileCache(msg).then(reply, (e) => reply({ offline: true, error: String(e.message || e) }));
    return true;
  }
  if (msg.type === 'translate') {
    translate(msg).then((t) => reply({ translations: t }), (e) => reply({ error: String(e.message || e) }));
    return true; // trả lời async
  }
});

async function translate(msg) {
  const s = await chrome.storage.local.get(DEFAULTS);
  const rules = glossaryRules(s);
  if (s.translator === 'bridge' || (s.translator === 'auto' && s.apiKey)) return claudeTranslate(msg, s, rules);
  const { items, restore } = protectGlossary(msg.items, rules);
  return (await googleTranslate(items, msg.target)).map(restore);
}

// Google không nhận glossary -> trước khi gửi, thay mỗi thuật ngữ trong câu gốc bằng placeholder
// (XQ0Z, XQ1Z…) mà Google để nguyên, dịch xong thì đổi placeholder thành chữ đích
// (giữ nguyên chữ gốc nếu là "x = x", ngược lại là bản dịch trong glossary).
function protectGlossary(items, rules) {
  if (!rules.length) return { items, restore: (t) => t };
  const slots = [];
  const out = items.map((it) => ({
    ...it,
    text: rules.reduce((t, r) => t.replace(r.re, (m, pre, word) => {
      slots.push(r.keep ? word : r.dst);
      return `${pre}XQ${slots.length - 1}Z`;
    }), it.text),
  }));
  const restore = (t) => t.replace(/XQ\s*(\d+)\s*Z/gi, (m, n) => (slots[+n] != null ? slots[+n] : m));
  return { items: out, restore };
}

// ---- LLM: dịch cả chunk một lần, có ngữ cảnh, bám budget ký tự theo thời lượng ----
// Claude trả mỗi bản dịch kèm số thứ tự câu (i) nên ghép theo i, không theo vị trí: thiếu câu không làm lệch câu khác.
// Câu nào thiếu thì gửi riêng các câu đó dịch lại (tối đa 2 lần), vẫn thiếu thì đọc nguyên văn.
async function claudeTranslate(msg, s, rules) {
  const items = msg.items;
  const res = new Array(items.length).fill(null);
  let todo = items.map((_, k) => k);
  for (let round = 0; round < 3 && todo.length; round++) {
    if (round) console.warn(`[ytdub] Claude bỏ sót ${todo.length}/${items.length} câu, dịch lại các câu đó`);
    const ctx = [...(msg.context || []), ...items.slice(0, todo[0]).map((it) => it.text)].slice(-3);
    const got = await claudeChunk({ ...msg, items: todo.map((k) => items[k]), context: ctx }, s, rules);
    got.forEach((t, j) => { if (t != null) res[todo[j]] = t; });
    todo = todo.filter((k) => res[k] == null);
  }
  if (todo.length) console.warn(`[ytdub] ${todo.length} câu vẫn thiếu bản dịch, đọc nguyên văn`);
  return res.map((t, k) => (t == null ? items[k].text : t));
}

// Trả mảng cùng độ dài items; câu Claude không trả về thì là null.
async function claudeChunk({ items, context, target, title, cps, spoken }, s, rules) {
  const lang = LANG_NAMES[target] || target;
  // Chỉ gửi các mục glossary có xuất hiện trong chunk này cho gọn prompt.
  const chunkText = items.map((it) => it.text).join('\n');
  const glossary = rules.filter((r) => { r.re.lastIndex = 0; return r.re.test(chunkText); })
    .map((r) => (r.keep ? `${r.src} = ${r.src} (keep in English)` : `${r.src} = ${r.dst}`));
  // System prompt giữ cố định (không nhét title/glossary vào) để prompt cache dùng lại được giữa các chunk.
  const system =
    `You translate YouTube transcript lines into ${lang} for AI voice dubbing.\n` +
    `- Lines may be fragments of auto-generated captions without punctuation and with recognition errors; use the video title and surrounding lines to work out the topic and the intended words.\n` +
    `- Return one entry in "items" for every input line, with that line's "i" and its translation in "tr". Never skip, merge or split lines: a line that only finishes the previous line's sentence still gets its own entry translating just that part.\n` +
    `- Translate technical terms by their established meaning in the video's field, as a practitioner in that field would say them in ${lang}. Never translate a term by an everyday sense that does not fit the topic. Keep in English only names, brands, product names and short everyday jargon that ${lang} practitioners really say in English (model, token, bug, API). A concept that has an established ${lang} term in ${lang} papers and courses (e.g. "adversarial example") must be translated, not left in English.\n` +
    `- If a glossary is given, always use it.\n` +
    `- Each line has max_chars: the spoken translation should fit that length. Prefer natural, concise spoken ${lang} over literal translation; drop filler words and false starts.\n` +
    `- "context_before" is earlier text, for reference only: do not translate it.` +
    (spoken ? SPOKEN_RULES(lang, target) : '');
  const user = JSON.stringify({
    video_title: title || '',
    glossary,
    context_before: context,
    lines: items.map((it, i) => ({ i, text: it.text, max_chars: Math.max(8, Math.round(it.sec * (cps || 15))) })),
  });

  const schema = outputSchema(spoken);
  const out = s.translator === 'bridge' ? await bridgeCall(s, system, user, schema) : await apiCall(s, system, user, schema);
  const res = new Array(items.length).fill(null);
  for (const x of Array.isArray(out.items) ? out.items : []) {
    if (!x || !Number.isInteger(x.i) || x.i < 0 || x.i >= items.length || res[x.i] != null) continue;
    if (typeof x.tr !== 'string' || !x.tr.trim()) continue;
    res[x.i] = spoken && typeof x.say === 'string' && x.say.trim() ? { tr: x.tr, say: x.say } : x.tr;
  }
  return res;
}

// Bản "để đọc": giọng TTS tiếng Việt (Piper, Windows, cả Azure) đọc chữ Anh, số, viết tắt rất ngọng,
// nên Claude viết thêm một bản phiên âm chỉ dùng cho giọng đọc; phụ đề vẫn hiện bản dịch thường.
const SPOKEN_RULES = (lang, target) =>
  `\n- Also fill "say" in each entry: the same translation rewritten for a ${lang} text-to-speech voice that can only pronounce ${lang} spelling. ` +
  `Write every English word, name, acronym, number, unit and symbol the way a ${lang} speaker would say it aloud, spelled with ${lang} syllables separated by spaces (no hyphens). ` +
  `Keep the wording otherwise identical to the translation; add commas where a speaker would pause.` +
  (target === 'vi'
    ? ` Examples: "model" -> "mô đồ", "tester" -> "tét tơ", "developer" -> "đi vê lốp pơ", "bug" -> "bấc", "API" -> "ây pi ai", "QA" -> "kiu ây", "GPU" -> "gi pi iu", "10GB" -> "mười gi ga bai", "Python" -> "pai thon", "v2.5" -> "phiên bản hai chấm năm".`
    : '');

const outputSchema = (spoken) => ({
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: spoken
          ? { i: { type: 'integer' }, tr: { type: 'string' }, say: { type: 'string' } }
          : { i: { type: 'integer' }, tr: { type: 'string' } },
        required: spoken ? ['i', 'tr', 'say'] : ['i', 'tr'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
});

async function apiCall(s, system, user, schema) {
  const body = {
    model: s.model,
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content: user }],
    output_config: {
      effort: 'low',
      format: {
        type: 'json_schema',
        schema,
      },
    },
  };
  const headers = {
    'content-type': 'application/json',
    'x-api-key': s.apiKey,
    'anthropic-version': '2026-10-21',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (FALLBACK_MODELS.includes(s.model)) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }

  const r = await fetchRetry('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Claude ${r.status}: ${(j.error && j.error.message) || r.statusText}`);
  if (j.stop_reason === 'refusal') throw new Error('Claude từ chối đoạn này');
  if (j.stop_reason === 'max_tokens') throw new Error('Bản dịch bị cắt (max_tokens)');
  const text = (j.content || []).find((b) => b.type === 'text');
  return JSON.parse(text ? text.text : '{}');
}

// Claude Code qua bridge/claude_bridge.py: chạy `claude -p` bằng tài khoản Claude đã đăng nhập (không cần API key).
async function bridgeCall(s, system, user, schema) {
  let r;
  try {
    r = await fetch(`${s.bridgeUrl.replace(/\/$/, '')}/translate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ system, user, model: s.bridgeModel, schema }),
    });
  } catch (e) {
    throw new Error('Không kết nối được Claude bridge, chạy bridge\\start.ps1 chưa?');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Claude bridge ${r.status}: ${j.error || r.statusText}`);
  return j;
}

// Cache bản dịch dạng file trong thư mục của bridge (--cache-dir), để không mất khi xoá extension
// và đồng bộ được qua Google Drive. Bridge không chạy -> { offline: true }.
async function fileCache({ type, stem, title, data, keep, video, target, ver }) {
  const { bridgeUrl } = await chrome.storage.local.get({ bridgeUrl: DEFAULTS.bridgeUrl });
  const q = new URLSearchParams(type === 'cacheVideo' ? { video, target, ver } : { stem });
  if (type === 'cachePut') { q.set('title', title || ''); if (keep) q.set('keep', '1'); }
  let r;
  try {
    r = await fetch(`${bridgeUrl.replace(/\/$/, '')}/cache${type === 'cacheVideo' ? '/video' : ''}?${q}`, type === 'cachePut'
      ? { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }
      : undefined);
  } catch (_) {
    return { offline: true };
  }
  if (r.status === 404 && type !== 'cachePut') {
    // bridge bản cũ không có /cache cũng trả 404 -> coi như miss
    return { miss: true };
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `bridge ${r.status}`);
  return j;
}

// ---- Free fallback: Google Translate (endpoint không chính thức, không cần key) ----
async function googleTranslate(items, target) {
  const out = [];
  let batch = [];
  let len = 0;
  // Lệch số dòng thì chia đôi rồi thử lại, thay vì bắn từng dòng một (dễ dính 429).
  const translateLines = async (texts) => {
    const parts = (await gtx(texts.join('\n'), target)).split('\n');
    if (parts.length === texts.length) return parts.map((p) => p.trim());
    if (texts.length === 1) return [parts.join(' ').trim()];
    const mid = texts.length >> 1;
    return [...await translateLines(texts.slice(0, mid)), ...await translateLines(texts.slice(mid))];
  };
  const flush = async () => {
    if (!batch.length) return;
    out.push(...await translateLines(batch.map((b) => b.text)));
    batch = []; len = 0;
  };
  for (const it of items) {
    if (len + it.text.length > 1500) await flush();
    batch.push(it); len += it.text.length + 1;
  }
  await flush();
  return out;
}

// Mọi request Google xếp hàng tuần tự, cách nhau tối thiểu GTX_GAP ms.
const GTX_GAP = 400;
let gtxQueue = Promise.resolve();
function gtx(q, target) {
  const job = gtxQueue.then(() => gtxOnce(q, target));
  gtxQueue = job.catch(() => {}).then(() => sleep(GTX_GAP));
  return job;
}

async function gtxOnce(q, target) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t' +
    `&tl=${encodeURIComponent(target)}&q=${encodeURIComponent(q)}`;
  const r = await fetchRetry(url);
  if (!r.ok) throw new Error('Google Translate ' + r.status);
  const j = await r.json();
  return (j[0] || []).map((x) => x[0]).join('');
}

// ---- TTS: Azure AI Speech (giọng neural giống Edge Read Aloud, API chính thức) ----
const AZURE_VOICES = {
  vi: 'vi-VN-HoaiMyNeural', en: 'en-US-AriaNeural', ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural', zh: 'zh-CN-XiaoxiaoNeural', fr: 'fr-FR-DeniseNeural', es: 'es-ES-ElviraNeural', de: 'de-DE-KatjaNeural',
};
const xmlEscape = (t) => t.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

async function azureTts({ text, target }) {
  const s = await chrome.storage.local.get({ azureKey: '', azureRegion: '', azureVoice: '' });
  if (!s.azureKey || !s.azureRegion) throw new Error('Chưa nhập Azure Speech key/region trong Options');
  const voice = s.azureVoice || AZURE_VOICES[target] || AZURE_VOICES.vi;
  const lang = voice.split('-').slice(0, 2).join('-');
  const ssml = `<speak version='1.0' xml:lang='${lang}'><voice name='${voice}'>${xmlEscape(text)}</voice></speak>`;
  const r = await fetchRetry(`https://${s.azureRegion}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': s.azureKey,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
    },
    body: ssml,
  });
  if (!r.ok) throw new Error(`Azure TTS ${r.status}${r.status === 401 ? ' (sai key hoặc region)' : ''}`);
  return { b64: toB64(await r.arrayBuffer()), mime: 'audio/mpeg', voice };
}

// ---- TTS: Piper chạy offline trên máy (piper/piper_server.py) ----
async function piperTts({ text }) {
  const { piperUrl } = await chrome.storage.local.get({ piperUrl: 'http://127.0.0.1:59125' });
  let r;
  try {
    r = await fetch(`${piperUrl.replace(/\/$/, '')}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  } catch (_) {
    throw new Error('Không kết nối được Piper server, chạy piper\\start.ps1 trước');
  }
  if (!r.ok) throw new Error(`Piper ${r.status}: ${(await r.text()).slice(0, 120)}`);
  return { b64: toB64(await r.arrayBuffer()), mime: 'audio/wav', voice: 'piper' };
}

function toB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// Retry khi bị rate limit / quá tải: theo header retry-after nếu có, không thì backoff 2s, 4s, 8s, 16s.
async function fetchRetry(url, opts, tries = 5) {
  for (let n = 0; ; n++) {
    const r = await fetch(url, opts);
    if (![429, 500, 502, 503, 529].includes(r.status) || n >= tries - 1) return r;
    const ra = parseFloat(r.headers.get('retry-after'));
    const wait = (Number.isFinite(ra) ? ra * 1000 : 2000 * 2 ** n) + Math.random() * 500;
    console.warn(`[ytdub] ${r.status}, thử lại sau ${Math.round(wait)}ms`, url.slice(0, 60));
    await sleep(Math.min(wait, 60000));
  }
}
