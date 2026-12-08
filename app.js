/* =====================================================================
 * app.js - Price Catalog PWA
 * Depends on: window.supabase (CDN), window.APP_CONFIG, window.I18N.
 * No innerHTML anywhere: all user data is rendered with textContent /
 * createElement, so stored values cannot inject markup. Inline styles are
 * only ever set through the CSSOM (el.style.x), which the CSP allows.
 * ===================================================================== */
(function () {
  "use strict";

  var cfg = window.APP_CONFIG || {};
  var t = function (k, v) { return window.I18N.t(k, v); };
  var BUCKET = cfg.PHOTO_BUCKET || "item-photos";
  var MAX_W = Number(cfg.IMAGE_MAX_WIDTH) > 0 ? Number(cfg.IMAGE_MAX_WIDTH) : 720;
  var QUALITY = Number(cfg.IMAGE_QUALITY) > 0 ? Number(cfg.IMAGE_QUALITY) : 0.68;
  var MAX_BYTES = 650 * 1024;
  var URL_TTL_S = 3600;
  var NONE = "\u0001none";
  var CSV_MAX_BYTES = 2 * 1024 * 1024;
  var CSV_MAX_ROWS = 500;
  var LONG_PRESS_MS = 450;
  var THEME_STORAGE_KEY = "price_catalog_theme_v1";
  var MAX_IMAGE_FILE_BYTES = 25 * 1024 * 1024;   /* refuse absurd uploads before decoding */
  var MAX_IMAGE_PIXELS = 50 * 1000 * 1000;       /* decompression-bomb guard */
  var CSV_MAX_RAW_ROWS = 5000;
  var SIG_TIMEOUT_MS = 12000;
  var LOGIN_MAX_FAILS = 5;
  var LOGIN_LOCK_MS = 15000;
  var overlayMq = window.matchMedia ? window.matchMedia("(max-width: 1023px)") : null;

  var THEMES = [
    { id: "terracotta", nameId: "Terracotta", nameEn: "Terracotta", swatch: "#c46d42", metaBg: "#f4f1ea" },
    { id: "obsidian", nameId: "Obsidian Dark", nameEn: "Obsidian Dark", swatch: "#e07a38", metaBg: "#0c0d10" },
    { id: "blueprint", nameId: "Blueprint Cobalt", nameEn: "Blueprint Cobalt", swatch: "#1d5fd6", metaBg: "#eef2f6" },
    { id: "botanical", nameId: "Botanical Matcha", nameEn: "Botanical Matcha", swatch: "#3f7a4c", metaBg: "#eff2ec" },
    { id: "crimson", nameId: "Crimson Graphite", nameEn: "Crimson Graphite", swatch: "#d1495b", metaBg: "#111013" }
  ];

  var $ = function (id) { return document.getElementById(id); };

  /* ---------------------------------------------------------------
   * State
   * ------------------------------------------------------------- */
  var client = null;
  var userId = null;
  var items = new Map();
  var loaded = false;
  var loading = false;
  var loadFailed = false;
  var loadSeq = 0;
  var channel = null;
  var syncState = "connecting";
  var hadLive = false;
  var urlCache = new Map();
  var urlPending = new Set();
  var urlRetried = new Set();
  var deferredInstall = null;
  var searchTimer = null;

  var themeVal = "terracotta";
  var filterCategoryVal = "";
  var sortVal = "newest";
  var categoryNamesCache = [];
  var hasUncategorizedCache = false;
  var openDropdownEl = null;

  /* Visual search & Live camera state */
  var visualQuery = null; /* { url: string, sig: { bits: number[], rgb: number[] } } */
  var visualScores = new Map(); /* itemId -> percentage (0..100) */
  var sigCache = new Map(); /* photo_path -> sig */
  var visualSearching = false;
  var liveStream = null;
  var capturingLive = false;
  var visualToken = 0;     /* bumps on clear/new search so stale async work is dropped */
  var loginFails = 0;
  var loginLockUntil = 0;
  var updateNoticeShown = false;

  var selectedIds = new Set();
  var selectionMode = false;
  var lastAnchorId = null;
  var longPressTimer = null;
  var longPressTriggered = false;
  var pointerStart = null;
  var bulkDeleting = false;

  var editing = null;
  var pendingPhoto = null;
  var removePhotoFlag = false;
  var itemBusy = false;
  var confirmBusy = false;
  var importingCsv = false;
  var pendingCsvPlan = null;
  var compressing = false;
  var modalStack = [];

  /* ---------------------------------------------------------------
   * DOM helpers
   * ------------------------------------------------------------- */
  var SVGNS = "http://www.w3.org/2000/svg";

  function icon(id, extra) {
    var s = document.createElementNS(SVGNS, "svg");
    s.setAttribute("class", "ic" + (extra ? " " + extra : ""));
    s.setAttribute("aria-hidden", "true");
    var u = document.createElementNS(SVGNS, "use");
    u.setAttribute("href", "#" + id);
    s.appendChild(u);
    return s;
  }

  function caretIcon() {
    var s = document.createElementNS(SVGNS, "svg");
    s.setAttribute("class", "dd-caret");
    s.setAttribute("viewBox", "0 0 20 20");
    s.setAttribute("aria-hidden", "true");
    var p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", "M5 7.5L10 12.5L15 7.5");
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "1.8");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    s.appendChild(p);
    return s;
  }

  function checkIcon(cls) {
    var s = document.createElementNS(SVGNS, "svg");
    s.setAttribute("class", cls || "dd-check");
    s.setAttribute("viewBox", "0 0 20 20");
    s.setAttribute("aria-hidden", "true");
    var p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", "M4.5 10.5L8.2 14.2L15.8 6.2");
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "2.2");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    s.appendChild(p);
    return s;
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function show(node, on) { if (node) node.hidden = !on; }

  /* Strip control chars (Postgres rejects NUL) and bidi-override spoofing chars. */
  function cleanText(v, multiline) {
    var re = multiline
      ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g
      : /[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
    return String(v == null ? "" : v).replace(re, " ");
  }

  function isAllowedImage(file) {
    if (!file) return false;
    var ty = String(file.type || "").toLowerCase();
    if (ty === "image/svg+xml") return false;
    return ty === "" || ty.indexOf("image/") === 0;
  }

  function assertBitmapOk(bmp) {
    var w = bmp && (bmp.width || bmp.naturalWidth), h = bmp && (bmp.height || bmp.naturalHeight);
    if (!w || !h || w * h > MAX_IMAGE_PIXELS) {
      if (bmp && bmp.close) bmp.close();
      throw new Error("image-size");
    }
  }

  function releasePreview(url) {
    if (url && String(url).indexOf("blob:") === 0) { try { URL.revokeObjectURL(url); } catch (e) {} }
  }

  function isOverlaySidebar() { return !!(overlayMq && overlayMq.matches); }

  function syncAppbarHeight() {
    var ab = $("appbar");
    if (!ab) return;
    var h = ab.offsetHeight;
    if (h > 0) document.documentElement.style.setProperty("--appbar-h", h + "px");
  }

  function syncCatalogMeta() {
    var c = $("count");
    show($("catalog-meta"), !!(c && c.textContent.length));
  }

  /* A service_role / secret key in config.js would hand out full DB access. */
  function looksLikeSecretKey(key) {
    if (/^sb_secret_/i.test(key)) return true;
    var parts = key.split(".");
    if (parts.length === 3) {
      try {
        var b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        while (b64.length % 4) b64 += "=";
        var j = JSON.parse(atob(b64));
        return !!(j && j.role === "service_role");
      } catch (e) { /* not a JWT: fine */ }
    }
    return false;
  }

  function formatKb(bytes) {
    return Math.max(1, Math.round(bytes / 1024)) + " KB";
  }

  function applyI18n() {
    var i, nodes;
    nodes = document.querySelectorAll("[data-i18n]");
    for (i = 0; i < nodes.length; i++) nodes[i].textContent = t(nodes[i].getAttribute("data-i18n"));
    nodes = document.querySelectorAll("[data-i18n-placeholder]");
    for (i = 0; i < nodes.length; i++) nodes[i].setAttribute("placeholder", t(nodes[i].getAttribute("data-i18n-placeholder")));
    nodes = document.querySelectorAll("[data-i18n-aria]");
    for (i = 0; i < nodes.length; i++) nodes[i].setAttribute("aria-label", t(nodes[i].getAttribute("data-i18n-aria")));
    nodes = document.querySelectorAll("[data-i18n-title]");
    for (i = 0; i < nodes.length; i++) nodes[i].setAttribute("title", t(nodes[i].getAttribute("data-i18n-title")));
    document.title = t("appName");
    var isId = window.I18N.getLang() === "id";
    if ($("theme-field-label")) $("theme-field-label").textContent = isId ? "Tema" : "Theme";
    if ($("import-csv-label")) $("import-csv-label").textContent = isId ? "Impor CSV" : "Import CSV";
    if ($("btn-visual-search")) {
      var vsLabel = isId ? "Cari dengan kamera atau gambar" : "Search with camera or image";
      $("btn-visual-search").setAttribute("aria-label", vsLabel);
      $("btn-visual-search").setAttribute("title", vsLabel);
    }
    if ($("sidebar-title")) $("sidebar-title").textContent = isId ? "Kontrol Katalog" : "Catalog controls";
    if ($("sidebar-close")) $("sidebar-close").setAttribute("aria-label", isId ? "Tutup sidebar" : "Close sidebar");
    if ($("btn-visual-clear")) $("btn-visual-clear").setAttribute("aria-label", isId ? "Hapus filter gambar" : "Clear image filter");
    if ($("live-cam-close")) {
      var ccLabel = isId ? "Tutup kamera" : "Close camera";
      $("live-cam-close").setAttribute("aria-label", ccLabel);
      $("live-cam-close").setAttribute("title", ccLabel);
    }
    if ($("live-cam-title")) $("live-cam-title").textContent = isId ? "Kamera Live" : "Live Camera";
    if ($("live-cam-pick-label")) $("live-cam-pick-label").textContent = isId ? "Pilih Foto" : "Choose Photo";
    if ($("live-cam-snap-label")) $("live-cam-snap-label").textContent = isId ? "Ambil & Cari" : "Capture & Search";
    if ($("visual-bar-title")) $("visual-bar-title").textContent = isId ? "Pencarian Gambar Aktif" : "Image Search Active";
    if ($("btn-visual-change")) $("btn-visual-change").textContent = isId ? "Kamera / Foto" : "Camera / Photo";
    if ($("csv-dup-title")) $("csv-dup-title").textContent = isId ? "Item Kembar Terdeteksi" : "Duplicate Items Detected";
    if ($("csv-dup-cancel")) $("csv-dup-cancel").textContent = isId ? "Batal" : "Cancel";
    if ($("csv-dup-skip")) $("csv-dup-skip").textContent = isId ? "Lewati Kembar" : "Skip Duplicates";
    if ($("csv-dup-overwrite")) $("csv-dup-overwrite").textContent = isId ? "Update Kembar" : "Update Duplicates";
    if ($("btn-select-all")) $("btn-select-all").textContent = isId ? "Pilih Semua" : "Select All";
    if ($("btn-clear-selection")) $("btn-clear-selection").textContent = isId ? "Batal" : "Clear";
    if ($("btn-delete-selected") && $("btn-delete-selected").lastElementChild) {
      $("btn-delete-selected").lastElementChild.textContent = isId ? "Hapus Terpilih" : "Delete Selected";
    }
    updateSelectionBar();
  }

  function labelOf(btn) { return btn.querySelector("span") || btn; }

  function lock(btn, on, key) {
    btn.disabled = !!on;
    if (on) btn.setAttribute("aria-busy", "true"); else btn.removeAttribute("aria-busy");
    if (key) labelOf(btn).textContent = t(key);
  }

  function toast(text, isError) {
    var box = $("toasts");
    var n = el("div", "toast" + (isError ? " error" : ""));
    n.appendChild(icon(isError ? "i-alert" : "i-check"));
    n.appendChild(el("span", "", text));
    box.appendChild(n);
    while (box.children.length > 3) box.removeChild(box.firstChild);
    setTimeout(function () { if (n.parentNode) n.parentNode.removeChild(n); }, isError ? 6500 : 3500);
  }

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }

  /* ---------------------------------------------------------------
   * Visual Image Search (Live Camera + File + Local Perceptual Hash)
   * ------------------------------------------------------------- */
  function computeSignatureFromDrawable(drawable) {
    var c8 = document.createElement("canvas");
    c8.width = 8; c8.height = 8;
    var ctx8 = c8.getContext("2d");
    ctx8.fillStyle = "#ffffff";
    ctx8.fillRect(0, 0, 8, 8);
    ctx8.drawImage(drawable, 0, 0, 8, 8);
    var d8 = ctx8.getImageData(0, 0, 8, 8).data;
    var lum = new Array(64);
    var sum = 0;
    for (var i = 0; i < 64; i++) {
      var o = i * 4;
      var y = 0.299 * d8[o] + 0.587 * d8[o + 1] + 0.114 * d8[o + 2];
      lum[i] = y;
      sum += y;
    }
    var avg = sum / 64;
    var bits = new Array(64);
    for (var b = 0; b < 64; b++) bits[b] = lum[b] >= avg ? 1 : 0;

    var c4 = document.createElement("canvas");
    c4.width = 4; c4.height = 4;
    var ctx4 = c4.getContext("2d");
    ctx4.fillStyle = "#ffffff";
    ctx4.fillRect(0, 0, 4, 4);
    ctx4.drawImage(drawable, 0, 0, 4, 4);
    var d4 = ctx4.getImageData(0, 0, 4, 4).data;
    var rgb = new Array(48);
    for (var j = 0; j < 16; j++) {
      var p = j * 4;
      rgb[j * 3] = d4[p] / 255;
      rgb[j * 3 + 1] = d4[p + 1] / 255;
      rgb[j * 3 + 2] = d4[p + 2] / 255;
    }
    return { bits: bits, rgb: rgb };
  }

  function signatureFromUrl(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image(), done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true; img.onload = img.onerror = null; img.src = "";
        reject(new Error("img-timeout"));
      }, SIG_TIMEOUT_MS);
      img.crossOrigin = "anonymous";
      img.referrerPolicy = "no-referrer";
      img.onload = function () {
        if (done) return;
        done = true; clearTimeout(timer);
        try { resolve(computeSignatureFromDrawable(img)); }
        catch (e) { reject(e); }
      };
      img.onerror = function () {
        if (done) return;
        done = true; clearTimeout(timer);
        reject(new Error("img-load"));
      };
      img.src = url;
    });
  }

  function compareSignatures(sigA, sigB) {
    if (!sigA || !sigB) return 0;
    var diffBits = 0;
    for (var i = 0; i < 64; i++) {
      if (sigA.bits[i] !== sigB.bits[i]) diffBits++;
    }
    var structSim = 1 - (diffBits / 64);

    var colorDist = 0;
    for (var j = 0; j < 48; j++) {
      colorDist += Math.abs(sigA.rgb[j] - sigB.rgb[j]);
    }
    var colorSim = 1 - (colorDist / 48);

    var score = (structSim * 0.58 + colorSim * 0.42) * 100;
    return Math.max(0, Math.min(100, Math.round(score)));
  }

  function clearVisualSearch() {
    visualToken++;
    if (visualQuery && visualQuery.url) releasePreview(visualQuery.url);
    visualQuery = null;
    visualScores.clear();
    visualSearching = false;
    if ($("btn-visual-search")) $("btn-visual-search").classList.remove("is-active");
    show($("visual-search-bar"), false);
    renderAll();
  }

  function stopLiveCamera() {
    if (liveStream) {
      liveStream.getTracks().forEach(function (tr) { try { tr.stop(); } catch (e) {} });
      liveStream = null;
    }
    var vid = $("live-cam-video");
    if (vid) vid.srcObject = null;
    capturingLive = false;
  }

  function closeLiveCameraModal() {
    stopLiveCamera();
    if ($("modal-live-cam") && !$("modal-live-cam").hidden) {
      closeModal($("modal-live-cam"));
    }
  }

  function cameraErrorText(err, isId) {
    var name = err && err.name;
    if (!window.isSecureContext) {
      return isId ? "Kamera hanya bisa dipakai lewat HTTPS. Pilih foto saja." : "Camera needs HTTPS. Choose a photo instead.";
    }
    if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
      return isId ? "Izin kamera ditolak. Aktifkan di pengaturan browser, atau pilih foto." : "Camera permission denied. Enable it in browser settings, or choose a photo.";
    }
    if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
      return isId ? "Kamera tidak ditemukan. Anda tetap bisa memilih foto." : "No camera found. You can still choose a photo.";
    }
    if (name === "NotReadableError" || name === "AbortError" || name === "TrackStartError") {
      return isId ? "Kamera sedang dipakai aplikasi lain. Tutup lalu coba lagi, atau pilih foto." : "Camera is in use by another app. Close it and retry, or choose a photo.";
    }
    return isId ? "Kamera live tidak tersedia. Anda tetap bisa memilih foto." : "Live camera unavailable. You can still choose a photo.";
  }

  async function requestCameraStream() {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false
      });
    } catch (err) {
      if (err && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
        return await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
      throw err;
    }
  }

  async function openLiveCameraModal() {
    var isId = window.I18N.getLang() === "id";
    if (visualSearching) return;
    if ($("modal-live-cam") && !$("modal-live-cam").hidden) return;
    closeSidebarIfOverlay();

    var photoItems = [];
    items.forEach(function (it) { if (it.photo_path) photoItems.push(it); });
    if (!photoItems.length) {
      toast(isId ? "Belum ada item berfoto di katalog untuk dicocokkan." : "No items with photos in catalog yet.", true);
      return;
    }

    if (!window.isSecureContext || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      toast(cameraErrorText(null, isId), true);
      if ($("visual-search-input")) $("visual-search-input").click();
      return;
    }

    openModal($("modal-live-cam"), $("live-cam-close"));
    if ($("live-cam-status")) {
      $("live-cam-status").textContent = isId ? "Mengaktifkan kamera live..." : "Starting live camera...";
    }
    if ($("live-cam-snap")) $("live-cam-snap").disabled = true;

    try {
      var stream = await requestCameraStream();
      if ($("modal-live-cam").hidden) {
        stream.getTracks().forEach(function (tr) { try { tr.stop(); } catch (e) {} });
        return;
      }
      liveStream = stream;
      var vt = stream.getVideoTracks()[0];
      if (vt) {
        vt.addEventListener("ended", function () {
          if (liveStream !== stream) return;
          if ($("live-cam-status")) $("live-cam-status").textContent = isId ? "Kamera terputus." : "Camera disconnected.";
          if ($("live-cam-snap")) $("live-cam-snap").disabled = true;
        });
      }
      var vid = $("live-cam-video");
      if (vid) {
        vid.srcObject = stream;
        await vid.play().catch(function () {});
      }
      if ($("live-cam-status")) {
        $("live-cam-status").textContent = isId ? "Arahkan kamera ke barang, lalu tekan Ambil & Cari." : "Point camera at an item, then tap Capture & Search.";
      }
      if ($("live-cam-snap")) $("live-cam-snap").disabled = false;
    } catch (err) {
      stopLiveCamera();
      if ($("live-cam-status")) $("live-cam-status").textContent = cameraErrorText(err, isId);
    }
  }

  async function runVisualSearchWithDrawable(drawable, previewUrl) {
    var isId = window.I18N.getLang() === "id";
    var photoItems = [];
    items.forEach(function (it) { if (it.photo_path) photoItems.push(it); });
    if (!photoItems.length) {
      releasePreview(previewUrl);
      toast(isId ? "Belum ada item berfoto di katalog untuk dicocokkan." : "No items with photos in catalog yet.", true);
      return;
    }

    visualSearching = true;
    var token = ++visualToken;
    try {
      var qSig = computeSignatureFromDrawable(drawable);
      if (visualQuery && visualQuery.url && visualQuery.url !== previewUrl) {
        releasePreview(visualQuery.url);
      }
      visualQuery = { url: previewUrl, sig: qSig };
      visualScores.clear();

      if ($("btn-visual-search")) $("btn-visual-search").classList.add("is-active");
      if ($("visual-query-thumb")) $("visual-query-thumb").src = previewUrl;
      if ($("visual-bar-sub")) {
        $("visual-bar-sub").textContent = isId ? "Mencocokkan dengan " + photoItems.length + " foto..." : "Matching against " + photoItems.length + " photos...";
      }
      show($("visual-search-bar"), true);

      await ensureAllUrls();
      if (token !== visualToken) return;

      var pathsToCompute = [];
      photoItems.forEach(function (it) {
        if (!sigCache.has(it.photo_path) && getPhotoUrl(it.photo_path)) pathsToCompute.push(it.photo_path);
      });

      for (var i = 0; i < pathsToCompute.length; i += 8) {
        var batch = pathsToCompute.slice(i, i + 8);
        await Promise.all(batch.map(function (p) {
          var u = getPhotoUrl(p);
          if (!u) return Promise.resolve();
          return signatureFromUrl(u).then(function (s) { sigCache.set(p, s); }).catch(function () {});
        }));
        if (token !== visualToken) return;
      }

      photoItems.forEach(function (it) {
        var s = sigCache.get(it.photo_path);
        var pct = s ? compareSignatures(qSig, s) : 0;
        visualScores.set(it.id, pct);
      });

      if ($("visual-bar-sub")) {
        $("visual-bar-sub").textContent = isId
          ? "Diurutkan dari foto paling mirip (" + photoItems.length + " item berfoto)"
          : "Sorted by visual similarity (" + photoItems.length + " items with photos)";
      }
      renderAll();
    } catch (err) {
      if (!visualQuery || visualQuery.url !== previewUrl) releasePreview(previewUrl);
      toast(t("errImageRead"), true);
    } finally {
      if (token === visualToken) visualSearching = false;
    }
  }

  async function captureLiveFrameAndSearch() {
    if (capturingLive || visualSearching) return;
    var vid = $("live-cam-video");
    var isId = window.I18N.getLang() === "id";
    if (!vid || !vid.videoWidth || !vid.videoHeight) {
      toast(isId ? "Frame kamera belum siap." : "Camera frame is not ready yet.", true);
      return;
    }

    capturingLive = true;
    var capScale = Math.min(1, 640 / Math.max(vid.videoWidth, vid.videoHeight));
    var capCanvas = document.createElement("canvas");
    capCanvas.width = Math.max(1, Math.round(vid.videoWidth * capScale));
    capCanvas.height = Math.max(1, Math.round(vid.videoHeight * capScale));
    var dataUrl = null;
    try {
      var ctx = capCanvas.getContext("2d");
      ctx.drawImage(vid, 0, 0, capCanvas.width, capCanvas.height);
      dataUrl = capCanvas.toDataURL("image/jpeg", 0.78);
    } catch (e) { dataUrl = null; }

    closeLiveCameraModal();
    if (dataUrl) {
      await runVisualSearchWithDrawable(capCanvas, dataUrl);
    } else {
      toast(t("errImageRead"), true);
    }
  }

  async function runVisualSearchWithFile(file) {
    if (!file || visualSearching) return;
    if (!isAllowedImage(file)) {
      toast(t("errImageType"), true);
      return;
    }
    if (file.size > MAX_IMAGE_FILE_BYTES) {
      toast(t("errImageRead"), true);
      return;
    }
    var bmp = null;
    try {
      bmp = await loadBitmap(file);
      assertBitmapOk(bmp);
      var url = URL.createObjectURL(file);
      await runVisualSearchWithDrawable(bmp, url);
    } catch (err) {
      bmp = null;
      toast(t("errImageRead"), true);
    } finally {
      if (bmp && bmp.close) bmp.close();
    }
  }

  /* ---------------------------------------------------------------
   * Local Theme Persistence & Selector
   * ------------------------------------------------------------- */
  function findTheme(id) {
    for (var i = 0; i < THEMES.length; i++) {
      if (THEMES[i].id === id) return THEMES[i];
    }
    return THEMES[0];
  }

  function applyTheme(themeId, persist) {
    var chosen = findTheme(themeId);
    themeVal = chosen.id;
    document.documentElement.setAttribute("data-theme", chosen.id);
    var metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", chosen.metaBg);
    if (persist !== false) {
      try { window.localStorage.setItem(THEME_STORAGE_KEY, chosen.id); } catch (e) {}
    }
    renderThemeDropdown();
  }

  function loadSavedTheme() {
    var saved = null;
    try { saved = window.localStorage.getItem(THEME_STORAGE_KEY); } catch (e) {}
    applyTheme(saved || "terracotta", false);
  }

  function makeSwatch(color) {
    var s = el("span", "theme-swatch");
    s.style.backgroundColor = color;
    return s;
  }

  function renderThemeDropdown() {
    var wrap = $("dd-theme");
    if (!wrap) return;
    bindDropdownTrigger(wrap);
    var isId = window.I18N.getLang() === "id";
    var chosen = findTheme(themeVal);
    var trig = wrap.querySelector(".dd-trigger");
    var menu = wrap.querySelector(".dd-menu");
    if (!trig || !menu) return;

    var trigFrag = document.createDocumentFragment();
    var left = el("span", "dd-trigger-left");
    left.appendChild(makeSwatch(chosen.swatch));
    left.appendChild(el("span", "dd-trigger-label", isId ? chosen.nameId : chosen.nameEn));
    trigFrag.appendChild(left);
    trigFrag.appendChild(caretIcon());
    trig.replaceChildren(trigFrag);

    menu.className = "dd-menu dd-menu-left";
    var menuFrag = document.createDocumentFragment();
    THEMES.forEach(function (th) {
      var active = th.id === chosen.id;
      var item = el("button", "dd-item");
      item.type = "button";
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", active ? "true" : "false");
      var itemLeft = el("span", "dd-item-left");
      itemLeft.appendChild(makeSwatch(th.swatch));
      itemLeft.appendChild(el("span", "", isId ? th.nameId : th.nameEn));
      item.appendChild(itemLeft);
      if (active) item.appendChild(checkIcon("dd-check"));
      item.addEventListener("click", function () {
        closeDropdown(wrap);
        applyTheme(th.id, true);
      });
      menuFrag.appendChild(item);
    });
    menu.replaceChildren(menuFrag);
  }

  /* ---------------------------------------------------------------
   * Auto-closing Left Sidebar
   * ------------------------------------------------------------- */
  var sidebarTimer = null;

  function isSidebarInteracting() {
    var sb = $("sidebar");
    if (!sb || sb.classList.contains("is-collapsed")) return false;
    if (openDropdownEl && sb.contains(openDropdownEl)) return true;
    var active = document.activeElement;
    if (active && sb.contains(active) && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return true;
    return false;
  }

  function sidebarIsOpen() {
    var sb = $("sidebar");
    return !!(sb && !sb.classList.contains("is-collapsed"));
  }

  function syncSidebarBackdrop() {
    show($("sidebar-backdrop"), sidebarIsOpen() && isOverlaySidebar());
  }

  function setSidebarOpen(open) {
    var sb = $("sidebar");
    var trig = $("btn-sidebar");
    if (!sb) return;
    if (sidebarTimer) { clearTimeout(sidebarTimer); sidebarTimer = null; }
    if (open) {
      sb.classList.remove("is-collapsed");
      if (trig) trig.setAttribute("aria-expanded", "true");
      syncSidebarBackdrop();
      if (isOverlaySidebar() && $("sidebar-close")) { try { $("sidebar-close").focus(); } catch (e) {} }
    } else {
      closeAllDropdowns(null);
      var hadFocus = sb.contains(document.activeElement);
      sb.classList.add("is-collapsed");
      if (trig) trig.setAttribute("aria-expanded", "false");
      syncSidebarBackdrop();
      if (hadFocus && trig && !$("view-app").hidden) { try { trig.focus(); } catch (e) {} }
    }
  }

  function closeSidebarIfOverlay() {
    if (isOverlaySidebar() && sidebarIsOpen()) setSidebarOpen(false);
  }

  function scheduleSidebarAutoClose(delayMs) {
    if (isOverlaySidebar()) return;   /* drawer mode: closes via backdrop / close button / Escape only */
    if (sidebarTimer) clearTimeout(sidebarTimer);
    sidebarTimer = setTimeout(function () {
      if (!isSidebarInteracting()) setSidebarOpen(false);
    }, delayMs == null ? 650 : delayMs);
  }

  /* ---------------------------------------------------------------
   * Multi-Select (Long-press mobile, Ctrl/Shift + Delete desktop)
   * ------------------------------------------------------------- */
  function updateSelectionBar() {
    var bar = $("selection-bar");
    var cnt = $("selection-count");
    var grid = $("grid");
    var n = selectedIds.size;
    var active = selectionMode || n > 0;
    if (grid) grid.classList.toggle("is-selecting", active);
    show(bar, active);
    if (!active || !cnt) return;
    var isId = window.I18N.getLang() === "id";
    cnt.textContent = isId ? n + " item dipilih" : n + " item(s) selected";
    if ($("btn-delete-selected")) $("btn-delete-selected").disabled = n === 0 || bulkDeleting;
  }

  function clearSelection() {
    selectedIds.clear();
    selectionMode = false;
    lastAnchorId = null;
    updateSelectionBar();
    syncCardSelectionClasses();
  }

  function syncCardSelectionClasses() {
    var cards = $("grid").querySelectorAll("li[data-id]");
    for (var i = 0; i < cards.length; i++) {
      var id = cards[i].getAttribute("data-id");
      var on = selectedIds.has(id);
      cards[i].classList.toggle("is-selected", on);
      cards[i].setAttribute("aria-selected", on ? "true" : "false");
      var badge = cards[i].querySelector(".select-badge");
      if (badge) {
        if (on && !badge.firstChild) badge.appendChild(checkIcon("select-check"));
        else if (!on && badge.firstChild) badge.replaceChildren();
      }
    }
  }

  function toggleItemSelection(id, forceState) {
    if (!id || !items.has(id)) return;
    var next = forceState != null ? !!forceState : !selectedIds.has(id);
    if (next) selectedIds.add(id);
    else selectedIds.delete(id);
    lastAnchorId = id;
    selectionMode = selectedIds.size > 0;
    updateSelectionBar();
    syncCardSelectionClasses();
  }

  function selectRangeTo(targetId) {
    var list = visibleItems();
    var ids = list.map(function (it) { return it.id; });
    var aIdx = lastAnchorId ? ids.indexOf(lastAnchorId) : -1;
    var bIdx = ids.indexOf(targetId);
    if (aIdx === -1 || bIdx === -1) {
      toggleItemSelection(targetId, true);
      return;
    }
    var start = Math.min(aIdx, bIdx);
    var end = Math.max(aIdx, bIdx);
    selectionMode = true;
    for (var i = start; i <= end; i++) selectedIds.add(ids[i]);
    lastAnchorId = targetId;
    updateSelectionBar();
    syncCardSelectionClasses();
  }

  function selectAllVisible() {
    var list = visibleItems();
    if (!list.length) return;
    selectionMode = true;
    list.forEach(function (it) { selectedIds.add(it.id); });
    lastAnchorId = list[list.length - 1].id;
    updateSelectionBar();
    syncCardSelectionClasses();
  }

  async function deleteSelectedItems() {
    if (bulkDeleting || selectedIds.size === 0 || !client) return;
    var ids = Array.from(selectedIds);
    var isId = window.I18N.getLang() === "id";
    var okConfirm = window.confirm(
      isId ? "Hapus " + ids.length + " item yang dipilih?" : "Delete " + ids.length + " selected item(s)?"
    );
    if (!okConfirm) return;

    bulkDeleting = true;
    updateSelectionBar();
    try {
      var photosToRemove = [];
      ids.forEach(function (id) {
        var it = items.get(id);
        if (it && it.photo_path) photosToRemove.push(it.photo_path);
      });

      for (var i = 0; i < ids.length; i += 100) {
        var chunk = ids.slice(i, i + 100);
        var res = await client.from("items").delete().in("id", chunk).select("id");
        if (res.error) throw res.error;
      }

      ids.forEach(function (id) { items.delete(id); visualScores.delete(id); });
      if (photosToRemove.length) client.storage.from(BUCKET).remove(photosToRemove).catch(function () {});
      clearSelection();
      refreshCategoryControls();
      renderAll();
      toast(isId ? ids.length + " item berhasil dihapus." : ids.length + " item(s) deleted.", false);
    } catch (err) {
      toast(errText(err, "errDelete"), true);
    } finally {
      bulkDeleting = false;
      updateSelectionBar();
    }
  }

  /* ---------------------------------------------------------------
   * Error mapping -> i18n text
   * ------------------------------------------------------------- */
  function errText(err, fallbackKey) {
    var msg = String((err && err.message) || "").toLowerCase();
    var status = err && (err.status || err.statusCode);
    var code = err && err.code;
    if (!navigator.onLine || /failed to fetch|networkerror|network request failed|load failed|fetch failed/.test(msg)) return t("errNetwork");
    if (Number(status) === 401 || code === "PGRST301" || /jwt|token.*expired|invalid claim/.test(msg)) return t("errSession");
    if (Number(status) === 403 || code === "42501" || /row-level security|permission denied|not authorized|unauthorized/.test(msg)) return t("errPermission");
    return t(fallbackKey || "errUnknown");
  }

  function showView(name) {
    show($("view-fatal"), name === "fatal");
    show($("view-login"), name === "login");
    show($("view-app"), name === "app");
    if (name === "app") syncAppbarHeight();
  }

  function fatal(key) {
    $("fatal-msg").textContent = t(key);
    showView("fatal");
  }

  /* ---------------------------------------------------------------
   * Custom Dropdown Controller
   * ------------------------------------------------------------- */
  function closeDropdown(wrap) {
    if (!wrap) return;
    var trig = wrap.querySelector(".dd-trigger");
    var menu = wrap.querySelector(".dd-menu");
    if (trig) trig.setAttribute("aria-expanded", "false");
    if (menu) menu.hidden = true;
    if (openDropdownEl === wrap) openDropdownEl = null;
  }

  function closeAllDropdowns(except) {
    var wraps = document.querySelectorAll(".dd");
    for (var i = 0; i < wraps.length; i++) {
      if (wraps[i] !== except) closeDropdown(wraps[i]);
    }
  }

  /* Menus are position:fixed. Clamp them inside the viewport (and flip above
   * the trigger when there is no room below) so they never clip at an edge. */
  function positionMenu(wrap) {
    var trig = wrap && wrap.querySelector(".dd-trigger");
    var menu = wrap && wrap.querySelector(".dd-menu");
    if (!trig || !menu || menu.hidden) return;
    var pad = 8, gap = 6, cap = 320;
    var vw = document.documentElement.clientWidth || window.innerWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var r = trig.getBoundingClientRect();

    menu.style.left = "0px"; menu.style.top = "0px"; menu.style.maxHeight = "";
    menu.style.maxWidth = Math.max(120, vw - pad * 2) + "px";
    menu.style.minWidth = Math.min(Math.max(Math.round(r.width), 184), vw - pad * 2) + "px";
    var mw = menu.offsetWidth;
    var left = menu.classList.contains("dd-menu-left") ? r.left : r.right - mw;
    left = Math.max(pad, Math.min(left, vw - pad - mw));

    var natural = Math.min(menu.scrollHeight + 2, cap);
    var below = vh - r.bottom - gap - pad;
    var above = r.top - gap - pad;
    var flip = below < natural && above > below;
    var room = Math.max(96, Math.min(cap, flip ? above : below));
    menu.style.maxHeight = room + "px";
    var h = Math.min(natural, room);
    var top = flip ? r.top - gap - h : r.bottom + gap;
    top = Math.max(pad, Math.min(top, vh - pad - h));

    menu.style.left = Math.round(left) + "px";
    menu.style.top = Math.round(top) + "px";
  }

  var repositionQueued = false;
  function repositionOpenDropdown() {
    if (!openDropdownEl || repositionQueued) return;
    repositionQueued = true;
    window.requestAnimationFrame(function () {
      repositionQueued = false;
      positionMenu(openDropdownEl);
    });
  }
  window.addEventListener("resize", repositionOpenDropdown);
  window.addEventListener("orientationchange", repositionOpenDropdown);
  document.addEventListener("scroll", function (e) {
    var tg = e.target;
    if (openDropdownEl && tg && tg.nodeType === 1 && openDropdownEl.contains(tg)) return;
    repositionOpenDropdown();
  }, true);

  function toggleDropdown(wrap) {
    var trig = wrap.querySelector(".dd-trigger");
    var menu = wrap.querySelector(".dd-menu");
    if (!trig || !menu) return;
    var isOpen = trig.getAttribute("aria-expanded") === "true";
    closeAllDropdowns(wrap);
    if (isOpen) closeDropdown(wrap);
    else {
      trig.setAttribute("aria-expanded", "true");
      menu.hidden = false;
      openDropdownEl = wrap;
      positionMenu(wrap);
    }
  }

  function buildCustomDropdown(wrap, opts) {
    var trig = wrap.querySelector(".dd-trigger");
    var menu = wrap.querySelector(".dd-menu");
    if (!trig || !menu) return;
    var selectedOpt = opts.options[0] || { value: "", label: "" };
    for (var i = 0; i < opts.options.length; i++) {
      if (opts.options[i].value === opts.value) { selectedOpt = opts.options[i]; break; }
    }
    var trigFrag = document.createDocumentFragment();
    var left = el("span", "dd-trigger-left");
    if (opts.leadingIcon) left.appendChild(icon(opts.leadingIcon));
    left.appendChild(el("span", "dd-trigger-label", selectedOpt.label));
    trigFrag.appendChild(left);
    trigFrag.appendChild(caretIcon());
    trig.replaceChildren(trigFrag);

    menu.className = "dd-menu" + (opts.alignLeft ? " dd-menu-left" : "");
    var menuFrag = document.createDocumentFragment();
    opts.options.forEach(function (opt) {
      var active = opt.value === opts.value;
      var item = el("button", "dd-item");
      item.type = "button";
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", active ? "true" : "false");
      item.appendChild(el("span", "", opt.label));
      if (active) item.appendChild(checkIcon("dd-check"));
      item.addEventListener("click", function () {
        closeDropdown(wrap);
        opts.onSelect(opt.value);
      });
      menuFrag.appendChild(item);
    });
    menu.replaceChildren(menuFrag);
  }

  function bindDropdownTrigger(wrap) {
    var trig = wrap.querySelector(".dd-trigger");
    if (!trig || trig.dataset.bound) return;
    trig.dataset.bound = "1";
    trig.addEventListener("click", function (e) { e.stopPropagation(); toggleDropdown(wrap); });
  }

  document.addEventListener("click", function (e) {
    if (openDropdownEl && !openDropdownEl.contains(e.target)) closeDropdown(openDropdownEl);
  });

  function renderLangDropdowns() {
    var cur = window.I18N.getLang();
    var langOpts = window.I18N.LANGS.map(function (l) { return { value: l.code, label: l.label }; });
    var wraps = document.querySelectorAll("[data-role=lang-dd]");
    for (var i = 0; i < wraps.length; i++) {
      bindDropdownTrigger(wraps[i]);
      var inSidebar = !!(wraps[i].closest && wraps[i].closest("#sidebar"));
      buildCustomDropdown(wraps[i], {
        options: langOpts, value: cur, leadingIcon: "i-globe", alignLeft: inSidebar,
        onSelect: function (val) { window.I18N.setLang(val); onLanguageChanged(); }
      });
    }
  }

  function renderSortDropdown() {
    var wrap = $("dd-sort");
    if (!wrap) return;
    bindDropdownTrigger(wrap);
    buildCustomDropdown(wrap, {
      options: [
        { value: "newest", label: t("sortNewest") },
        { value: "name", label: t("sortName") },
        { value: "priceAsc", label: t("sortPriceAsc") },
        { value: "priceDesc", label: t("sortPriceDesc") }
      ],
      value: sortVal,
      onSelect: function (val) { sortVal = val; renderSortDropdown(); renderAll(); }
    });
  }

  function renderCategoryDropdown() {
    var wrap = $("dd-category");
    if (!wrap) return;
    bindDropdownTrigger(wrap);
    var opts = [{ value: "", label: t("allCategories") }];
    categoryNamesCache.forEach(function (c) { opts.push({ value: c, label: c }); });
    if (hasUncategorizedCache && categoryNamesCache.length) opts.push({ value: NONE, label: t("uncategorized") });
    buildCustomDropdown(wrap, {
      options: opts, value: filterCategoryVal, alignLeft: true,
      onSelect: function (val) {
        filterCategoryVal = val;
        renderCategoryDropdown();
        syncCategoryPillsSelection();
        renderAll();
      }
    });
  }

  function initLanguage() {
    window.I18N.setLang(window.I18N.detect());
    applyI18n();
    renderLangDropdowns();
    renderThemeDropdown();
    renderSortDropdown();
    renderCategoryDropdown();
  }

  function onLanguageChanged() {
    applyI18n();
    setSync(syncState);
    renderLangDropdowns();
    renderThemeDropdown();
    renderSortDropdown();
    refreshCategoryControls();
    if (editing !== null || !$("modal-item").hidden) refreshItemModalText();
    if (!$("modal-confirm").hidden && editing) $("confirm-body").textContent = t("confirmDeleteBody", { name: editing.name });
    if (itemBusy) labelOf($("item-save")).textContent = t("saving");
    if (confirmBusy) labelOf($("confirm-ok")).textContent = t("deleting");
    renderAll();
  }

  function parsePrice(input) {
    var s = String(input || "").replace(/[\s'\u00a0\u202f]/g, "").replace(/[^\d.,\-]/g, "");
    if (!s || s.indexOf("-") !== -1) return NaN;
    s = s.replace(/[.,]+$/, "");
    var lastDot = s.lastIndexOf("."), lastComma = s.lastIndexOf(",");
    if (lastDot !== -1 && lastComma !== -1) {
      var dec = lastDot > lastComma ? "." : ",";
      var thou = dec === "." ? "," : ".";
      s = s.split(thou).join("").replace(dec, ".");
    } else if (lastDot !== -1 || lastComma !== -1) {
      var sep = lastDot !== -1 ? "." : ",";
      var count = s.split(sep).length - 1;
      var idx = s.lastIndexOf(sep);
      var after = s.length - idx - 1;
      if (count > 1 || after === 3) s = s.split(sep).join("");
      else s = s.replace(sep, ".");
    }
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
    var n = Number(s);
    if (!isFinite(n) || n < 0 || n >= 1e12) return NaN;
    return n;
  }

  function fold(s) {
    return String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ");
  }

  function normalize(row) {
    return {
      id: row.id, name: row.name || "", price: Number(row.price) || 0,
      category: row.category || "", note: row.note || "", photo_path: row.photo_path || null,
      created_at: row.created_at, updated_at: row.updated_at,
      _t: Date.parse(row.created_at) || 0, _hay: fold([row.name, row.category, row.note].join(" "))
    };
  }

  function upsertItem(row) {
    var n = normalize(row);
    var prev = items.get(n.id);
    if (prev && prev.updated_at && n.updated_at && Date.parse(prev.updated_at) > Date.parse(n.updated_at)) return;
    items.set(n.id, n);
  }

  /* ---------------------------------------------------------------
   * CSV parser & batch importer with duplicate modal pop-up
   * ------------------------------------------------------------- */
  function detectDelimiter(text) {
    var firstLine = text.split(/\r\n|\r|\n/)[0] || "";
    var commas = 0, semis = 0, inQuotes = false;
    for (var i = 0; i < firstLine.length; i++) {
      var ch = firstLine[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (!inQuotes) { if (ch === ",") commas++; else if (ch === ";") semis++; }
    }
    return semis > commas ? ";" : ",";
  }

  function parseCsvRows(text) {
    var clean = String(text || "").replace(/^\uFEFF/, "");
    var delim = detectDelimiter(clean);
    var rows = [], row = [], cell = "", inQuotes = false;
    for (var i = 0; i < clean.length; i++) {
      var ch = clean[i], next = clean[i + 1];
      if (inQuotes) {
        if (ch === '"' && next === '"') { cell += '"'; i++; }
        else if (ch === '"') inQuotes = false;
        else cell += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === delim) { row.push(cell); cell = ""; }
        else if (ch === "\r" && next === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i++; }
        else if (ch === "\n" || ch === "\r") { row.push(cell); rows.push(row); row = []; cell = ""; }
        else cell += ch;
      }
    }
    if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
    return rows;
  }

  function isHeaderRow(cells) {
    var c0 = String(cells[0] || "").trim().toLowerCase();
    var c1 = String(cells[1] || "").trim().toLowerCase();
    var nameKeys = ["name", "item", "item_name", "nama", "barang", "nama_barang", "product"];
    var priceKeys = ["price", "harga", "cost", "tarif", "amount"];
    return nameKeys.indexOf(c0) !== -1 && (priceKeys.indexOf(c1) !== -1 || (c1 !== "" && isNaN(parsePrice(c1))));
  }

  function existingByNameMap() {
    var map = new Map();
    items.forEach(function (it) {
      var key = fold(it.name).trim();
      if (key && !map.has(key)) map.set(key, it);
    });
    return map;
  }

  function parseCsvPrice(rawVal) {
    var s = String(rawVal || "").trim();
    if (!s) return 0;
    return parsePrice(s);
  }

  function buildCsvPlan(rawRows) {
    var inserts = [], duplicateUpdates = [], duplicateDetails = [];
    var existingMap = existingByNameMap(), seenInFile = new Set(), skipped = 0;

    for (var i = 0; i < rawRows.length; i++) {
      var r = rawRows[i];
      if (!r.some(function (v) { return String(v || "").trim() !== ""; })) continue;
      if (i === 0 && isHeaderRow(r)) continue;

      var name = cleanText(r[0]).replace(/\s+/g, " ").trim();
      var price = parseCsvPrice(r[1]);
      var category = cleanText(r[2]).replace(/\s+/g, " ").trim();
      var note = cleanText(r[3], true).trim();

      if (!name || name.length > 120 || isNaN(price) || category.length > 60 || note.length > 500) {
        skipped++; continue;
      }

      var normKey = fold(name).trim();
      if (seenInFile.has(normKey)) {
        duplicateDetails.push({ name: name, source: "csv", oldPrice: null, newPrice: price });
        continue;
      }
      seenInFile.add(normKey);

      var existing = existingMap.get(normKey);
      if (existing) {
        duplicateDetails.push({ name: existing.name, source: "catalog", oldPrice: existing.price, newPrice: price });
        duplicateUpdates.push({
          id: existing.id, name: existing.name, price: price,
          category: category || existing.category, note: note || existing.note
        });
        continue;
      }

      if (inserts.length >= CSV_MAX_ROWS) { skipped++; continue; }
      inserts.push({ name: name, price: price, category: category, note: note, photo_path: null });
    }
    return { inserts: inserts, duplicateUpdates: duplicateUpdates, duplicateDetails: duplicateDetails, skipped: skipped };
  }

  function openCsvDupModal(plan) {
    var isId = window.I18N.getLang() === "id";
    pendingCsvPlan = plan;
    if ($("csv-dup-desc")) {
      $("csv-dup-desc").textContent = isId
        ? "Ditemukan " + plan.duplicateDetails.length + " item kembar:"
        : "Found " + plan.duplicateDetails.length + " duplicate item(s):";
    }
    var list = $("csv-dup-list");
    if (list) {
      var frag = document.createDocumentFragment();
      plan.duplicateDetails.forEach(function (d) {
        var li = el("li", "dup-item");
        var left = el("div", "", "");
        left.appendChild(el("div", "dup-name", d.name));
        left.appendChild(el("div", "small muted", d.source === "csv" ? (isId ? "Kembar di CSV" : "Duplicate in CSV") : (isId ? "Sudah di katalog" : "In catalog")));
        var rightText = d.source === "csv"
          ? window.I18N.formatPrice(d.newPrice, cfg.CURRENCY)
          : window.I18N.formatPrice(d.oldPrice, cfg.CURRENCY) + " -> " + window.I18N.formatPrice(d.newPrice, cfg.CURRENCY);
        li.appendChild(left);
        li.appendChild(el("div", "dup-meta", rightText));
        frag.appendChild(li);
      });
      list.replaceChildren(frag);
    }
    if ($("csv-dup-overwrite")) show($("csv-dup-overwrite"), plan.duplicateUpdates.length > 0);
    openModal($("modal-csv-dup"), $("csv-dup-skip"));
  }

  function closeCsvDupModal() {
    pendingCsvPlan = null;
    closeModal($("modal-csv-dup"));
  }

  async function commitCsvPlan(plan, overwriteDuplicates) {
    if (!plan || !client) return;
    var isId = window.I18N.getLang() === "id";
    importingCsv = true;
    var btn = $("btn-import-csv");
    if (btn) btn.disabled = true;

    try {
      var inserted = [];
      for (var i = 0; i < plan.inserts.length; i += 100) {
        var batch = plan.inserts.slice(i, i + 100);
        var insRes = await client.from("items").insert(batch).select();
        if (insRes.error) throw insRes.error;
        if (insRes.data && insRes.data.length) inserted = inserted.concat(insRes.data);
      }

      var updated = [];
      if (overwriteDuplicates) {
        for (var j = 0; j < plan.duplicateUpdates.length; j++) {
          var u = plan.duplicateUpdates[j];
          var updRes = await client.from("items").update({ price: u.price, category: u.category, note: u.note }).eq("id", u.id).select();
          if (updRes.error) throw updRes.error;
          if (updRes.data && updRes.data.length) updated = updated.concat(updRes.data);
        }
      }

      inserted.forEach(upsertItem);
      updated.forEach(upsertItem);
      refreshCategoryControls();
      renderAll();

      var skippedDupCount = overwriteDuplicates ? 0 : plan.duplicateDetails.length;
      var parts = [];
      if (inserted.length) parts.push(isId ? inserted.length + " baru" : inserted.length + " new");
      if (updated.length) parts.push(isId ? updated.length + " diupdate" : updated.length + " updated");
      if (skippedDupCount) parts.push(isId ? skippedDupCount + " kembar dilewati" : skippedDupCount + " dup skipped");
      if (plan.skipped) parts.push(isId ? plan.skipped + " tidak valid" : plan.skipped + " invalid");

      toast(isId
        ? "Impor CSV selesai: " + (parts.length ? parts.join(", ") : "tidak ada perubahan") + "."
        : "CSV import done: " + (parts.length ? parts.join(", ") : "no changes") + ".", false);
    } catch (err) {
      toast(errText(err, "errSave"), true);
      loadItems({ silent: true });   /* a later batch may have failed after earlier ones landed: resync */
    } finally {
      importingCsv = false;
      if (btn) btn.disabled = false;
    }
  }

  async function handleCsvFile(file) {
    if (!file || importingCsv || !client) return;
    if (file.size > CSV_MAX_BYTES) {
      toast(window.I18N.getLang() === "id" ? "Ukuran file CSV maksimal 2 MB." : "CSV file must be 2 MB or smaller.", true);
      return;
    }
    var isId = window.I18N.getLang() === "id";
    var fname = String(file.name || "").toLowerCase();
    var ftype = String(file.type || "").toLowerCase();
    if (!/\.(csv|txt)$/.test(fname) && !/csv|text\/plain|ms-excel/.test(ftype)) {
      toast(isId ? "Pilih file .csv." : "Please choose a .csv file.", true);
      return;
    }
    importingCsv = true;
    var btn = $("btn-import-csv");
    if (btn) btn.disabled = true;

    try {
      var text = await file.text();
      if (text.indexOf("\u0000") !== -1) {
        importingCsv = false;
        if (btn) btn.disabled = false;
        toast(isId ? "File bukan CSV teks yang valid." : "That file is not a valid text CSV.", true);
        return;
      }
      var rawRows = parseCsvRows(text);
      var extraRows = 0;
      if (rawRows.length > CSV_MAX_RAW_ROWS) { extraRows = rawRows.length - CSV_MAX_RAW_ROWS; rawRows = rawRows.slice(0, CSV_MAX_RAW_ROWS); }
      var plan = buildCsvPlan(rawRows);
      plan.skipped += extraRows;
      if (!plan.inserts.length && !plan.duplicateDetails.length) {
        toast(isId ? "Tidak ada baris item valid di CSV." : "No valid rows found in CSV.", true);
        return;
      }
      importingCsv = false;
      if (btn) btn.disabled = false;
      if (plan.duplicateDetails.length > 0) openCsvDupModal(plan);
      else await commitCsvPlan(plan, false);
    } catch (err) {
      importingCsv = false;
      if (btn) btn.disabled = false;
      toast(errText(err, "errSave"), true);
    }
  }

  function visibleItems() {
    var q = fold($("search").value).trim();
    var terms = q ? q.split(/\s+/) : [];
    var cat = filterCategoryVal;
    var hasVisual = !!visualQuery;
    var list = [];
    items.forEach(function (it) {
      if (hasVisual && !it.photo_path) return;
      if (cat === NONE) { if (it.category) return; }
      else if (cat && it.category !== cat) return;
      for (var i = 0; i < terms.length; i++) if (it._hay.indexOf(terms[i]) === -1) return;
      list.push(it);
    });
    var loc = window.I18N.locale();
    list.sort(function (a, b) {
      if (hasVisual) {
        var sa = visualScores.get(a.id) || 0;
        var sb = visualScores.get(b.id) || 0;
        if (sb !== sa) return sb - sa;
      }
      if (sortVal === "name") return a.name.localeCompare(b.name, loc, { sensitivity: "base" });
      if (sortVal === "priceAsc") return a.price - b.price || a.name.localeCompare(b.name, loc);
      if (sortVal === "priceDesc") return b.price - a.price || a.name.localeCompare(b.name, loc);
      return b._t - a._t;
    });
    return list;
  }

  function getPhotoUrl(path) {
    if (!path) return null;
    var c = urlCache.get(path);
    return c && c.exp > Date.now() ? c.url : null;
  }

  function ensureUrls(paths) {
    var need = [];
    paths.forEach(function (p) {
      if (p && !getPhotoUrl(p) && !urlPending.has(p) && need.indexOf(p) === -1) need.push(p);
    });
    if (!need.length || !client) return Promise.resolve();
    need.forEach(function (p) { urlPending.add(p); });
    var chunks = [];
    for (var i = 0; i < need.length; i += 100) chunks.push(need.slice(i, i + 100));
    return Promise.all(chunks.map(function (chunk) {
      return client.storage.from(BUCKET).createSignedUrls(chunk, URL_TTL_S).then(function (res) {
        if (res.error || !res.data) return;
        res.data.forEach(function (r) {
          if (r.signedUrl && !r.error) urlCache.set(r.path, { url: r.signedUrl, exp: Date.now() + (URL_TTL_S - 300) * 1000 });
        });
      }).catch(function () {});
    })).then(function () {
      need.forEach(function (p) { urlPending.delete(p); });
      renderGrid();
      if (!$("modal-item").hidden) updatePhotoUI();
    });
  }

  function ensureAllUrls() {
    var paths = [];
    items.forEach(function (it) { if (it.photo_path) paths.push(it.photo_path); });
    return ensureUrls(paths);
  }

  function renderCategoryPills(names, hasNone, activeVal) {
    var box = $("category-pills");
    if (!box) return;
    if (!names.length && !hasNone) { box.replaceChildren(); return; }
    var frag = document.createDocumentFragment();
    function makePill(labelText, val) {
      var btn = el("button", "pill-btn", labelText);
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.setAttribute("data-cat", val);
      btn.setAttribute("aria-selected", activeVal === val ? "true" : "false");
      btn.addEventListener("click", function () {
        filterCategoryVal = val;
        renderCategoryDropdown();
        renderCategoryPills(names, hasNone, val);
        renderAll();
      });
      return btn;
    }
    frag.appendChild(makePill(t("allCategories"), ""));
    names.forEach(function (c) { frag.appendChild(makePill(c, c)); });
    if (hasNone && names.length) frag.appendChild(makePill(t("uncategorized"), NONE));
    box.replaceChildren(frag);
  }

  function renderQuickCategoryChips() {
    var box = $("quick-categories");
    if (!box) return;
    var cur = $("f-category").value.trim();
    var frag = document.createDocumentFragment();
    categoryNamesCache.forEach(function (c) {
      var btn = el("button", "quick-cat", c);
      btn.type = "button";
      btn.setAttribute("aria-pressed", cur.toLowerCase() === c.toLowerCase() ? "true" : "false");
      btn.addEventListener("click", function () { $("f-category").value = c; renderQuickCategoryChips(); });
      frag.appendChild(btn);
    });
    box.replaceChildren(frag);
  }

  function refreshCategoryControls() {
    var cats = {}, hasNone = false;
    items.forEach(function (it) { if (it.category) cats[it.category] = true; else hasNone = true; });
    var names = Object.keys(cats).sort(function (a, b) { return a.localeCompare(b, window.I18N.locale(), { sensitivity: "base" }); });
    categoryNamesCache = names;
    hasUncategorizedCache = hasNone;
    if (!((filterCategoryVal === NONE && hasNone) || cats[filterCategoryVal])) filterCategoryVal = "";
    renderCategoryDropdown();
    renderCategoryPills(names, hasNone, filterCategoryVal);
    renderQuickCategoryChips();
  }

  function syncCategoryPillsSelection() {
    var box = $("category-pills");
    if (!box) return;
    var pills = box.querySelectorAll("[data-cat]");
    for (var i = 0; i < pills.length; i++) {
      pills[i].setAttribute("aria-selected", pills[i].getAttribute("data-cat") === filterCategoryVal ? "true" : "false");
    }
  }

  function thumbNode(it) {
    var url = getPhotoUrl(it.photo_path);
    if (!url) {
      var d = el("div", "thumb");
      d.appendChild(icon("i-image"));
      return d;
    }
    var b = el("button", "thumb has-photo");
    b.type = "button";
    b.setAttribute("data-action", "view");
    b.setAttribute("aria-label", t("photo") + ": " + it.name);
    var img = document.createElement("img");
    img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.src = url;
    img.addEventListener("error", function () {
      var path = it.photo_path;
      b.replaceChildren(icon("i-image"));
      b.classList.remove("has-photo"); b.removeAttribute("data-action");
      if (path && !urlRetried.has(path)) { urlRetried.add(path); urlCache.delete(path); ensureUrls([path]); }
    });
    b.appendChild(img);
    return b;
  }

  function cardNode(it) {
    var isSel = selectedIds.has(it.id);
    var li = el("li", "card" + (isSel ? " is-selected" : ""));
    li.setAttribute("data-id", it.id);
    li.setAttribute("aria-selected", isSel ? "true" : "false");

    var badge = el("span", "select-badge");
    if (isSel) badge.appendChild(checkIcon("select-check"));
    li.appendChild(badge);

    li.appendChild(thumbNode(it));

    var main = el("div", "card-main");
    main.appendChild(el("div", "card-name", it.name));
    var hasMatch = !!(visualQuery && visualScores.has(it.id));
    if (it.category || hasMatch) {
      var meta = el("div", "card-meta");
      if (hasMatch) meta.appendChild(el("span", "chip chip-match", visualScores.get(it.id) + "%"));
      if (it.category) meta.appendChild(el("span", "chip", it.category));
      main.appendChild(meta);
    }
    if (it.note) main.appendChild(el("div", "card-note", it.note));
    li.appendChild(main);

    var side = el("div", "card-side");
    side.appendChild(el("span", "price", window.I18N.formatPrice(it.price, cfg.CURRENCY)));
    var eb = el("button", "icon-btn");
    eb.type = "button";
    eb.setAttribute("data-action", "edit");
    eb.setAttribute("aria-label", t("edit") + ": " + it.name);
    eb.setAttribute("title", t("edit"));
    eb.appendChild(icon("i-edit"));
    side.appendChild(eb);
    li.appendChild(side);
    return li;
  }

  function renderGrid() {
    if (!loaded) { show($("grid"), false); return; }
    var list = visibleItems();
    var frag = document.createDocumentFragment();
    list.forEach(function (it) { frag.appendChild(cardNode(it)); });
    $("grid").replaceChildren(frag);

    var total = items.size;
    show($("state-loading"), false);
    show($("state-empty"), total === 0 && !loadFailed);
    show($("state-noresults"), total > 0 && list.length === 0);
    show($("grid"), list.length > 0);
    $("count").textContent = list.length === 0 ? "" : (list.length === 1 ? t("itemsCountOne") : t("itemsCount", { n: list.length }));
    syncCatalogMeta();
    updateSelectionBar();
  }

  function renderAll() {
    show($("search-clear"), $("search").value.length > 0);
    if (loading && !loaded) {
      show($("state-loading"), true); show($("state-empty"), false); show($("state-noresults"), false); show($("grid"), false);
      $("count").textContent = ""; syncCatalogMeta(); return;
    }
    if (!loaded) {
      show($("state-loading"), false); show($("state-empty"), false); show($("state-noresults"), false); show($("grid"), false);
      $("count").textContent = ""; syncCatalogMeta();
      return;
    }
    renderGrid();
  }

  function showBanner(text) { $("banner-msg").textContent = text; show($("banner"), true); }

  function setSync(state) {
    syncState = state;
    $("sync-status").setAttribute("data-state", state);
    $("sync-label").textContent = t(state === "live" ? "syncLive" : state === "off" ? "syncOff" : "syncConnecting");
  }

  async function loadItems(opts) {
    if (!client || !userId) return;
    var silent = opts && opts.silent;
    var seq = ++loadSeq;
    if (!silent) { loading = true; loadFailed = false; show($("banner"), false); renderAll(); }
    try {
      var rows = [];
      for (var page = 0; page < 20; page++) {
        var from = page * 1000;
        var res = await client.from("items").select("*").order("created_at", { ascending: false }).range(from, from + 999);
        if (res.error) throw res.error;
        rows = rows.concat(res.data || []);
        if (!res.data || res.data.length < 1000) break;
      }
      if (seq !== loadSeq) return;
      items = new Map();
      rows.forEach(upsertItem);
      loaded = true; loadFailed = false; show($("banner"), false);
      refreshCategoryControls(); ensureAllUrls();
    } catch (err) {
      if (seq !== loadSeq) return;
      loadFailed = true; showBanner(errText(err, "errLoad"));
    } finally {
      if (seq === loadSeq) { loading = false; renderAll(); }
    }
  }

  function startRealtime() {
    stopRealtime(); setSync("connecting");
    channel = client.channel("items-live-" + uuid().slice(0, 8))
      .on("postgres_changes", { event: "*", schema: "public", table: "items" }, onRealtime)
      .subscribe(function (status) {
        if (status === "SUBSCRIBED") { setSync("live"); if (hadLive) loadItems({ silent: true }); hadLive = true; }
        else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") setSync("off");
      });
  }

  function stopRealtime() {
    if (channel && client) { try { client.removeChannel(channel); } catch (e) {} }
    channel = null; hadLive = false;
  }

  function onRealtime(payload) {
    if (!payload) return;
    if (payload.eventType === "DELETE") {
      var id = payload.old && payload.old.id;
      if (id) { items.delete(id); selectedIds.delete(id); visualScores.delete(id); }
    } else if (payload.new && payload.new.id) upsertItem(payload.new);
    refreshCategoryControls(); renderAll(); ensureAllUrls();
  }

  function isModalBusy(node) { return (node.id === "modal-item" && itemBusy) || (node.id === "modal-confirm" && confirmBusy); }

  function focusables(root) {
    return Array.prototype.filter.call(
      root.querySelectorAll("button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])"),
      function (n) { return !n.disabled && !n.closest("[hidden]"); }
    );
  }

  function openModal(node, focusNode) {
    closeAllDropdowns(null);
    modalStack.push({ el: node, opener: document.activeElement });
    show(node, true); document.body.style.overflow = "hidden";
    var target = focusNode || node.querySelector("[role=dialog], [role=alertdialog]");
    if (target) {
      if (!target.hasAttribute("tabindex") && target.tagName === "DIV") target.setAttribute("tabindex", "-1");
      target.focus();
    }
  }

  function closeModal(node) {
    if (node && node.id === "modal-live-cam") stopLiveCamera();
    closeAllDropdowns(null);
    var idx = -1;
    for (var i = modalStack.length - 1; i >= 0; i--) if (modalStack[i].el === node) { idx = i; break; }
    show(node, false);
    if (idx === -1) return;
    var opener = modalStack[idx].opener;
    modalStack.splice(idx, 1);
    if (!modalStack.length) document.body.style.overflow = "";
    if (opener && document.body.contains(opener) && !opener.closest("[hidden]")) { try { opener.focus(); } catch (e) {} }
  }

  function closeAllModals() {
    stopLiveCamera();
    while (modalStack.length) closeModal(modalStack[modalStack.length - 1].el);
  }

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && openDropdownEl) { e.preventDefault(); closeDropdown(openDropdownEl); return; }
    var tag = document.activeElement ? document.activeElement.tagName : "";
    var typing = tag === "INPUT" || tag === "TEXTAREA";
    if (!modalStack.length && e.key === "Escape" && sidebarIsOpen() && isOverlaySidebar()) {
      e.preventDefault(); setSidebarOpen(false); return;
    }
    if (!modalStack.length && e.key === "Escape" && (selectionMode || selectedIds.size > 0)) {
      e.preventDefault(); clearSelection(); return;
    }
    if (!modalStack.length && !typing && e.key === "Delete" && selectedIds.size > 0) {
      e.preventDefault();
      deleteSelectedItems();
      return;
    }
    if (!modalStack.length) return;
    var top = modalStack[modalStack.length - 1].el;
    if (e.key === "Escape") {
      if (isModalBusy(top)) return;
      e.preventDefault();
      if (top.id === "modal-item") closeItemModal();
      else if (top.id === "modal-confirm") closeConfirm();
      else if (top.id === "modal-csv-dup") closeCsvDupModal();
      else if (top.id === "modal-live-cam") closeLiveCameraModal();
      else closeModal(top);
    } else if (e.key === "Tab") {
      var f = focusables(top);
      if (!f.length) { e.preventDefault(); return; }
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || !top.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  ["modal-item", "modal-confirm", "modal-photo", "modal-csv-dup", "modal-live-cam"].forEach(function (id) {
    var node = $(id);
    if (!node) return;
    node.addEventListener("mousedown", function (e) {
      if (e.target !== node || isModalBusy(node)) return;
      if (id === "modal-item") closeItemModal();
      else if (id === "modal-confirm") closeConfirm();
      else if (id === "modal-csv-dup") closeCsvDupModal();
      else if (id === "modal-live-cam") closeLiveCameraModal();
      else closeModal(node);
    });
  });

  function loadBitmap(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file, { imageOrientation: "from-image" }).catch(function () { return createImageBitmap(file); })
        .catch(function () { return loadViaImg(file); });
    }
    return loadViaImg(file);
  }

  function loadViaImg(file) {
    return new Promise(function (resolve, reject) {
      var u = URL.createObjectURL(file), img = new Image();
      img.onload = function () { URL.revokeObjectURL(u); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(u); reject(new Error("decode")); };
      img.src = u;
    });
  }

  function toBlob(canvas, q) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) { b ? resolve(b) : reject(new Error("encode")); }, "image/jpeg", q);
    });
  }

  async function compressImage(file) {
    if (file.size > MAX_IMAGE_FILE_BYTES) throw new Error("file-too-big");
    var bmp = await loadBitmap(file);
    assertBitmapOk(bmp);
    var w = bmp.width || bmp.naturalWidth, h = bmp.height || bmp.naturalHeight;
    if (!w || !h) throw new Error("size");
    var scale = Math.min(1, MAX_W / w);
    var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
    var canvas = document.createElement("canvas");
    canvas.width = cw; canvas.height = ch;
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, cw, ch); ctx.drawImage(bmp, 0, 0, cw, ch);
    if (bmp.close) bmp.close();
    var q = QUALITY, blob = await toBlob(canvas, q);
    while (blob.size > MAX_BYTES && q > 0.35) {
      q = Math.max(0.35, Number((q - 0.08).toFixed(2)));
      blob = await toBlob(canvas, q);
    }
    if (blob.size > MAX_BYTES && cw > 480) {
      var canvas2 = document.createElement("canvas");
      canvas2.width = 480;
      canvas2.height = Math.max(1, Math.round(480 * (ch / cw)));
      var ctx2 = canvas2.getContext("2d");
      ctx2.fillStyle = "#ffffff";
      ctx2.fillRect(0, 0, canvas2.width, canvas2.height);
      ctx2.drawImage(canvas, 0, 0, canvas2.width, canvas2.height);
      blob = await toBlob(canvas2, 0.6);
    }
    if (blob.size > MAX_BYTES) throw new Error("too-big");
    return blob;
  }

  function clearFieldErrors() {
    ["name", "price", "category", "note"].forEach(function (k) { var e = $("e-" + k); e.textContent = ""; show(e, false); });
    ["f-name", "f-price", "f-category", "f-note"].forEach(function (id) { $(id).removeAttribute("aria-invalid"); });
    show($("item-error"), false);
  }

  function fieldError(key, msgKey) {
    var e = $("e-" + key); e.textContent = t(msgKey); show(e, true); $("f-" + key).setAttribute("aria-invalid", "true");
  }

  function hasPhoto() { return pendingPhoto ? true : !!(editing && editing.photo_path && !removePhotoFlag); }

  function updatePhotoUI() {
    var img = $("photo-img"), src = null;
    if (pendingPhoto) src = pendingPhoto.url;
    else if (editing && editing.photo_path && !removePhotoFlag) src = getPhotoUrl(editing.photo_path);
    if (src) { img.src = src; show(img, true); show($("photo-empty"), false); }
    else { img.removeAttribute("src"); show(img, false); show($("photo-empty"), true); }
    var has = hasPhoto();
    $("photo-pick-label").setAttribute("data-i18n", has ? "replacePhoto" : "takePhoto");
    $("photo-pick-label").textContent = t(has ? "replacePhoto" : "takePhoto");
    show($("photo-remove"), has);
  }

  function refreshItemModalText() { $("item-title").textContent = t(editing ? "editItem" : "addItem"); updatePhotoUI(); }

  function openItemModal(item) {
    editing = item || null; pendingPhoto = null; removePhotoFlag = false; itemBusy = false;
    clearFieldErrors(); $("photo-status").textContent = "";
    $("f-name").value = item ? item.name : "";
    $("f-price").value = item ? String(item.price) : "";
    $("f-category").value = item ? item.category : "";
    $("f-note").value = item ? item.note : "";
    show($("item-delete"), !!item); refreshItemModalText(); renderQuickCategoryChips();
    if (item && item.photo_path && !getPhotoUrl(item.photo_path)) ensureUrls([item.photo_path]);
    openModal($("modal-item"), item ? null : $("f-name"));
  }

  function releasePending() { if (pendingPhoto) { URL.revokeObjectURL(pendingPhoto.url); pendingPhoto = null; } }

  function closeItemModal() {
    if (itemBusy) return;
    releasePending(); removePhotoFlag = false; closeModal($("modal-item")); editing = null;
  }

  function setItemBusy(on) {
    itemBusy = on; lock($("item-save"), on, on ? "saving" : "save");
    ["item-cancel", "item-close", "item-delete", "photo-pick", "photo-remove"].forEach(function (id) { $(id).disabled = on; });
  }

  async function saveItem() {
    if (itemBusy || compressing) return;
    clearFieldErrors();
    var name = cleanText($("f-name").value).replace(/\s+/g, " ").trim();
    var category = cleanText($("f-category").value).replace(/\s+/g, " ").trim();
    var note = cleanText($("f-note").value, true).trim();
    var price = parsePrice($("f-price").value), ok = true;
    if (!name) { fieldError("name", "errRequiredName"); ok = false; } else if (name.length > 120) { fieldError("name", "errNameLong"); ok = false; }
    if (isNaN(price)) { fieldError("price", "errPrice"); ok = false; }
    if (category.length > 60) { fieldError("category", "errCategoryLong"); ok = false; }
    if (note.length > 500) { fieldError("note", "errNoteLong"); ok = false; }
    if (!ok) { var firstBad = document.querySelector("#item-form [aria-invalid=true]"); if (firstBad) firstBad.focus(); return; }

    setItemBusy(true); var newPath = null;
    try {
      if (pendingPhoto) {
        $("photo-status").textContent = t("uploading");
        newPath = "items/" + uuid() + ".jpg";
        var up = await client.storage.from(BUCKET).upload(newPath, pendingPhoto.blob, { contentType: "image/jpeg", upsert: false, cacheControl: "3600" });
        if (up.error) { newPath = null; var ue = new Error("upload"); ue.cause = up.error; ue.upload = true; throw ue; }
      }
      var oldPath = editing ? editing.photo_path : null;
      var photoPath = pendingPhoto ? newPath : (removePhotoFlag ? null : oldPath);
      var payload = { name: name, price: price, category: category, note: note, photo_path: photoPath };
      var res = editing ? await client.from("items").update(payload).eq("id", editing.id).select() : await client.from("items").insert(payload).select();
      if (res.error) throw res.error;
      if (!res.data || !res.data.length) throw new Error("no-row");

      res.data.forEach(upsertItem);
      if (oldPath && oldPath !== photoPath) {
        sigCache.delete(oldPath);
        client.storage.from(BUCKET).remove([oldPath]).catch(function () {});
      }
      if (photoPath && newPath) {
        urlCache.delete(photoPath);
        sigCache.delete(photoPath);
      }

      refreshCategoryControls(); renderAll(); ensureAllUrls();
      itemBusy = false; setItemBusy(false); closeItemModal(); toast(t("toastSaved"), false);
    } catch (err) {
      if (newPath) client.storage.from(BUCKET).remove([newPath]).catch(function () {});
      $("item-error").textContent = errText(err && err.upload ? err.cause : err, "errSave");
      show($("item-error"), true); setItemBusy(false);
    } finally { $("photo-status").textContent = ""; }
  }

  function openConfirm() {
    if (!editing) return;
    $("confirm-body").textContent = t("confirmDeleteBody", { name: editing.name });
    show($("confirm-error"), false); openModal($("modal-confirm"), $("confirm-cancel"));
  }

  function closeConfirm() { if (!confirmBusy) closeModal($("modal-confirm")); }

  async function deleteItem() {
    if (confirmBusy || !editing) return;
    var it = editing; confirmBusy = true;
    lock($("confirm-ok"), true, "deleting"); $("confirm-cancel").disabled = true; show($("confirm-error"), false);
    try {
      var res = await client.from("items").delete().eq("id", it.id).select("id");
      if (res.error) throw res.error;
      items.delete(it.id); selectedIds.delete(it.id); visualScores.delete(it.id);
      if (it.photo_path) {
        sigCache.delete(it.photo_path);
        client.storage.from(BUCKET).remove([it.photo_path]).catch(function () {});
      }
      refreshCategoryControls(); renderAll();
      confirmBusy = false; lock($("confirm-ok"), false, "delete"); $("confirm-cancel").disabled = false;
      closeModal($("modal-confirm")); closeItemModal(); toast(t("toastDeleted"), false);
    } catch (err) {
      $("confirm-error").textContent = errText(err, "errDelete"); show($("confirm-error"), true);
      confirmBusy = false; lock($("confirm-ok"), false, "delete"); $("confirm-cancel").disabled = false;
    }
  }

  function handleSession(session) {
    if (session && session.user) { if (userId === session.user.id) return; enterApp(session.user.id); }
    else if (userId !== null || $("view-app").hidden) {
      var wasIn = userId !== null; leaveApp(); showView("login"); if (wasIn) $("login-email").focus();
    }
  }

  function enterApp(id) {
    userId = id; items = new Map(); clearSelection(); clearVisualSearch(); stopLiveCamera(); setSidebarOpen(false);
    loaded = false; loadFailed = false; filterCategoryVal = ""; sortVal = "newest";
    categoryNamesCache = []; hasUncategorizedCache = false; urlCache.clear(); urlRetried.clear(); sigCache.clear();
    $("search").value = ""; renderThemeDropdown(); renderSortDropdown(); refreshCategoryControls();
    showView("app"); setSync("connecting"); loadItems(); startRealtime();
  }

  function leaveApp() {
    stopRealtime(); stopLiveCamera(); loadSeq++; userId = null; items = new Map(); clearSelection(); clearVisualSearch(); setSidebarOpen(false);
    loaded = false; loading = false; loadFailed = false; urlCache.clear(); urlRetried.clear(); urlPending.clear(); sigCache.clear();
    editing = null; itemBusy = false; confirmBusy = false; importingCsv = false; pendingCsvPlan = null;
    releasePending(); closeAllModals(); show($("banner"), false); $("grid").replaceChildren();
    if ($("category-pills")) $("category-pills").replaceChildren(); $("login-password").value = "";
  }

  async function onLogin(e) {
    e.preventDefault(); var btn = $("login-submit"); if (btn.disabled) return;
    var email = $("login-email").value.trim(), pass = $("login-password").value, errBox = $("login-error");
    show(errBox, false);
    if (!email || !pass) { errBox.textContent = t("loginError"); show(errBox, true); return; }
    if (Date.now() < loginLockUntil) {
      var wait = Math.ceil((loginLockUntil - Date.now()) / 1000);
      errBox.textContent = window.I18N.getLang() === "id" ? "Terlalu banyak percobaan. Tunggu " + wait + " detik." : "Too many attempts. Wait " + wait + "s.";
      show(errBox, true); return;
    }
    lock(btn, true, "signingIn");
    try {
      var res = await client.auth.signInWithPassword({ email: email, password: pass });
      if (res.error) throw res.error;
      loginFails = 0;
      $("login-password").value = ""; handleSession(res.data.session);
    } catch (err) {
      if (++loginFails >= LOGIN_MAX_FAILS) { loginFails = 0; loginLockUntil = Date.now() + LOGIN_LOCK_MS; }
      var net = !navigator.onLine || /failed to fetch|networkerror|network request failed|load failed/i.test(String((err && err.message) || ""));
      errBox.textContent = net ? t("errNetwork") : t("loginError"); show(errBox, true);
    } finally { lock(btn, false, "signIn"); }
  }

  async function onSignOut() {
    var btn = $("btn-signout"); if (btn.disabled) return; btn.disabled = true;
    try { var res = await client.auth.signOut(); if (res.error) throw res.error; handleSession(null); toast(t("toastSignedOut"), false); }
    catch (err) { toast(errText(err, "errUnknown"), true); } finally { btn.disabled = false; }
  }

  function wire() {
    $("login-form").addEventListener("submit", onLogin);
    $("login-email").addEventListener("input", function () { show($("login-error"), false); });
    $("login-password").addEventListener("input", function () { show($("login-error"), false); });
    $("btn-signout").addEventListener("click", onSignOut);

    if ($("btn-sidebar")) {
      $("btn-sidebar").addEventListener("click", function (e) {
        e.stopPropagation();
        var sb = $("sidebar");
        setSidebarOpen(sb ? sb.classList.contains("is-collapsed") : true);
      });
    }
    if ($("sidebar-close")) $("sidebar-close").addEventListener("click", function () { setSidebarOpen(false); });
    if ($("sidebar-backdrop")) $("sidebar-backdrop").addEventListener("click", function () { setSidebarOpen(false); });
    if (overlayMq) {
      var onMq = function () { syncSidebarBackdrop(); repositionOpenDropdown(); };
      if (overlayMq.addEventListener) overlayMq.addEventListener("change", onMq);
      else if (overlayMq.addListener) overlayMq.addListener(onMq);
    }
    window.addEventListener("resize", syncAppbarHeight);
    window.addEventListener("orientationchange", function () { setTimeout(syncAppbarHeight, 150); });
    if (window.ResizeObserver && $("appbar")) new ResizeObserver(syncAppbarHeight).observe($("appbar"));
    if ($("sidebar")) {
      $("sidebar").addEventListener("mouseenter", function () { if (sidebarTimer) { clearTimeout(sidebarTimer); sidebarTimer = null; } });
      $("sidebar").addEventListener("mouseleave", function () { scheduleSidebarAutoClose(650); });
      $("sidebar").addEventListener("focusout", function () {
        setTimeout(function () { if (!isSidebarInteracting()) scheduleSidebarAutoClose(400); }, 50);
      });
    }

    if ($("btn-select-all")) $("btn-select-all").addEventListener("click", selectAllVisible);
    if ($("btn-clear-selection")) $("btn-clear-selection").addEventListener("click", clearSelection);
    if ($("btn-delete-selected")) $("btn-delete-selected").addEventListener("click", deleteSelectedItems);

    if ($("main")) {
      $("main").addEventListener("click", function (e) {
        if ((selectionMode || selectedIds.size > 0) && !e.target.closest("li[data-id], #selection-bar, button, input")) {
          clearSelection();
        }
      });
    }

    /* Live Camera & File Visual Search Listeners */
    if ($("btn-visual-search")) {
      $("btn-visual-search").addEventListener("click", openLiveCameraModal);
    }
    if ($("live-cam-close")) {
      $("live-cam-close").addEventListener("click", closeLiveCameraModal);
    }
    if ($("live-cam-snap")) {
      $("live-cam-snap").addEventListener("click", captureLiveFrameAndSearch);
    }
    if ($("live-cam-pick-file") && $("visual-search-input")) {
      $("live-cam-pick-file").addEventListener("click", function () {
        closeLiveCameraModal();
        if (!visualSearching) $("visual-search-input").click();
      });
    }
    if ($("visual-search-input")) {
      $("visual-search-input").addEventListener("change", async function () {
        var f = $("visual-search-input").files && $("visual-search-input").files[0];
        $("visual-search-input").value = "";
        if (f) await runVisualSearchWithFile(f);
      });
    }
    if ($("btn-visual-change")) {
      $("btn-visual-change").addEventListener("click", openLiveCameraModal);
    }
    if ($("btn-visual-clear")) {
      $("btn-visual-clear").addEventListener("click", clearVisualSearch);
    }

    $("search").addEventListener("input", function () {
      show($("search-clear"), $("search").value.length > 0);
      clearTimeout(searchTimer); searchTimer = setTimeout(renderAll, 120);
    });
    $("search-clear").addEventListener("click", function () { $("search").value = ""; renderAll(); $("search").focus(); });
    $("btn-clear-filters").addEventListener("click", function () {
      $("search").value = ""; filterCategoryVal = ""; renderCategoryDropdown(); syncCategoryPillsSelection(); clearVisualSearch();
    });
    $("banner-retry").addEventListener("click", function () { loadItems(); });

    if ($("btn-import-csv") && $("csv-input")) {
      $("btn-import-csv").addEventListener("click", function () { if (!importingCsv) { closeSidebarIfOverlay(); $("csv-input").click(); } });
      $("csv-input").addEventListener("change", async function () {
        var f = $("csv-input").files && $("csv-input").files[0];
        $("csv-input").value = "";
        if (f) await handleCsvFile(f);
      });
    }

    if ($("csv-dup-close")) $("csv-dup-close").addEventListener("click", closeCsvDupModal);
    if ($("csv-dup-cancel")) $("csv-dup-cancel").addEventListener("click", closeCsvDupModal);
    if ($("csv-dup-skip")) {
      $("csv-dup-skip").addEventListener("click", async function () {
        var plan = pendingCsvPlan; closeCsvDupModal(); await commitCsvPlan(plan, false);
      });
    }
    if ($("csv-dup-overwrite")) {
      $("csv-dup-overwrite").addEventListener("click", async function () {
        var plan = pendingCsvPlan; closeCsvDupModal(); await commitCsvPlan(plan, true);
      });
    }

    $("btn-add").addEventListener("click", function () { closeSidebarIfOverlay(); openItemModal(null); });

    $("grid").addEventListener("pointerdown", function (e) {
      if (e.pointerType !== "touch") return;
      var li = e.target.closest("li[data-id]");
      if (!li || e.target.closest("[data-action='edit']")) return;
      var id = li.getAttribute("data-id");
      longPressTriggered = false;
      pointerStart = { x: e.clientX, y: e.clientY };
      if (longPressTimer) clearTimeout(longPressTimer);
      longPressTimer = setTimeout(function () {
        longPressTriggered = true;
        toggleItemSelection(id, true);
      }, LONG_PRESS_MS);
    });

    $("grid").addEventListener("pointermove", function (e) {
      if (!longPressTimer || !pointerStart) return;
      if (Math.hypot(e.clientX - pointerStart.x, e.clientY - pointerStart.y) > 10) {
        clearTimeout(longPressTimer); longPressTimer = null;
      }
    });

    function cancelLongPress() {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
      pointerStart = null;
    }
    $("grid").addEventListener("pointerup", cancelLongPress);
    $("grid").addEventListener("pointercancel", cancelLongPress);
    /* suppress the Android long-press context menu while a long-press select is in flight */
    $("grid").addEventListener("contextmenu", function (e) {
      if (longPressTimer || longPressTriggered) e.preventDefault();
    });

    $("grid").addEventListener("click", function (e) {
      if (longPressTriggered) { longPressTriggered = false; e.preventDefault(); return; }
      var li = e.target.closest("li[data-id]");
      if (!li) return;
      var id = li.getAttribute("data-id"), it = items.get(id);
      if (!it) return;

      var actionEl = e.target.closest("[data-action]");
      if (actionEl && actionEl.getAttribute("data-action") === "edit") { openItemModal(it); return; }
      if (actionEl && actionEl.getAttribute("data-action") === "view" && !selectionMode && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        var url = getPhotoUrl(it.photo_path);
        if (!url) return;
        $("photo-view-img").src = url; $("photo-view-img").alt = it.name;
        openModal($("modal-photo"), $("photo-view-close"));
        return;
      }

      if (e.shiftKey) selectRangeTo(id);
      else if (e.ctrlKey || e.metaKey || selectionMode) toggleItemSelection(id);
    });

    $("photo-view-close").addEventListener("click", function () {
      closeModal($("modal-photo")); $("photo-view-img").removeAttribute("src");
    });

    $("item-form").addEventListener("submit", function (e) { e.preventDefault(); saveItem(); });
    $("item-close").addEventListener("click", closeItemModal);
    $("item-cancel").addEventListener("click", closeItemModal);
    $("item-delete").addEventListener("click", openConfirm);
    $("confirm-cancel").addEventListener("click", closeConfirm);
    $("confirm-ok").addEventListener("click", deleteItem);

    $("f-category").addEventListener("input", renderQuickCategoryChips);

    $("photo-pick").addEventListener("click", function () { $("photo-input").click(); });
    $("photo-remove").addEventListener("click", function () {
      releasePending(); removePhotoFlag = true; $("photo-status").textContent = ""; updatePhotoUI();
    });
    $("photo-input").addEventListener("change", async function () {
      var file = $("photo-input").files && $("photo-input").files[0];
      $("photo-input").value = "";
      if (!file) return;
      var status = $("photo-status");
      if (!isAllowedImage(file)) { status.textContent = t("errImageType"); return; }
      compressing = true; lock($("item-save"), true); status.textContent = t("compressing");
      try {
        var blob = await compressImage(file);
        releasePending(); pendingPhoto = { blob: blob, url: URL.createObjectURL(blob) };
        removePhotoFlag = false;
        status.textContent = formatKb(file.size) + " -> " + formatKb(blob.size);
        updatePhotoUI();
      } catch (err) { status.textContent = t("errImageRead"); }
      finally { compressing = false; if (!itemBusy) lock($("item-save"), false); }
    });

    [["f-name", "name"], ["f-price", "price"], ["f-category", "category"], ["f-note", "note"]].forEach(function (p) {
      $(p[0]).addEventListener("input", function () {
        var e = $("e-" + p[1]); e.textContent = ""; show(e, false); $(p[0]).removeAttribute("aria-invalid");
      });
    });

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") {
        if (liveStream) closeLiveCameraModal();   /* never keep the camera on in the background */
      } else if (userId && syncState !== "live") {
        loadItems({ silent: true });
      }
    });
    window.addEventListener("pagehide", stopLiveCamera);
    window.addEventListener("online", function () {
      if (userId && syncState !== "live") { setSync("connecting"); loadItems({ silent: true }); }
    });
    window.addEventListener("offline", function () { if (userId) setSync("off"); });

    window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); deferredInstall = e; show($("btn-install"), true); });
    window.addEventListener("appinstalled", function () { deferredInstall = null; show($("btn-install"), false); });
    $("btn-install").addEventListener("click", async function () {
      if (!deferredInstall) return;
      var p = deferredInstall; deferredInstall = null; show($("btn-install"), false);
      try { await p.prompt(); await p.userChoice; } catch (e) {}
    });
  }

  function registerSW() {
    if (!("serviceWorker" in navigator)) return;
    var h = location.hostname;
    if (location.protocol !== "https:" && h !== "localhost" && h !== "127.0.0.1") return;
    window.addEventListener("load", function () {
      var hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener("controllerchange", function () {
        if (!hadController) { hadController = true; return; }   /* first install claiming the page */
        if (updateNoticeShown) return;
        updateNoticeShown = true;
        toast(window.I18N.getLang() === "id" ? "Versi baru siap. Muat ulang untuk memperbarui." : "New version ready. Reload to update.", false);
      });
      /* Relative URL + default scope = the folder this page is in (works under /Price_Catalog/). */
      navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(function (reg) {
        reg.update().catch(function () {});
        document.addEventListener("visibilitychange", function () {
          if (document.visibilityState === "visible") reg.update().catch(function () {});
        });
      }).catch(function () {});
    });
  }

  async function boot() {
    loadSavedTheme();
    initLanguage();
    registerSW();
    var url = String(cfg.SUPABASE_URL || ""), key = String(cfg.SUPABASE_ANON_KEY || "");
    if (!/^https:\/\//.test(url) || /YOUR-PROJECT-REF/i.test(url) || !key || /YOUR-ANON/i.test(key)) return fatal("errConfig");
    if (looksLikeSecretKey(key)) {
      try { console.error("config.js contains a secret/service_role key. Use only the anon/publishable key and rotate this one."); } catch (e) {}
      return fatal("errConfig");
    }
    if (!window.supabase || typeof window.supabase.createClient !== "function") return fatal("errLibrary");
    wire(); setSync("connecting");
    client = window.supabase.createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
    client.auth.onAuthStateChange(function (event, session) { setTimeout(function () { handleSession(session); }, 0); });
    try { var res = await client.auth.getSession(); handleSession(res && res.data ? res.data.session : null); }
    catch (e) { handleSession(null); }
  }

  boot();
})();