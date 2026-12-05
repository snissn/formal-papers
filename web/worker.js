// Dedicated Web Worker for Formal Papers TreeDB WASM + OPFS search engine.
// Load the OPFS filesystem adapter BEFORE Go's wasm_exec.js reads globalThis.fs.
"use strict";
importScripts("./opfs.js");

const DEFAULT_STORE = "formal-papers-v1";
const DB_DIR = "/db";
const MARKER_PATH = "/db/.pack-sha256";
const TAR_BLOCK = 512;
const MAX_META_BYTES = 1024 * 1024; // 1 MiB cap for PAX / GNU longname headers

let mount = null;
let mountedStore = null;
let wasmPromise = null;
let dbOpened = false;
let terminalError = null;
let rejectActive = null;
let chain = Promise.resolve();

const utf8Decoder = new TextDecoder("utf-8");

function classifyError(err) {
    const code = err?.code || "";
    const domName = err?.domName || err?.name || "";
    const msg = err?.message || String(err);

    if (code === "ENOSPC" || domName === "QuotaExceededError" || /quota/i.test(msg)) {
        return {
            code: "QUOTA_EXCEEDED",
            message: "Browser storage quota exceeded while unpacking the TreeDB index into OPFS. Free disk space or clear cached site data and retry."
        };
    }
    if (
        code === "ENOSYS" ||
        code === "EACCES" ||
        domName === "NotSupportedError" ||
        domName === "SecurityError" ||
        domName === "NotAllowedError" ||
        /createSyncAccessHandle|OPFS|getDirectory|Web Locks|DecompressionStream/i.test(msg)
    ) {
        return {
            code: "OPFS_UNAVAILABLE",
            message: "Origin Private File System (OPFS) synchronous access is unavailable in this browser context. Use a modern non-incognito browser over HTTPS or localhost."
        };
    }
    if (code === "EBUSY" || /already has an owner/i.test(msg)) {
        return {
            code: "OPFS_BUSY",
            message: "Another tab currently holds the TreeDB OPFS lock for this index. Close duplicate tabs and retry."
        };
    }
    if (err?.customCode) {
        return { code: err.customCode, message: msg };
    }
    return { code: "WORKER_ERROR", message: msg };
}

function makeCodedError(customCode, message) {
    return Object.assign(new Error(message), { customCode });
}

async function ensureMount(storeName) {
    const target = storeName || DEFAULT_STORE;
    if (mount) {
        if (target !== mountedStore) {
            throw makeCodedError("WORKER_ERROR", `Worker is already mounted to store "${mountedStore}", cannot switch to "${target}"`);
        }
        return mount;
    }
    mount = await installOPFS(target);
    mountedStore = target;
    return mount;
}

function ensureWasm() {
    if (wasmPromise) return wasmPromise;
    wasmPromise = (async () => {
        if (!mount) {
            throw makeCodedError("WORKER_ERROR", "OPFS must be mounted before initializing TreeDB WASM");
        }
        let rejectStartup;
        const ready = new Promise((resolve, reject) => {
            globalThis.treedbReady = resolve;
            rejectStartup = reject;
        });
        importScripts("./wasm/wasm_exec.js");
        const go = new Go();
        const wasmResp = await fetch("./wasm/treedb.wasm");
        if (!wasmResp.ok) {
            throw makeCodedError("NETWORK_ERROR", `Failed to fetch treedb.wasm (HTTP ${wasmResp.status})`);
        }
        let instance;
        if (typeof WebAssembly.instantiateStreaming === "function") {
            try {
                const res = await WebAssembly.instantiateStreaming(wasmResp.clone(), go.importObject);
                instance = res.instance;
            } catch (_) {
                // Fallback when server does not serve application/wasm MIME type.
                const bytes = await wasmResp.arrayBuffer();
                const res = await WebAssembly.instantiate(bytes, go.importObject);
                instance = res.instance;
            }
        } else {
            const bytes = await wasmResp.arrayBuffer();
            const res = await WebAssembly.instantiate(bytes, go.importObject);
            instance = res.instance;
        }
        const onExit = error => {
            terminalError = error;
            dbOpened = false;
            rejectStartup(error);
            rejectActive?.(error);
            if (mount) {
                mount.release().catch(e => console.error("TreeDB mount release:", e));
            }
        };
        go.run(instance).then(() => onExit(new Error("TreeDB Go WASM runtime exited")), onExit);
        await ready;
    })().catch(err => {
        wasmPromise = null;
        throw err;
    });
    return wasmPromise;
}

function callWasm(req) {
    if (terminalError) return Promise.reject(terminalError);
    if (typeof globalThis.treedbRequest !== "function") {
        return Promise.reject(makeCodedError("WORKER_ERROR", "TreeDB WASM runtime is not initialized"));
    }
    return new Promise((resolve, reject) => {
        rejectActive = reject;
        const accepted = globalThis.treedbRequest(req, (err, value) => {
            rejectActive = null;
            if (err === null || err === undefined) {
                resolve(value);
                return;
            }
            const msg = typeof err === "string" ? err : (err?.error || err?.message || String(err));
            reject(new Error(msg));
        });
        if (!accepted) {
            rejectActive = null;
            reject(new Error("TreeDB WASM worker queue is busy"));
        }
    });
}

// --- Zero-dependency streaming POSIX / USTAR / PAX / GNU tar.gz extractor ---

function readNullTermString(buf, start, length) {
    let end = start;
    const limit = start + length;
    while (end < limit && buf[end] !== 0) end++;
    return utf8Decoder.decode(buf.subarray(start, end));
}

function parseTarNumber(buf, start, length) {
    // Support GNU base-256 binary encoding when MSB is set.
    if (length > 0 && (buf[start] & 0x80) !== 0) {
        let val = buf[start] & 0x7f;
        for (let i = start + 1; i < start + length; i++) {
            val = val * 256 + buf[i];
        }
        return val;
    }
    const raw = readNullTermString(buf, start, length).trim();
    if (!raw) return 0;
    const parsed = parseInt(raw, 8);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw makeCodedError("ARCHIVE_ERROR", `Invalid tar octal field: "${raw}"`);
    }
    return parsed;
}

function isZeroBlock(block) {
    for (let i = 0; i < TAR_BLOCK; i++) {
        if (block[i] !== 0) return false;
    }
    return true;
}

function verifyTarChecksum(block) {
    const expected = parseTarNumber(block, 148, 8);
    let unsignedSum = 0;
    let signedSum = 0;
    for (let i = 0; i < TAR_BLOCK; i++) {
        const b = (i >= 148 && i < 156) ? 0x20 : block[i];
        unsignedSum += b;
        signedSum += b < 128 ? b : b - 256;
    }
    if (expected !== unsignedSum && expected !== signedSum) {
        throw makeCodedError("ARCHIVE_ERROR", "Corrupt tar header checksum");
    }
}

function parsePaxRecords(bytes) {
    const out = {};
    let pos = 0;
    while (pos < bytes.length) {
        let sp = pos;
        while (sp < bytes.length && bytes[sp] !== 0x20) sp++;
        if (sp >= bytes.length) break;
        const lenStr = utf8Decoder.decode(bytes.subarray(pos, sp));
        const recLen = parseInt(lenStr, 10);
        if (!Number.isSafeInteger(recLen) || recLen <= 0 || pos + recLen > bytes.length) break;
        const record = utf8Decoder.decode(bytes.subarray(sp + 1, pos + recLen - 1));
        const eq = record.indexOf("=");
        if (eq > 0) {
            out[record.slice(0, eq)] = record.slice(eq + 1);
        }
        pos += recLen;
    }
    return out;
}

function sanitizeArchivePath(rawPath) {
    if (typeof rawPath !== "string" || rawPath.includes("\0") || rawPath.includes("\\")) {
        throw makeCodedError("ARCHIVE_ERROR", `Unsafe archive path: "${rawPath}"`);
    }
    let cleaned = rawPath;
    while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
    if (cleaned.startsWith("/")) {
        throw makeCodedError("ARCHIVE_ERROR", `Absolute path rejected in archive: "${rawPath}"`);
    }
    // Strip trailing slashes for directories.
    cleaned = cleaned.replace(/\/+$/, "");
    if (!cleaned || cleaned === ".") return "";
    const segments = cleaned.split("/");
    const out = [];
    for (const seg of segments) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            throw makeCodedError("ARCHIVE_ERROR", `Path traversal rejected in archive: "${rawPath}"`);
        }
        out.push(seg);
    }
    return out.join("/");
}

async function extractTarGzToOPFS(response, opfsMount, destRoot, onProgress) {
    if (typeof DecompressionStream !== "function") {
        throw makeCodedError("OPFS_UNAVAILABLE", "DecompressionStream('gzip') is unavailable in this browser");
    }
    if (!response.body) {
        throw makeCodedError("NETWORK_ERROR", "Response body stream is unavailable");
    }

    const totalBytes = Number(response.headers.get("content-length")) || 0;
    let loadedBytes = 0;
    let filesExtracted = 0;
    let lastProgressAt = 0;

    function emitProgress(phase, force = false) {
        const now = performance.now();
        if (!force && now - lastProgressAt < 80) return;
        lastProgressAt = now;
        onProgress({ phase, cached: false, loaded: loadedBytes, total: totalBytes, files: filesExtracted });
    }

    const meter = new TransformStream({
        transform(chunk, controller) {
            loadedBytes += chunk.byteLength;
            emitProgress(filesExtracted > 0 ? "extracting" : "downloading");
            controller.enqueue(chunk);
        }
    });

    const decompressed = response.body
        .pipeThrough(meter)
        .pipeThrough(new DecompressionStream("gzip"));
    const reader = decompressed.getReader();

    // Streaming tar state machine
    let state = "HEADER"; // HEADER | FILE_DATA | META_DATA | SKIP_DATA | PADDING
    const headerBuf = new Uint8Array(TAR_BLOCK);
    let headerFill = 0;
    let zeroBlocks = 0;

    let remaining = 0;
    let padRemaining = 0;
    let activeFD = null;

    let metaType = 0;
    let metaBuf = null;
    let metaFill = 0;
    let paxNext = null;
    let paxGlobal = {};
    let gnuLongName = null;

    async function closeActiveFD() {
        if (activeFD !== null) {
            const fd = activeFD;
            activeFD = null;
            await opfsMount.closeWrite(fd);
        }
    }

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            let offset = 0;
            while (offset < value.byteLength) {
                if (state === "HEADER") {
                    const need = TAR_BLOCK - headerFill;
                    const take = Math.min(need, value.byteLength - offset);
                    headerBuf.set(value.subarray(offset, offset + take), headerFill);
                    headerFill += take;
                    offset += take;
                    if (headerFill < TAR_BLOCK) continue;
                    headerFill = 0;

                    if (isZeroBlock(headerBuf)) {
                        zeroBlocks++;
                        if (zeroBlocks >= 2) {
                            // End of archive marker reached; drain remaining gzip trailer cleanly.
                            state = "EOF";
                            offset = value.byteLength;
                            break;
                        }
                        continue;
                    }
                    zeroBlocks = 0;
                    verifyTarChecksum(headerBuf);

                    const magic = readNullTermString(headerBuf, 257, 6);
                    const rawName = readNullTermString(headerBuf, 0, 100);
                    const rawPrefix = magic.startsWith("ustar") ? readNullTermString(headerBuf, 345, 155) : "";
                    let entryPath = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
                    let entrySize = parseTarNumber(headerBuf, 124, 12);
                    const typeflag = headerBuf[156];

                    if (typeflag === 120 /* 'x' */ || typeflag === 103 /* 'g' */ || typeflag === 76 /* 'L' */) {
                        if (entrySize > MAX_META_BYTES) {
                            throw makeCodedError("ARCHIVE_ERROR", "Tar extended header exceeds safety limit");
                        }
                        metaType = typeflag;
                        metaBuf = new Uint8Array(entrySize);
                        metaFill = 0;
                        remaining = entrySize;
                        padRemaining = (TAR_BLOCK - (entrySize % TAR_BLOCK)) % TAR_BLOCK;
                        state = remaining > 0 ? "META_DATA" : (padRemaining > 0 ? "PADDING" : "HEADER");
                        continue;
                    }

                    // Apply PAX global, PAX next-entry, and GNU longname overrides.
                    const mergedPax = paxNext ? Object.assign({}, paxGlobal, paxNext) : paxGlobal;
                    if (mergedPax.path) entryPath = mergedPax.path;
                    if (mergedPax.size !== undefined) {
                        const paxSize = Number(mergedPax.size);
                        if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
                            throw makeCodedError("ARCHIVE_ERROR", "Invalid PAX size attribute");
                        }
                        entrySize = paxSize;
                    }
                    if (gnuLongName !== null) entryPath = gnuLongName;
                    paxNext = null;
                    gnuLongName = null;

                    const pad = (TAR_BLOCK - (entrySize % TAR_BLOCK)) % TAR_BLOCK;

                    // Regular file: typeflag 0 or '0' (48)
                    if (typeflag === 0 || typeflag === 48) {
                        const cleanPath = sanitizeArchivePath(entryPath);
                        if (!cleanPath) {
                            throw makeCodedError("ARCHIVE_ERROR", "Empty file path in tar archive");
                        }
                        const targetPath = `${destRoot}/${cleanPath}`;
                        activeFD = await opfsMount.openForWrite(targetPath);
                        remaining = entrySize;
                        padRemaining = pad;
                        if (remaining === 0) {
                            await closeActiveFD();
                            filesExtracted++;
                            emitProgress("extracting");
                            state = padRemaining > 0 ? "PADDING" : "HEADER";
                        } else {
                            state = "FILE_DATA";
                        }
                        continue;
                    }

                    // Directory: typeflag '5' (53)
                    if (typeflag === 53) {
                        const cleanPath = sanitizeArchivePath(entryPath);
                        if (cleanPath) {
                            await opfsMount.mkdirp(`${destRoot}/${cleanPath}`);
                        }
                        remaining = entrySize;
                        padRemaining = pad;
                        state = remaining > 0 ? "SKIP_DATA" : (padRemaining > 0 ? "PADDING" : "HEADER");
                        continue;
                    }

                    // Ignore other entry types (e.g. symlinks) safely without writing.
                    remaining = entrySize;
                    padRemaining = pad;
                    state = remaining > 0 ? "SKIP_DATA" : (padRemaining > 0 ? "PADDING" : "HEADER");
                    continue;
                }

                if (state === "FILE_DATA") {
                    const take = Math.min(remaining, value.byteLength - offset);
                    await opfsMount.writeChunk(activeFD, value.subarray(offset, offset + take));
                    offset += take;
                    remaining -= take;
                    if (remaining === 0) {
                        await closeActiveFD();
                        filesExtracted++;
                        emitProgress("extracting");
                        state = padRemaining > 0 ? "PADDING" : "HEADER";
                    }
                    continue;
                }

                if (state === "META_DATA") {
                    const take = Math.min(remaining, value.byteLength - offset);
                    metaBuf.set(value.subarray(offset, offset + take), metaFill);
                    metaFill += take;
                    offset += take;
                    remaining -= take;
                    if (remaining === 0) {
                        if (metaType === 120 /* 'x' */) {
                            paxNext = parsePaxRecords(metaBuf);
                        } else if (metaType === 103 /* 'g' */) {
                            paxGlobal = Object.assign(paxGlobal, parsePaxRecords(metaBuf));
                        } else if (metaType === 76 /* 'L' */) {
                            gnuLongName = readNullTermString(metaBuf, 0, metaBuf.length);
                        }
                        metaBuf = null;
                        state = padRemaining > 0 ? "PADDING" : "HEADER";
                    }
                    continue;
                }

                if (state === "SKIP_DATA") {
                    const take = Math.min(remaining, value.byteLength - offset);
                    offset += take;
                    remaining -= take;
                    if (remaining === 0) {
                        state = padRemaining > 0 ? "PADDING" : "HEADER";
                    }
                    continue;
                }

                if (state === "PADDING") {
                    const take = Math.min(padRemaining, value.byteLength - offset);
                    offset += take;
                    padRemaining -= take;
                    if (padRemaining === 0) {
                        state = "HEADER";
                    }
                    continue;
                }

                if (state === "EOF") {
                    offset = value.byteLength;
                    break;
                }
            }
        }

        if (state === "FILE_DATA" || state === "META_DATA" || state === "SKIP_DATA" || headerFill > 0) {
            throw makeCodedError("ARCHIVE_ERROR", "Truncated tar.gz archive");
        }
        if (filesExtracted === 0) {
            throw makeCodedError("ARCHIVE_ERROR", "Index archive contained no files");
        }
        emitProgress("extracting", true);
        return { filesExtracted, loadedBytes, totalBytes };
    } catch (err) {
        await closeActiveFD().catch(() => {});
        throw err;
    } finally {
        reader.releaseLock();
    }
}

// --- RPC Handlers ---

async function handleHydrate(req) {
    const store = req.store || DEFAULT_STORE;
    const packUrl = req.packUrl;
    const sha256 = typeof req.sha256 === "string" ? req.sha256.trim() : "";
    const force = !!req.force;

    const opfsMount = await ensureMount(store);
    const existingSha = await opfsMount.readMarker(MARKER_PATH);

    if (!force && sha256 && existingSha && existingSha.trim() === sha256) {
        postMessage({ type: "progress", phase: "opening", cached: true, loaded: 0, total: 0, files: 0 });
        await ensureWasm();
        if (dbOpened) {
            await callWasm({ op: "close" }).catch(() => {});
            dbOpened = false;
        }
        const openRes = await callWasm({ op: "open", dir: DB_DIR });
        dbOpened = true;
        return { cached: true, manifest: openRes?.manifest || openRes };
    }

    if (!packUrl) {
        throw makeCodedError("WORKER_ERROR", "Missing packUrl for hydrate");
    }

    if (dbOpened) {
        await callWasm({ op: "close" }).catch(() => {});
        dbOpened = false;
    }

    // Remove marker first so an interrupted extraction never looks valid on reload.
    await opfsMount.removePath(MARKER_PATH);
    await opfsMount.resetDir(DB_DIR);

    postMessage({ type: "progress", phase: "downloading", cached: false, loaded: 0, total: 0, files: 0 });
    const response = await fetch(packUrl);
    if (!response.ok) {
        throw makeCodedError("NETWORK_ERROR", `Failed to download index pack (HTTP ${response.status})`);
    }

    const extractStats = await extractTarGzToOPFS(response, opfsMount, DB_DIR, progress => {
        postMessage({ type: "progress", ...progress });
    });

    if (sha256) {
        await opfsMount.writeMarker(MARKER_PATH, sha256);
    }

    postMessage({
        type: "progress",
        phase: "opening",
        cached: false,
        loaded: extractStats.loadedBytes,
        total: extractStats.totalBytes,
        files: extractStats.filesExtracted
    });

    await ensureWasm();
    const openRes = await callWasm({ op: "open", dir: DB_DIR });
    dbOpened = true;
    return {
        cached: false,
        manifest: openRes?.manifest || openRes,
        filesExtracted: extractStats.filesExtracted
    };
}

async function handleClearCache(req) {
    if (dbOpened) {
        await callWasm({ op: "close" }).catch(() => {});
        dbOpened = false;
    }
    const opfsMount = await ensureMount(req.store || DEFAULT_STORE);
    await opfsMount.removePath(MARKER_PATH);
    await opfsMount.resetDir(DB_DIR);
    return { ok: true };
}

self.onmessage = e => {
    if (!e.data || typeof e.data !== "object") return;
    const { id, ...req } = e.data;
    chain = chain.then(async () => {
        try {
            let value;
            switch (req.op) {
                case "hydrate":
                    value = await handleHydrate(req);
                    break;
                case "clearCache":
                    value = await handleClearCache(req);
                    break;
                case "stats":
                case "search":
                case "module":
                    if (!dbOpened) {
                        throw makeCodedError("WORKER_ERROR", "TreeDB database is not open");
                    }
                    value = await callWasm(req);
                    break;
                case "close":
                    if (dbOpened) {
                        value = await callWasm({ op: "close" });
                        dbOpened = false;
                    } else {
                        value = { ok: true };
                    }
                    break;
                default:
                    throw makeCodedError("WORKER_ERROR", `Unknown worker op: "${req.op}"`);
            }
            postMessage({ id, value });
        } catch (err) {
            const info = classifyError(err);
            postMessage({ id, error: info.message, code: info.code });
        } finally {
            rejectActive = null;
        }
    });
};
