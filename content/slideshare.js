/* ============================================================
   DocUnchain - SlideShare PDF Exporter

   Ảnh slide trên CDN (image.slidesharecdn.com), không print-DOM.
   Metadata từ #__NEXT_DATA__; fallback img CDN (testid cũ đã chết).
   Bytes qua SW FETCH_SLIDE — content script bị CORS.
   Fastly 2048 thường WebP dù URL .jpg — Blob không gán image/jpeg.
   jsPDF local — không CDN. Engine Studocu/Scribd/Drive không đụng.
   PPTX là ảnh slide đã render; không khôi phục text, shape hay file gốc.
   ponytail: extract stitch helper when a 3rd image-stitch site lands.
   ============================================================ */
(() => {
  'use strict';

  const MAX_SLIDES = 400;
  const CONCURRENCY = 4;
  const JPEG_QUALITY = 0.94;
  const QUALITY_PRESETS = { low: 0.65, balanced: 0.82, high: JPEG_QUALITY };
  const MAX_DIM = 2600;
  const MIN_PAGE_WIDTH = 200;

  let running = false;
  let cancelled = false;
  let activeQuality = JPEG_QUALITY;
  let overlay = null;
  let activeOcr = null;
  let ocrAbortController = null;

  function delay(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function largestFromSrcset(srcset) {
    if (!srcset) return '';
    let best = '';
    let bestW = 0;
    for (const part of String(srcset).split(',')) {
      const bits = part.trim().split(/\s+/);
      const url = bits[0] || '';
      const w = parseInt(bits[1], 10) || 0;
      if (url && w >= bestW) {
        best = url;
        bestW = w;
      }
    }
    return best;
  }

  function pickLargestSize(sizes) {
    if (!Array.isArray(sizes) || !sizes.length) return { quality: 75, width: 2048 };
    return sizes.reduce((best, s) => {
      const w = s && Number(s.width) || 0;
      return w > (best.width || 0) ? s : best;
    }, sizes[0]);
  }

  function withHost(host) {
    const raw = String(host || 'image.slidesharecdn.com').replace(/^\/+/, '');
    return /^https?:/i.test(raw) ? raw.replace(/\/+$/, '') : 'https://' + raw.replace(/\/+$/, '');
  }

  function parseSlideshow() {
    const el = document.getElementById('__NEXT_DATA__');
    if (!el || !el.textContent) return parseFromDom();
    try {
      const data = JSON.parse(el.textContent);
      const show = data && data.props && data.props.pageProps && data.props.pageProps.slideshow;
      if (!show) return parseFromDom();
      const slides = show.slides || {};
      const total = Number(show.totalSlides) || 0;
      const loc = slides.imageLocation || '';
      const slideTitle = slides.title || '';
      if (!total || !loc || !slideTitle) return parseFromDom();
      const size = pickLargestSize(slides.imageSizes);
      const quality = size.quality || 75;
      const width = size.width || 2048;
      const host = withHost(slides.host);
      const n = Math.min(total, MAX_SLIDES);
      const urls = [];
      for (let i = 1; i <= n; i++) {
        urls.push(`${host}/${loc}/${quality}/${encodeURI(`${slideTitle}-${i}-${width}.jpg`)}`);
      }
      return { title: show.title || slideTitle, total: n, urls };
    } catch (e) {
      return parseFromDom();
    }
  }

  function guessTotal() {
    const m = document.documentElement.innerHTML.match(/"totalSlides"\s*:\s*(\d+)/);
    if (m) return Number(m[1]);
    const text = (document.body && document.body.innerText) || '';
    const t = text.match(/(\d+)\s*(?:slides?|trang)/i);
    return t ? Number(t[1]) : 0;
  }

  function bumpToHd(url) {
    return String(url)
      .replace(/\/85\//, '/75/')
      .replace(/-(\d+)-(320|638)\.jpg/i, '-$1-2048.jpg');
  }

  function parseFromDom() {
    const nodes = document.querySelectorAll(
      'img[data-testid="vertical-slide-image"], source[data-testid="slide-image-source"], img[src*="slidesharecdn.com"], img[src*="sscdn.co"], img[srcset*="slidesharecdn.com"]'
    );
    let sample = '';
    for (const el of nodes) {
      sample = largestFromSrcset(el.getAttribute('srcset')) || el.getAttribute('src') || '';
      if (/-\d+-\d+\.jpg/i.test(sample)) break;
    }
    sample = bumpToHd(sample);
    const m = sample.match(
      /^(https?:\/\/(?:(?:[\w.-]+\.)?slidesharecdn\.com|sscdn\.co)\/.+)-(\d+)-(\d+)\.jpg(\?.*)?$/i
    );
    if (!m) return null;
    const prefix = m[1];
    const width = m[3];
    const qs = m[4] || '';
    let total = guessTotal();
    if (!total) return null;
    total = Math.min(Math.max(total, 1), MAX_SLIDES);
    const urls = [];
    for (let i = 1; i <= total; i++) {
      urls.push(`${prefix}-${i}-${width}.jpg${qs}`);
    }
    return { title: document.title || 'slideshare', total, urls };
  }

  function hasSlideshow() {
    return !!parseSlideshow();
  }

  function encodeBitmap(bmp) {
    const w0 = bmp.width;
    const h0 = bmp.height;
    if (!w0 || !h0 || w0 < MIN_PAGE_WIDTH) throw new Error('invalid-slide');
    const scale = Math.min(1, MAX_DIM / Math.max(w0, h0));
    const width = Math.round(w0 * scale);
    const height = Math.round(h0 * scale);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0, width, height);
    const data = canvas.toDataURL('image/jpeg', activeQuality);
    if (typeof bmp.close === 'function') bmp.close();
    if (!data || data.length < 64 || data === 'data:,') throw new Error('empty-capture');
    return { data, width, height };
  }

  function fromBase64(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function fetchBytes(url) {
    const resp = await chrome.runtime.sendMessage({ action: 'FETCH_SLIDE', url });
    if (!resp || !resp.ok || !resp.base64) {
      const err = new Error((resp && resp.error) || 'fetch-failed');
      err.status = resp && resp.status;
      throw err;
    }
    return resp;
  }

  async function fetchSlide(url) {
    const resp = await fetchBytes(url);
    const blob = new Blob([fromBase64(resp.base64)], { type: resp.type || '' });
    const bmp = await createImageBitmap(blob);
    return encodeBitmap(bmp);
  }

  async function resolveUrls(urls) {
    if (!urls.length) return urls;
    try {
      await fetchBytes(urls[0]);
      return urls;
    } catch (e) {
      if (!e || e.status !== 404) return urls;
    }
    const dom = parseFromDom();
    if (dom && dom.urls.length) {
      try {
        await fetchBytes(dom.urls[0]);
        return dom.urls;
      } catch (err) {}
    }
    return urls;
  }

  async function mapPool(urls, onEach) {
    const out = new Array(urls.length);
    let i = 0;
    async function worker() {
      while (i < urls.length) {
        if (cancelled) return;
        const idx = i++;
        try {
          out[idx] = await fetchSlide(urls[idx]);
        } catch (e) {
          out[idx] = null;
        }
        if (onEach) onEach(idx + 1, urls.length);
      }
    }
    const n = Math.min(CONCURRENCY, urls.length);
    await Promise.all(Array.from({ length: n }, worker));
    return out;
  }

  function getBaseFilename(title) {
    let name = String(title || '')
      .replace(/\s*[|\-–—]\s*SlideShare.*$/i, '')
      .trim()
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/\.(?:pdf|pptx?|zip|md)$/i, '')
      .slice(0, 120)
      .trim();
    return name || 'slideshare';
  }

  function getFilename(title) {
    return getBaseFilename(title) + '.pdf';
  }

  function getPptxFilename(title) {
    return getBaseFilename(title) + '.pptx';
  }

  function resolveQuality(preset) {
    return Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, preset) ? QUALITY_PRESETS[preset] : JPEG_QUALITY;
  }

  function parsePageRange(input, total) {
    const raw = String(input || '').trim();
    if (!raw) return null;
    if (!Number.isFinite(total) || total <= 0) {
      return { error: 'Không có slide để lọc.' };
    }
    const parts = raw.split(',');
    const indices = new Set();
    for (const part of parts) {
      const token = part.trim();
      if (!token) {
        return { error: 'Khoảng slide không hợp lệ (ví dụ: 1-5, 8).' };
      }
      const match = token.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
      if (!match) {
        return { error: 'Khoảng slide chỉ hỗ trợ số và dấu gạch ngang (ví dụ: 1-5, 8).' };
      }
      const start = Number(match[1]);
      const end = match[2] ? Number(match[2]) : start;
      if (start < 1 || end < 1 || start > end) {
        return { error: 'Khoảng slide không hợp lệ (số đầu phải <= số cuối).' };
      }
      const clampedEnd = Math.min(end, total);
      for (let slideNum = start; slideNum <= clampedEnd; slideNum++) {
        indices.add(slideNum - 1);
      }
    }
    if (!indices.size) {
      return { error: `Không có slide nào nằm trong khoảng ${raw} (bài giảng có ${total} slide).` };
    }
    return Array.from(indices).sort((a, b) => a - b);
  }

  function dataUrlToBytes(dataUrl) {
    const comma = String(dataUrl || '').indexOf(',');
    if (comma === -1) return new Uint8Array(0);
    return fromBase64(dataUrl.slice(comma + 1));
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function buildMarkdown(title, sections) {
    const cleanTitle = getBaseFilename(title);
    const blocks = [`# ${cleanTitle}`];
    for (const item of sections) {
      const body = String(item.text || '').trim();
      blocks.push(`## Slide ${item.slideNumber}\n\n${body || '_Không nhận diện được văn bản trên slide này._'}`);
    }
    return blocks.join('\n\n') + '\n';
  }

  function recordHistory(entry) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
        chrome.runtime.sendMessage({ action: 'RECORD_EXPORT', entry }, () => { void chrome.runtime.lastError; });
      }
    } catch (_) {}
  }

  let overlayState = 'idle';
  let overlayCloseTimer = null;

  function clearOverlayCloseTimer() {
    if (overlayCloseTimer) {
      clearTimeout(overlayCloseTimer);
      overlayCloseTimer = null;
    }
  }

  function closeOverlay(target = overlay) {
    clearOverlayCloseTimer();
    if (!target) return;
    if (target.open) target.close();
    target.remove();
    if (overlay === target) {
      overlay = null;
      overlayState = 'idle';
    }
  }

  function scheduleOverlayClose() {
    clearOverlayCloseTimer();
    const target = overlay;
    overlayCloseTimer = setTimeout(() => {
      if (overlay === target && overlayState === 'success') closeOverlay(target);
    }, 2800);
  }

  function setStatus(text) {
    if (!overlay) return;
    const el = overlay.querySelector('.ss-status');
    if (el) el.textContent = text;
  }

  function setProgress(percent) {
    if (!overlay || overlayState === 'error' || overlayState === 'cancelled') return;
    const track = overlay.querySelector('.ss-track');
    const fill = overlay.querySelector('.ss-fill');
    const pct = overlay.querySelector('.ss-pct');
    if (!track || !fill) return;
    if (percent == null) {
      track.hidden = false;
      track.classList.add('ss-indeterminate');
      track.setAttribute('aria-busy', 'true');
      track.removeAttribute('aria-valuenow');
      track.setAttribute('aria-valuetext', 'Đang xử lý');
      fill.style.width = '';
      if (pct) pct.textContent = '…';
      return;
    }
    const value = Math.max(0, Math.min(100, Math.round(percent)));
    track.hidden = false;
    track.classList.remove('ss-indeterminate');
    track.setAttribute('aria-busy', value < 100 ? 'true' : 'false');
    track.setAttribute('aria-valuenow', String(value));
    track.setAttribute('aria-valuetext', value + '% hoàn thành');
    fill.style.width = value + '%';
    if (pct) pct.textContent = value + '%';
  }

  function setOverlayState(nextState, text) {
    if (!overlay) return;
    clearOverlayCloseTimer();
    overlayState = nextState;
    overlay.setAttribute('data-state', nextState);
    if (text) setStatus(text);
    const track = overlay.querySelector('.ss-track');
    const fill = overlay.querySelector('.ss-fill');
    const pct = overlay.querySelector('.ss-pct');
    if (track) {
      if (nextState === 'error' || nextState === 'cancelled') {
        track.hidden = true;
        track.classList.remove('ss-indeterminate');
        track.removeAttribute('aria-busy');
        track.removeAttribute('aria-valuenow');
        track.setAttribute('aria-valuetext', 'Đang xử lý');
        if (fill) fill.style.width = '';
        if (pct) pct.textContent = '';
      } else if (nextState === 'success' || nextState === 'partial') {
        track.hidden = false;
        track.classList.remove('ss-indeterminate');
        track.setAttribute('aria-busy', 'false');
        if (pct) pct.textContent = '100%';
      } else {
        track.hidden = false;
      }
    }
    const action = overlay.querySelector('.ss-cancel');
    if (!action) return;
    const terminal = nextState === 'success' || nextState === 'partial' || nextState === 'error' || nextState === 'cancelled';
    action.disabled = nextState === 'cancelling' || nextState === 'saving';
    action.textContent = terminal ? 'Đóng' : 'Hủy';
    action.setAttribute('aria-label', terminal ? 'Đóng hộp thoại xuất tài liệu' : 'Hủy xuất tài liệu');
  }

  function requestOverlayAction() {
    if (!overlay) return;
    if (overlayState === 'success' || overlayState === 'partial' || overlayState === 'error' || overlayState === 'cancelled') {
      closeOverlay();
    } else if (overlayState === 'running') {
      cancelled = true;
      if (ocrAbortController) {
        try { ocrAbortController.abort(); } catch (_) {}
      }
      if (activeOcr && typeof activeOcr.cancel === 'function') {
        try { activeOcr.cancel(); } catch (_) {}
      }
      setOverlayState('cancelling', 'Đang hủy...');
    }
  }

  function showOverlay(statusText) {
    closeOverlay();
    overlay = document.createElement('dialog');
    overlay.id = 'ss-overlay';
    overlay.lang = 'vi';
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'ss-overlay-title');
    overlay.setAttribute('aria-describedby', 'ss-overlay-status');
    overlay.innerHTML = `
      <div class="ss-card">
        <div class="ss-head">
          <div class="ss-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 5H5v14h2"/><path d="M17 5h2v14h-2"/><path d="M12 6v9"/><path d="M8.5 11.5L12 15l3.5-3.5"/></svg>
          </div>
          <div class="ss-head-copy">
            <div class="ss-brand" aria-hidden="true">DocUnchain</div>
            <h2 class="ss-title" id="ss-overlay-title">Xuất tài liệu · SlideShare</h2>
          </div>
          <span class="ss-pct" aria-hidden="true">…</span>
        </div>
        <div class="ss-status" id="ss-overlay-status" role="status" aria-live="polite" aria-atomic="true"></div>
        <div class="ss-track ss-indeterminate" role="progressbar" aria-label="Tiến độ xuất tài liệu" aria-busy="true" aria-valuemin="0" aria-valuemax="100" aria-valuetext="Đang xử lý"><div class="ss-fill"></div></div>
        <div class="ss-actions"><button type="button" class="ss-cancel">Hủy</button></div>
      </div>`;
    overlay.querySelector('.ss-cancel').addEventListener('click', requestOverlayAction);
    overlay.addEventListener('cancel', (event) => {
      event.preventDefault();
      requestOverlayAction();
    });
    document.body.appendChild(overlay);
    overlay.showModal();
    setOverlayState('running', statusText || 'Đang khởi tạo...');
  }

  function fail(message) {
    setOverlayState('error', message);
  }

  async function collectPages(meta, pageRange = '') {
    const urls = await resolveUrls(meta.urls);
    if (cancelled) return null;
    const rangeIndices = parsePageRange(pageRange, urls.length);
    if (rangeIndices && rangeIndices.error) {
      throw new Error('range:' + rangeIndices.error);
    }
    const targets = rangeIndices
      ? rangeIndices.map((idx) => ({ url: urls[idx], slideNumber: idx + 1 }))
      : urls.map((url, idx) => ({ url, slideNumber: idx + 1 }));
    const pages = await mapPool(targets.map((t) => t.url), (done, total) => {
      setStatus('Đang nạp slide ' + done + '/' + total + '…');
      setProgress((done / total) * 90);
    });
    if (cancelled) return null;
    const ok = [];
    for (let i = 0; i < pages.length; i++) {
      if (pages[i]) ok.push({ ...pages[i], slideNumber: targets[i].slideNumber });
    }
    if (!ok.length) throw new Error('no-slides');
    return { ok, miss: targets.length - ok.length, totalAll: urls.length };
  }

  async function run(optionsOrSearchable = false) {
    if (running) return;
    const meta = parseSlideshow();
    if (!meta || !meta.urls.length) {
      showOverlay();
      fail('Không tìm thấy bài giảng SlideShare.');
      return;
    }

    const opts = (optionsOrSearchable && typeof optionsOrSearchable === 'object')
      ? optionsOrSearchable
      : { mode: 'pdf', searchable: optionsOrSearchable === true };
    const mode = opts.mode === 'zip' || opts.mode === 'md' ? opts.mode : 'pdf';
    const searchable = mode === 'md' ? true : opts.searchable === true;
    const ocrLang = opts.ocrLang || 'vie+eng';
    const pageRange = typeof opts.pageRange === 'string' ? opts.pageRange.trim() : '';

    if (pageRange) {
      const check = parsePageRange(pageRange, meta.urls.length);
      if (check && check.error) {
        showOverlay();
        fail(check.error);
        return;
      }
    }

    activeQuality = resolveQuality(opts.quality);
    running = true;
    cancelled = false;
    let ocr = null;
    showOverlay('Đang nạp slide...');
    setProgress(0);

    try {
      const result = await collectPages(meta, pageRange);
      if (!result) {
        closeOverlay();
        return;
      }
      const { ok, miss, totalAll } = result;
      const baseName = getBaseFilename(meta.title);

      if (mode === 'zip') {
        if (typeof window.JSZip !== 'function') {
          throw new Error('JSZip unavailable');
        }
        setOverlayState('saving', `Đang nén ${ok.length} slide thành ZIP...`);
        setProgress(95);
        await delay(40);
        const zip = new window.JSZip();
        const pad = String(totalAll || ok.length).length;
        for (const page of ok) {
          zip.file(`slide-${String(page.slideNumber).padStart(Math.max(3, pad), '0')}.jpg`, dataUrlToBytes(page.data));
        }
        const blob = await zip.generateAsync({ type: 'blob' });
        const zipName = `${baseName}-images.zip`;
        triggerBlobDownload(blob, zipName);
        recordHistory({
          site: 'slideshare',
          format: 'ZIP',
          filename: zipName,
          pages: ok.length,
          expected: ok.length + miss,
          status: miss > 0 ? 'partial' : 'success',
        });
        if (miss > 0) {
          setOverlayState('partial', 'Đã lưu ZIP gồm ' + ok.length + ' slide (thiếu ' + miss + ' slide). Hãy kiểm tra file và tải lại nếu cần.');
          setProgress(100);
        } else {
          setOverlayState('success', 'Hoàn tất. Đã lưu ZIP gồm ' + ok.length + ' slide.');
          setProgress(100);
          scheduleOverlayClose();
        }
        return;
      }

      if (searchable) {
        if (cancelled) {
          closeOverlay();
          return;
        }
        const helper = (typeof window !== 'undefined' && window.DocUnchainSearchable) || (typeof DocUnchainSearchable !== 'undefined' ? DocUnchainSearchable : null);
        if (!helper || typeof helper.create !== 'function') {
          throw new Error('DocUnchainSearchable unavailable');
        }
        setStatus('Đang khởi tạo OCR cục bộ...');
        setProgress(null);
        ocrAbortController = new AbortController();
        const inst = await helper.create({ signal: ocrAbortController.signal, lang: ocrLang });
        ocr = inst;
        activeOcr = inst;
        if (cancelled) {
          closeOverlay();
          return;
        }
      }

      if (mode === 'md') {
        const mdSections = [];
        for (let i = 0; i < ok.length; i++) {
          if (cancelled) {
            closeOverlay();
            return;
          }
          setStatus('Đang nhận dạng văn bản ' + (i + 1) + '/' + ok.length + '…');
          setProgress(Math.round(((i + 1) / ok.length) * 94));
          const text = await ocr.extractText(ok[i]);
          if (cancelled) {
            closeOverlay();
            return;
          }
          mdSections.push({ slideNumber: ok[i].slideNumber, text });
        }
        setOverlayState('saving', `Đang xuất Markdown (${ok.length} slide)...`);
        setProgress(98);
        await delay(40);
        const mdName = `${baseName}.md`;
        const mdContent = buildMarkdown(meta.title, mdSections);
        triggerBlobDownload(new Blob([mdContent], { type: 'text/markdown;charset=utf-8' }), mdName);
        recordHistory({
          site: 'slideshare',
          format: 'MD',
          filename: mdName,
          pages: ok.length,
          expected: ok.length + miss,
          status: miss > 0 ? 'partial' : 'success',
        });
        if (miss > 0) {
          setOverlayState('partial', 'Đã xuất Markdown gồm ' + ok.length + ' slide (thiếu ' + miss + ' slide).');
          setProgress(100);
        } else {
          setOverlayState('success', 'Hoàn tất. Đã xuất Markdown gồm ' + ok.length + ' slide.');
          setProgress(100);
          scheduleOverlayClose();
        }
        return;
      }

      if (!ocr) {
        setStatus('Đang ghép ' + ok.length + ' slide...');
        setProgress(94);
      }
      let pdf = null;
      for (let i = 0; i < ok.length; i++) {
        if (cancelled) {
          closeOverlay();
          return;
        }
        const page = ok[i];
        const orientation = page.width > page.height ? 'l' : 'p';
        if (!pdf) {
          pdf = new window.jspdf.jsPDF({
            orientation,
            unit: 'px',
            format: [page.width, page.height],
            hotfixes: ['px_scaling'],
          });
        } else {
          pdf.addPage([page.width, page.height], orientation);
        }
        pdf.addImage(page.data, 'JPEG', 0, 0, page.width, page.height, undefined, 'FAST');
        if (ocr) {
          setStatus('Đang nhận dạng văn bản ' + (i + 1) + '/' + ok.length + '…');
          await ocr.addPage(pdf, page);
          if (cancelled) {
            closeOverlay();
            return;
          }
        }
      }

      const pdfName = getFilename(meta.title);
      setOverlayState('saving', 'Đang lưu PDF. Không thể hủy khi trình duyệt đang lưu.');
      setProgress(98);
      await delay(40);
      await pdf.save(pdfName, { returnPromise: true });
      recordHistory({
        site: 'slideshare',
        format: 'PDF',
        filename: pdfName,
        pages: ok.length,
        expected: ok.length + miss,
        status: miss > 0 ? 'partial' : 'success',
      });
      if (miss > 0) {
        setOverlayState('partial', 'Đã lưu PDF gồm ' + ok.length + ' slide (thiếu ' + miss + ' slide). Hãy kiểm tra file và tải lại nếu cần.');
        setProgress(100);
      } else {
        setOverlayState('success', 'Hoàn tất. Đã lưu ' + ok.length + ' slide.');
        setProgress(100);
        scheduleOverlayClose();
      }
    } catch (e) {
      if (cancelled) {
        closeOverlay();
        return;
      }
      const rawMsg = e && e.message ? e.message : '';
      const msg = rawMsg.startsWith('range:')
        ? rawMsg.slice(6)
        : rawMsg === 'no-slides'
          ? 'Không tải được ảnh slide. Tải lại trang rồi thử lại.'
          : 'Lỗi khi tạo tài liệu: ' + (rawMsg || e);
      fail(msg);
    } finally {
      activeQuality = JPEG_QUALITY;
      ocrAbortController = null;
      activeOcr = null;
      if (ocr) {
        try {
          await ocr.close();
        } catch (_) {}
      }
      running = false;
    }
  }

  function fitWide(page) {
    const slideWidth = 13.333;
    const slideHeight = 7.5;
    const scale = Math.min(slideWidth / page.width, slideHeight / page.height);
    const width = page.width * scale;
    const height = page.height * scale;
    return {
      x: (slideWidth - width) / 2,
      y: (slideHeight - height) / 2,
      w: width,
      h: height,
    };
  }

  async function runPptx(options = {}) {
    if (running) return;
    if (typeof window.PptxGenJS !== 'function') {
      showOverlay();
      fail('Bộ tạo PPTX chưa sẵn sàng. Tải lại trang rồi thử lại.');
      return;
    }
    const meta = parseSlideshow();
    if (!meta || !meta.urls.length) {
      showOverlay();
      fail('Không tìm thấy bài giảng SlideShare.');
      return;
    }

    const pageRange = typeof options.pageRange === 'string' ? options.pageRange.trim() : '';
    if (pageRange) {
      const check = parsePageRange(pageRange, meta.urls.length);
      if (check && check.error) {
        showOverlay();
        fail(check.error);
        return;
      }
    }

    activeQuality = resolveQuality(options.quality);
    running = true;
    cancelled = false;
    showOverlay('Đang nạp slide...');
    setProgress(0);

    try {
      const result = await collectPages(meta, pageRange);
      if (!result) {
        closeOverlay();
        return;
      }
      const { ok, miss } = result;
      const pptx = new window.PptxGenJS();
      pptx.layout = 'LAYOUT_WIDE';
      pptx.title = meta.title || 'SlideShare';

      for (let i = 0; i < ok.length; i++) {
        if (cancelled) {
          closeOverlay();
          return;
        }
        setStatus('Đang tạo PPTX ' + (i + 1) + '/' + ok.length + '…');
        setProgress(90 + ((i + 1) / ok.length) * 8);
        const slide = pptx.addSlide();
        slide.background = { color: '000000' };
        slide.addImage({ data: ok[i].data, ...fitWide(ok[i]) });
      }

      const pptxName = getPptxFilename(meta.title);
      setOverlayState('saving', 'Đang lưu PPTX. Không thể hủy khi trình duyệt đang lưu.');
      setProgress(98);
      await pptx.writeFile({ fileName: pptxName });
      recordHistory({
        site: 'slideshare',
        format: 'PPTX',
        filename: pptxName,
        pages: ok.length,
        expected: ok.length + miss,
        status: miss > 0 ? 'partial' : 'success',
      });
      if (miss > 0) {
        setOverlayState('partial', 'Đã lưu PPTX gồm ' + ok.length + ' slide (thiếu ' + miss + ' slide). Hãy kiểm tra file và tải lại nếu cần.');
        setProgress(100);
      } else {
        setOverlayState('success', 'Hoàn tất. Đã lưu PPTX gồm ' + ok.length + ' slide.');
        setProgress(100);
        scheduleOverlayClose();
      }
    } catch (e) {
      const rawMsg = e && e.message ? e.message : '';
      const msg = rawMsg.startsWith('range:')
        ? rawMsg.slice(6)
        : rawMsg === 'no-slides'
          ? 'Không tải được ảnh slide. Tải lại trang rồi thử lại.'
          : 'Không thể tạo PPTX. Tải lại trang rồi thử lại.';
      fail(msg);
    } finally {
      activeQuality = JPEG_QUALITY;
      running = false;
    }
  }

  function injectButton() {
    if (document.getElementById('ss-dl-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'ss-dl-btn';
    btn.type = 'button';
    btn.className = 'ss-dl-button ss-hidden';
    btn.innerHTML = `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
      </svg>
      <span>Tải PDF SlideShare</span>`;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      run();
    });
    document.body.appendChild(btn);
  }

  chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
    if (req.action === 'START_DOWNLOAD') {
      run({
        mode: 'pdf',
        searchable: req.searchable === true,
        ocrLang: req.ocrLang,
        quality: req.quality,
        pageRange: req.pageRange,
      });
      sendResponse({ status: 'started' });
    } else if (req.action === 'START_PPTX_DOWNLOAD') {
      runPptx({
        quality: req.quality,
        pageRange: req.pageRange,
      });
      sendResponse({ status: 'started' });
    } else if (req.action === 'START_ZIP_DOWNLOAD') {
      run({
        mode: 'zip',
        quality: req.quality,
        pageRange: req.pageRange,
      });
      sendResponse({ status: 'started' });
    } else if (req.action === 'START_MD_DOWNLOAD') {
      run({
        mode: 'md',
        searchable: true,
        ocrLang: req.ocrLang,
        quality: req.quality,
        pageRange: req.pageRange,
      });
      sendResponse({ status: 'started' });
    }
    return true;
  });

  injectButton();
  setInterval(() => {
    const btn = document.getElementById('ss-dl-btn');
    if (!btn) return;
    btn.classList.toggle('ss-hidden', running || !hasSlideshow());
  }, 1200);
})();
