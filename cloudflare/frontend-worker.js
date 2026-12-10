// ChamPDF frontend Worker. Static assets are served by the assets binding;
// this Worker runs first for every request (run_worker_first in wrangler.jsonc):
// apex to www redirect, /api, /docs, /openapi.json to the backend, /s/<token>
// to the signing page, LibreOffice gz files from R2, everything else from assets.
// It replaces nginx.railway.conf.template and vercel.json.
// shortcut: Host cannot be overridden on a Worker subrequest, so the backend
// sees its own hostname; the original host is sent in X-Forwarded-Host.
// Upgrade when: the backend starts routing on the Host header.

const SECURITY_HEADERS = {
  'X-Frame-Options': 'SAMEORIGIN',
  'X-Content-Type-Options': 'nosniff',
  'X-XSS-Protection': '1; mode=block',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

export async function proxyToBackend(request, env) {
  const url = new URL(request.url);
  const origin = new URL(env.BACKEND_ORIGIN || 'https://champdf-api.internal');
  const target = new URL(url.pathname + url.search, origin);

  const headers = new Headers(request.headers);
  const ip = request.headers.get('CF-Connecting-IP') || '';
  headers.set('X-Real-IP', ip);
  headers.set('X-Forwarded-For', ip);
  headers.set('X-Forwarded-Proto', 'https');
  headers.set('X-Forwarded-Host', url.host);
  headers.set('X-Forwarded-Port', '443');

  // redirect: 'manual' mirrors nginx proxy_redirect off (Location passes through).
  const upstreamRequest = new Request(target, {
    method: request.method,
    headers,
    body: request.body,
    duplex: 'half', // streaming body; required by the Fetch spec and by Node (tests)
    redirect: 'manual',
  });
  // On Cloudflare the backend is the champdf-api Worker, reached over a service
  // binding (env.API): no public hostname, no extra hop. BACKEND_ORIGIN stays
  // as the fallback for pointing a preview at another backend.
  const upstream = env.API
    ? await env.API.fetch(upstreamRequest)
    : await fetch(upstreamRequest);

  const response = new Response(upstream.body, upstream);
  for (const [k, v] of Object.entries(SECURITY_HEADERS))
    response.headers.set(k, v);
  return response;
}

// The two LibreOffice WASM files exceed the 25 MiB Workers asset cap, so they
// live in R2 (bucket champdf-wasm) and are served gzip-encoded like nginx did.
const WASM_TYPES = {
  '/libreoffice-wasm/soffice.wasm.gz': 'application/wasm',
  '/libreoffice-wasm/soffice.data.gz': 'application/octet-stream',
};

async function serveWasm(request, env, type) {
  const object = await env.WASM.get(
    new URL(request.url).pathname.split('/').pop()
  );
  if (!object) return new Response('Not Found', { status: 404 });
  return new Response(object.body, {
    encodeBody: 'manual', // body is already gzip; stop the edge gzipping it twice
    headers: {
      ...SECURITY_HEADERS,
      'Content-Type': type,
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Cache-Control': 'public, immutable, max-age=31536000',
    },
  });
}

// Paths the old hosts rewrote (vercel.json, nginx): API docs come from the
// backend, signer links /s/<token> open the signing page.
const isBackendPath = (p) =>
  p.startsWith('/api/') || p === '/docs' || p === '/openapi.json';

// One public host for search engines: the apex redirects to www, which is
// what the canonical tags, sitemap and robots.txt name.
const CANONICAL_HOST = 'www.champdf.com';
const APEX_HOST = 'champdf.com';

async function serveAsset(request, env, url) {
  // Internal links use /tool.html while canonical URLs are /tool. Serve the
  // page at both with 200 instead of the assets layer's 307 hop on every click.
  if (url.pathname.endsWith('.html') && !url.pathname.endsWith('/index.html')) {
    const clean = new URL(url.pathname.slice(0, -5) + url.search, url);
    const res = await env.ASSETS.fetch(new Request(clean, request));
    if (res.status === 200) return res;
  }
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === APEX_HOST) {
      url.hostname = CANONICAL_HOST;
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }
    const wasmType = WASM_TYPES[url.pathname];
    if (wasmType) return serveWasm(request, env, wasmType);
    if (url.pathname.startsWith('/s/') && env.ASSETS) {
      return env.ASSETS.fetch(
        new Request(new URL('/sign-document', url), request)
      );
    }
    if (!isBackendPath(url.pathname) && env.ASSETS) {
      return serveAsset(request, env, url);
    }
    if (!env.API && !env.BACKEND_ORIGIN) {
      return new Response(
        'No backend configured (API binding or BACKEND_ORIGIN)',
        { status: 500 }
      );
    }
    try {
      return await proxyToBackend(request, env);
    } catch {
      return new Response('Bad Gateway', { status: 502 });
    }
  },
};
