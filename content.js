// Content script (isolated world): parse transcript -> gom câu -> dịch theo chunk -> TTS đồng bộ video -> log eval.
const CACHE_VER = 'v6';  // đổi khi prompt/segment thay đổi để không dùng lại bản dịch cũ
const CHUNK = 60;        // số câu mỗi lần gọi dịch
const DEFAULTS = {
  target: 'vi', duck: 0.25, showSubs: true,
  maxRate: 1.35,   // trần tốc độ đọc (so với rate 1)
  maxLag: 1.5,     // câu trước còn đọc dở <= maxLag giây thì xếp hàng, không cắt
  apiKey: '', model: 'claude-opus-5-5', glossary: '', useDefaultGlossary: true,
  translator: 'auto', bridgeModel: 'sonnet', spokenRewrite: true,
  ttsEngine: 'browser', // 'browser' (speechSynthesis) | 'azure' (Azure AI Speech) | 'piper' (Piper offline)
};
const PREFETCH = 4;      // số câu tổng hợp audio trước (Azure)

let settings = { ...DEFAULTS };
chrome.storage.local.get(DEFAULTS, (s) => (settings = s));
chrome.storage.onChanged.addListener((ch) => {
  for (const k in ch) if (k in DEFAULTS) settings[k] = ch[k].newValue;
});

const S = {
  on: false, videoId: null, video: null, sentences: [], idx: 0,
  captions: {}, timer: null, ducked: false, baseVol: 1, runId: 0,
  last: null,        // utterance cuối cùng đã đưa vào hàng đợi TTS
  pending: 0,        // số utterance đang đọc/xếp hàng
  pauseCount: 0,
  cps: 14,           // ký tự/giây ở rate 1, tự hiệu chỉnh theo giọng thật
  log: [],           // log eval từng câu đã phát
  epoch: 0,          // tăng mỗi lần hush(): audio về trễ sau seek thì bỏ
  aq: [],            // hàng đợi audio (Azure)
  cur: null,         // audio đang phát (Azure)
};
const useAudio = () => settings.ttsEngine === 'azure' || settings.ttsEngine === 'piper'; // engine trả về file audio

// Hash ngắn để đổi glossary là cache bản dịch cũ tự hết hiệu lực.
const hash = (t) => [...(t || '')].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36);
const engineName = () => (settings.translator === 'bridge' ? `claude-code:${settings.bridgeModel}`
  : settings.translator === 'auto' && settings.apiKey ? `claude:${settings.model}` : 'google');

// ---------- 1. Nhận transcript từ inject.js ----------
window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data || e.data.source !== 'ytdub') return;
  const p = new URL(e.data.url, location.origin).searchParams;
  const cues = parseCaptions(e.data.body);
  if (!cues.length) return;
  const vid = p.get('v');
  S.captions[vid] = { cues, lang: p.get('tlang') || p.get('lang') || 'auto' };
  if (S.on && vid === currentVid() && S.videoId !== vid) start();
});

function parseCaptions(body) {
  try {
    const j = JSON.parse(body); // json3
    return (j.events || [])
      .filter((e) => e.segs)
      .map((e) => ({
        start: e.tStartMs / 1000,
        end: (e.tStartMs + (e.dDurationMs || 0)) / 1000,
        text: e.segs.map((s) => s.utf8 || '').join(''),
      }))
      .filter((c) => c.text.trim());
  } catch (_) {}
  try { // srv3 (<p t d>) hoặc srv1 (<text start dur>)
    const doc = new DOMParser().parseFromString(body, 'text/xml');
    const ps = [...doc.querySelectorAll('p')];
    if (ps.length) return ps.map((p) => {
      const t = +p.getAttribute('t') / 1000;
      return { start: t, end: t + (+p.getAttribute('d') || 0) / 1000, text: p.textContent };
    }).filter((c) => c.text.trim());
    return [...doc.querySelectorAll('text')].map((x) => {
      const t = +x.getAttribute('start');
      return { start: t, end: t + (+x.getAttribute('dur') || 0), text: x.textContent };
    }).filter((c) => c.text.trim());
  } catch (_) {}
  return [];
}

// Bỏ filler (uh, um, uhm, hmm…), tag kiểu [Music] / (Applause), dấu ">>" đổi người nói.
function cleanText(t) {
  return t
    .replace(/\[[^\]]*\]|\([^)]*(music|applause|laughter|nhạc|vỗ tay|cười)[^)]*\)|♪+/gi, ' ')
    .replace(/>>+/g, ' ')
    .replace(/(^|[\s,.;!?])(u+h+m*|u+m+|h+m+|m+h+m*|e+r+m+|a+h+)(?=$|[\s,.;!?])[,.]?/gi, '$1')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/^[\s,.;]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Gom cue thành câu hoàn chỉnh; slot = thời gian tới câu kế tiếp (budget cho bản dịch).
function toSentences(cues) {
  const out = [];
  let cur = null;
  for (const c of cues) {
    const text = cleanText(c.text);
    if (!text) continue;
    if (cur && (c.start - cur.end > 1.5 || cur.end - cur.start > 10 ||
        /[.?!。？！…]["')\]]?$/.test(cur.text))) { out.push(cur); cur = null; }
    if (!cur) cur = { start: c.start, end: c.end, text };
    else { cur.text += ' ' + text; cur.end = Math.max(cur.end, c.end); }
  }
  if (cur) out.push(cur);
  out.forEach((s, i) => (s.slot = Math.max(0.8, (out[i + 1] ? out[i + 1].start : s.end + 2) - s.start)));
  return out;
}

// ---------- 2. Bật / tắt / export ----------
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'exportLog') return exportLog();
  if (msg.type === 'retranslate') { // bỏ qua cache, dịch mới bằng cài đặt hiện tại
    if (!S.on) { S.on = true; chrome.runtime.sendMessage({ type: 'status', on: true }); }
    stop();
    start(true);
    return;
  }
  if (msg.type !== 'toggle') return;
  S.on = !S.on;
  chrome.runtime.sendMessage({ type: 'status', on: S.on });
  if (S.on) start(); else { stop(); toast('Đã tắt lồng tiếng'); }
});

document.addEventListener('yt-navigate-finish', () => {
  if (!S.on) return;
  stop();
  start();
});

function currentVid() {
  const u = new URL(location.href);
  return u.searchParams.get('v') || (u.pathname.match(/^\/shorts\/([\w-]+)/) || [])[1] || null;
}

function videoTitle() {
  const h = document.querySelector('h1.ytd-watch-metadata, h1.title');
  return ((h && h.textContent) || document.title.replace(/ - YouTube$/, '')).trim();
}

async function start(force = false) {
  const vid = currentVid();
  if (!vid) return;
  const cap = S.captions[vid];
  if (!cap) {
    // Player chỉ tải transcript khi bật CC -> bấm CC hộ, timedtext về sẽ gọi lại start().
    const btn = document.querySelector('.ytp-subtitles-button');
    if (btn && btn.getAttribute('aria-pressed') === 'false') btn.click();
    toast('Đang chờ phụ đề… (video không có CC thì MVP này chưa xử lý)');
    return;
  }
  const runId = ++S.runId;
  S.videoId = vid;
  S.video = document.querySelector('video.html5-main-video') || document.querySelector('video');
  S.sentences = toSentences(cap.cues);
  S.idx = 0;
  S.log = [];
  loadCps();

  const h = hash((settings.useDefaultGlossary ? 'd1' : '') + (settings.spokenRewrite ? 's1' : '') + settings.glossary);
  const key = `tr:${CACHE_VER}:${engineName()}:${h}:${vid}:${cap.lang}:${settings.target}`;
  const stem = `${vid}.${cap.lang}-${settings.target}.${engineName()}.${h}.${CACHE_VER}`;
  const title = videoTitle();

  const ptr = `last:${CACHE_VER}:${vid}:${settings.target}`;
  const hit = force ? null : await findCached(vid, key, stem, ptr, title);
  if (runId !== S.runId) return;
  if (hit) {
    S.sentences.forEach((s, i) => setTr(s, hit.data[i]));
    attach();
    toast(`Lồng tiếng (${hit.from}${hit.engine && hit.engine !== engineName() ? `, bản dịch ${hit.engine}` : ''}) – ` +
      `${S.sentences.length} câu. Alt+Shift+R để dịch lại`, 8000);
    return;
  }

  // Dịch chunk đầu rồi phát ngay, các chunk còn lại chạy song song (tối đa 2).
  const jobs = [];
  for (let i = 0; i < S.sentences.length; i += CHUNK) jobs.push(i);
  const runJob = async (from) => {
    const part = S.sentences.slice(from, from + CHUNK);
    const res = await chrome.runtime.sendMessage({
      type: 'translate',
      target: settings.target,
      title,
      context: S.sentences.slice(Math.max(0, from - 3), from).map((s) => s.text),
      items: part.map((s) => ({ text: s.text, sec: +s.slot.toFixed(1) })),
      cps: S.cps * settings.maxRate,
      spoken: settings.spokenRewrite,
    });
    if (runId !== S.runId) return false;
    if (!res || res.error) { toast('Lỗi dịch: ' + (res ? res.error : 'không có phản hồi')); return false; }
    res.translations.forEach((t, k) => setTr(part[k], t));
    return true;
  };

  toast(`Đang dịch transcript (${engineName()})…`);
  if (!(await runJob(jobs.shift()))) return;
  attach();
  toast(`Lồng tiếng bắt đầu – ${S.sentences.length} câu`);
  const rest = jobs.slice();
  await Promise.all([0, 1].map(async () => {
    while (rest.length && runId === S.runId) await runJob(rest.shift());
  }));
  if (runId === S.runId && S.sentences.every((s) => s.tr != null)) {
    const out = S.sentences.map((s) => (s.say ? { tr: s.tr, say: s.say } : s.tr));
    chrome.storage.local.set({ [key]: out, [ptr]: { key, engine: engineName() } });
    const res = await saveFile(stem, title, out, false);
    if (runId !== S.runId) return;
    if (res && res.file) toast(`Dịch xong ${S.sentences.length} câu, đã lưu: ${res.file}`, 10000);
    else toast(`Dịch xong, chỉ lưu trong extension (${res && res.error ? res.error : 'bridge không chạy nên chưa ghi ra thư mục'})`, 10000);
  }
}

// File cache lưu cả câu gốc để đọc được bằng mắt và để kiểm tra khớp transcript khi nạp lại.
async function saveFile(stem, title, out, keep) {
  const data = {
    format: 'ytdub-translation', cacheVer: CACHE_VER, videoId: S.videoId, title,
    url: `https://www.youtube.com/watch?v=${S.videoId}`, engine: engineName(), target: settings.target,
    savedAt: new Date().toISOString(),
    sentences: S.sentences.map((s, i) => {
      const t = out[i];
      const o = { start: +s.start.toFixed(2), end: +s.end.toFixed(2), src: s.text, tr: t && typeof t === 'object' ? t.tr : t };
      if (t && typeof t === 'object' && t.say) o.say = t.say;
      return o;
    }),
  };
  try {
    return await chrome.runtime.sendMessage({ type: 'cachePut', stem, title, data, keep });
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

// Tìm bản dịch đã có của video sang ngôn ngữ đích hiện tại, BẤT KỂ engine/glossary/phiên âm:
// 1) đúng cài đặt hiện tại trong extension, 2) bản dùng gần nhất của video (con trỏ ptr),
// 3) file đúng cài đặt, 4) file bất kỳ của video (mới nhất trước). Muốn dịch mới: Alt+Shift+R.
async function findCached(vid, key, stem, ptr, title) {
  const n = S.sentences.length;
  const st = await chrome.storage.local.get([key, ptr]);
  if (Array.isArray(st[key]) && st[key].length === n) {
    saveFile(stem, title, st[key], true); // video dịch trước khi có cache file -> ghi ra thư mục nếu chưa có
    if (!st[ptr]) chrome.storage.local.set({ [ptr]: { key, engine: engineName() } });
    return { data: st[key], from: 'cache', engine: engineName() };
  }
  const p = st[ptr];
  if (p && p.key && p.key !== key) {
    const d = (await chrome.storage.local.get(p.key))[p.key];
    if (Array.isArray(d) && d.length === n) return { data: d, from: 'cache', engine: p.engine };
  }
  let res;
  try { res = await chrome.runtime.sendMessage({ type: 'cacheGet', stem }); } catch (_) { res = null; }
  let data = fromFile(res && res.data);
  if (data) {
    chrome.storage.local.set({ [key]: data, [ptr]: { key, engine: engineName() } });
    return { data, from: 'file cache', engine: engineName() };
  }
  try {
    res = await chrome.runtime.sendMessage({ type: 'cacheVideo', video: vid, target: settings.target, ver: CACHE_VER });
  } catch (_) { res = null; }
  for (const h of (res && res.hits) || []) {
    data = fromFile(h.data);
    if (!data) continue;
    const k = `file:${h.stem}`;
    chrome.storage.local.set({ [k]: data, [ptr]: { key: k, engine: h.data.engine } });
    return { data, from: 'file cache', engine: h.data.engine };
  }
  return null;
}

// Transcript phải khớp từng câu, không thì bỏ (vd YouTube cập nhật phụ đề tự động).
function fromFile(d) {
  const list = d && d.sentences;
  if (!Array.isArray(list) || list.length !== S.sentences.length ||
      list.some((x, i) => !x || x.src !== S.sentences[i].text || typeof x.tr !== 'string')) return null;
  return list.map((x) => (x.say ? { tr: x.tr, say: x.say } : x.tr));
}

// t: chuỗi (bản dịch) hoặc { tr, say } khi có bản phiên âm riêng cho giọng đọc.
function setTr(s, t) {
  if (t && typeof t === 'object') { s.tr = t.tr; s.say = t.say; } else { s.tr = t; s.say = null; }
}
const sayText = (s) => s.say || s.tr;

function stop() {
  S.runId++;
  S.videoId = null;
  detach();
}

// ---------- 3. Đồng bộ theo video.currentTime ----------
function attach() {
  const v = S.video;
  if (!v) return;
  v.addEventListener('seeking', resync);
  v.addEventListener('ratechange', resync);
  v.addEventListener('pause', onPause);
  v.addEventListener('play', onPlay);
  setCaptionHidden(true);
  if (!voice) pickVoice();
  if (!voice && !useAudio()) toast(`Trình duyệt không có giọng "${settings.target}" → đọc bằng giọng mặc định (sai giọng). Dùng Edge hoặc cài giọng tiếng Việt của Windows.`);
  clearInterval(S.timer);
  S.timer = setInterval(tick, 100);
  resync();
}

function detach() {
  clearInterval(S.timer);
  const v = S.video;
  if (v) {
    v.removeEventListener('seeking', resync);
    v.removeEventListener('ratechange', resync);
    v.removeEventListener('pause', onPause);
    v.removeEventListener('play', onPlay);
  }
  hush();
  setCaptionHidden(false);
}

function hush() {
  S.epoch++;
  S.last = null;
  S.pending = 0;
  speechSynthesis.cancel();
  stopAudio();
  unduck();
  showSub('');
}

function resync() {
  hush();
  const t = S.video.currentTime;
  const i = S.sentences.findIndex((s) => s.start >= t - 0.3);
  S.idx = i < 0 ? S.sentences.length : i;
}

function onPause() { S.pauseCount++; speechSynthesis.pause(); if (S.cur) S.cur.audio.pause(); }
function onPlay() { speechSynthesis.resume(); if (S.cur) S.cur.audio.play().catch(() => {}); }

function tick() {
  const v = S.video;
  if (!v || v.paused) return;
  if (useAudio()) {
    for (let k = S.idx; k < Math.min(S.sentences.length, S.idx + PREFETCH); k++) {
      if (S.sentences[k].tr) ensureAudio(S.sentences[k]).catch(() => {});
    }
  }
  const s = S.sentences[S.idx];
  if (!s || v.currentTime < s.start) return;
  if (v.currentTime - s.start > 1.5) return resync(); // nhảy cóc (seek không bắn event, quảng cáo…)
  S.idx++;
  if (s.tr) speak(s, S.idx - 1);
  else S.log.push({ i: S.idx - 1, start: +s.start.toFixed(2), src: s.text, tr: null, skipped: 'not_translated' });
}

// ---------- 4. TTS + ducking ----------
let voice = null;
function pickVoice() {
  const lang = settings.target.toLowerCase();
  const vs = speechSynthesis.getVoices().filter((x) => x.lang.toLowerCase().startsWith(lang));
  voice = vs.find((x) => /natural|online|neural/i.test(x.name)) || vs[0] || null;
}
speechSynthesis.onvoiceschanged = pickVoice;
pickVoice();

const cpsKey = () => (useAudio() ? `cps:${settings.ttsEngine}` : `cps:${voice ? voice.name : 'default'}`);
function loadCps() {
  if (!voice) pickVoice();
  chrome.storage.local.get(cpsKey(), (r) => { if (r[cpsKey()]) S.cps = r[cpsKey()]; });
}

function speak(s, i) {
  return useAudio() ? speakAudio(s, i) : speakBrowser(s, i);
}

// ----- 4a. Azure neural: audio mp3 biết trước thời lượng thật -> tính rate chính xác -----
function ensureAudio(s) {
  if (!s.audioP) {
    s.audioP = chrome.runtime.sendMessage({ type: 'tts', engine: settings.ttsEngine, text: sayText(s), target: settings.target }).then((r) => {
      if (!r || r.error) throw new Error(r ? r.error : 'không có phản hồi');
      const bin = atob(r.b64);
      const buf = new Uint8Array(bin.length);
      for (let k = 0; k < bin.length; k++) buf[k] = bin.charCodeAt(k);
      const url = URL.createObjectURL(new Blob([buf], { type: r.mime || 'audio/mpeg' }));
      return new Promise((res, rej) => {
        const a = new Audio();
        a.preload = 'metadata';
        a.onloadedmetadata = () => {
          const dur = a.duration;
          if (dur > 0.5) { // dùng luôn để ước lượng cps cho lần dịch sau
            S.cps = Math.min(25, Math.max(8, S.cps * 0.9 + (sayText(s).length / dur) * 0.1));
            chrome.storage.local.set({ [cpsKey()]: +S.cps.toFixed(2) });
          }
          res({ url, dur, voice: r.voice });
        };
        a.onerror = () => rej(new Error('audio hỏng'));
        a.src = url;
      });
    });
    s.audioP.catch((e) => {
      if (!S.ttsErrShown) { S.ttsErrShown = true; toast('TTS lỗi: ' + e.message); }
    });
  }
  return s.audioP;
}

function audioBacklog() {
  let b = 0;
  if (S.cur) {
    const a = S.cur.audio;
    b += Math.max(0, ((a.duration || S.cur.item.dur) - a.currentTime) / a.playbackRate);
  }
  for (const it of S.aq) b += it.dur / it.rate;
  return b;
}

async function speakAudio(s, i) {
  const rec = { i, start: +s.start.toFixed(2), slot: +s.slot.toFixed(2), src: s.text, tr: s.tr, say: s.say || undefined,
    srcChars: s.text.length, trChars: s.tr.length, playbackRate: S.video.playbackRate, engine: settings.ttsEngine };
  S.log.push(rec);
  const epoch = S.epoch;
  let a;
  try { a = await ensureAudio(s); } catch (e) { rec.skipped = 'tts_error'; return; }
  if (epoch !== S.epoch) { rec.skipped = 'stale'; return; }
  const pr = S.video.playbackRate;
  const late = S.video.currentTime - s.start;
  if (late > s.slot) { rec.skipped = 'tts_late'; return; }   // audio về quá trễ, câu đã qua

  let queued = audioBacklog();
  let cutPrev = false;
  if (queued > settings.maxLag) { stopAudio(); queued = 0; cutPrev = true; }
  const backlog = queued + Math.max(0, late); // audio về muộn cũng ăn vào budget
  const budget = Math.max(0.6, s.slot / pr - backlog);
  const cap = settings.maxRate * Math.max(1, pr);
  const rate = Math.min(cap, Math.max(1, a.dur / budget));
  Object.assign(rec, {
    need: +a.dur.toFixed(2), overBudget: +(a.dur / (s.slot / pr)).toFixed(2),
    rate: +rate.toFixed(2), rateCapped: a.dur / budget > cap,
    queuedBehind: +backlog.toFixed(2), cutPrev, voice: a.voice,
  });
  S.aq.push({ s, rec, url: a.url, dur: a.dur, rate });
  if (!S.cur) playNext();
}

function playNext() {
  const item = S.aq.shift();
  if (!item) { S.cur = null; unduck(); showSub(''); return; }
  const audio = new Audio(item.url);
  audio.playbackRate = item.rate; // preservesPitch mặc định true -> không bị giọng chipmunk
  S.cur = { audio, item };
  const { rec, s } = item;
  audio.onplaying = () => {
    if (rec.t0) return;
    rec.t0 = performance.now();
    rec.lag = +(S.video.currentTime - s.start).toFixed(2);
    duck();
    showSub(s.tr);
  };
  audio.onended = () => {
    rec.done = true; rec.cut = false;
    if (rec.t0) rec.spoken = +((performance.now() - rec.t0) / 1000).toFixed(2);
    if (S.cur && S.cur.audio === audio) playNext();
  };
  audio.play().catch((e) => {
    rec.skipped = 'play_blocked';
    toast('Trình duyệt chặn phát audio: bấm vào trang một lần rồi thử lại');
    if (S.cur && S.cur.audio === audio) playNext();
  });
}

function stopAudio() {
  if (S.cur) {
    S.cur.audio.pause();
    const r = S.cur.item.rec;
    if (!r.done) {
      r.done = true; r.cut = true;
      if (r.t0) r.spoken = +((performance.now() - r.t0) / 1000).toFixed(2);
    }
    S.cur = null;
  }
  for (const it of S.aq) it.rec.skipped = 'dropped';
  S.aq = [];
}

// ----- 4b. speechSynthesis của trình duyệt -----
function speakBrowser(s, i) {
  const now = performance.now();
  const pr = S.video.playbackRate;
  // Câu trước còn dở bao lâu (ước lượng). Ít thì xếp hàng, nhiều quá thì cắt để giữ sync.
  let backlog = S.last && S.pending > 0 ? Math.max(0, (S.last._estEnd - now) / 1000) : 0;
  let cutPrev = false;
  if (backlog > settings.maxLag) { hush(); backlog = 0; cutPrev = true; }

  const budget = Math.max(0.6, s.slot / pr - backlog);          // giây thực còn lại cho câu này
  const natural = sayText(s).length / S.cps;                           // giây cần nếu đọc rate 1
  const cap = settings.maxRate * Math.max(1, pr);
  const rate = Math.min(cap, Math.max(1, natural / budget));

  const u = new SpeechSynthesisUtterance(sayText(s));
  u.lang = settings.target;
  if (!voice) pickVoice();
  if (voice) u.voice = voice;
  u.rate = rate;
  u._estEnd = now + (backlog + natural / rate) * 1000;

  const rec = {
    i, start: +s.start.toFixed(2), slot: +s.slot.toFixed(2), src: s.text, tr: s.tr, say: s.say || undefined,
    srcChars: s.text.length, trChars: s.tr.length,
    need: +natural.toFixed(2),                  // giây cần ở rate 1
    overBudget: +(natural / (s.slot / pr)).toFixed(2), // >1 là bản dịch dài hơn slot
    rate: +rate.toFixed(2), rateCapped: natural / budget > cap,
    queuedBehind: +backlog.toFixed(2), cutPrev,
    cps: +S.cps.toFixed(1), playbackRate: pr,
  };
  S.log.push(rec);

  const done = (cut) => {
    if (rec.done) return;
    rec.done = true;
    rec.cut = cut;
    if (rec.t0) rec.spoken = +((performance.now() - rec.t0) / 1000).toFixed(2);
    if (!cut && rec.spoken > 0.8 && rec.pauses === S.pauseCount) calibrate(rec);
    S.pending = Math.max(0, S.pending - 1);
    if (S.last === u) S.last = null;
    if (S.pending === 0) { unduck(); showSub(''); }
  };
  u.onstart = () => {
    rec.t0 = performance.now();
    rec.pauses = S.pauseCount;
    rec.lag = +(S.video.currentTime - s.start).toFixed(2); // video đã trôi bao xa khi giọng dub cất lên
    duck();
    showSub(s.tr);
  };
  u.onend = () => done(false);
  u.onerror = (e) => done(e.error === 'interrupted' || e.error === 'canceled');

  S.pending++;
  S.last = u;
  speechSynthesis.speak(u);
}

// Đo tốc độ thật của giọng: ký tự / (giây đọc * rate), làm mượt rồi lưu theo tên giọng.
function calibrate(rec) {
  const measured = rec.trChars / (rec.spoken * rec.rate);
  if (measured < 5 || measured > 40) return;
  S.cps = Math.min(25, Math.max(8, S.cps * 0.85 + measured * 0.15));
  rec.measuredCps = +measured.toFixed(1);
  chrome.storage.local.set({ [cpsKey()]: +S.cps.toFixed(2) });
}

function duck() {
  if (S.ducked || !S.video) return;
  S.baseVol = S.video.volume;
  S.video.volume = S.baseVol * settings.duck;
  S.ducked = true;
}
function unduck() {
  if (!S.ducked || !S.video) return;
  S.video.volume = S.baseVol;
  S.ducked = false;
}

// ---------- 5. Log eval ----------
function pct(arr, p) {
  if (!arr.length) return null;
  const a = [...arr].sort((x, y) => x - y);
  return +a[Math.min(a.length - 1, Math.floor(p * a.length))].toFixed(2);
}
const avg = (a) => (a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : null);

function summarize(log) {
  const spoken = log.filter((r) => r.tr && !r.skipped);
  const finished = spoken.filter((r) => r.done);
  const ratio = (f) => (spoken.length ? +(spoken.filter(f).length / spoken.length).toFixed(3) : null);
  const skipped = {};
  for (const r of log) if (r.skipped) skipped[r.skipped] = (skipped[r.skipped] || 0) + 1;
  return {
    sentences: log.length,
    spoken: spoken.length,
    skipped, // not_translated | tts_error | tts_late | stale | dropped | play_blocked
    cutRate: finished.length ? +(finished.filter((r) => r.cut).length / finished.length).toFixed(3) : null,
    queuedRate: ratio((r) => r.queuedBehind > 0),
    rateCappedRate: ratio((r) => r.rateCapped),
    overBudgetRate: ratio((r) => r.overBudget > 1),
    rateAvg: avg(spoken.map((r) => r.rate)),
    rateP90: pct(spoken.map((r) => r.rate), 0.9),
    lagP50: pct(spoken.filter((r) => r.lag != null).map((r) => r.lag), 0.5),
    lagP90: pct(spoken.filter((r) => r.lag != null).map((r) => r.lag), 0.9),
    lengthRatioAvg: avg(spoken.map((r) => r.trChars / Math.max(1, r.srcChars))),
    cpsFinal: +S.cps.toFixed(1),
  };
}

function exportLog() {
  if (!S.log.length) { toast('Chưa có log (bật lồng tiếng và xem một đoạn trước)'); return; }
  const summary = summarize(S.log);
  const data = {
    meta: {
      videoId: S.videoId, title: videoTitle(), url: location.href,
      engine: engineName(), tts: settings.ttsEngine, target: settings.target,
      voice: useAudio() ? (S.log.find((r) => r.voice) || {}).voice || null : voice ? voice.name : null,
      maxRate: settings.maxRate, maxLag: settings.maxLag, exportedAt: new Date().toISOString(),
    },
    summary,
    records: S.log.map(({ done, t0, pauses, ...r }) => r),
  };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = `ytdub-log-${S.videoId}-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  console.table(summary);
  toast(`Log: ${summary.spoken} câu, cắt ${Math.round((summary.cutRate || 0) * 100)}%, ` +
    `rate TB ${summary.rateAvg}, lag p90 ${summary.lagP90}s`);
}

// ---------- 6. UI tối thiểu ----------
function overlay() {
  let el = document.getElementById('ytdub-sub');
  const player = document.getElementById('movie_player');
  if (!el && player) {
    el = document.createElement('div');
    el.id = 'ytdub-sub';
    el.style.cssText = 'position:absolute;left:50%;bottom:12%;transform:translateX(-50%);max-width:80%;' +
      'z-index:60;padding:4px 10px;border-radius:4px;background:rgba(0,0,0,.75);color:#fff;' +
      'font:500 20px/1.35 Roboto,Arial,sans-serif;text-align:center;pointer-events:none;display:none';
    player.appendChild(el);
  }
  return el;
}
function showSub(text) {
  const el = overlay();
  if (!el) return;
  el.textContent = text;
  el.style.display = text && settings.showSubs ? 'block' : 'none';
}
function setCaptionHidden(hide) {
  let st = document.getElementById('ytdub-style');
  if (!st) {
    st = document.createElement('style');
    st.id = 'ytdub-style';
    st.textContent = 'html.ytdub-on .ytp-caption-window-container{display:none!important}';
    document.documentElement.appendChild(st);
  }
  document.documentElement.classList.toggle('ytdub-on', hide);
}
function toast(msg, ms = 5000) {
  const player = document.getElementById('movie_player');
  if (!player) return;
  let el = document.getElementById('ytdub-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'ytdub-toast';
    el.style.cssText = 'position:absolute;top:12px;left:12px;z-index:61;padding:6px 10px;border-radius:4px;' +
      'background:rgba(0,0,0,.8);color:#fff;font:13px Roboto,Arial,sans-serif;pointer-events:none';
    player.appendChild(el);
  }
  el.textContent = 'YT Dub: ' + msg;
  el.style.display = 'block';
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.style.display = 'none'), ms);
}
