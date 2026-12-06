// Formal Papers & PaperLib — Interactive TreeDB WASM + OPFS Search Frontend
"use strict";

(() => {
  const STORE_NAME = "formal-papers-v1";
  const DEFAULT_PACK_URL = "./release/formal-papers-treedb.tar.gz";
  const MANIFEST_URL = "./release/manifest.json";
  const GITHUB_REPO_URL = "https://github.com/snissn/formal-papers";
  const GITHUB_RELEASE_TAG_URL = `${GITHUB_REPO_URL}/releases/tag/treedb-index-latest`;
  const GITHUB_RELEASE_API = "https://api.github.com/repos/snissn/formal-papers/releases/tags/treedb-index-latest";
  const PAGE_SIZE = 25;
  const SOURCE_CONTEXT_LINES = 25;
  const MAX_SOURCE_CACHE = 25;

  const $ = id => document.getElementById(id);

  const dom = {
    body: document.body,
    brandReset: $("brand-reset"),
    headerReleaseLink: $("header-release-link"),
    statusPill: $("status-pill"),
    resyncBtn: $("resync-btn"),
    searchForm: $("search-form"),
    searchInput: $("search-input"),
    searchClear: $("search-clear"),
    hydrationPanel: $("hydration-panel"),
    hydrationLabel: $("hydration-label"),
    hydrationMeta: $("hydration-meta"),
    hydrationBar: $("hydration-bar"),
    statTray: $("stat-tray"),
    statDecls: $("stat-decls"),
    statFiles: $("stat-files"),
    statAreas: $("stat-areas"),
    statMegas: $("stat-megas"),
    statCommit: $("stat-commit"),
    statRelease: $("stat-release"),
    errorBanner: $("error-banner"),
    errorCode: $("error-code"),
    errorTitle: $("error-title"),
    errorMessage: $("error-message"),
    errorRetryBtn: $("error-retry-btn"),
    errorClearBtn: $("error-clear-btn"),
    facetRail: $("facet-rail"),
    resetFiltersBtn: $("reset-filters-btn"),
    sortSelect: $("sort-select"),
    toggleMega: $("toggle-mega"),
    toggleCarriers: $("toggle-carriers"),
    countMega: $("count-mega"),
    countCarriers: $("count-carriers"),
    kindFacets: $("kind-facets"),
    areaFacets: $("area-facets"),
    resultsCount: $("results-count"),
    resultsTiming: $("results-timing"),
    activeFilterPills: $("active-filter-pills"),
    mobileFilterToggle: $("mobile-filter-toggle"),
    resultsList: $("results-list"),
    emptyState: $("empty-state"),
    emptyClearBtn: $("empty-clear-btn"),
    loadMoreWrap: $("load-more-wrap"),
    loadMoreBtn: $("load-more-btn"),
    drawerBackdrop: $("drawer-backdrop"),
    drawer: $("inspector-drawer"),
    drawerClose: $("drawer-close"),
    drawerBadges: $("drawer-badges"),
    drawerTitle: $("drawer-title"),
    drawerBreadcrumb: $("drawer-breadcrumb"),
    drawerImportCode: $("drawer-import-code"),
    drawerCopyImport: $("drawer-copy-import"),
    drawerGithubLink: $("drawer-github-link"),
    drawerSignature: $("drawer-signature"),
    drawerDocSection: $("drawer-doc-section"),
    drawerDocstring: $("drawer-docstring"),
    drawerRefsSection: $("drawer-refs-section"),
    drawerRefsList: $("drawer-refs-list"),
    drawerSourceFile: $("drawer-source-file"),
    drawerSourceStatus: $("drawer-source-status"),
    drawerSourceCode: $("drawer-source-code"),
    drawerSiblingsCount: $("drawer-siblings-count"),
    drawerSiblingsList: $("drawer-siblings-list"),
    opfsInspectorBtn: $("opfs-inspector-btn"),
    opfsBtnLabel: $("opfs-btn-label"),
    opfsBackdrop: $("opfs-backdrop"),
    opfsModal: $("opfs-modal"),
    opfsModeEyebrow: $("opfs-mode-eyebrow"),
    opfsClose: $("opfs-close"),
    opfsKpiCached: $("opfs-kpi-cached"),
    opfsKpiCachedSub: $("opfs-kpi-cached-sub"),
    opfsKpiHitrate: $("opfs-kpi-hitrate"),
    opfsKpiHitrateSub: $("opfs-kpi-hitrate-sub"),
    opfsKpiNet: $("opfs-kpi-net"),
    opfsKpiNetSub: $("opfs-kpi-net-sub"),
    opfsKpiQuota: $("opfs-kpi-quota"),
    opfsKpiQuotaSub: $("opfs-kpi-quota-sub"),
    opfsBlockSizeLabel: $("opfs-block-size-label"),
    opfsSegments: $("opfs-segments"),
    opfsPieceTooltip: $("opfs-piece-tooltip"),
    opfsEvictColdestBtn: $("opfs-evict-coldest-btn"),
    opfsClearVlogBtn: $("opfs-clear-vlog-btn"),
    opfsWipeAllBtn: $("opfs-wipe-all-btn"),
    opfsIoCount: $("opfs-io-count"),
    opfsIoTbody: $("opfs-io-tbody")
  };

  // Application state
  const state = {
    ready: false,
    cached: false,
    hydrating: false,
    cacheMode: "full-pack",
    cacheStatus: null,
    rangeEvents: [],
    lastRangeTelemetry: null,
    quotaEstimate: null,
    opfsOpen: false,
    opfsBusy: false,
    manifest: null,
    releaseInfo: null,
    allAreas: [],
    allKinds: [],
    query: "",
    area: "",
    kind: "",
    megaOnly: false,
    carriersOnly: false,
    sort: "relevance",
    offset: 0,
    hits: [],
    total: 0,
    facets: null,
    lastElapsedMs: null,
    selectedIndex: -1,
    activeDecl: null,
    drawerOpen: false
  };

  const MAX_RANGE_EVENTS = 25;
  const sourceCache = new Map();
  let worker = null;
  let nextRpcId = 1;
  const pendingRpcs = new Map();
  let searchSeq = 0;
  let searchTimer = null;
  let inspectSeq = 0;
  let recentFadeTimer = null;
  let fetchFlashTimer = null;

  function syncDebugState() {
    window.__formalPapersState = {
      ready: state.ready,
      cached: state.cached,
      cacheMode: state.cacheMode,
      cacheStatus: state.cacheStatus,
      total: state.total,
      hitsCount: state.hits.length,
      lastElapsedMs: state.lastElapsedMs,
      lastRangeTelemetry: state.lastRangeTelemetry,
      manifest: state.manifest
    };
  }

  // --- Worker RPC Client ---

  function resetWorker() {
    if (worker) {
      worker.terminate();
      worker = null;
    }
    for (const [, p] of pendingRpcs) {
      p.reject(new Error("Worker restarted"));
    }
    pendingRpcs.clear();
  }

  function getWorker() {
    if (worker) return worker;
    worker = new Worker("./worker.js");
    worker.onmessage = e => {
      const msg = e.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "progress") {
        handleHydrationProgress(msg);
        return;
      }
      if (msg.type === "range_event") {
        handleRangeEvent(msg);
        return;
      }
      if (msg.type === "cache_status") {
        handleCacheStatusPush(msg.status);
        return;
      }
      const entry = pendingRpcs.get(msg.id);
      if (!entry) return;
      pendingRpcs.delete(msg.id);
      if (msg.error) {
        entry.reject(Object.assign(new Error(msg.error), { code: msg.code || "WORKER_ERROR" }));
      } else {
        entry.resolve(msg.value);
      }
    };
    worker.onerror = err => {
      const e = Object.assign(new Error(err?.message || "Web Worker crashed"), { code: "WORKER_ERROR" });
      for (const [, p] of pendingRpcs) p.reject(e);
      pendingRpcs.clear();
    };
    return worker;
  }

  function rpc(payload) {
    const id = nextRpcId++;
    const w = getWorker();
    return new Promise((resolve, reject) => {
      pendingRpcs.set(id, { resolve, reject });
      w.postMessage({ id, ...payload });
    });
  }

  // --- Formatting Helpers ---

  function formatInt(n) {
    if (typeof n !== "number" || !Number.isFinite(n)) return "0";
    return n.toLocaleString("en-US");
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatIEC(bytes, digits = 1) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(digits)} KiB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(digits)} MiB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }

  function formatMiBValue(bytes, digits = 1) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0";
    return (bytes / (1024 * 1024)).toFixed(digits);
  }

  function formatBlockRangeMiB(offset, bytes) {
    const startMiB = offset / (1024 * 1024);
    const endMiB = (offset + bytes) / (1024 * 1024);
    return `${startMiB.toFixed(2)}\u2013${endMiB.toFixed(2)} MiB`;
  }

  function formatEventTime(ts) {
    const d = new Date(ts || Date.now());
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    const ms = String(d.getMilliseconds()).padStart(3, "0");
    return `${hh}:${mm}:${ss}.${ms}`;
  }

  function shortSegmentName(segPath) {
    const parts = String(segPath || "").split("/");
    return parts[parts.length - 1] || String(segPath || "");
  }

  function formatMs(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
    return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`;
  }

  function shortSha(sha) {
    return typeof sha === "string" && sha.length >= 7 ? sha.slice(0, 7) : (sha || "main");
  }

  function normalizeRefUrl(ref) {
    const raw = ref?.uri || ref?.url || ref?.doi || "";
    if (!raw) return "";
    if (/^https?:\/\//i.test(raw)) return raw;
    if (/^10\.\d{4,9}\//.test(raw)) return `https://doi.org/${raw}`;
    if (/^doi:/i.test(raw)) return `https://doi.org/${raw.slice(4).trim()}`;
    return "";
  }

  function appendHighlightedText(container, text, query) {
    const str = String(text || "");
    const tokens = String(query || "")
      .trim()
      .split(/\s+/)
      .filter(t => t.length >= 2)
      .slice(0, 8);
    if (!tokens.length || !str) {
      container.textContent = str;
      return;
    }
    const escaped = tokens.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const re = new RegExp(`(${escaped.join("|")})`, "gi");
    const parts = str.split(re);
    container.textContent = "";
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      if (i % 2 === 1) {
        const mark = document.createElement("mark");
        mark.textContent = parts[i];
        container.appendChild(mark);
      } else {
        container.appendChild(document.createTextNode(parts[i]));
      }
    }
  }

  function makeBadge(text, className) {
    const span = document.createElement("span");
    span.className = `badge ${className || ""}`.trim();
    span.textContent = text;
    return span;
  }

  // --- Status & Error UI ---

  function setStatus(text, kind = "syncing") {
    dom.statusPill.textContent = text;
    dom.statusPill.className = `status-pill status-pill--${kind} tabular`;
  }

  function showError(code, message) {
    dom.body.dataset.appState = "error";
    dom.errorCode.textContent = code || "INDEX ERROR";
    if (code === "OPFS_UNAVAILABLE") {
      dom.errorTitle.textContent = "Browser OPFS storage is unavailable";
    } else if (code === "QUOTA_EXCEEDED") {
      dom.errorTitle.textContent = "Browser storage quota exceeded";
    } else if (code === "OPFS_BUSY") {
      dom.errorTitle.textContent = "Index is open in another tab";
    } else {
      dom.errorTitle.textContent = "Unable to load TreeDB index";
    }
    dom.errorMessage.textContent = message;
    dom.errorBanner.hidden = false;
    dom.hydrationPanel.hidden = true;
    setStatus("Error", "error");
    syncDebugState();
  }

  function hideError() {
    dom.errorBanner.hidden = true;
  }

  function handleHydrationProgress(msg) {
    dom.hydrationPanel.hidden = false;
    dom.statTray.hidden = true;
    if (msg.phase === "downloading") {
      dom.hydrationLabel.textContent = msg.mode === "lazy-range"
        ? "Downloading TreeDB B+Tree index\u2026"
        : "Downloading TreeDB index pack\u2026";
      if (msg.total > 0) {
        const pct = Math.min(92, Math.max(4, Math.round((msg.loaded / msg.total) * 80)));
        dom.hydrationBar.style.width = `${pct}%`;
        dom.hydrationMeta.textContent = `${formatBytes(msg.loaded)} / ${formatBytes(msg.total)}`;
      } else {
        dom.hydrationBar.style.width = "35%";
        dom.hydrationMeta.textContent = msg.loaded > 0 ? formatBytes(msg.loaded) : "Streaming\u2026";
      }
      setStatus("Downloading\u2026", "syncing");
    } else if (msg.phase === "extracting") {
      dom.hydrationLabel.textContent = "Streaming archive into browser OPFS\u2026";
      if (msg.total > 0) {
        const pct = Math.min(95, Math.max(20, Math.round((msg.loaded / msg.total) * 90)));
        dom.hydrationBar.style.width = `${pct}%`;
        dom.hydrationMeta.textContent = `${formatBytes(msg.loaded)} / ${formatBytes(msg.total)} \u00b7 ${formatInt(msg.files)} files`;
      } else {
        dom.hydrationBar.style.width = "78%";
        dom.hydrationMeta.textContent = `${formatInt(msg.files)} files unpacked`;
      }
      setStatus("Unpacking OPFS\u2026", "syncing");
    } else if (msg.phase === "opening") {
      dom.hydrationLabel.textContent = msg.cached
        ? "Opening cached TreeDB index from OPFS\u2026"
        : "Opening TreeDB WASM engine\u2026";
      dom.hydrationBar.style.width = "96%";
      dom.hydrationMeta.textContent = msg.cached ? "OPFS cache hit" : "Initializing B+Tree";
      setStatus("Opening TreeDB\u2026", "syncing");
    }
  }

  // --- Manifest & Best-Effort GitHub Release Metadata ---

  async function loadPrimaryManifest() {
    const params = new URLSearchParams(window.location.search);
    const packOverride = params.get("pack");
    const resp = await fetch(MANIFEST_URL, { cache: "no-cache" });
    if (!resp.ok) {
      throw Object.assign(
        new Error(`Failed to fetch ${MANIFEST_URL} (HTTP ${resp.status}). Make sure the index pack has been built and published.`),
        { code: "MANIFEST_ERROR" }
      );
    }
    const manifest = await resp.json();
    const packUrl = packOverride || manifest.pack_url || (manifest.pack_file ? `./release/${manifest.pack_file}` : DEFAULT_PACK_URL);
    const sha256 = manifest.pack_sha256 || manifest.sha256 || "";
    const forceFullPack = Boolean(packOverride);
    const metaUrl = manifest.meta_url || (manifest.meta_file ? `./release/${manifest.meta_file}` : "");
    const metaSha256 = manifest.meta_sha256 || "";
    const metaBytes = Number(manifest.meta_bytes) || 0;
    const blockSize = Number(manifest.block_size) || 131072;
    const remoteSegments = Array.isArray(manifest.remote_segments) ? manifest.remote_segments : [];
    return {
      manifest,
      packUrl,
      sha256,
      forceFullPack,
      metaUrl,
      metaSha256,
      metaBytes,
      blockSize,
      remoteSegments
    };
  }

  async function enrichFromGitHubReleaseBestEffort() {
    // Strictly best-effort: silently degrades on HTTP 403 rate limit or offline
    // with zero console errors.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const resp = await fetch(GITHUB_RELEASE_API, {
        headers: { Accept: "application/vnd.github+json" },
        signal: controller.signal
      });
      if (!resp.ok) return;
      const data = await resp.json();
      if (!data || typeof data !== "object") return;
      state.releaseInfo = data;
      if (data.html_url) {
        dom.headerReleaseLink.href = data.html_url;
        dom.statRelease.href = data.html_url;
      }
      if (data.published_at) {
        const dt = new Date(data.published_at);
        if (!Number.isNaN(dt.getTime())) {
          dom.statRelease.title = `Published ${dt.toLocaleString()}`;
        }
      }
    } catch (_) {
      // Intentionally silent on offline/403/CORS/timeout.
    } finally {
      clearTimeout(timer);
    }
  }

  function renderManifestStats(manifest) {
    if (!manifest) return;
    dom.statDecls.textContent = formatInt(manifest.total_decls || 0);
    dom.statFiles.textContent = formatInt(manifest.total_files || 0);
    const areaCount = Array.isArray(manifest.areas) ? manifest.areas.length : state.allAreas.length;
    dom.statAreas.textContent = formatInt(areaCount);
    dom.statMegas.textContent = formatInt(manifest.megatheorem_count || 0);

    const commit = manifest.commit_sha || "";
    dom.statCommit.textContent = shortSha(commit);
    dom.statCommit.href = commit ? `${GITHUB_REPO_URL}/commit/${commit}` : GITHUB_REPO_URL;
    dom.statRelease.href = state.releaseInfo?.html_url || GITHUB_RELEASE_TAG_URL;

    dom.hydrationPanel.hidden = true;
    dom.statTray.hidden = false;
  }

  // --- Hydration Lifecycle ---

  async function hydrateAndBoot({ force = false } = {}) {
    if (state.hydrating) return;
    state.hydrating = true;
    state.ready = false;
    dom.body.dataset.appState = "hydrating";
    dom.resyncBtn.disabled = true;
    dom.searchInput.disabled = true;
    hideError();
    dom.hydrationPanel.hidden = false;
    dom.statTray.hidden = true;
    dom.hydrationLabel.textContent = force ? "Re-syncing latest index pack\u2026" : "Checking local OPFS cache\u2026";
    dom.hydrationBar.style.width = "10%";
    dom.hydrationMeta.textContent = "";
    setStatus("Syncing\u2026", "syncing");

    const t0 = performance.now();
    try {
      const {
        manifest: fileManifest,
        packUrl,
        sha256,
        forceFullPack,
        metaUrl,
        metaSha256,
        metaBytes,
        blockSize,
        remoteSegments
      } = await loadPrimaryManifest();
      const hydrateRes = await rpc({
        op: "hydrate",
        store: STORE_NAME,
        packUrl,
        sha256,
        forceFullPack,
        metaUrl,
        metaSha256,
        metaBytes,
        blockSize,
        remoteSegments,
        force
      });

      const statsRes = await rpc({ op: "stats" });
      const mergedManifest = Object.assign({}, fileManifest, hydrateRes?.manifest || {}, statsRes?.manifest || {});
      state.manifest = mergedManifest;
      state.cached = !!hydrateRes?.cached;
      state.cacheMode = hydrateRes?.mode || "full-pack";
      if (hydrateRes?.cacheStatus) {
        state.cacheStatus = hydrateRes.cacheStatus;
      }
      state.allAreas = Array.isArray(statsRes?.areas) ? statsRes.areas : [];
      state.allKinds = Array.isArray(statsRes?.kinds) ? statsRes.kinds : [];
      state.ready = true;
      dom.body.dataset.appState = "ready";

      const bootMs = performance.now() - t0;
      renderManifestStats(mergedManifest);
      updateOpfsTriggerMeter();
      dom.searchInput.disabled = false;
      dom.resyncBtn.disabled = false;
      const modeLabel = state.cacheMode === "lazy-range"
        ? (state.cached ? "Index Cached" : "Index Ready")
        : (state.cached ? "OPFS Cached" : "OPFS Synced");
      setStatus(`${modeLabel} \u00b7 ${formatMs(bootMs)}`, "ready");

      syncDebugState();
      await runSearch({ resetOffset: true });
      // Non-blocking best-effort enrichment
      enrichFromGitHubReleaseBestEffort();
    } catch (err) {
      dom.resyncBtn.disabled = false;
      showError(err?.code || "WORKER_ERROR", err?.message || String(err));
    } finally {
      state.hydrating = false;
    }
  }

  // --- Search & Facets ---

  function hasActiveFilters() {
    return Boolean(state.area || state.kind || state.megaOnly || state.carriersOnly || state.sort !== "relevance");
  }

  function updateClearButton() {
    dom.searchClear.hidden = state.query.length === 0;
  }

  function syncUrlQuery() {
    try {
      const url = new URL(window.location.href);
      if (state.query) url.searchParams.set("q", state.query);
      else url.searchParams.delete("q");
      window.history.replaceState(null, "", url.toString());
    } catch (_) {
      // Ignore history errors in restricted origins.
    }
  }

  async function runSearch({ resetOffset = true } = {}) {
    if (!state.ready) return;
    if (resetOffset) {
      state.offset = 0;
      state.selectedIndex = -1;
    }
    const seq = ++searchSeq;
    const t0 = performance.now();

    try {
      const res = await rpc({
        op: "search",
        q: state.query,
        area: state.area,
        kind: state.kind,
        megaOnly: state.megaOnly,
        carriersOnly: state.carriersOnly,
        sort: state.sort,
        limit: PAGE_SIZE,
        offset: state.offset
      });
      if (seq !== searchSeq) return; // Latest-request-wins

      const elapsedMs = typeof res?.elapsedMs === "number" ? res.elapsedMs : (performance.now() - t0);
      const hits = Array.isArray(res?.hits) ? res.hits : [];
      state.total = typeof res?.total === "number" ? res.total : hits.length;
      state.facets = res?.facets || null;
      state.lastElapsedMs = elapsedMs;
      state.lastRangeTelemetry = res?.rangeTelemetry || null;
      state.hits = resetOffset ? hits : state.hits.concat(hits);

      setStatus(
        `${state.cached ? "OPFS Cached" : "OPFS Ready"} \u00b7 ${formatMs(elapsedMs)}`,
        "ready"
      );

      renderFacets();
      renderActivePills();
      renderResults(resetOffset);
      syncDebugState();
    } catch (err) {
      if (seq !== searchSeq) return;
      showError(err?.code || "SEARCH_ERROR", err?.message || String(err));
    }
  }

  function scheduleSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      syncUrlQuery();
      runSearch({ resetOffset: true });
    }, 20);
  }

  function renderFacets() {
    dom.resetFiltersBtn.hidden = !hasActiveFilters();
    dom.sortSelect.value = state.sort;
    dom.toggleMega.checked = state.megaOnly;
    dom.toggleCarriers.checked = state.carriersOnly;

    const facets = state.facets || {};
    dom.countMega.textContent = formatInt(facets.megatheorems ?? state.manifest?.megatheorem_count ?? 0);
    dom.countCarriers.textContent = formatInt(facets.carriers ?? 0);

    // Declaration kinds
    const kindItems = Array.isArray(facets.kinds) && facets.kinds.length > 0 ? facets.kinds : state.allKinds;
    dom.kindFacets.textContent = "";
    for (const item of kindItems) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "facet-chip" + (state.kind === item.name ? " is-active" : "");
      btn.setAttribute("aria-pressed", String(state.kind === item.name));

      const label = document.createElement("span");
      label.textContent = item.name;
      const cnt = document.createElement("span");
      cnt.className = "facet-chip-count tabular";
      cnt.textContent = formatInt(item.count);
      btn.append(label, cnt);

      btn.addEventListener("click", () => {
        state.kind = state.kind === item.name ? "" : item.name;
        runSearch({ resetOffset: true });
      });
      dom.kindFacets.appendChild(btn);
    }

    // Mathematical areas (show live counts from facets, preserving full list)
    const facetAreaMap = new Map();
    if (Array.isArray(facets.areas)) {
      for (const a of facets.areas) facetAreaMap.set(a.name, a.count);
    }
    const baseAreas = state.allAreas.length > 0 ? state.allAreas : (facets.areas || []);
    const mergedAreas = baseAreas
      .map(a => ({ name: a.name, count: facetAreaMap.has(a.name) ? facetAreaMap.get(a.name) : 0 }))
      .sort((a, b) => {
        if (a.name === state.area) return -1;
        if (b.name === state.area) return 1;
        if (b.count !== a.count) return b.count - a.count;
        return a.name.localeCompare(b.name);
      });

    dom.areaFacets.textContent = "";
    for (const item of mergedAreas) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "area-btn" + (state.area === item.name ? " is-active" : "");
      btn.setAttribute("aria-pressed", String(state.area === item.name));

      const nameSpan = document.createElement("span");
      nameSpan.className = "area-btn-name";
      nameSpan.textContent = item.name;
      nameSpan.title = item.name;

      const countSpan = document.createElement("span");
      countSpan.className = "facet-count tabular";
      countSpan.textContent = formatInt(item.count);

      btn.append(nameSpan, countSpan);
      btn.addEventListener("click", () => {
        state.area = state.area === item.name ? "" : item.name;
        runSearch({ resetOffset: true });
      });
      dom.areaFacets.appendChild(btn);
    }
  }

  function renderActivePills() {
    dom.activeFilterPills.textContent = "";
    const pills = [];
    if (state.area) pills.push({ label: `Area: ${state.area}`, clear: () => { state.area = ""; } });
    if (state.kind) pills.push({ label: `Kind: ${state.kind}`, clear: () => { state.kind = ""; } });
    if (state.megaOnly) pills.push({ label: "Megatheorems", clear: () => { state.megaOnly = false; } });
    if (state.carriersOnly) pills.push({ label: "Carriers", clear: () => { state.carriersOnly = false; } });

    for (const p of pills) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "active-pill";
      btn.textContent = `${p.label} \u00d7`;
      btn.addEventListener("click", () => {
        p.clear();
        runSearch({ resetOffset: true });
      });
      dom.activeFilterPills.appendChild(btn);
    }
  }

  function buildResultCard(hit, index) {
    const card = document.createElement("article");
    card.className = "result-card" + (index === state.selectedIndex ? " is-selected" : "");
    card.setAttribute("role", "option");
    card.setAttribute("aria-selected", String(index === state.selectedIndex));
    card.tabIndex = 0;
    card.dataset.index = String(index);

    const top = document.createElement("div");
    top.className = "card-top";

    const badges = document.createElement("div");
    badges.className = "card-badges";
    const kindKey = String(hit.kind || "decl").toLowerCase();
    badges.appendChild(makeBadge(hit.kind || "decl", `badge--kind-${kindKey}`));
    if (hit.mega) {
      badges.appendChild(makeBadge("megatheorem", "badge--mega"));
    }
    if (Array.isArray(hit.refs) && hit.refs.length > 0) {
      const n = hit.refs.length;
      badges.appendChild(makeBadge(`${n} citation${n === 1 ? "" : "s"}`, "badge--refs"));
    }
    top.appendChild(badges);

    if (hit.line) {
      const loc = document.createElement("span");
      loc.className = "card-location tabular";
      loc.textContent = `L${hit.line}`;
      top.appendChild(loc);
    }

    const nameEl = document.createElement("h3");
    nameEl.className = "card-name";
    appendHighlightedText(nameEl, hit.name || hit.short || "", state.query);

    const crumb = document.createElement("p");
    crumb.className = "card-breadcrumb";
    const crumbParts = [hit.area, hit.subarea, hit.module].filter(Boolean);
    crumb.textContent = crumbParts.join(" \u00b7 ");

    card.append(top, nameEl, crumb);

    if (hit.sig) {
      const sigPre = document.createElement("pre");
      sigPre.className = "card-sig";
      sigPre.textContent = hit.sig;
      card.appendChild(sigPre);
    }

    if (hit.doc) {
      const docP = document.createElement("p");
      docP.className = "card-doc";
      appendHighlightedText(docP, hit.doc, state.query);
      card.appendChild(docP);
    }

    card.addEventListener("click", () => {
      setSelectedIndex(index, false);
      openInspector(hit);
    });
    card.addEventListener("keydown", e => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setSelectedIndex(index, false);
        openInspector(hit);
      }
    });

    return card;
  }

  function formatTimingLine() {
    if (state.lastElapsedMs === null) return "";
    const base = `in ${formatMs(state.lastElapsedMs)} \u00b7 TreeDB WASM`;
    if (state.cacheMode !== "lazy-range") {
      return `${base} OPFS`;
    }
    const tele = state.lastRangeTelemetry;
    if (!tele) return `${base} \u00b7 Index local`;
    const parts = [base];
    if (tele.misses > 0) {
      parts.push(`${formatInt(tele.misses)} Range ${tele.misses === 1 ? "fetch" : "fetches"}`);
    }
    if (tele.hits > 0) {
      parts.push(`${formatInt(tele.hits)} OPFS ${tele.hits === 1 ? "hit" : "hits"}`);
    }
    if (tele.misses === 0 && tele.hits === 0) {
      parts.push("Index local");
    }
    return parts.join(" \u00b7 ");
  }

  function renderResults(resetOffset) {
    const noun = state.total === 1 ? "result" : "results";
    dom.resultsCount.textContent = `${formatInt(state.total)} ${noun}`;
    dom.resultsTiming.textContent = formatTimingLine();

    if (resetOffset) {
      dom.resultsList.textContent = "";
    }

    if (state.hits.length === 0) {
      dom.emptyState.hidden = false;
      dom.loadMoreWrap.hidden = true;
      return;
    }

    dom.emptyState.hidden = true;
    const startIdx = resetOffset ? 0 : dom.resultsList.children.length;
    const frag = document.createDocumentFragment();
    for (let i = startIdx; i < state.hits.length; i++) {
      frag.appendChild(buildResultCard(state.hits[i], i));
    }
    dom.resultsList.appendChild(frag);

    const remaining = state.total - state.hits.length;
    if (remaining > 0) {
      dom.loadMoreWrap.hidden = false;
      dom.loadMoreBtn.textContent = `Load more (${formatInt(remaining)} remaining)`;
    } else {
      dom.loadMoreWrap.hidden = true;
    }
  }

  function setSelectedIndex(idx, scrollIntoView = true) {
    if (state.hits.length === 0) {
      state.selectedIndex = -1;
      return;
    }
    const clamped = Math.max(0, Math.min(state.hits.length - 1, idx));
    const prev = dom.resultsList.children[state.selectedIndex];
    if (prev) {
      prev.classList.remove("is-selected");
      prev.setAttribute("aria-selected", "false");
    }
    state.selectedIndex = clamped;
    const next = dom.resultsList.children[clamped];
    if (next) {
      next.classList.add("is-selected");
      next.setAttribute("aria-selected", "true");
      if (scrollIntoView) {
        next.scrollIntoView({ block: "nearest" });
      }
    }
  }

  // --- Interactive Detail Inspector Drawer ---

  function openInspector(hit) {
    if (!hit) return;
    const seq = ++inspectSeq;
    state.activeDecl = hit;
    state.drawerOpen = true;

    dom.drawerBackdrop.hidden = false;
    dom.drawer.hidden = false;
    dom.body.style.overflow = "hidden";

    // Header badges
    dom.drawerBadges.textContent = "";
    const kindKey = String(hit.kind || "decl").toLowerCase();
    dom.drawerBadges.appendChild(makeBadge(hit.kind || "decl", `badge--kind-${kindKey}`));
    if (hit.mega) dom.drawerBadges.appendChild(makeBadge("megatheorem", "badge--mega"));
    if (hit.area) dom.drawerBadges.appendChild(makeBadge(hit.area, ""));

    dom.drawerTitle.textContent = hit.name || hit.short || "";
    dom.drawerBreadcrumb.textContent = [hit.area, hit.subarea, hit.file ? `${hit.file}:${hit.line || 1}` : ""]
      .filter(Boolean)
      .join(" \u00b7 ");

    const importLine = hit.module ? `import ${hit.module}` : "";
    dom.drawerImportCode.textContent = importLine || (hit.file || "");
    dom.drawerCopyImport.textContent = "Copy import";

    const commit = state.manifest?.commit_sha || "main";
    const ghUrl = hit.file
      ? `${GITHUB_REPO_URL}/blob/${commit}/${hit.file}${hit.line ? `#L${hit.line}` : ""}`
      : GITHUB_REPO_URL;
    dom.drawerGithubLink.href = ghUrl;

    dom.drawerSignature.textContent = hit.sig || "(signature unavailable)";

    if (hit.doc) {
      dom.drawerDocSection.hidden = false;
      dom.drawerDocstring.textContent = hit.doc;
    } else {
      dom.drawerDocSection.hidden = true;
    }

    // Literature citations
    if (Array.isArray(hit.refs) && hit.refs.length > 0) {
      dom.drawerRefsSection.hidden = false;
      dom.drawerRefsList.textContent = "";
      for (const ref of hit.refs) {
        const li = document.createElement("li");
        li.className = "ref-item";
        const titleDiv = document.createElement("div");
        titleDiv.className = "ref-title";
        titleDiv.textContent = ref.title || ref.doi || ref.uri || "Citation";
        li.appendChild(titleDiv);

        const metaDiv = document.createElement("div");
        metaDiv.className = "ref-meta";
        const metaParts = [ref.authors, ref.year ? String(ref.year) : ""].filter(Boolean);
        if (metaParts.length > 0) {
          metaDiv.appendChild(document.createTextNode(metaParts.join(" \u00b7 ")));
        }
        const href = normalizeRefUrl(ref);
        if (href) {
          if (metaParts.length > 0) metaDiv.appendChild(document.createTextNode(" \u00b7 "));
          const link = document.createElement("a");
          link.className = "link-action";
          link.href = href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = ref.doi || ref.uri || "View reference";
          metaDiv.appendChild(link);
        }
        if (metaDiv.childNodes.length > 0) li.appendChild(metaDiv);
        dom.drawerRefsList.appendChild(li);
      }
    } else {
      dom.drawerRefsSection.hidden = true;
    }

    // Live Lean 4 Source Code Viewer
    dom.drawerSourceFile.textContent = hit.file ? `${hit.file}#L${hit.line || 1}` : "";
    loadSourceContext(hit, commit, seq);

    // Module sibling declarations via TreeDB WASM module RPC
    loadModuleSiblings(hit, seq);

    dom.drawerClose.focus();
  }

  function closeInspector() {
    if (!state.drawerOpen) return;
    state.drawerOpen = false;
    state.activeDecl = null;
    dom.drawerBackdrop.hidden = true;
    dom.drawer.hidden = true;
    dom.body.style.overflow = "";
  }

  async function loadSourceContext(hit, commit, seq) {
    dom.drawerSourceCode.hidden = true;
    dom.drawerSourceStatus.hidden = false;
    if (!hit.file) {
      dom.drawerSourceStatus.textContent = "Source path unavailable for this declaration.";
      return;
    }
    dom.drawerSourceStatus.textContent = "Loading Lean 4 source from GitHub\u2026";

    const cacheKey = `${commit}:${hit.file}`;
    let text = sourceCache.get(cacheKey);
    if (text === undefined) {
      const rawUrl = `https://raw.githubusercontent.com/snissn/formal-papers/${commit}/${hit.file}`;
      try {
        const resp = await fetch(rawUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        text = await resp.text();
        if (sourceCache.size >= MAX_SOURCE_CACHE) {
          const oldest = sourceCache.keys().next().value;
          sourceCache.delete(oldest);
        }
        sourceCache.set(cacheKey, text);
      } catch (_) {
        if (seq !== inspectSeq) return;
        dom.drawerSourceStatus.textContent = "Source preview unavailable offline or blocked. Use \"Open on GitHub\" above to view the full file.";
        return;
      }
    }

    if (seq !== inspectSeq) return;
    const lines = text.split(/\r?\n/);
    const targetLine = Math.max(1, Math.min(lines.length, Number(hit.line) || 1));
    const startLine = Math.max(1, targetLine - SOURCE_CONTEXT_LINES);
    const endLine = Math.min(lines.length, targetLine + SOURCE_CONTEXT_LINES);

    dom.drawerSourceCode.textContent = "";
    const frag = document.createDocumentFragment();
    let targetEl = null;

    for (let ln = startLine; ln <= endLine; ln++) {
      const row = document.createElement("div");
      row.className = "source-line" + (ln === targetLine ? " source-line--target" : "");
      const num = document.createElement("span");
      num.className = "source-ln tabular";
      num.textContent = String(ln);
      const code = document.createElement("span");
      code.className = "source-text";
      code.textContent = lines[ln - 1] ?? "";
      row.append(num, code);
      if (ln === targetLine) targetEl = row;
      frag.appendChild(row);
    }

    dom.drawerSourceCode.appendChild(frag);
    dom.drawerSourceStatus.hidden = true;
    dom.drawerSourceCode.hidden = false;
    if (targetEl) {
      targetEl.scrollIntoView({ block: "center" });
    }
  }

  async function loadModuleSiblings(hit, seq) {
    dom.drawerSiblingsList.textContent = "";
    dom.drawerSiblingsCount.textContent = "\u2026";
    if (!hit.module) {
      dom.drawerSiblingsCount.textContent = "0";
      return;
    }
    try {
      const res = await rpc({ op: "module", module: hit.module });
      if (seq !== inspectSeq) return;
      const decls = Array.isArray(res?.decls) ? res.decls : [];
      dom.drawerSiblingsCount.textContent = formatInt(decls.length);
      const frag = document.createDocumentFragment();
      for (const d of decls) {
        const isCurrent = d.id === hit.id || (d.name === hit.name && d.line === hit.line);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "sibling-btn" + (isCurrent ? " is-current" : "");

        const nameSpan = document.createElement("span");
        nameSpan.className = "sibling-name";
        nameSpan.textContent = d.short || d.name;

        const metaSpan = document.createElement("span");
        metaSpan.className = "sibling-meta tabular";
        metaSpan.textContent = `${d.kind || "decl"} \u00b7 L${d.line || 1}`;

        btn.append(nameSpan, metaSpan);
        if (!isCurrent) {
          btn.addEventListener("click", () => openInspector(d));
        }
        frag.appendChild(btn);
      }
      dom.drawerSiblingsList.appendChild(frag);
    } catch (_) {
      if (seq !== inspectSeq) return;
      dom.drawerSiblingsCount.textContent = "0";
    }
  }

  // --- OPFS Storage & Live Piece-Map Inspector ---

  function isBitmapBitSet(bitmap, idx) {
    if (!bitmap || (idx >> 3) >= bitmap.length) return false;
    return (bitmap[idx >> 3] & (1 << (idx & 7))) !== 0;
  }

  function updateOpfsTriggerMeter() {
    const cs = state.cacheStatus;
    if (!cs) {
      dom.opfsBtnLabel.textContent = "OPFS Inspector";
      return;
    }
    if (cs.mode === "lazy-range") {
      const localBytes = (cs.indexBytes || 0) + (cs.cachedSegmentBytes || 0);
      const totalBytes = (cs.indexBytes || 0) + (cs.totalSegmentBytes || 0);
      if (totalBytes > 0) {
        const localStr = formatMiBValue(localBytes, 1);
        const totalStr = totalBytes >= 10 * 1024 * 1024
          ? formatMiBValue(totalBytes, 0)
          : formatMiBValue(totalBytes, 1);
        dom.opfsBtnLabel.textContent = `OPFS \u00b7 ${localStr} / ${totalStr} MiB`;
        return;
      }
    }
    if (cs.indexBytes > 0) {
      dom.opfsBtnLabel.textContent = `OPFS \u00b7 ${formatIEC(cs.indexBytes, 1)}`;
    } else {
      dom.opfsBtnLabel.textContent = "OPFS Inspector";
    }
  }

  function handleRangeEvent(evt) {
    state.rangeEvents.unshift({
      ts: evt.ts || Date.now(),
      seg: evt.seg || "",
      block: Number(evt.block) || 0,
      offset: Number(evt.offset) || 0,
      bytes: Number(evt.bytes) || 0,
      hit: Boolean(evt.hit),
      ms: Number(evt.ms) || 0
    });
    if (state.rangeEvents.length > MAX_RANGE_EVENTS) {
      state.rangeEvents.length = MAX_RANGE_EVENTS;
    }

    if (!evt.hit) {
      dom.opfsInspectorBtn.classList.add("is-active-fetch");
      clearTimeout(fetchFlashTimer);
      fetchFlashTimer = setTimeout(() => {
        dom.opfsInspectorBtn.classList.remove("is-active-fetch");
      }, 900);
    }

    if (state.opfsOpen) {
      renderRangeIoFeed();
      clearTimeout(recentFadeTimer);
      recentFadeTimer = setTimeout(() => {
        if (state.opfsOpen && state.ready) {
          rpc({ op: "cacheStatus" })
            .then(status => {
              state.cacheStatus = status;
              renderOpfsInspector();
            })
            .catch(() => {});
        }
      }, 3200);
    }
  }

  function handleCacheStatusPush(status) {
    if (!status || typeof status !== "object") return;
    state.cacheStatus = status;
    state.cacheMode = status.mode || state.cacheMode;
    updateOpfsTriggerMeter();
    syncDebugState();
    if (state.opfsOpen) {
      renderOpfsInspector();
    }
  }

  async function refreshQuotaEstimate() {
    if (!navigator.storage || typeof navigator.storage.estimate !== "function") {
      state.quotaEstimate = null;
      renderOpfsKpis();
      return;
    }
    try {
      const est = await navigator.storage.estimate();
      state.quotaEstimate = {
        usage: Number(est?.usage) || 0,
        quota: Number(est?.quota) || 0
      };
    } catch (_) {
      state.quotaEstimate = null;
    }
    if (state.opfsOpen) {
      renderOpfsKpis();
    }
  }

  function hidePieceTooltip() {
    dom.opfsPieceTooltip.hidden = true;
  }

  function showPieceTooltip(clientX, clientY, text) {
    const tip = dom.opfsPieceTooltip;
    tip.textContent = text;
    tip.hidden = false;
    const pad = 12;
    const tipRect = tip.getBoundingClientRect();
    let left = clientX + 12;
    let top = clientY - tipRect.height - 12;
    if (left + tipRect.width + pad > window.innerWidth) {
      left = Math.max(pad, window.innerWidth - tipRect.width - pad);
    }
    if (top < pad) {
      top = clientY + 16;
    }
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function drawPieceCanvas(canvas, seg) {
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const cssWidth = Math.max(120, Math.floor(canvas.clientWidth || canvas.parentElement?.clientWidth || 640));
    const cssHeight = 22;
    const targetW = Math.floor(cssWidth * dpr);
    const targetH = Math.floor(cssHeight * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);

    // Base remote (unfetched) fill
    ctx.fillStyle = "#e8e8c2";
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    const totalBlocks = Math.max(1, Number(seg.blocks) || 1);
    const recentSet = new Set(Array.isArray(seg.recentBlocks) ? seg.recentBlocks : []);

    if (totalBlocks <= cssWidth) {
      const colW = cssWidth / totalBlocks;
      for (let b = 0; b < totalBlocks; b++) {
        const isRecent = recentSet.has(b);
        const isCached = isRecent || isBitmapBitSet(seg.bitmap, b);
        if (!isCached) continue;
        const x0 = Math.floor(b * colW);
        const x1 = Math.max(x0 + 1, Math.ceil((b + 1) * colW));
        ctx.fillStyle = isRecent ? "#3435b4" : "#2d9e2c";
        ctx.fillRect(x0, 0, x1 - x0, cssHeight);
      }
      // Subtle block dividers when blocks are visually wide enough
      if (totalBlocks <= 120 && colW >= 4) {
        ctx.fillStyle = "rgba(11, 11, 11, 0.16)";
        for (let b = 1; b < totalBlocks; b++) {
          const x = Math.round(b * colW);
          ctx.fillRect(x, 0, 1, cssHeight);
        }
      }
    } else {
      // High block count: aggregate per CSS pixel column so every cached/recent block is visible
      for (let px = 0; px < cssWidth; px++) {
        const bStart = Math.floor((px / cssWidth) * totalBlocks);
        const bEnd = Math.max(bStart + 1, Math.floor(((px + 1) / cssWidth) * totalBlocks));
        let hasRecent = false;
        let hasCached = false;
        for (let b = bStart; b < bEnd && b < totalBlocks; b++) {
          if (recentSet.has(b)) {
            hasRecent = true;
            break;
          }
          if (!hasCached && isBitmapBitSet(seg.bitmap, b)) {
            hasCached = true;
          }
        }
        if (hasRecent) {
          ctx.fillStyle = "#3435b4";
          ctx.fillRect(px, 0, 1, cssHeight);
        } else if (hasCached) {
          ctx.fillStyle = "#2d9e2c";
          ctx.fillRect(px, 0, 1, cssHeight);
        }
      }
    }

    ctx.restore();
  }

  function renderOpfsKpis() {
    const cs = state.cacheStatus;
    if (!cs) {
      dom.opfsKpiCached.textContent = "\u2014";
      dom.opfsKpiCachedSub.textContent = "Waiting for index\u2026";
      dom.opfsKpiHitrate.textContent = "\u2014";
      dom.opfsKpiHitrateSub.textContent = "0 hits / 0 fetches";
      dom.opfsKpiNet.textContent = "0 B";
      dom.opfsKpiNetSub.textContent = "0 HTTP 206";
    } else if (cs.mode === "lazy-range") {
      const localBytes = (cs.indexBytes || 0) + (cs.cachedSegmentBytes || 0);
      const totalBytes = (cs.indexBytes || 0) + (cs.totalSegmentBytes || 0);
      const localPct = totalBytes > 0 ? (localBytes / totalBytes) * 100 : 100;
      const remotePct = Math.max(0, 100 - localPct);
      dom.opfsKpiCached.textContent = `${formatMiBValue(localBytes, 1)} / ${formatMiBValue(totalBytes, 1)} MiB`;
      dom.opfsKpiCachedSub.textContent = `${localPct.toFixed(1)}% local \u00b7 ${remotePct.toFixed(1)}% remote`;

      const hits = cs.hits || 0;
      const misses = cs.misses || 0;
      const totalReads = hits + misses;
      dom.opfsKpiHitrate.textContent = totalReads > 0
        ? `${((hits / totalReads) * 100).toFixed(1)}%`
        : "\u2014";
      dom.opfsKpiHitrateSub.textContent = `${formatInt(hits)} hits / ${formatInt(misses)} fetches`;

      dom.opfsKpiNet.textContent = formatIEC(cs.netBytes || 0, 1);
      dom.opfsKpiNetSub.textContent = `${formatInt(misses)} HTTP 206`;
    } else {
      dom.opfsKpiCached.textContent = formatIEC(cs.indexBytes || 0, 1);
      dom.opfsKpiCachedSub.textContent = "100% local (full pack)";
      dom.opfsKpiHitrate.textContent = "100%";
      dom.opfsKpiHitrateSub.textContent = "All reads local OPFS";
      dom.opfsKpiNet.textContent = "Full pack";
      dom.opfsKpiNetSub.textContent = "Range paging inactive";
    }

    if (state.quotaEstimate && state.quotaEstimate.quota > 0) {
      const { usage, quota } = state.quotaEstimate;
      const pct = (usage / quota) * 100;
      dom.opfsKpiQuota.textContent = formatIEC(usage, 1);
      dom.opfsKpiQuotaSub.textContent = `of ${formatIEC(quota, 1)} (${pct < 0.1 ? pct.toFixed(2) : pct.toFixed(1)}%)`;
    } else if (state.quotaEstimate) {
      dom.opfsKpiQuota.textContent = formatIEC(state.quotaEstimate.usage, 1);
      dom.opfsKpiQuotaSub.textContent = "Browser quota unavailable";
    } else {
      dom.opfsKpiQuota.textContent = "\u2014";
      dom.opfsKpiQuotaSub.textContent = "Estimate unavailable";
    }
  }

  function renderOpfsSegments() {
    const cs = state.cacheStatus;
    dom.opfsSegments.textContent = "";
    hidePieceTooltip();

    const blockSize = cs?.blockSize || 131072;
    dom.opfsBlockSizeLabel.textContent = `\u00b7 ${Math.round(blockSize / 1024)} KiB blocks`;

    const isLazy = cs?.mode === "lazy-range";
    dom.opfsModeEyebrow.textContent = isLazy
      ? "OPFS STORAGE \u00b7 INDEX-LOCAL, LOG-REMOTE"
      : "OPFS STORAGE \u00b7 FULL-PACK LOCAL MODE";

    // Top row: maindb/index.db (always 100% local)
    const indexRow = document.createElement("div");
    indexRow.className = "segment-row segment-row--index";

    const indexHead = document.createElement("div");
    indexHead.className = "segment-row-head";

    const indexPath = document.createElement("span");
    indexPath.className = "segment-path";
    indexPath.textContent = isLazy ? "maindb/index.db" : "/db (Full TreeDB Pack)";

    const indexMeta = document.createElement("div");
    indexMeta.className = "segment-meta tabular";
    const indexBytes = cs ? (cs.indexDbBytes || cs.indexBytes || 0) : 0;
    const indexSizeSpan = document.createElement("span");
    indexSizeSpan.textContent = `${formatIEC(indexBytes, 2)} \u00b7 100%`;
    const indexPill = document.createElement("span");
    indexPill.className = "segment-pill";
    indexPill.textContent = isLazy ? "LOCAL B+TREE INDEX" : "LOCAL OPFS";
    indexMeta.append(indexSizeSpan, indexPill);
    indexHead.append(indexPath, indexMeta);

    const indexBar = document.createElement("div");
    indexBar.className = "piece-bar-static";
    indexBar.title = "maindb/index.db \u00b7 100% resident in OPFS";

    indexRow.append(indexHead, indexBar);
    dom.opfsSegments.appendChild(indexRow);

    const segments = Array.isArray(cs?.segments) ? cs.segments : [];
    if (!isLazy || segments.length === 0) {
      const noteRow = document.createElement("div");
      noteRow.className = "segment-row";
      const note = document.createElement("p");
      note.className = "segment-note";
      note.textContent = isLazy
        ? "No remote value-log segments declared in manifest."
        : "This release manifest uses full-pack OPFS hydration. Publish a manifest with meta_file and remote_segments to enable 128 KiB lazy HTTP Range paging.";
      noteRow.appendChild(note);
      dom.opfsSegments.appendChild(noteRow);
      return;
    }

    const canvasesToDraw = [];
    for (const seg of segments) {
      const row = document.createElement("div");
      row.className = "segment-row";

      const head = document.createElement("div");
      head.className = "segment-row-head";

      const pathEl = document.createElement("span");
      pathEl.className = "segment-path";
      pathEl.textContent = seg.path;

      const meta = document.createElement("div");
      meta.className = "segment-meta tabular";
      const pct = seg.blocks > 0 ? ((seg.cachedBlocks / seg.blocks) * 100).toFixed(1) : "0.0";
      const statsText = document.createElement("span");
      statsText.textContent = `${formatInt(seg.cachedBlocks)} / ${formatInt(seg.blocks)} blocks (${pct}%) \u00b7 ${formatIEC(seg.cachedBytes, 1)} / ${formatIEC(seg.size, 1)}`;

      const evictBtn = document.createElement("button");
      evictBtn.type = "button";
      evictBtn.className = "tactile-btn tactile-btn--secondary tactile-btn--xs";
      evictBtn.textContent = "Evict";
      evictBtn.disabled = state.opfsBusy || seg.cachedBlocks === 0;
      evictBtn.title = `Evict cached OPFS blocks for ${seg.path}`;
      evictBtn.addEventListener("click", () => runOpfsMutation({ op: "evictSegment", path: seg.path }));

      meta.append(statsText, evictBtn);
      head.append(pathEl, meta);

      const canvas = document.createElement("canvas");
      canvas.className = "piece-bar";
      canvas.height = 22;
      canvas.setAttribute("aria-label", `${seg.path}: ${seg.cachedBlocks} of ${seg.blocks} blocks cached in OPFS`);

      const recentSet = new Set(Array.isArray(seg.recentBlocks) ? seg.recentBlocks : []);
      canvas.addEventListener("pointermove", ev => {
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || seg.blocks <= 0) return;
        const relX = Math.max(0, Math.min(rect.width - 0.001, ev.clientX - rect.left));
        const blockIdx = Math.min(seg.blocks - 1, Math.floor((relX / rect.width) * seg.blocks));
        const offset = blockIdx * blockSize;
        const blockBytes = Math.min(blockSize, Math.max(0, seg.size - offset));
        const statusText = recentSet.has(blockIdx)
          ? "Active / Recent"
          : (isBitmapBitSet(seg.bitmap, blockIdx) ? "Cached in OPFS" : "Remote (Unfetched)");
        showPieceTooltip(
          ev.clientX,
          ev.clientY,
          `Block #${blockIdx} \u00b7 ${formatBlockRangeMiB(offset, blockBytes)} \u00b7 ${statusText}`
        );
      });
      canvas.addEventListener("pointerleave", hidePieceTooltip);

      row.append(head, canvas);
      dom.opfsSegments.appendChild(row);
      canvasesToDraw.push({ canvas, seg });
    }

    // Draw after DOM attachment so clientWidth is accurate
    requestAnimationFrame(() => {
      for (const item of canvasesToDraw) {
        drawPieceCanvas(item.canvas, item.seg);
      }
    });
  }

  function renderRangeIoFeed() {
    const events = state.rangeEvents;
    dom.opfsIoCount.textContent = `${formatInt(events.length)} ${events.length === 1 ? "event" : "events"}`;
    dom.opfsIoTbody.textContent = "";

    if (events.length === 0) {
      const tr = document.createElement("tr");
      tr.className = "opfs-io-empty";
      const td = document.createElement("td");
      td.colSpan = 6;
      td.textContent = state.cacheMode === "lazy-range"
        ? "No range reads yet \u2014 run a search to watch live 128 KiB block I/O."
        : "Range I/O feed is active in lazy-range mode.";
      tr.appendChild(td);
      dom.opfsIoTbody.appendChild(tr);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const ev of events) {
      const tr = document.createElement("tr");

      const tdTime = document.createElement("td");
      tdTime.className = "col-mono tabular";
      tdTime.textContent = formatEventTime(ev.ts);

      const tdSeg = document.createElement("td");
      tdSeg.className = "col-mono";
      tdSeg.textContent = shortSegmentName(ev.seg);
      tdSeg.title = ev.seg;

      const tdBlock = document.createElement("td");
      tdBlock.className = "col-mono tabular";
      tdBlock.textContent = `#${ev.block}`;

      const tdRange = document.createElement("td");
      tdRange.className = "col-mono tabular";
      tdRange.textContent = formatBlockRangeMiB(ev.offset, ev.bytes);

      const tdSource = document.createElement("td");
      const pill = document.createElement("span");
      pill.className = `io-pill ${ev.hit ? "io-pill--hit" : "io-pill--miss"}`;
      pill.textContent = ev.hit ? "OPFS HIT" : "HTTP 206";
      tdSource.appendChild(pill);

      const tdMs = document.createElement("td");
      tdMs.className = "col-mono col-num tabular";
      tdMs.textContent = `${ev.ms.toFixed(1)} ms`;

      tr.append(tdTime, tdSeg, tdBlock, tdRange, tdSource, tdMs);
      frag.appendChild(tr);
    }
    dom.opfsIoTbody.appendChild(frag);
  }

  function updateOpfsToolbarState() {
    const cs = state.cacheStatus;
    const isLazy = cs?.mode === "lazy-range";
    const hasCachedBlocks = isLazy && (cs?.cachedSegmentBytes || 0) > 0;
    dom.opfsEvictColdestBtn.disabled = state.opfsBusy || !hasCachedBlocks;
    dom.opfsClearVlogBtn.disabled = state.opfsBusy || !hasCachedBlocks;
    dom.opfsWipeAllBtn.disabled = state.opfsBusy || state.hydrating;
  }

  function renderOpfsInspector() {
    renderOpfsKpis();
    renderOpfsSegments();
    updateOpfsToolbarState();
    renderRangeIoFeed();
  }

  async function runOpfsMutation(payload) {
    if (state.opfsBusy) return;
    state.opfsBusy = true;
    updateOpfsToolbarState();
    try {
      const status = await rpc(payload);
      if (status && typeof status === "object") {
        state.cacheStatus = status;
        updateOpfsTriggerMeter();
        syncDebugState();
      }
      await refreshQuotaEstimate();
    } catch (err) {
      showError(err?.code || "WORKER_ERROR", err?.message || String(err));
    } finally {
      state.opfsBusy = false;
      if (state.opfsOpen) {
        renderOpfsInspector();
      }
    }
  }

  async function openOpfsInspector() {
    if (state.drawerOpen) closeInspector();
    state.opfsOpen = true;
    dom.opfsBackdrop.hidden = false;
    dom.opfsModal.hidden = false;
    dom.body.style.overflow = "hidden";
    renderOpfsInspector();
    dom.opfsClose.focus();

    refreshQuotaEstimate();
    if (state.ready) {
      try {
        const status = await rpc({ op: "cacheStatus" });
        if (status && typeof status === "object") {
          state.cacheStatus = status;
          state.cacheMode = status.mode || state.cacheMode;
          updateOpfsTriggerMeter();
          syncDebugState();
          if (state.opfsOpen) renderOpfsInspector();
        }
      } catch (_) {}
    }
  }

  function closeOpfsInspector() {
    if (!state.opfsOpen) return;
    state.opfsOpen = false;
    hidePieceTooltip();
    clearTimeout(recentFadeTimer);
    dom.opfsBackdrop.hidden = true;
    dom.opfsModal.hidden = true;
    if (!state.drawerOpen) {
      dom.body.style.overflow = "";
    }
  }

  // --- Event Wiring ---

  function resetAllFiltersAndSearch() {
    state.query = "";
    state.area = "";
    state.kind = "";
    state.megaOnly = false;
    state.carriersOnly = false;
    state.sort = "relevance";
    dom.searchInput.value = "";
    updateClearButton();
    syncUrlQuery();
    runSearch({ resetOffset: true });
  }

  dom.brandReset.addEventListener("click", e => {
    e.preventDefault();
    closeInspector();
    resetAllFiltersAndSearch();
  });

  dom.searchForm.addEventListener("submit", e => {
    e.preventDefault();
    state.query = dom.searchInput.value;
    updateClearButton();
    syncUrlQuery();
    runSearch({ resetOffset: true });
  });

  dom.searchInput.addEventListener("input", () => {
    state.query = dom.searchInput.value;
    updateClearButton();
    scheduleSearch();
  });

  dom.searchClear.addEventListener("click", () => {
    state.query = "";
    dom.searchInput.value = "";
    updateClearButton();
    syncUrlQuery();
    dom.searchInput.focus();
    runSearch({ resetOffset: true });
  });

  for (const btn of document.querySelectorAll("[data-example]")) {
    btn.addEventListener("click", () => {
      const q = btn.getAttribute("data-example") || "";
      state.query = q;
      dom.searchInput.value = q;
      updateClearButton();
      syncUrlQuery();
      runSearch({ resetOffset: true });
      dom.searchInput.focus();
    });
  }

  dom.sortSelect.addEventListener("change", () => {
    state.sort = dom.sortSelect.value;
    runSearch({ resetOffset: true });
  });

  dom.toggleMega.addEventListener("change", () => {
    state.megaOnly = dom.toggleMega.checked;
    runSearch({ resetOffset: true });
  });

  dom.toggleCarriers.addEventListener("change", () => {
    state.carriersOnly = dom.toggleCarriers.checked;
    runSearch({ resetOffset: true });
  });

  dom.resetFiltersBtn.addEventListener("click", () => {
    state.area = "";
    state.kind = "";
    state.megaOnly = false;
    state.carriersOnly = false;
    state.sort = "relevance";
    runSearch({ resetOffset: true });
  });

  dom.emptyClearBtn.addEventListener("click", resetAllFiltersAndSearch);

  dom.loadMoreBtn.addEventListener("click", () => {
    state.offset = state.hits.length;
    runSearch({ resetOffset: false });
  });

  dom.mobileFilterToggle.addEventListener("click", () => {
    const isOpen = dom.facetRail.classList.toggle("is-open");
    dom.mobileFilterToggle.setAttribute("aria-expanded", String(isOpen));
  });

  dom.resyncBtn.addEventListener("click", async () => {
    closeInspector();
    closeOpfsInspector();
    state.rangeEvents = [];
    try {
      await rpc({ op: "clearCache", store: STORE_NAME }).catch(() => {});
    } catch (_) {}
    await hydrateAndBoot({ force: true });
  });

  dom.opfsInspectorBtn.addEventListener("click", () => {
    if (state.opfsOpen) closeOpfsInspector();
    else openOpfsInspector();
  });

  dom.opfsClose.addEventListener("click", closeOpfsInspector);
  dom.opfsBackdrop.addEventListener("click", closeOpfsInspector);

  dom.opfsEvictColdestBtn.addEventListener("click", () => {
    runOpfsMutation({ op: "evictColdest", fraction: 0.5 });
  });

  dom.opfsClearVlogBtn.addEventListener("click", () => {
    runOpfsMutation({ op: "clearValueLogCache" });
  });

  dom.opfsWipeAllBtn.addEventListener("click", async () => {
    closeOpfsInspector();
    closeInspector();
    state.rangeEvents = [];
    state.cacheStatus = null;
    updateOpfsTriggerMeter();
    try {
      await rpc({ op: "clearCache", store: STORE_NAME }).catch(() => {});
    } catch (_) {}
    await hydrateAndBoot({ force: true });
  });

  window.addEventListener("resize", () => {
    if (state.opfsOpen) {
      renderOpfsSegments();
    }
  });

  dom.errorRetryBtn.addEventListener("click", () => {
    resetWorker();
    hydrateAndBoot({ force: false });
  });

  dom.errorClearBtn.addEventListener("click", async () => {
    try {
      await rpc({ op: "clearCache", store: STORE_NAME });
    } catch (_) {
      resetWorker();
    }
    hydrateAndBoot({ force: true });
  });

  dom.drawerClose.addEventListener("click", closeInspector);
  dom.drawerBackdrop.addEventListener("click", closeInspector);

  dom.drawerCopyImport.addEventListener("click", async () => {
    const text = dom.drawerImportCode.textContent || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      dom.drawerCopyImport.textContent = "Copied!";
      setTimeout(() => {
        if (dom.drawerCopyImport.textContent === "Copied!") {
          dom.drawerCopyImport.textContent = "Copy import";
        }
      }, 1400);
    } catch (_) {
      dom.drawerCopyImport.textContent = "Copy failed";
    }
  });

  // Global keyboard shortcuts: /, ArrowUp, ArrowDown, Enter, Escape
  document.addEventListener("keydown", e => {
    const target = e.target;
    const isInput = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");

    if (e.key === "Escape") {
      if (state.opfsOpen) {
        e.preventDefault();
        closeOpfsInspector();
        return;
      }
      if (state.drawerOpen) {
        e.preventDefault();
        closeInspector();
        return;
      }
      if (document.activeElement === dom.searchInput) {
        if (state.query) {
          state.query = "";
          dom.searchInput.value = "";
          updateClearButton();
          syncUrlQuery();
          runSearch({ resetOffset: true });
        } else {
          dom.searchInput.blur();
        }
      }
      return;
    }

    if (state.drawerOpen || state.opfsOpen) return;

    if (e.key === "/" && !isInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      dom.searchInput.focus();
      dom.searchInput.select();
      return;
    }

    if (e.key === "ArrowDown" && state.hits.length > 0 && (!isInput || target === dom.searchInput)) {
      e.preventDefault();
      setSelectedIndex(state.selectedIndex + 1, true);
      return;
    }

    if (e.key === "ArrowUp" && state.hits.length > 0 && (!isInput || target === dom.searchInput)) {
      e.preventDefault();
      setSelectedIndex(state.selectedIndex <= 0 ? 0 : state.selectedIndex - 1, true);
      return;
    }

    if (e.key === "Enter" && target === dom.searchInput && state.hits.length > 0 && state.selectedIndex >= 0) {
      e.preventDefault();
      openInspector(state.hits[state.selectedIndex]);
    }
  });

  // --- Boot ---
  const initParams = new URLSearchParams(window.location.search);
  const initialQ = initParams.get("q") || "";
  if (initialQ) {
    state.query = initialQ;
    dom.searchInput.value = initialQ;
    updateClearButton();
  }

  // Release OPFS Web Lock & sync handles immediately when navigating or refreshing.
  window.addEventListener("pagehide", () => {
    if (worker) {
      try { worker.terminate(); } catch (_) {}
      worker = null;
    }
  });

  hydrateAndBoot({ force: false });
})();
