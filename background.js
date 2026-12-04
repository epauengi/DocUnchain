/* ============================================================
   DocUnchain - Background Service Worker

   Cloudflare giữ cookie xác minh của trình duyệt. Reset phiên chỉ xoá
   cookie Studocu/Studeersnel thông thường, không xoá cookie Cloudflare.
   FETCH_SLIDE: content script không vượt CORS CDN — SW + host_permissions mới fetch được.
   ============================================================ */

const COOKIE_DOMAIN_RE = /(^|\.)(studocu|studeersnel)\./i;
const CF_COOKIE_RE = /^(?:cf_|__cf|_cfuvid)/i;

const SETTINGS_KEY = 'docunchain_settings_v1';
const HISTORY_KEY = 'docunchain_history_v1';
const MAX_HISTORY = 10;
const DEFAULT_SETTINGS = { ocrEnabled: false, ocrLang: 'vie+eng', quality: 'high' };
const VALID_OCR_LANGS = new Set(['vie+eng', 'eng', 'vie']);
const VALID_QUALITIES = new Set(['low', 'balanced', 'high']);
const VALID_SITES = new Set(['studocu', 'scribd', 'drive', 'slideshare']);
const VALID_FORMATS = new Set(['PDF', 'PPTX', 'ZIP', 'MD']);
const VALID_STATUSES = new Set(['success', 'partial']);

function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    ocrEnabled: typeof src.ocrEnabled === 'boolean' ? src.ocrEnabled : DEFAULT_SETTINGS.ocrEnabled,
    ocrLang: VALID_OCR_LANGS.has(src.ocrLang) ? src.ocrLang : DEFAULT_SETTINGS.ocrLang,
    quality: VALID_QUALITIES.has(src.quality) ? src.quality : DEFAULT_SETTINGS.quality,
  };
}

function sanitizeHistoryEntry(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const site = VALID_SITES.has(src.site) ? src.site : 'drive';
  const format = VALID_FORMATS.has(src.format) ? src.format : 'PDF';
  const rawName = typeof src.filename === 'string' ? src.filename.trim() : '';
  const filename = (rawName || `${site}.${format.toLowerCase()}`).slice(0, 120);
  const pagesNum = Number(src.pages);
  const expectedNum = Number(src.expected);
  const pages = Number.isFinite(pagesNum) && pagesNum >= 0 ? Math.floor(pagesNum) : 0;
  const expected = Number.isFinite(expectedNum) && expectedNum >= 0 ? Math.floor(expectedNum) : pages;
  const status = VALID_STATUSES.has(src.status) ? src.status : 'success';
  const tsNum = Number(src.timestamp);
  const timestamp = Number.isFinite(tsNum) && tsNum > 0 ? Math.floor(tsNum) : Date.now();
  const id = `${timestamp}-${Math.random().toString(36).slice(2, 8)}`;
  return { id, site, format, filename, pages, expected, status, timestamp };
}

async function getSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  return sanitizeSettings(data && data[SETTINGS_KEY]);
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = sanitizeSettings({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

async function getExportHistory() {
  const data = await chrome.storage.local.get(HISTORY_KEY);
  const list = Array.isArray(data && data[HISTORY_KEY]) ? data[HISTORY_KEY] : [];
  return list.slice(0, MAX_HISTORY);
}

async function recordExportHistory(rawEntry) {
  const entry = sanitizeHistoryEntry(rawEntry);
  const current = await getExportHistory();
  const next = [entry, ...current].slice(0, MAX_HISTORY);
  await chrome.storage.local.set({ [HISTORY_KEY]: next });
  return next;
}

async function clearExportHistory() {
  await chrome.storage.local.remove(HISTORY_KEY);
}

async function clearStudocuCookies() {
  const all = await chrome.cookies.getAll({});
  let count = 0;
  for (const c of all) {
    if (!COOKIE_DOMAIN_RE.test(c.domain) || CF_COOKIE_RE.test(c.name)) continue;
    const domain = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain;
    const details = {
      url: (c.secure ? 'https://' : 'http://') + domain + c.path,
      name: c.name,
      storeId: c.storeId,
    };
    if (c.partitionKey) details.partitionKey = c.partitionKey;
    try {
      await chrome.cookies.remove(details);
      count++;
    } catch (e) {}
  }
  return count;
}

function isSlideCdnHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'sscdn.co' || h === 'slidesharecdn.com' || h.endsWith('.slidesharecdn.com');
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function fetchSlideBytes(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return { ok: false, error: 'bad-url' };
  }
  if (parsed.protocol !== 'https:' || !isSlideCdnHost(parsed.hostname)) {
    return { ok: false, error: 'bad-host' };
  }
  const res = await fetch(parsed.href, { credentials: 'omit', cache: 'force-cache' });
  if (!res.ok) return { ok: false, error: 'http-' + res.status, status: res.status };
  const bytes = await res.arrayBuffer();
  if (!bytes || bytes.byteLength < 64) return { ok: false, error: 'empty-blob' };
  return { ok: true, base64: toBase64(bytes), type: res.headers.get('content-type') || '' };
}

let creatingOcrDocument;

async function ensureOcrDocument() {
  const url = chrome.runtime.getURL('ocr/ocr.html');
  const existing = typeof chrome.runtime.getContexts === 'function'
    ? await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] })
    : (await clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((client) => client.url === url);
  if (existing.length) return;
  if (!creatingOcrDocument) {
    creatingOcrDocument = chrome.offscreen.createDocument({
      url: 'ocr/ocr.html',
      reasons: ['WORKERS'],
      justification: 'Nhận dạng văn bản cục bộ cho PDF do người dùng yêu cầu.',
    }).finally(() => { creatingOcrDocument = null; });
  }
  await creatingOcrDocument;
}

function isOcrSender(sender) {
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0) return false;
  try {
    const url = new URL(sender.url);
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      ((url.hostname === 'drive.google.com' && /^\/file\/d\//.test(url.pathname)) ||
        url.hostname === 'slideshare.net' || url.hostname.endsWith('.slideshare.net'));
  } catch (e) {
    return false;
  }
}

chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (!req || typeof req !== 'object') return false;
  if (req.action === 'GET_SETTINGS') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: 'unauthorized' });
      return false;
    }
    getSettings()
      .then(settings => sendResponse({ ok: true, settings }))
      .catch(err => sendResponse({ ok: false, error: err && err.message || 'settings-read-failed' }));
    return true;
  }
  if (req.action === 'SAVE_SETTINGS') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: 'unauthorized' });
      return false;
    }
    saveSettings(req.settings)
      .then(settings => sendResponse({ ok: true, settings }))
      .catch(err => sendResponse({ ok: false, error: err && err.message || 'settings-write-failed' }));
    return true;
  }
  if (req.action === 'GET_HISTORY') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: 'unauthorized' });
      return false;
    }
    getExportHistory()
      .then(history => sendResponse({ ok: true, history }))
      .catch(err => sendResponse({ ok: false, error: err && err.message || 'history-read-failed' }));
    return true;
  }
  if (req.action === 'RECORD_EXPORT') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: 'unauthorized' });
      return false;
    }
    recordExportHistory(req.entry)
      .then(history => sendResponse({ ok: true, history }))
      .catch(err => sendResponse({ ok: false, error: err && err.message || 'history-write-failed' }));
    return true;
  }
  if (req.action === 'CLEAR_HISTORY') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: 'unauthorized' });
      return false;
    }
    clearExportHistory()
      .then(() => sendResponse({ ok: true }))
      .catch(err => sendResponse({ ok: false, error: err && err.message || 'history-clear-failed' }));
    return true;
  }
  if (req.action === 'ENSURE_OCR') {
    if (!isOcrSender(sender)) {
      sendResponse({ ok: false, error: 'Nguồn OCR không hợp lệ.' });
      return false;
    }
    ensureOcrDocument()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, error: 'Không khởi tạo được OCR cục bộ.' }));
    return true;
  }
  if (req.action === 'CLEAR_COOKIES') {
    clearStudocuCookies()
      .then(count => sendResponse({ ok: true, count }))
      .catch(err => sendResponse({ ok: false, error: err.message || 'Không thể xoá cookie.' }));
    return true;
  }
  if (req.action === 'FETCH_SLIDE') {
    fetchSlideBytes(req.url)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err.message || 'fetch-failed' }));
    return true;
  }
});
