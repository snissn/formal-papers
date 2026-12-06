const UPSTREAM_BASE = "https://snissn.github.io/formal-papers";

export default {
  async fetch(request) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);
    const upstreamPath = url.pathname === "/" ? "/" : url.pathname;
    const upstreamUrl = `${UPSTREAM_BASE}${upstreamPath}${url.search}`;

    const forwardHeaders = new Headers();
    const isRangeOrLog = request.headers.has("range") || url.pathname.endsWith(".log");
    for (const name of ["range", "if-none-match", "if-modified-since", "accept"]) {
      const val = request.headers.get(name);
      if (val) forwardHeaders.set(name, val);
    }
    if (isRangeOrLog) {
      // Never request compressed encoding for byte-range .log slices; GitHub Pages
      // would otherwise serve a truncated gzip stream and fail browser decoding.
      forwardHeaders.set("accept-encoding", "identity");
    } else {
      const ae = request.headers.get("accept-encoding");
      if (ae) forwardHeaders.set("accept-encoding", ae);
    }

    const upstreamResp = await fetch(upstreamUrl, {
      method: request.method,
      headers: forwardHeaders,
      redirect: "follow",
    });

    const headers = new Headers(upstreamResp.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");

    // Ensure proper MIME type for WebAssembly streaming compilation and raw TreeDB logs.
    if (url.pathname.endsWith(".wasm")) {
      headers.set("Content-Type", "application/wasm");
    } else if (url.pathname.endsWith(".log")) {
      headers.set("Content-Type", "application/octet-stream");
      headers.delete("content-encoding");
    }

    return new Response(upstreamResp.body, {
      status: upstreamResp.status,
      statusText: upstreamResp.statusText,
      headers,
    });
  },
};
