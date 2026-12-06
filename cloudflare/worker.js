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
    for (const name of ["range", "if-none-match", "if-modified-since", "accept", "accept-encoding"]) {
      const val = request.headers.get(name);
      if (val) forwardHeaders.set(name, val);
    }

    const upstreamResp = await fetch(upstreamUrl, {
      method: request.method,
      headers: forwardHeaders,
      redirect: "follow",
    });

    const headers = new Headers(upstreamResp.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");

    // Ensure proper MIME type for WebAssembly streaming compilation.
    if (url.pathname.endsWith(".wasm")) {
      headers.set("Content-Type", "application/wasm");
    }

    return new Response(upstreamResp.body, {
      status: upstreamResp.status,
      statusText: upstreamResp.statusText,
      headers,
    });
  },
};
