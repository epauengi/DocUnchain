document.addEventListener('DOMContentLoaded', () => {
  const versionBadge = document.getElementById('version-badge');
  const siteDot = document.getElementById('site-dot');
  const siteLabel = document.getElementById('site-label');
  const siteDesc = document.getElementById('site-desc');
  const supportedSites = document.getElementById('supported-sites');
  const btnStudocu = document.getElementById('btn-studocu');
  const btnScribd = document.getElementById('btn-scribd');
  const btnDrive = document.getElementById('btn-drive');
  const btnSlideshare = document.getElementById('btn-slideshare');
  const btnSlidesharePptx = document.getElementById('btn-slideshare-pptx');
  const btnReset = document.getElementById('btn-reset');
  const btnExportZip = document.getElementById('btn-export-zip');
  const btnExportMd = document.getElementById('btn-export-md');
  const secondaryExportRow = document.getElementById('secondary-export-row');
  const ocrPanel = document.getElementById('ocr-panel');
  const ocrOption = document.getElementById('ocr-option');
  const ocrSearchable = document.getElementById('ocr-searchable');
  const ocrLangInputs = Array.from(document.querySelectorAll('input[name="ocr-lang"]'));
  const qualityInputs = Array.from(document.querySelectorAll('input[name="export-quality"]'));
  const exportOptionsDetails = document.getElementById('export-options-details');
  const exportOptionsSummary = document.getElementById('export-options-summary');
  const pageRangeInput = document.getElementById('page-range');
  const pageRangeHint = document.getElementById('page-range-hint');
  const historyDetails = document.getElementById('history-details');
  const historyList = document.getElementById('history-list');
  const historyEmpty = document.getElementById('history-empty');
  const btnClearHistory = document.getElementById('btn-clear-history');
  const junkHint = document.getElementById('junk-hint');
  const feedbackButton = document.getElementById('btn-feedback');
  const feedbackDialog = document.getElementById('feedback-dialog');
  const feedbackForm = document.getElementById('feedback-form');
  const feedbackMessage = document.getElementById('feedback-message');
  const feedbackCounter = document.getElementById('feedback-counter');
  const feedbackPageUrl = document.getElementById('feedback-page-url');
  const feedbackStatus = document.getElementById('feedback-status');
  const feedbackCancel = document.getElementById('feedback-cancel');
  const feedbackSubmit = document.getElementById('feedback-submit');
  const junkFiles = document.getElementById('junk-files');
  const junkPages = document.getElementById('junk-pages');
  const junkWiki = document.getElementById('junk-wiki');
  const btnJunk = document.getElementById('btn-junk');
  const junkWorkload = document.getElementById('junk-workload');
  const junkStatus = document.getElementById('junk-status');
  const actionStatus = document.getElementById('action-status');

  let feedbackSending = false;
  let feedbackCloseTimer = null;
  let junkBusy = false;
  let downloadBusy = false;
  let resetArmed = false;
  let resetTimer = null;
  let currentSite = null;
  const RESET_LABEL = 'Reset phiên Studocu';
  const RESET_CONFIRM = 'Xác nhận xóa cookie & reload?';
  const SETTINGS_FALLBACK_KEY = 'docunchain_settings_v1';
  const QUALITY_LABELS = { low: 'Nhẹ', balanced: 'Cân bằng', high: 'Sắc nét' };
  const SITE_LABELS = { studocu: 'Studocu', scribd: 'Scribd', drive: 'Drive', slideshare: 'SlideShare' };

  try {
    const manifest = chrome.runtime.getManifest();
    if (versionBadge && manifest.version) {
      versionBadge.textContent = 'v' + manifest.version;
    }
  } catch (e) { /* giữ nguyên badge tĩnh */ }

  function getSelectedOcrLang() {
    const checked = ocrLangInputs.find((input) => input.checked);
    return checked ? checked.value : 'vie+eng';
  }

  function getSelectedQuality() {
    const checked = qualityInputs.find((input) => input.checked);
    return checked ? checked.value : 'high';
  }

  function applySettings(settings) {
    if (!settings || typeof settings !== 'object') return;
    if (ocrSearchable && typeof settings.ocrEnabled === 'boolean') {
      ocrSearchable.checked = settings.ocrEnabled;
    }
    if (settings.ocrLang) {
      for (const input of ocrLangInputs) {
        input.checked = input.value === settings.ocrLang;
      }
    }
    if (settings.quality) {
      for (const input of qualityInputs) {
        input.checked = input.value === settings.quality;
      }
    }
    updateExportOptionsSummary();
  }

  async function loadSettings() {
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'GET_SETTINGS' });
      if (resp && resp.ok && resp.settings) {
        applySettings(resp.settings);
        return;
      }
    } catch (_) {}
    try {
      const raw = localStorage.getItem(SETTINGS_FALLBACK_KEY);
      if (raw) applySettings(JSON.parse(raw));
    } catch (_) {}
  }

  async function persistSettings(patch) {
    const next = {
      ocrEnabled: Boolean(ocrSearchable && ocrSearchable.checked),
      ocrLang: getSelectedOcrLang(),
      quality: getSelectedQuality(),
      ...(patch || {}),
    };
    try {
      localStorage.setItem(SETTINGS_FALLBACK_KEY, JSON.stringify(next));
    } catch (_) {}
    try {
      await chrome.runtime.sendMessage({ action: 'SAVE_SETTINGS', settings: next });
    } catch (_) {}
  }

  function validatePageRangeInput(value) {
    const raw = String(value || '').trim();
    if (!raw) return { ok: true, value: '' };
    const parts = raw.split(',');
    for (const part of parts) {
      const token = part.trim();
      if (!token) {
        return { ok: false, error: 'Khoảng trang không hợp lệ (ví dụ: 1-5, 8).' };
      }
      const match = token.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
      if (!match) {
        return { ok: false, error: 'Chỉ nhập số và dấu gạch ngang (ví dụ: 1-5, 8).' };
      }
      const start = Number(match[1]);
      const end = match[2] ? Number(match[2]) : start;
      if (start < 1 || end < 1 || start > end) {
        return { ok: false, error: 'Số trang bắt đầu phải nhỏ hơn hoặc bằng số trang kết thúc.' };
      }
    }
    return { ok: true, value: raw };
  }

  function updatePageRangeFeedback() {
    if (!pageRangeInput || !pageRangeHint) return true;
    const check = validatePageRangeInput(pageRangeInput.value);
    pageRangeInput.classList.toggle('invalid', !check.ok);
    if (!check.ok) {
      pageRangeHint.textContent = check.error;
      pageRangeHint.className = 'control-hint error';
    } else {
      pageRangeHint.textContent = 'Để trống để xuất toàn bộ tài liệu.';
      pageRangeHint.className = 'control-hint';
    }
    updateExportOptionsSummary();
    return check.ok;
  }

  function updateExportOptionsSummary() {
    if (!exportOptionsSummary) return;
    const qualityText = QUALITY_LABELS[getSelectedQuality()] || 'Sắc nét';
    const range = pageRangeInput ? pageRangeInput.value.trim() : '';
    exportOptionsSummary.textContent = range ? `Trang ${range} · ${qualityText}` : qualityText;
  }

  function formatHistoryTime(ts) {
    try {
      return new Intl.DateTimeFormat('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
      }).format(new Date(ts));
    } catch (_) {
      return '';
    }
  }

  function renderHistory(entries) {
    if (!historyList || !historyEmpty || !btnClearHistory) return;
    while (historyList.firstChild) historyList.removeChild(historyList.firstChild);
    const items = Array.isArray(entries) ? entries : [];
    if (!items.length) {
      historyList.classList.add('hidden');
      btnClearHistory.classList.add('hidden');
      historyEmpty.classList.remove('hidden');
      return;
    }
    historyEmpty.classList.add('hidden');
    historyList.classList.remove('hidden');
    btnClearHistory.classList.remove('hidden');

    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'history-item';

      const titleRow = document.createElement('div');
      titleRow.className = 'history-title-row';

      const dotEl = document.createElement('span');
      dotEl.className = 'history-dot ' + (item.site || '');
      dotEl.setAttribute('aria-hidden', 'true');

      const nameEl = document.createElement('div');
      nameEl.className = 'history-name';
      nameEl.textContent = item.filename || 'Tài liệu';
      nameEl.title = item.filename || '';

      titleRow.append(dotEl, nameEl);

      const metaEl = document.createElement('div');
      metaEl.className = 'history-meta';

      const leftEl = document.createElement('span');
      const siteName = SITE_LABELS[item.site] || item.site || '';
      const countText = item.status === 'partial' && item.expected > item.pages
        ? `${item.pages}/${item.expected} trang`
        : `${item.pages} trang`;
      leftEl.textContent = `${siteName} · ${item.format} · ${countText}`;
      if (item.status === 'partial') leftEl.className = 'history-meta-partial';

      const timeEl = document.createElement('span');
      timeEl.textContent = formatHistoryTime(item.timestamp);

      metaEl.append(leftEl, timeEl);
      li.append(titleRow, metaEl);
      historyList.appendChild(li);
    }
  }

  async function loadHistory() {
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'GET_HISTORY' });
      if (resp && resp.ok) {
        renderHistory(resp.history);
      }
    } catch (_) {}
  }

  async function getActiveTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return tab;
    } catch (error) {
      if (DOCUNCHAIN_FEEDBACK_CONFIG.DEBUG) console.error('[DocUnchain] Active tab query failed', error);
      return null;
    }
  }

  function getSiteType(url) {
    if (!url) return null;
    try {
      const hostname = new URL(url).hostname;
      if (hostname.includes('studocu') || hostname.includes('studeersnel')) return 'studocu';
      if (hostname.includes('scribd')) return 'scribd';
      if (hostname.includes('slideshare')) return 'slideshare';
      if (hostname === 'drive.google.com') {
        return /\/file\/d\//.test(new URL(url).pathname) ? 'drive' : 'drive-folder';
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  function showActionStatus(message, type = '') {
    if (!actionStatus) return;
    if (!message) {
      actionStatus.textContent = '';
      actionStatus.className = 'action-status';
      return;
    }
    actionStatus.textContent = message;
    actionStatus.className = 'action-status' + (type ? ` ${type}` : '');
  }

  function showSite(site) {
    currentSite = site;
    const tone = site === 'drive-folder' ? 'none' : (site || 'none');
    siteDot.className = 'site-dot ' + tone;
    siteLabel.className = 'site-label' + (tone !== 'none' ? ' ' + tone : '');
    showActionStatus('');
    btnStudocu.classList.add('hidden');
    btnReset.classList.add('hidden');
    btnScribd.classList.add('hidden');
    btnDrive.classList.add('hidden');
    btnSlideshare.classList.add('hidden');
    btnSlidesharePptx.classList.add('hidden');
    if (btnExportZip) btnExportZip.classList.add('hidden');
    if (btnExportMd) btnExportMd.classList.add('hidden');
    if (secondaryExportRow) secondaryExportRow.classList.add('hidden');
    if (ocrPanel) ocrPanel.classList.add('hidden');
    if (exportOptionsDetails) exportOptionsDetails.classList.add('hidden');
    if (supportedSites) supportedSites.classList.add('hidden');

    const junkDetails = document.getElementById('junk-details');

    if (site === 'studocu') {
      siteLabel.textContent = 'Studocu đã sẵn sàng';
      if (siteDesc) siteDesc.textContent = 'Xuất trọn bộ tài liệu sạch, bỏ lớp làm mờ.';
      btnStudocu.classList.remove('hidden');
      btnReset.classList.remove('hidden');
      if (btnExportMd) btnExportMd.classList.remove('hidden');
      if (secondaryExportRow) secondaryExportRow.classList.remove('hidden');
      if (junkDetails) junkDetails.open = false;
    } else if (site === 'scribd') {
      siteLabel.textContent = 'Scribd đã sẵn sàng';
      if (siteDesc) siteDesc.textContent = 'Chuẩn hóa layout và xuất toàn bộ trang thành PDF.';
      btnScribd.classList.remove('hidden');
      if (btnExportMd) btnExportMd.classList.remove('hidden');
      if (secondaryExportRow) secondaryExportRow.classList.remove('hidden');
      if (junkDetails) junkDetails.open = false;
    } else if (site === 'slideshare') {
      siteLabel.textContent = 'SlideShare đã sẵn sàng';
      if (siteDesc) siteDesc.textContent = 'Xuất toàn bộ slide công khai sang PDF, PPTX, ảnh ZIP hoặc Markdown.';
      btnSlideshare.classList.remove('hidden');
      btnSlidesharePptx.classList.remove('hidden');
      if (btnExportZip) btnExportZip.classList.remove('hidden');
      if (btnExportMd) btnExportMd.classList.remove('hidden');
      if (secondaryExportRow) secondaryExportRow.classList.remove('hidden');
      if (ocrPanel) ocrPanel.classList.remove('hidden');
      if (exportOptionsDetails) exportOptionsDetails.classList.remove('hidden');
      if (junkDetails) junkDetails.open = false;
    } else if (site === 'drive') {
      siteLabel.textContent = 'Google Drive đã sẵn sàng';
      if (siteDesc) siteDesc.textContent = 'Chụp trang ở chế độ chỉ xem sang PDF, ảnh ZIP hoặc Markdown.';
      btnDrive.classList.remove('hidden');
      if (btnExportZip) btnExportZip.classList.remove('hidden');
      if (btnExportMd) btnExportMd.classList.remove('hidden');
      if (secondaryExportRow) secondaryExportRow.classList.remove('hidden');
      if (ocrPanel) ocrPanel.classList.remove('hidden');
      if (exportOptionsDetails) exportOptionsDetails.classList.remove('hidden');
      if (junkDetails) junkDetails.open = false;
    } else if (site === 'drive-folder') {
      siteLabel.textContent = 'Chưa mở tệp xem trước';
      if (siteDesc) siteDesc.textContent = 'Hãy mở xem trước file Drive (URL /file/d/...) để xuất tài liệu.';
      if (junkDetails) junkDetails.open = false;
    } else {
      siteLabel.textContent = 'Chưa nhận diện tài liệu';
      if (siteDesc) siteDesc.textContent = 'Mở một tài liệu trên các nền tảng dưới đây để bắt đầu.';
      if (supportedSites) supportedSites.classList.remove('hidden');
      if (junkDetails) junkDetails.open = false;
    }

    const actionBlock = document.querySelector('.action-block');
    if (actionBlock) {
      actionBlock.classList.toggle('hidden', site !== 'studocu' && site !== 'scribd' && site !== 'drive' && site !== 'slideshare');
    }
  }

  function updateFeedbackCounter() {
    feedbackCounter.textContent = `${feedbackMessage.value.length}/${DOCUNCHAIN_FEEDBACK_CONFIG.MAX_MESSAGE_LENGTH}`;
  }

  function showFeedbackStatus(message, type = '') {
    feedbackStatus.textContent = message;
    feedbackStatus.className = 'feedback-status' + (type ? ` ${type}` : '');
  }

  function getCooldownUntil() {
    try {
      const value = Number(localStorage.getItem(DOCUNCHAIN_FEEDBACK_CONFIG.COOLDOWN_STORAGE_KEY));
      return Number.isFinite(value) && value > Date.now() ? value : 0;
    } catch (error) {
      if (DOCUNCHAIN_FEEDBACK_CONFIG.DEBUG) console.error('[DocUnchain] Feedback cooldown unavailable', error);
      return 0;
    }
  }

  function setCooldownUntil(value) {
    try {
      localStorage.setItem(DOCUNCHAIN_FEEDBACK_CONFIG.COOLDOWN_STORAGE_KEY, String(value));
    } catch (error) {
      if (DOCUNCHAIN_FEEDBACK_CONFIG.DEBUG) console.error('[DocUnchain] Feedback cooldown unavailable', error);
    }
  }

  function getCooldownSeconds(until) {
    return Math.max(1, Math.ceil((until - Date.now()) / 1000));
  }

  function setFeedbackControls(disabled) {
    feedbackSending = disabled;
    feedbackMessage.disabled = disabled;
    feedbackPageUrl.disabled = disabled;
    feedbackCancel.disabled = disabled;
    feedbackSubmit.disabled = disabled;
    feedbackSubmit.innerHTML = disabled
      ? '<span class="feedback-spinner" aria-hidden="true"></span>Đang gửi...'
      : 'Gửi báo lỗi';
  }

  function resetFeedbackForm() {
    feedbackForm.reset();
    feedbackMessage.disabled = false;
    feedbackPageUrl.disabled = false;
    feedbackCancel.disabled = false;
    feedbackSubmit.disabled = false;
    feedbackSubmit.textContent = 'Gửi báo lỗi';
    feedbackSending = false;
    updateFeedbackCounter();
    showFeedbackStatus();
  }

  function closeFeedback() {
    if (feedbackSending) return;
    if (feedbackCloseTimer) {
      clearTimeout(feedbackCloseTimer);
      feedbackCloseTimer = null;
    }
    if (feedbackDialog.open) feedbackDialog.close();
    resetFeedbackForm();
    feedbackButton.focus();
  }

  function openFeedback() {
    if (feedbackCloseTimer) {
      clearTimeout(feedbackCloseTimer);
      feedbackCloseTimer = null;
    }
    resetFeedbackForm();
    if (!feedbackDialog.open) feedbackDialog.showModal();

    const cooldownUntil = getCooldownUntil();
    if (cooldownUntil) {
      showFeedbackStatus(`Bạn vừa gửi báo lỗi. Vui lòng thử lại sau ${getCooldownSeconds(cooldownUntil)} giây.`);
      feedbackSubmit.disabled = true;
    }
    feedbackMessage.focus();
  }

  function getSafePageUrl(url) {
    if (!url) return '';
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch (error) {
      return '';
    }
  }

  function getBrowserInfo() {
    return [
      navigator.userAgent,
      navigator.language ? `language=${navigator.language}` : '',
      navigator.platform ? `platform=${navigator.platform}` : '',
    ].filter(Boolean).join('; ');
  }

  function isActivationPending(result) {
    const message = typeof result?.message === 'string' ? result.message : '';
    return /activation|activate form|confirm/i.test(message);
  }

  async function submitFeedbackFromPage(tabId, payload) {
    const [execution] = await chrome.scripting.executeScript({
      target: { tabId },
      func: async ({ endpoint, body }) => {
        try {
          const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            credentials: 'omit',
            body: new URLSearchParams(body),
          });
          let result = null;
          try {
            result = await response.json();
          } catch (error) {}
          return { ok: response.ok, status: response.status, result };
        } catch (error) {
          return {
            ok: false,
            status: 0,
            result: null,
            error: error && error.message ? error.message : 'Request failed',
          };
        }
      },
      args: [{
        endpoint: DOCUNCHAIN_FEEDBACK_CONFIG.FORM_SUBMIT_ENDPOINT,
        body: payload,
      }],
    });
    return execution ? execution.result : null;
  }

  async function submitFeedback(event) {
    event.preventDefault();
    if (feedbackSending) return;

    const message = feedbackMessage.value.trim();
    if (!message) {
      showFeedbackStatus('Vui lòng nhập nội dung báo lỗi.', 'error');
      feedbackMessage.focus();
      return;
    }
    if (message.length > DOCUNCHAIN_FEEDBACK_CONFIG.MAX_MESSAGE_LENGTH) {
      showFeedbackStatus(`Nội dung không được vượt quá ${DOCUNCHAIN_FEEDBACK_CONFIG.MAX_MESSAGE_LENGTH} ký tự.`, 'error');
      feedbackMessage.focus();
      return;
    }

    const cooldownUntil = getCooldownUntil();
    if (cooldownUntil) {
      showFeedbackStatus(`Bạn vừa gửi báo lỗi. Vui lòng thử lại sau ${getCooldownSeconds(cooldownUntil)} giây.`);
      feedbackSubmit.disabled = true;
      return;
    }

    setFeedbackControls(true);
    showFeedbackStatus();

    try {
      const tab = await getActiveTab();
      const pageUrl = feedbackPageUrl.checked ? getSafePageUrl(tab && tab.url) : '';

      const manifest = chrome.runtime.getManifest();
      const payload = {
        name: manifest.name,
        _subject: `${manifest.name} Báo lỗi mới`,
        _template: 'table',
        _captcha: 'false',
        message,
        extension_name: manifest.name,
        extension_version: manifest.version,
        browser_info: getBrowserInfo(),
        reported_at: new Date().toISOString(),
        feedback_source: 'browser-extension',
      };
      if (pageUrl) payload.page_url = pageUrl;

      if (!tab || !Number.isInteger(tab.id)) throw new Error('Active tab unavailable');
      const requestBody = { ...payload };
      if (pageUrl) requestBody._url = pageUrl;
      const transport = await submitFeedbackFromPage(tab.id, requestBody);
      if (!transport) throw new Error('Empty FormSubmit response');
      const { result } = transport;
      const success = result && (result.success === true || result.success === 'true');
      if (!transport.ok) {
        throw new Error(`FormSubmit request failed (${transport.status})`);
      }
      if (!success) {
        if (isActivationPending(result)) {
          setCooldownUntil(Date.now() + DOCUNCHAIN_FEEDBACK_CONFIG.COOLDOWN_MS);
          feedbackMessage.value = '';
          updateFeedbackCounter();
          showFeedbackStatus('Đã tiếp nhận. Hãy mở email xác nhận từ FormSubmit và bấm Activate Form để bật nhận báo lỗi.', 'success');
          setFeedbackControls(false);
          feedbackCloseTimer = setTimeout(closeFeedback, 3500);
          return;
        }
        throw new Error(`FormSubmit request failed (${transport.status})`);
      }

      setCooldownUntil(Date.now() + DOCUNCHAIN_FEEDBACK_CONFIG.COOLDOWN_MS);
      feedbackMessage.value = '';
      updateFeedbackCounter();
      showFeedbackStatus('Đã gửi báo lỗi. Cảm ơn bạn đã phản hồi.', 'success');
      setFeedbackControls(false);
      feedbackCloseTimer = setTimeout(closeFeedback, 1800);
    } catch (error) {
      if (DOCUNCHAIN_FEEDBACK_CONFIG.DEBUG) console.error('[DocUnchain] Feedback submission failed', error);
      showFeedbackStatus('Không thể gửi báo lỗi. Vui lòng kiểm tra kết nối và thử lại.', 'error');
      setFeedbackControls(false);
    }
  }

  getActiveTab()
    .then((tab) => showSite(getSiteType(tab ? tab.url : '')))
    .catch(() => showSite(null));

  loadSettings();
  loadHistory();

  function setDownloadBusy(busy) {
    downloadBusy = busy;
    btnStudocu.disabled = busy;
    btnScribd.disabled = busy;
    btnDrive.disabled = busy;
    btnSlideshare.disabled = busy;
    btnSlidesharePptx.disabled = busy;
    btnReset.disabled = busy;
    if (btnExportZip) btnExportZip.disabled = busy;
    if (btnExportMd) btnExportMd.disabled = busy;
    if (ocrSearchable) ocrSearchable.disabled = busy;
    if (ocrOption) ocrOption.classList.toggle('disabled', busy);
    if (ocrPanel) ocrPanel.classList.toggle('disabled', busy);
    for (const input of ocrLangInputs) input.disabled = busy;
    for (const input of qualityInputs) input.disabled = busy;
    if (pageRangeInput) pageRangeInput.disabled = busy;
  }

  function buildExportPayload(extra = {}) {
    return {
      ocrLang: getSelectedOcrLang(),
      quality: getSelectedQuality(),
      pageRange: pageRangeInput ? pageRangeInput.value.trim() : '',
      ...extra,
    };
  }

  async function sendDownloadAction(action, pendingText, doneText, payload = {}, opts = {}) {
    if (downloadBusy) return;
    if (opts.validateRange !== false && !updatePageRangeFeedback()) {
      if (exportOptionsDetails) exportOptionsDetails.open = true;
      showActionStatus('Khoảng trang chưa hợp lệ. Hãy kiểm tra lại.', 'error');
      if (pageRangeInput) pageRangeInput.focus();
      return;
    }
    const tab = await getActiveTab();
    if (!tab || !Number.isInteger(tab.id)) {
      showActionStatus('Không đọc được tab hiện tại.', 'error');
      return;
    }
    setDownloadBusy(true);
    showActionStatus(pendingText, 'info');
    chrome.tabs.sendMessage(tab.id, { action, ...payload }, (response) => {
      const err = chrome.runtime.lastError;
      if (err) {
        setDownloadBusy(false);
        showActionStatus('Không gửi được lệnh. Hãy tải lại trang web rồi thử lại.', 'error');
        return;
      }
      if (!response || response.status !== 'started') {
        setDownloadBusy(false);
        showActionStatus(
          (response && response.error) || 'Không thể bắt đầu xuất. Hãy tải lại trang web rồi thử lại.',
          'error'
        );
        return;
      }
      showActionStatus(doneText, 'success');
      if (opts.keepOpenOnSuccess) {
        setDownloadBusy(false);
        loadHistory();
      } else {
        setTimeout(() => window.close(), 450);
      }
    });
  }

  function startDownload() {
    return sendDownloadAction('START_DOWNLOAD', 'Đang gửi lệnh...', 'Đang kết xuất PDF...', {}, { validateRange: false });
  }

  function startOcrDownload() {
    return sendDownloadAction('START_DOWNLOAD', 'Đang gửi lệnh...', 'Đang kết xuất PDF...', buildExportPayload({
      searchable: Boolean(ocrSearchable && ocrSearchable.checked),
    }));
  }

  function startSlidesharePptx() {
    return sendDownloadAction('START_PPTX_DOWNLOAD', 'Đang gửi lệnh...', 'Đang kết xuất PPTX...', buildExportPayload());
  }

  function startZipExport() {
    return sendDownloadAction('START_ZIP_DOWNLOAD', 'Đang gửi lệnh...', 'Đang tạo gói ảnh ZIP...', buildExportPayload());
  }

  function startMarkdownExport() {
    const isDomTextSite = currentSite === 'studocu' || currentSite === 'scribd';
    const payload = isDomTextSite ? {} : buildExportPayload({ searchable: true });
    return sendDownloadAction(
      'START_MD_DOWNLOAD',
      isDomTextSite ? 'Đang trích xuất văn bản...' : 'Đang gửi lệnh...',
      isDomTextSite ? 'Đã xuất tệp Markdown.' : 'Đang nhận dạng & xuất Markdown...',
      payload,
      { validateRange: !isDomTextSite, keepOpenOnSuccess: isDomTextSite }
    );
  }

  btnStudocu.addEventListener('click', startDownload);
  btnScribd.addEventListener('click', startDownload);
  btnDrive.addEventListener('click', startOcrDownload);
  btnSlideshare.addEventListener('click', startOcrDownload);
  btnSlidesharePptx.addEventListener('click', startSlidesharePptx);
  if (btnExportZip) btnExportZip.addEventListener('click', startZipExport);
  if (btnExportMd) btnExportMd.addEventListener('click', startMarkdownExport);

  if (ocrSearchable) {
    ocrSearchable.addEventListener('change', () => persistSettings());
  }
  for (const input of ocrLangInputs) {
    input.addEventListener('change', () => persistSettings());
  }
  for (const input of qualityInputs) {
    input.addEventListener('change', () => {
      updateExportOptionsSummary();
      persistSettings();
    });
  }
  if (pageRangeInput) {
    pageRangeInput.addEventListener('input', updatePageRangeFeedback);
  }
  if (historyDetails) {
    historyDetails.addEventListener('toggle', () => {
      if (historyDetails.open) loadHistory();
    });
  }
  if (btnClearHistory) {
    btnClearHistory.addEventListener('click', async () => {
      try {
        await chrome.runtime.sendMessage({ action: 'CLEAR_HISTORY' });
        renderHistory([]);
      } catch (_) {}
    });
  }

  function setResetLabel(text, isArmed = false) {
    const svg = btnReset.querySelector('svg');
    btnReset.textContent = text;
    if (svg) btnReset.prepend(svg);
    btnReset.classList.toggle('is-armed', isArmed);
  }

  // Reset phiên Studocu (xoá cookie + reload). Two-click confirm.
  btnReset.addEventListener('click', async () => {
    if (downloadBusy) return;
    if (!resetArmed) {
      resetArmed = true;
      setResetLabel(RESET_CONFIRM, true);
      resetTimer = setTimeout(() => {
        resetArmed = false;
        resetTimer = null;
        setResetLabel(RESET_LABEL, false);
      }, 4000);
      return;
    }
    resetArmed = false;
    if (resetTimer) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
    setResetLabel(RESET_LABEL, false);

    const tab = await getActiveTab();
    if (!tab) {
      setResetLabel(RESET_LABEL);
      showActionStatus('Không đọc được tab hiện tại.', 'error');
      return;
    }
    setDownloadBusy(true);
    showActionStatus('Đang xoá cookie và tải lại trang...', 'info');
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'CLEAR_COOKIES' });
      if (!resp || !resp.ok) {
        setDownloadBusy(false);
        setResetLabel(RESET_LABEL);
        showActionStatus('Lỗi: ' + (resp && resp.error ? resp.error : 'Không thể xoá cookie.'), 'error');
        return;
      }
      showActionStatus(`Đã xoá ${resp.count} cookies. Đang tải lại...`, 'success');
      setTimeout(() => {
        chrome.tabs.reload(tab.id);
        window.close();
      }, 600);
    } catch (err) {
      setDownloadBusy(false);
      setResetLabel(RESET_LABEL);
      showActionStatus('Lỗi: ' + err.message, 'error');
    }
  });

  feedbackMessage.addEventListener('input', updateFeedbackCounter);
  feedbackButton.addEventListener('click', openFeedback);
  feedbackCancel.addEventListener('click', closeFeedback);
  feedbackForm.addEventListener('submit', submitFeedback);
  [junkFiles, junkPages, junkWiki].forEach((input) => input.addEventListener('input', updateJunkWorkload));
  updateJunkWorkload();
  feedbackDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeFeedback();
  });

  function setJunkStatus(message, type) {
    junkStatus.textContent = message || '';
    junkStatus.className = 'junk-status' + (type ? ` ${type}` : '');
  }

  function updateJunkWorkload() {
    if (!junkWorkload || !window.JunkPdf || typeof window.JunkPdf.clamp !== 'function') return;
    const files = window.JunkPdf.clamp(junkFiles.value);
    const pages = window.JunkPdf.clamp(junkPages.value);
    const wiki = window.JunkPdf.clamp(junkWiki.value);
    const totalPages = files * pages;
    junkWorkload.textContent = `Sẽ tạo ${files} file · ${totalPages} trang · ${wiki} đoạn Wikipedia`;
  }

  btnJunk.addEventListener('click', async () => {
    if (junkBusy) return;
    if (!window.JunkPdf || typeof window.JunkPdf.generate !== 'function') {
      setJunkStatus('Module PDF chưa sẵn sàng.', 'error');
      return;
    }

    junkBusy = true;
    btnJunk.disabled = true;
    if (junkHint) junkHint.hidden = true;
    setJunkStatus('Đang chuẩn bị…');

    try {
      const result = await window.JunkPdf.generate({
        fileCount: junkFiles.value,
        pageCount: junkPages.value,
        wikiCount: junkWiki.value,
        onProgress: (msg) => setJunkStatus(msg),
      });
      junkFiles.value = String(window.JunkPdf.clamp(junkFiles.value));
      junkPages.value = String(window.JunkPdf.clamp(junkPages.value));
      junkWiki.value = String(window.JunkPdf.clamp(junkWiki.value));
      updateJunkWorkload();
      setJunkStatus(`Đã lưu ${result.files} file × ${result.pages} trang`, 'success');
    } catch (error) {
      setJunkStatus(error && error.message ? error.message : 'Không tạo được PDF.', 'error');
    } finally {
      junkBusy = false;
      btnJunk.disabled = false;
      if (junkHint) junkHint.hidden = false;
    }
  });

  // Phím tắt bàn phím
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && feedbackDialog.hasAttribute('open')) {
      closeFeedback();
    }
  });
});
