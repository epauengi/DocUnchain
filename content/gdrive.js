/* ============================================================
   DocUnchain - Google Drive View-Only PDF Exporter

   Vì sao bản cũ bị THIẾU TRANG (đọc cách Drive viewer hoạt động):
   - Drive chỉ mount các trang blob:<id> GẦN viewport (lazy-load)
     và revoke blob khi trang unmount; cuộn lại thì trang được tạo
     lại dưới dạng <img> MỚI + blob URL MỚI.
   - Nếu người dùng đang đứng giữa tài liệu: chỉ cuộn XUỐNG sẽ mất
     toàn bộ các trang phía trên vị trí đang đứng.
   - Dedupe theo blob URL sai bản chất (re-render = URL mới), giữ
     reference <img> cũ gây capture vào phần tử đã detach.

   Kiến trúc v1.2 (chống thiếu trang):
   1) Cuộn về ĐẦU tài liệu trước khi quét — không phụ thuộc vị trí
      người dùng đang đứng.
   2) "Own the pixels": fetch(blob:) tải bytes ngay khi trang xuất
      hiện, decode bằng createImageBitmap → không còn đua với việc
      Drive revoke blob/unmount <img>.
   3) Dedupe theo TỌA ĐỘ trang (slot x/y trong scroller), không theo
      blob URL — re-render không bị tính trùng hay bỏ sót.
   4) Đọc tổng số trang từ UI ("x / y") để hiện tiến độ và tự động
      quét xác minh lại các slot thiếu/lỗi trước khi lưu.
   5) Ghép PDF theo thứ tự tọa độ; lọc trùng chồng-lấn do layout dịch.

   Tăng tốc v1.2.1 (quét tuần tự chậm: mỗi trang +~1.5s chờ cố định,
   67 trang mất tới vài phút):
   a) Worker pool CONCURRENCY luồng fetch/decode/encode SONG SONG —
      blob là dữ liệu local nên chạy đồng thời an toàn, thời gian
      encode của trang trước bị che khuất bởi trang sau.
   b) Bỏ mọi chờ cố định trong luồng nóng: cuộn bước dài (80%
      viewport) nhịp 220ms, không quality-hold. Ảnh rõ hơn mà Drive
      swap sau đó được nhận diện qua scanSlots (naturalWidth tăng)
      và capture lại có giới hạn MAX_UPGRADES.
   c) Chống thiếu trang khi cuộn nhanh: repairGaps so sánh khoảng
      cách giữa các slot đã đăng ký với pitch trung vị của trang;
      khe hở bất thường → cuộn quay lại đúng tâm khe, chờ Drive
      mount rồi bắt. Lặp tối đa REPAIR_MAX_PASSES.
   d) Chỉ vào lượt xác minh chậm khi thực sự thiếu so với tổng số
      trang UI hoặc còn slot lỗi.
   ============================================================ */
(() => {
  'use strict';

  // ========== Cấu hình ==========
  const MIN_PAGE_WIDTH = 320;       // naturalWidth tối thiểu của ảnh trang
  const MIN_RENDER_W = 180;         // khung hiển thị tối thiểu (lọc thumbnail)
  const MIN_RENDER_H = 220;
  const SCROLL_TOP_SETTLE_MS = 450;
  const IMAGE_TIMEOUT_MS = 15000;
  const STEP_MS = 220;              // nhịp cuộn ở pha quét nhanh
  const STEP_RATIO = 0.8;           // bước cuộn 80% viewport
  const BOTTOM_WAITS = [300, 600, 1200]; // ổn định đáy trước khi kết thúc pha quét
  const VERIFY_WAIT_MS = 800;
  const VERIFY_ROUNDS = 3;
  const REPAIR_MAX_PASSES = 3;
  const GAP_FACTOR = 1.45;          // khe > 1.45 lần pitch trang => nghi thiếu trang
  const CONCURRENCY = 4;            // số trang xử lý song song
  const MAX_UPGRADES = 2;           // giới hạn capture lại khi có ảnh nét hơn
  const MAX_PAGES = 1500;
  const MAX_DIM = 2600;             // hạ mẫu nếu trang vượt quá (an toàn RAM)
  const JPEG_QUALITY = 0.94;
  const QUALITY_PRESETS = { low: 0.65, balanced: 0.82, high: JPEG_QUALITY };

  let running = false;
  let cancelled = false;
  let activeQuality = JPEG_QUALITY;
  let activeOcr = null;
  let ocrAbortController = null;

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));

  function log(...args) {
    console.log('[DocUnchain Drive]', ...args);
  }

  // ========== Phát hiện trang tài liệu ==========
  function isBlobPageImg(img) {
    return !!(img && typeof img.src === 'string' && img.src.startsWith('blob:'));
  }

  function findPageImages() {
    return Array.from(document.images).filter(isBlobPageImg);
  }

  function hasPreviewContext() {
    if (/\/file\/d\//.test(location.pathname)) return true;
    return findPageImages().length > 0;
  }

  // Ảnh đủ lớn để là trang tài liệu (loại thumbnail filmstrip):
  // naturalWidth = 0 nghĩa là chưa decode xong — tạm chấp nhận, sẽ
  // kiểm tra lại lúc capture; thumbnail thì khung hiển thị luôn nhỏ.
  function isPageLike(img) {
    if (!isBlobPageImg(img)) return false;
    const nw = img.naturalWidth || 0;
    if (nw !== 0 && nw < MIN_PAGE_WIDTH) return false;
    const r = img.getBoundingClientRect();
    return r.width >= MIN_RENDER_W || r.height >= MIN_RENDER_H;
  }

  // Tìm ancestor cuộn được chứa trang tài liệu — chọn container CÓ CHIỀU CAO
  // LỚN NHẤT trong các ảnh đang có để tránh dính nhầm scroller của thanh
  // thumbnail/filmstrip (cũng dùng blob img nhưng nhỏ hơn nhiều).
  function resolveScroller() {
    let best = null;
    let bestHeight = 0;
    for (const im of findPageImages()) {
      let node = im.parentElement;
      while (node && node !== document.body) {
        const cs = getComputedStyle(node);
        if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') &&
            node.scrollHeight > node.clientHeight + 100) {
          if (node.clientHeight > bestHeight) {
            best = node;
            bestHeight = node.clientHeight;
          }
          break;
        }
        node = node.parentElement;
      }
    }
    return best || document.scrollingElement || document.documentElement;
  }

  let cachedScroller = null;

  function scrollerAlive(sc) {
    return sc && sc !== window &&
      (sc === document.scrollingElement || sc === document.documentElement || sc.isConnected);
  }

  function getScroller(force) {
    if (force || !scrollerAlive(cachedScroller)) cachedScroller = resolveScroller();
    return cachedScroller;
  }

  // ========== Helper cuộn (container hoặc window) ==========
  function scrollTopOf(sc) {
    if (sc === window) return window.pageYOffset || document.documentElement.scrollTop || 0;
    return sc.scrollTop || 0;
  }

  function scrollHeightOf(sc) {
    return sc === window ? document.documentElement.scrollHeight : sc.scrollHeight;
  }

  function clientHeightOf(sc) {
    return sc === window ? window.innerHeight : sc.clientHeight;
  }

  function setScrollTop(sc, v) {
    if (sc === window) window.scrollTo(0, v);
    else sc.scrollTop = v;
  }

  function maxScrollOf(sc) {
    return Math.max(0, scrollHeightOf(sc) - clientHeightOf(sc));
  }

  function scrollerOrigin(sc) {
    return sc === window ? { left: 0, top: 0 } : sc.getBoundingClientRect();
  }

  // ========== Đợi ảnh decode thật sự (nhánh direct-draw dự phòng) ==========
  function ensureDecoded(img) {
    if (img.complete && img.naturalWidth > 0) return img.decode().catch(() => {});
    // Ảnh đã kết thúc mà không có nội dung (blob bị revoke) -> fail nhanh,
    // đừng đợi timeout làm tụt toàn bộ vòng quét.
    if (img.complete && img.naturalWidth === 0 && img.src) {
      return Promise.reject(new Error('broken-image'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(fail, IMAGE_TIMEOUT_MS);
      function ok() { cleanup(); resolve(); }
      function fail() { cleanup(); reject(new Error('image-timeout')); }
      function cleanup() {
        clearTimeout(timer);
        img.removeEventListener('load', ok);
        img.removeEventListener('error', fail);
      }
      img.addEventListener('load', ok, { once: true });
      img.addEventListener('error', fail, { once: true });
    }).then(() => img.decode().catch(() => {}));
  }

  // ========== "Own the pixels": tự sở hữu bytes của trang ==========
  // Drive revoke blob khi trang unmount -> nếu chỉ vẽ canvas từ <img>
  // đang sống thì dễ đua. Fetch(bytes) + createImageBitmap giúp capture
  // vẫn thành công ngay cả khi phần tử gốc đã bị gỡ khỏi DOM.
  async function fetchBlob(url, timeoutMs) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    try {
      const resp = await fetch(url, ctl ? { signal: ctl.signal } : undefined);
      if (!resp.ok) throw new Error('fetch-' + resp.status);
      return await resp.blob();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function decodeViaImgEl(blob) {
    return new Promise((resolve, reject) => {
      const objUrl = URL.createObjectURL(blob);
      const im = new Image();
      const timer = setTimeout(fail, IMAGE_TIMEOUT_MS);
      function ok() {
        cleanup();
        resolve({
          source: im,
          width: im.naturalWidth,
          height: im.naturalHeight,
          close() { setTimeout(() => URL.revokeObjectURL(objUrl), 10000); },
        });
      }
      function fail() { cleanup(); reject(new Error('decode-failed')); }
      function cleanup() {
        clearTimeout(timer);
        im.onload = null;
        im.onerror = null;
      }
      im.onload = ok;
      im.onerror = fail;
      im.src = objUrl;
    });
  }

  function decodeBlob(blob) {
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(blob).then((bmp) => ({
        source: bmp,
        width: bmp.width,
        height: bmp.height,
        close() { bmp.close(); },
      })).catch(() => decodeViaImgEl(blob));
    }
    return decodeViaImgEl(blob);
  }

  // ========== Encode 1 nguồn ảnh (bitmap/img) thành JPEG data URL ==========
  function encodeSource(source, w0, h0) {
    if (!w0 || !h0 || w0 < MIN_PAGE_WIDTH) throw new Error('invalid-page');
    const scale = Math.min(1, MAX_DIM / Math.max(w0, h0));
    const width = Math.round(w0 * scale);
    const height = Math.round(h0 * scale);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(source, 0, 0, width, height);
    const data = canvas.toDataURL('image/jpeg', activeQuality);
    if (!data || data.length < 64 || data === 'data:,') throw new Error('empty-capture');
    return { data, width, height };
  }

  async function convertPageDirect(img) {
    await ensureDecoded(img);
    return encodeSource(img, img.naturalWidth, img.naturalHeight);
  }

  // ========== Registry slot theo tọa độ ==========
  // Mỗi trang chiếm 1 slot trong hệ tọa độ NỘI DUNG của scroller
  // (rect + scrollTop) nên không đổi khi cuộn. Re-render cùng vị trí
  // (blob URL mới) vẫn map về đúng slot cũ -> không trùng, không sót.
  function slotKey(y, x) {
    return Math.round(y / 96) + '_' + Math.round(x / 48);
  }

  function scanSlots(slots, seenImgs) {
    const sc = getScroller(false);
    const origin = scrollerOrigin(sc);
    const st = scrollTopOf(sc);
    for (const img of document.images) {
      if (!isBlobPageImg(img) || seenImgs.has(img)) continue;
      if (!isPageLike(img)) continue; // chưa đủ lớn: xét lại ở lần quét sau
      const r = img.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      seenImgs.add(img);
      const y = Math.round(r.top - origin.top + st);
      const x = Math.round(r.left - origin.left);
      const key = slotKey(y, x);
      const slot = slots.get(key);
      if (slot) {
        slot.img = img; // element mới thay thế cùng vị trí
        const nw = img.naturalWidth || 0;
        if (slot.state === 'failed') {
          slot.state = 'pending'; // cho thử lại với element mới
        } else if (slot.state === 'ok' && nw > 0 && slot.srcWidth > 0 &&
                   nw > slot.srcWidth * 1.12 && (slot.upgrades || 0) < MAX_UPGRADES) {
          // Drive vừa swap bản RÕ hơn tại đúng vị trí này -> capture lại
          slot.upgrades = (slot.upgrades || 0) + 1;
          slot.state = 'pending';
        }
      } else if (slots.size < MAX_PAGES * 2) {
        slots.set(key, { y, x, img, state: 'pending', data: null, srcWidth: 0, upgrades: 0 });
      }
    }
  }

  // Tìm lại ảnh đang sống gần vị trí slot nhất (element cũ có thể đã detach)
  function relocateImg(slot) {
    const sc = getScroller(false);
    const origin = scrollerOrigin(sc);
    const st = scrollTopOf(sc);
    let best = null;
    let bestDist = Infinity;
    for (const im of findPageImages()) {
      if (!isPageLike(im)) continue;
      const r = im.getBoundingClientRect();
      const cy = r.top - origin.top + st;
      const cx = r.left - origin.left;
      const d = Math.abs(cy - slot.y) + Math.abs(cx - slot.x) * 0.25;
      if (d < bestDist) { bestDist = d; best = im; }
    }
    return bestDist <= 200 ? best : null;
  }

  // ========== Capture 1 lần duy nhất (không chờ trong luồng nóng) ==========
  // Nhánh chính: sở hữu bytes qua fetch -> bitmap (chống revoke).
  // Dự phòng: vẽ trực tiếp từ <img> đang sống. Thất bại trả false,
  // việc thử lại do các pha vá/xác minh quyết định.
  async function captureOnce(slot) {
    let img = slot.img;
    if (!img || !img.isConnected || !isBlobPageImg(img)) {
      img = relocateImg(slot);
      if (img) slot.img = img;
    }
    if (!img || !img.isConnected || !isBlobPageImg(img)) return false;

    try {
      const blob = await fetchBlob(img.src, IMAGE_TIMEOUT_MS);
      const decoded = await decodeBlob(blob);
      try {
        if (decoded.width < MIN_PAGE_WIDTH) throw new Error('low-res');
        slot.data = encodeSource(decoded.source, decoded.width, decoded.height);
        slot.srcWidth = decoded.width;
        return true;
      } finally {
        decoded.close();
      }
    } catch (e) {
      // dự phòng nhẹ, không chờ: vẽ trực tiếp nếu ảnh còn sống & đã decode
      try {
        slot.data = await convertPageDirect(img);
        slot.srcWidth = img.naturalWidth;
        return true;
      } catch (e2) {
        return false;
      }
    }
  }

  // ========== Worker pool xử lý song song ==========
  function createPool(size, worker) {
    const queue = [];
    let active = 0;
    let idleResolve = null;
    const settleIdle = () => {
      if (active === 0 && queue.length === 0 && idleResolve) {
        const r = idleResolve;
        idleResolve = null;
        r();
      }
    };
    const pump = () => {
      if (cancelled) queue.length = 0;
      while (active < size && queue.length) {
        const slot = queue.shift();
        slot.queued = false;
        active++;
        Promise.resolve()
          .then(() => worker(slot))
          .catch(() => {})
          .finally(() => {
            active--;
            pump();
            settleIdle();
          });
      }
      settleIdle();
    };
    return {
      push(slot) {
        if (cancelled || slot.queued) return;
        slot.queued = true;
        queue.push(slot);
        pump();
      },
      get busy() { return active > 0 || queue.length > 0; },
      drain() {
        if (!this.busy) return Promise.resolve();
        return new Promise((res) => { idleResolve = res; });
      },
    };
  }

  // ========== Chờ candidate mới qua MutationObserver (debounce nhẹ) ==========
  function waitForCandidate(seenImgs, timeoutMs) {
    return new Promise((resolve) => {
      const anyNew = () => {
        for (const im of document.images) {
          if (isBlobPageImg(im) && !seenImgs.has(im) && isPageLike(im)) return true;
        }
        return false;
      };
      if (anyNew()) return resolve(true);
      let debounceTimer = null;
      const obs = new MutationObserver(() => {
        if (debounceTimer) return;
        debounceTimer = setTimeout(check, 80);
      });
      const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
      function check() {
        debounceTimer = null;
        if (cancelled || anyNew()) { cleanup(); resolve(true); }
      }
      function cleanup() {
        clearTimeout(timer);
        if (debounceTimer) clearTimeout(debounceTimer);
        obs.disconnect();
      }
      obs.observe(document.documentElement, { childList: true, subtree: true });
    });
  }

  // ========== Tổng số trang theo UI của Drive ("x / y") ==========
  // Chỉ là tín hiệu mềm: dùng để hiện tiến độ và kích hoạt lượt quét
  // xác minh; tuyệt đối không dùng để chặn việc lưu file.
  let expectedTotalCache = 0;
  let lastExpectedScanAt = 0;

  function expectedTotal() {
    const now = Date.now();
    if (expectedTotalCache || now - lastExpectedScanAt < 1500) return expectedTotalCache;
    lastExpectedScanAt = now;
    // Toàn bộ regex neo đầu-cuối nên không cần \b (với "của" thì \b ASCII
    // cũng không hoạt động). Chỉ nhận tổng hợp lý: 2..MAX_PAGES.
    const re = /^\s*(\d{1,4})\s*(?:\/|of|của|out\s+of|von|sur)\s*(\d{1,4})\s*$/i;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      const txt = node.textContent;
      if (!txt || txt.length > 32) continue;
      const m = re.exec(txt);
      if (!m) continue;
      const total = parseInt(m[2], 10);
      if (total >= 2 && total <= MAX_PAGES && total > expectedTotalCache) {
        expectedTotalCache = total;
      }
    }
    return expectedTotalCache;
  }

  // ========== Pha 1: quét nhanh + capture song song ==========
  async function fastSweep(slots, seenImgs, pool) {
    let bottomRounds = 0;
    while (!cancelled) {
      if (slots.size === 0) getScroller(true); // scroller trong có thể mount sau
      scanSlots(slots, seenImgs);
      for (const s of slots.values()) if (s.state === 'pending') pool.push(s);

      const sc = getScroller(false);
      const before = scrollTopOf(sc);

      if (before < maxScrollOf(sc) - 4) {
        setScrollTop(sc, Math.min(maxScrollOf(sc), before + Math.max(320, clientHeightOf(sc) * STEP_RATIO)));
        bottomRounds = 0;
        await delay(STEP_MS);
        continue;
      }

      // Ở đáy dữ liệu hiện có: chờ leo thang ngắn xem Drive có nạp thêm không
      const wait = BOTTOM_WAITS[Math.min(bottomRounds, BOTTOM_WAITS.length - 1)];
      const hBefore = scrollHeightOf(sc);
      await delay(wait);
      scanSlots(slots, seenImgs);
      for (const s of slots.values()) if (s.state === 'pending') pool.push(s);

      const grew = scrollHeightOf(sc) > hBefore + 4;
      if (grew || pool.busy) {
        bottomRounds = 0;
        await delay(120); // tránh xoay vòng kín khi pool còn việc
        continue;
      }

      bottomRounds++;
      if (bottomRounds > BOTTOM_WAITS.length) break; // đã qua hết mốc chờ
    }
    await pool.drain();
  }

  // ========== Pha 2: vá khe thiếu theo tọa độ ==========
  // Trang xếp dồn liên tục nên khoảng cách y giữa 2 slot kề nhau ~ đều
  // (pitch). Khe hở lớn bất thường = vùng Drive chưa mount -> quay lại
  // đúng tâm khe, chờ mount rồi để pool bắt. Chỉ áp dụng layout 1 cột.
  function computeGapTargets(slots) {
    const list = Array.from(slots.values()).sort((a, b) => (a.y - b.y) || (a.x - b.x));
    if (list.length < 3) return [];
    let minX = Infinity;
    let maxX = -Infinity;
    for (const s of list) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
    }
    if (maxX - minX > 240) return []; // nhiều cột (grid/two-up): bỏ qua

    const pitches = [];
    for (let i = 1; i < list.length; i++) {
      const d = list[i].y - list[i - 1].y;
      if (d > 60) pitches.push(d);
    }
    if (!pitches.length) return [];
    pitches.sort((a, b) => a - b);
    const pitch = pitches[Math.floor(pitches.length / 2)];

    const targets = [];
    for (let i = 1; i < list.length; i++) {
      const d = list[i].y - list[i - 1].y;
      if (d > pitch * GAP_FACTOR) targets.push(list[i - 1].y + d / 2);
    }
    return targets;
  }

  async function repairGaps(slots, seenImgs, pool, tick) {
    for (let pass = 0; pass < REPAIR_MAX_PASSES && !cancelled; pass++) {
      scanSlots(slots, seenImgs);
      for (const s of slots.values()) if (s.state === 'pending') pool.push(s);
      // slot failed còn ảnh sống: cho cơ hội thử lại trong pass này
      for (const s of slots.values()) {
        if (s.state === 'failed' && s.img && s.img.isConnected && isBlobPageImg(s.img)) {
          s.state = 'pending';
          pool.push(s);
        }
      }

      const okBefore = tick.count();
      const targets = computeGapTargets(slots);
      const sc = getScroller(false);
      for (const ty of targets) {
        if (cancelled) break;
        setScrollTop(sc, Math.max(0, ty - clientHeightOf(sc) / 2));
        await waitForCandidate(seenImgs, 1600);
        scanSlots(slots, seenImgs);
        for (const s of slots.values()) if (s.state === 'pending') pool.push(s);
      }
      await pool.drain();

      const recovered = tick.count() > okBefore;
      if (!targets.length && !recovered) break;
      if (targets.length && !recovered && pass >= 1) break; // khe chết: đừng lặp mãi
    }
  }

  // ========== Pha 3: xác minh chậm (chỉ khi cần) ==========
  async function verifySweep(slots, seenImgs, pool) {
    setScrollTop(getScroller(true), 0);
    await delay(450);
    let rounds = 0;
    while (!cancelled) {
      scanSlots(slots, seenImgs);
      for (const s of slots.values()) if (s.state === 'pending') pool.push(s);
      const sc = getScroller(false);
      if (scrollTopOf(sc) < maxScrollOf(sc) - 4) {
        setScrollTop(sc, Math.min(maxScrollOf(sc), scrollTopOf(sc) + Math.max(280, clientHeightOf(sc) * 0.5)));
        await waitForCandidate(seenImgs, VERIFY_WAIT_MS);
        rounds = 0;
      } else {
        await delay(BOTTOM_WAITS[1]);
        scanSlots(slots, seenImgs);
        for (const s of slots.values()) if (s.state === 'pending') pool.push(s);
        if (++rounds >= VERIFY_ROUNDS && !pool.busy) break;
      }
    }
    await pool.drain();
  }

  // Loại bản ghi trùng do layout dịch chỗ (placeholder cao khác full-res):
  // hai trang liên tiếp thật sự KHÔNG bao giờ chồng lấn >60% chiều cao.
  function dedupeOverlaps(records) {
    const out = [];
    for (const r of records) {
      const prev = out[out.length - 1];
      if (prev) {
        const sameColumn = Math.abs(r.x - prev.x) < 72;
        const overlap = Math.min(prev.y + prev.height, r.y + r.height) - Math.max(prev.y, r.y);
        const minH = Math.min(prev.height, r.height);
        if (sameColumn && minH > 0 && overlap > minH * 0.6) {
          if (r.width >= prev.width && r.data.length >= prev.data.length) {
            out[out.length - 1] = r; // giữ bản nét hơn
          }
          continue;
        }
      }
      out.push(r);
    }
    return out;
  }

  // ========== Quét tổng: nhanh -> vá khe -> xác minh ==========
  // Trả về danh sách trang đã sắp theo tọa độ (đúng thứ tự tài liệu).
  async function runCapture(onStatus) {
    const slots = new Map();
    const seenImgs = new WeakSet();

    const countOk = () => {
      let n = 0;
      for (const s of slots.values()) if (s.state === 'ok') n++;
      return n;
    };
    const countFailed = () => {
      let n = 0;
      for (const s of slots.values()) if (s.state === 'failed') n++;
      return n;
    };

    // QUAN TRỌNG: luôn bắt đầu từ đầu tài liệu — người dùng có thể đang
    // đứng giữa doc; chỉ cuộn xuống sẽ mất toàn bộ phần phía trên.
    setScrollTop(getScroller(true), 0);
    await delay(SCROLL_TOP_SETTLE_MS);

    // Tick trạng thái chống spam: chỉ đẩy UI khi số trang đổi hoặc >400ms
    let lastSent = -1;
    let lastSentAt = 0;
    const tick = {
      count: countOk,
      fire(forceText) {
        const now = Date.now();
        const n = countOk();
        if (forceText || n !== lastSent || now - lastSentAt > 400) {
          lastSent = n;
          lastSentAt = now;
          onStatus(n, forceText || null);
        }
      },
    };

    const pool = createPool(CONCURRENCY, async (slot) => {
      if (slot.state !== 'pending') return;
      const okNow = await captureOnce(slot);
      slot.state = okNow ? 'ok' : 'failed';
      tick.fire(null);
    });

    // Pha 1: quét nhanh từ đầu xuống cuối, decode/encode song song
    await fastSweep(slots, seenImgs, pool);

    // Pha 2: vá các khe trang bị bỏ lỡ do lazy-load
    await repairGaps(slots, seenImgs, pool, tick);

    // Pha 3: xác minh khi thiếu so tổng UI hoặc còn slot lỗi
    const exp = expectedTotal();
    if (!cancelled && ((exp > 0 && countOk() < exp) || countFailed() > 0)) {
      log('Xác minh lại:', { failed: countFailed(), ok: countOk(), exp });
      tick.fire('Đang kiểm tra lại các trang còn thiếu...');
      await verifySweep(slots, seenImgs, pool);
      await repairGaps(slots, seenImgs, pool, tick);
    }

    // Kết quả sắp theo tọa độ + loại trùng chồng lấn
    let records = [];
    for (const s of slots.values()) {
      if (s.state === 'ok' && s.data) records.push({ y: s.y, x: s.x, data: s.data });
    }
    records.sort((a, b) => (a.y - b.y) || (a.x - b.x));
    records = dedupeOverlaps(records);
    return records;
  }

  // ========== Tên file & Tiện ích xuất (Range, Quality, ZIP, MD, History) ==========
  function getBaseFilename() {
    let name =
      (document.querySelector('meta[itemprop="name"]') || {}).content ||
      (document.querySelector('meta[property="og:title"]') || {}).content ||
      (document.title || '').replace(/ - Google Drive$/i, '') ||
      'google-drive';
    name = name.trim().replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').replace(/\.(?:pdf|zip|md)$/i, '').slice(0, 120).trim();
    return name || 'google-drive';
  }

  function getFilename() {
    const name = getBaseFilename();
    return /\.pdf$/i.test(name) ? name : name + '.pdf';
  }

  function resolveQuality(preset) {
    return Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, preset) ? QUALITY_PRESETS[preset] : JPEG_QUALITY;
  }

  function parsePageRange(input, total) {
    const raw = String(input || '').trim();
    if (!raw) return null;
    if (!Number.isFinite(total) || total <= 0) {
      return { error: 'Không có trang để lọc.' };
    }
    const parts = raw.split(',');
    const indices = new Set();
    for (const part of parts) {
      const token = part.trim();
      if (!token) {
        return { error: 'Khoảng trang không hợp lệ (ví dụ: 1-5, 8).' };
      }
      const match = token.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
      if (!match) {
        return { error: 'Khoảng trang chỉ hỗ trợ số và dấu gạch ngang (ví dụ: 1-5, 8).' };
      }
      const start = Number(match[1]);
      const end = match[2] ? Number(match[2]) : start;
      if (start < 1 || end < 1 || start > end) {
        return { error: 'Khoảng trang không hợp lệ (số đầu phải <= số cuối).' };
      }
      const clampedEnd = Math.min(end, total);
      for (let pageNum = start; pageNum <= clampedEnd; pageNum++) {
        indices.add(pageNum - 1);
      }
    }
    if (!indices.size) {
      return { error: `Không có trang nào nằm trong khoảng ${raw} (tài liệu có ${total} trang).` };
    }
    return Array.from(indices).sort((a, b) => a - b);
  }

  const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function dataUrlToBytes(dataUrl) {
    const comma = String(dataUrl || '').indexOf(',');
    if (comma === -1) return new Uint8Array(0);
    const binary = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function buildZipBlob(entries) {
    const encoder = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = encoder.encode(entry.name);
      const data = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
      const crc = crc32(data);

      const local = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      local.set(nameBytes, 30);

      localParts.push(local, data);

      const central = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);

      centralParts.push(central);
      offset += local.length + data.length;
    }

    let centralSize = 0;
    for (const c of centralParts) centralSize += c.length;

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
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
    const cleanTitle = String(title || 'Google Drive').trim();
    const blocks = [`# ${cleanTitle}`];
    for (const item of sections) {
      const body = String(item.text || '').trim();
      blocks.push(`## Trang ${item.pageNumber}\n\n${body || '_Không nhận diện được văn bản trên trang này._'}`);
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

  // ========== Hộp thoại tiến trình ==========
  let overlay = null;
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
    }, 3200);
  }

  function setStatus(text) {
    if (!overlay) return;
    const el = overlay.querySelector('.gd-status');
    if (el) el.textContent = text;
  }

  function setProgress(percent) {
    if (!overlay || overlayState === 'error' || overlayState === 'cancelled') return;
    const track = overlay.querySelector('.gd-track');
    const fill = overlay.querySelector('.gd-fill');
    const pct = overlay.querySelector('.gd-pct');
    if (!track || !fill) return;
    if (percent == null) {
      track.hidden = false;
      track.classList.add('gd-indeterminate');
      track.setAttribute('aria-busy', 'true');
      track.removeAttribute('aria-valuenow');
      track.setAttribute('aria-valuetext', 'Đang xử lý');
      fill.style.width = '';
      if (pct) pct.textContent = '…';
      return;
    }
    const value = Math.max(0, Math.min(100, Math.round(percent)));
    track.hidden = false;
    track.classList.remove('gd-indeterminate');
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
    const track = overlay.querySelector('.gd-track');
    const fill = overlay.querySelector('.gd-fill');
    const pct = overlay.querySelector('.gd-pct');
    if (track) {
      if (nextState === 'error' || nextState === 'cancelled') {
        track.hidden = true;
        track.classList.remove('gd-indeterminate');
        track.removeAttribute('aria-busy');
        track.removeAttribute('aria-valuenow');
        track.setAttribute('aria-valuetext', 'Đang xử lý');
        if (fill) fill.style.width = '';
        if (pct) pct.textContent = '';
      } else if (nextState === 'success' || nextState === 'partial') {
        track.hidden = false;
        track.classList.remove('gd-indeterminate');
        track.setAttribute('aria-busy', 'false');
        if (pct) pct.textContent = '100%';
      } else {
        track.hidden = false;
      }
    }
    const action = overlay.querySelector('.gd-cancel');
    if (!action) return;
    const terminal = nextState === 'success' || nextState === 'partial' || nextState === 'error' || nextState === 'cancelled';
    action.disabled = nextState === 'cancelling' || nextState === 'saving';
    action.textContent = terminal ? 'Đóng' : 'Hủy';
    action.setAttribute('aria-label', terminal ? 'Đóng hộp thoại xuất PDF' : 'Hủy xuất PDF');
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

  function fail(message) {
    setOverlayState('error', message);
  }

  function showOverlay(statusText) {
    closeOverlay();
    overlay = document.createElement('dialog');
    overlay.id = 'gd-overlay';
    overlay.lang = 'vi';
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'gd-overlay-title');
    overlay.setAttribute('aria-describedby', 'gd-overlay-status');
    overlay.innerHTML = `
      <div class="gd-card">
        <div class="gd-head">
          <div class="gd-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 5H5v14h2"/><path d="M17 5h2v14h-2"/><path d="M12 6v9"/><path d="M8.5 11.5L12 15l3.5-3.5"/></svg>
          </div>
          <div class="gd-head-copy">
            <div class="gd-brand" aria-hidden="true">DocUnchain</div>
            <h2 class="gd-title" id="gd-overlay-title">Xuất tài liệu · Google Drive</h2>
          </div>
          <span class="gd-pct" aria-hidden="true">…</span>
        </div>
        <div class="gd-status" id="gd-overlay-status" role="status" aria-live="polite" aria-atomic="true"></div>
        <div class="gd-track gd-indeterminate" role="progressbar" aria-label="Tiến độ xuất tài liệu" aria-busy="true" aria-valuemin="0" aria-valuemax="100" aria-valuetext="Đang xử lý"><div class="gd-fill"></div></div>
        <div class="gd-actions"><button type="button" class="gd-cancel">Hủy</button></div>
      </div>`;
    overlay.querySelector('.gd-cancel').addEventListener('click', requestOverlayAction);
    overlay.addEventListener('cancel', (event) => {
      event.preventDefault();
      requestOverlayAction();
    });
    document.body.appendChild(overlay);
    overlay.showModal();
    setOverlayState('running', statusText || 'Đang khởi tạo...');
  }

  // ========== Quy trình chính ==========
  async function run(optionsOrSearchable = false) {
    if (running) return;
    if (!hasPreviewContext()) {
      showOverlay();
      fail('Hãy mở xem trước tài liệu trên Google Drive (URL dạng /file/d/...) rồi bấm tải lại.');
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
      const syntaxCheck = parsePageRange(pageRange, MAX_PAGES);
      if (syntaxCheck && syntaxCheck.error) {
        showOverlay();
        fail(syntaxCheck.error);
        return;
      }
    }

    activeQuality = resolveQuality(opts.quality);
    running = true;
    cancelled = false;
    let ocr = null;
    showOverlay('Đang quét tài liệu...');
    log('Bắt đầu quy trình tải.', { mode, quality: opts.quality || 'high', pageRange: pageRange || 'all' });

    try {
      const statusLine = (okCount, forceText) => {
        if (forceText) { setStatus(forceText); return; }
        const exp = expectedTotal();
        if (exp > 0) {
          setStatus(`Đã xử lý ${Math.min(okCount, exp)}/${exp} trang...`);
          setProgress(Math.min(95, (okCount / exp) * 95));
        } else {
          setStatus(`Đã xử lý ${okCount} trang...`);
        }
      };

      const pages = await runCapture(statusLine);

      if (cancelled) {
        closeOverlay();
        log('Đã hủy bởi người dùng.');
        return;
      }
      if (!pages.length) throw new Error('no-pages');

      const rangeIndices = parsePageRange(pageRange, pages.length);
      if (rangeIndices && rangeIndices.error) {
        fail(rangeIndices.error);
        return;
      }
      const selected = rangeIndices
        ? rangeIndices.map((idx) => ({ ...pages[idx], pageNumber: idx + 1 }))
        : pages.map((page, idx) => ({ ...page, pageNumber: idx + 1 }));

      const exp = expectedTotal();
      const baseName = getBaseFilename();
      const isPartial = !pageRange && exp > 0 && pages.length < exp;

      if (mode === 'zip') {
        setOverlayState('saving', `Đang nén ${selected.length} ảnh thành ZIP...`);
        setProgress(96);
        await delay(40);
        const pad = String(pages.length).length;
        const zipEntries = selected.map((item) => ({
          name: `page-${String(item.pageNumber).padStart(Math.max(3, pad), '0')}.jpg`,
          bytes: dataUrlToBytes(item.data.data),
        }));
        const zipName = `${baseName}-images.zip`;
        const zipBlob = buildZipBlob(zipEntries);
        triggerBlobDownload(zipBlob, zipName);
        recordHistory({
          site: 'drive',
          format: 'ZIP',
          filename: zipName,
          pages: selected.length,
          expected: pageRange ? selected.length : (exp || selected.length),
          status: isPartial ? 'partial' : 'success',
        });
        if (isPartial) {
          setOverlayState('partial', `Đã lưu ZIP gồm ${selected.length}/${exp} trang (Drive báo ${exp} trang). Hãy kiểm tra file và tải lại nếu cần.`);
          setProgress(100);
        } else {
          setOverlayState('success', `Hoàn tất. Đã lưu ZIP gồm ${selected.length} ảnh.`);
          setProgress(100);
          scheduleOverlayClose();
        }
        return;
      }

      if (searchable) {
        if (cancelled) {
          closeOverlay();
          log('Đã hủy bởi người dùng.');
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
          log('Đã hủy bởi người dùng.');
          return;
        }
      }

      if (mode === 'md') {
        const mdSections = [];
        for (let i = 0; i < selected.length; i++) {
          if (cancelled) {
            closeOverlay();
            log('Đã hủy bởi người dùng.');
            return;
          }
          setStatus(`Đang nhận dạng văn bản ${i + 1}/${selected.length}…`);
          setProgress(Math.round(((i + 1) / selected.length) * 94));
          const text = await ocr.extractText(selected[i].data);
          if (cancelled) {
            closeOverlay();
            log('Đã hủy bởi người dùng.');
            return;
          }
          mdSections.push({ pageNumber: selected[i].pageNumber, text });
        }
        setOverlayState('saving', `Đang xuất Markdown (${selected.length} trang)...`);
        setProgress(98);
        await delay(40);
        const mdContent = buildMarkdown(baseName, mdSections);
        const mdName = `${baseName}.md`;
        triggerBlobDownload(new Blob([mdContent], { type: 'text/markdown;charset=utf-8' }), mdName);
        recordHistory({
          site: 'drive',
          format: 'MD',
          filename: mdName,
          pages: selected.length,
          expected: pageRange ? selected.length : (exp || selected.length),
          status: isPartial ? 'partial' : 'success',
        });
        if (isPartial) {
          setOverlayState('partial', `Đã xuất Markdown ${selected.length}/${exp} trang (Drive báo ${exp} trang).`);
          setProgress(100);
        } else {
          setOverlayState('success', `Hoàn tất. Đã xuất Markdown gồm ${selected.length} trang.`);
          setProgress(100);
          scheduleOverlayClose();
        }
        return;
      }

      if (!ocr) {
        setStatus(`Đang ghép ${selected.length} trang...`);
      }
      let pdf = null;
      for (let i = 0; i < selected.length; i++) {
        if (cancelled) {
          closeOverlay();
          log('Đã hủy bởi người dùng.');
          return;
        }
        const page = selected[i];
        const orientation = page.data.width > page.data.height ? 'l' : 'p';
        if (!pdf) {
          pdf = new window.jspdf.jsPDF({
            orientation,
            unit: 'px',
            format: [page.data.width, page.data.height],
            hotfixes: ['px_scaling'],
          });
        } else {
          pdf.addPage([page.data.width, page.data.height], orientation);
        }
        pdf.addImage(page.data.data, 'JPEG', 0, 0, page.data.width, page.data.height, undefined, 'FAST');
        if (ocr) {
          setStatus(`Đang nhận dạng văn bản ${i + 1}/${selected.length}…`);
          await ocr.addPage(pdf, page.data);
          if (cancelled) {
            closeOverlay();
            log('Đã hủy bởi người dùng.');
            return;
          }
        }
      }

      setOverlayState('saving', `Đang nén và lưu ${selected.length} trang. Không thể hủy khi trình duyệt đang lưu.`);
      setProgress(96);
      await delay(60); // cho browser kịp paint

      const pdfFilename = getFilename();
      await pdf.save(pdfFilename, { returnPromise: true });
      recordHistory({
        site: 'drive',
        format: 'PDF',
        filename: pdfFilename,
        pages: selected.length,
        expected: pageRange ? selected.length : (exp || selected.length),
        status: isPartial ? 'partial' : 'success',
      });
      if (isPartial) {
        setOverlayState('partial', `Đã lưu ${selected.length}/${exp} trang (Drive báo ${exp} trang). Hãy kiểm tra file và tải lại nếu cần.`);
        setProgress(100);
        log('Lưu PDF một phần:', selected.length, '/', exp, 'trang.');
      } else {
        setOverlayState('success', `Hoàn tất. Đã lưu ${selected.length} trang.`);
        setProgress(100);
        log('Lưu PDF thành công:', selected.length, 'trang.', exp ? `(UI: ${exp})` : '');
        scheduleOverlayClose();
      }
    } catch (e) {
      if (cancelled) {
        closeOverlay();
        log('Đã hủy bởi người dùng.');
        return;
      }
      const msg = e && e.message === 'no-pages'
        ? 'Không tìm thấy trang nào. Hãy mở xem trước tài liệu rồi thử lại.'
        : 'Lỗi khi tạo tài liệu: ' + ((e && e.message) || e);
      fail(msg);
      log(msg);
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

  // ========== Nút nổi trên trang Drive ==========
  function injectButton() {
    if (document.getElementById('gd-dl-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'gd-dl-btn';
    btn.type = 'button';
    btn.className = 'gd-dl-button gd-hidden';
    btn.innerHTML = `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
      </svg>
      <span>Tải PDF Google Drive</span>`;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      run();
    });
    document.body.appendChild(btn);
  }

  setInterval(() => {
    const btn = document.getElementById('gd-dl-btn');
    if (!btn) return;
    btn.classList.toggle('gd-hidden', running || !hasPreviewContext());
  }, 1200);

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

  function init() {
    injectButton();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
