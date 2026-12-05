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
    drawerSiblingsList: $("drawer-siblings-list")
  };

  // Application state
  const state = {
    ready: false,
    cached: false,
    hydrating: false,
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

  const sourceCache = new Map();
  let worker = null;
  let nextRpcId = 1;
  const pendingRpcs = new Map();
  let searchSeq = 0;
  let searchTimer = null;
  let inspectSeq = 0;

  function syncDebugState() {
    window.__formalPapersState = {
      ready: state.ready,
      cached: state.cached,
      total: state.total,
      hitsCount: state.hits.length,
      lastElapsedMs: state.lastElapsedMs,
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
      dom.hydrationLabel.textContent = "Downloading TreeDB index pack\u2026";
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
    const packUrl = packOverride || manifest.pack_url || DEFAULT_PACK_URL;
    const sha256 = manifest.pack_sha256 || manifest.sha256 || "";
    return { manifest, packUrl, sha256 };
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
      const { manifest: fileManifest, packUrl, sha256 } = await loadPrimaryManifest();
      const hydrateRes = await rpc({
        op: "hydrate",
        store: STORE_NAME,
        packUrl,
        sha256,
        force
      });

      const statsRes = await rpc({ op: "stats" });
      const mergedManifest = Object.assign({}, fileManifest, hydrateRes?.manifest || {}, statsRes?.manifest || {});
      state.manifest = mergedManifest;
      state.cached = !!hydrateRes?.cached;
      state.allAreas = Array.isArray(statsRes?.areas) ? statsRes.areas : [];
      state.allKinds = Array.isArray(statsRes?.kinds) ? statsRes.kinds : [];
      state.ready = true;
      dom.body.dataset.appState = "ready";

      const bootMs = performance.now() - t0;
      renderManifestStats(mergedManifest);
      dom.searchInput.disabled = false;
      dom.resyncBtn.disabled = false;
      setStatus(
        `${state.cached ? "OPFS Cached" : "OPFS Synced"} \u00b7 ${formatMs(bootMs)}`,
        "ready"
      );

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

  function renderResults(resetOffset) {
    const noun = state.total === 1 ? "result" : "results";
    dom.resultsCount.textContent = `${formatInt(state.total)} ${noun}`;
    dom.resultsTiming.textContent = state.lastElapsedMs !== null
      ? `in ${formatMs(state.lastElapsedMs)} \u00b7 TreeDB WASM OPFS`
      : "";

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
    try {
      await rpc({ op: "clearCache", store: STORE_NAME }).catch(() => {});
    } catch (_) {}
    await hydrateAndBoot({ force: true });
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

    if (state.drawerOpen) return;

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

  hydrateAndBoot({ force: false });
})();
