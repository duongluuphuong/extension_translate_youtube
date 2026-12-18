// Chạy trong page context (world: MAIN). Không đụng DOM của player:
// chỉ nghe lén request /api/timedtext mà player tự gọi rồi chuyển body cho content.js.
(() => {
  const isTimedText = (u) => typeof u === 'string' && u.includes('/api/timedtext');
  const send = (url, body) => {
    if (body) window.postMessage({ source: 'ytdub', type: 'captions', url, body }, location.origin);
  };

  const origFetch = window.fetch;
  window.fetch = async function (input) {
    const res = await origFetch.apply(this, arguments);
    try {
      const url = typeof input === 'string' ? input : input && input.url;
      if (isTimedText(url)) res.clone().text().then((b) => send(url, b), () => {});
    } catch (_) {}
    return res;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    const u = String(url);
    if (isTimedText(u)) {
      this.addEventListener('load', () => {
        try {
          const body = this.responseType === 'json' ? JSON.stringify(this.response)
            : (this.responseType === '' || this.responseType === 'text') ? this.responseText : '';
          send(u, body);
        } catch (_) {}
      });
    }
    return origOpen.apply(this, arguments);
  };
})();
