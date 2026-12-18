const DEFAULTS = {
  apiKey: '', model: 'claude-opus-5-5', target: 'vi', duck: 0.25, showSubs: true,
  maxRate: 1.35, maxLag: 1.5, glossary: '', useDefaultGlossary: true,
  translator: 'auto', spokenRewrite: true, bridgeUrl: 'http://127.0.0.1:59126', bridgeModel: 'sonnet',
  ttsEngine: 'browser', azureKey: '', azureRegion: '', azureVoice: '', piperUrl: 'http://127.0.0.1:59125',
};
const TEXT_FIELDS = ['apiKey', 'model', 'target', 'duck', 'maxRate', 'maxLag', 'glossary',
  'translator', 'bridgeUrl', 'bridgeModel', 'ttsEngine', 'azureKey', 'azureRegion', 'azureVoice', 'piperUrl'];
const toggleAzure = () => {
  $('azureBox').style.display = $('ttsEngine').value === 'azure' ? '' : 'none';
  $('bridgeBox').style.display = $('translator').value === 'bridge' ? '' : 'none';
  $('apiBox').style.display = $('translator').value === 'auto' ? '' : 'none';
  $('piperBox').style.display = $('ttsEngine').value === 'piper' ? '' : 'none';
};
const $ = (id) => document.getElementById(id);
const sliders = { duck: (v) => Math.round(v * 100) + '%', maxRate: (v) => (+v).toFixed(2) + 'x', maxLag: (v) => v + 's' };
const showVal = (id) => ($(id + 'Val').textContent = sliders[id]($(id).value));

chrome.storage.local.get(DEFAULTS, (s) => {
  for (const k of TEXT_FIELDS) $(k).value = s[k];
  $('showSubs').checked = s.showSubs;
  $('useDefaultGlossary').checked = s.useDefaultGlossary;
  $('spokenRewrite').checked = s.spokenRewrite;
  Object.keys(sliders).forEach(showVal);
  toggleAzure();
});
$('ttsEngine').onchange = toggleAzure;
$('translator').onchange = toggleAzure;

Object.keys(sliders).forEach((id) => ($(id).oninput = () => showVal(id)));

$('save').onclick = () => {
  chrome.storage.local.set({
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim() || DEFAULTS.model,
    target: $('target').value,
    duck: +$('duck').value,
    maxRate: +$('maxRate').value,
    maxLag: +$('maxLag').value,
    glossary: $('glossary').value,
    translator: $('translator').value,
    bridgeUrl: $('bridgeUrl').value.trim() || DEFAULTS.bridgeUrl,
    bridgeModel: $('bridgeModel').value.trim() || DEFAULTS.bridgeModel,
    ttsEngine: $('ttsEngine').value,
    azureKey: $('azureKey').value.trim(),
    azureRegion: $('azureRegion').value.trim().toLowerCase(),
    azureVoice: $('azureVoice').value.trim(),
    piperUrl: $('piperUrl').value.trim() || DEFAULTS.piperUrl,
    showSubs: $('showSubs').checked,
    useDefaultGlossary: $('useDefaultGlossary').checked,
    spokenRewrite: $('spokenRewrite').checked,
  }, () => {
    $('msg').textContent = 'Đã lưu';
    setTimeout(() => ($('msg').textContent = ''), 1500);
  });
};
