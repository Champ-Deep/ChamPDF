"""Serve dist/ the way nginx.conf does, for local smoke tests.

Mirrors the two nginx behaviours the browser tools depend on: COOP/COEP on
every response (SharedArrayBuffer for the WASM runtimes) and Content-Encoding
gzip for the pre-compressed LibreOffice runtime files.

With SMOKE_API_URL=http://127.0.0.1:<port> it also forwards /api/ to a local
backend, as nginx's /api/ location does, so the server tools can be smoked.

Usage: python scripts/smoke/serve_dist.py [port] [root]
"""

import functools
import http.server
import os
import sys
import urllib.error
import urllib.request

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 3130
ROOT = sys.argv[2] if len(sys.argv) > 2 else "dist"
# NO_GZIP_HEADER=1 behaves like Vercel or Vite: soffice.*.gz without
# Content-Encoding, so the loader must gunzip the runtime itself (#16).
GZIP_HEADER = os.environ.get("NO_GZIP_HEADER") != "1"
API = os.environ.get("SMOKE_API_URL", "").rstrip("/")
HOP = {"connection", "keep-alive", "transfer-encoding", "content-length", "host"}


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".mjs": "text/javascript",
        ".js": "text/javascript",
    }

    def _proxy(self) -> bool:
        if not (API and self.path.startswith("/api/")):
            return False
        n = int(self.headers.get("Content-Length") or 0)
        req = urllib.request.Request(
            API + self.path, data=self.rfile.read(n) if n else None, method=self.command,
            headers={k: v for k, v in self.headers.items() if k.lower() not in HOP})
        try:
            res = urllib.request.urlopen(req, timeout=600)
        except urllib.error.HTTPError as err:
            res = err
        except OSError as err:  # backend down: say so, like nginx's 502
            self.send_error(502, f"backend unreachable: {err}")
            return True
        body = res.read()
        self.send_response(res.status)
        for k, v in res.headers.items():
            if k.lower() not in HOP:
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        return True

    def do_GET(self):
        if not self._proxy():
            super().do_GET()

    def do_POST(self):
        if not self._proxy():
            self.send_error(501, "no backend: set SMOKE_API_URL")

    def guess_type(self, path):
        path = str(path)
        if path.endswith("soffice.wasm.gz"):
            return "application/wasm"
        if path.endswith("soffice.data.gz"):
            return "application/octet-stream"
        return super().guess_type(path)

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if self.path.split("?")[0].endswith(("soffice.wasm.gz", "soffice.data.gz")) and GZIP_HEADER:
            self.send_header("Content-Encoding", "gzip")
        super().end_headers()

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    handler = functools.partial(Handler, directory=ROOT)
    with http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler) as srv:
        print(f"serving {ROOT} on http://127.0.0.1:{PORT}", flush=True)
        srv.serve_forever()
