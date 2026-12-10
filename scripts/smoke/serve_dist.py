"""Serve dist/ the way nginx.conf does, for local smoke tests.

Mirrors the two nginx behaviours the browser tools depend on: COOP/COEP on
every response (SharedArrayBuffer for the WASM runtimes) and Content-Encoding
gzip for the pre-compressed LibreOffice runtime files.

Usage: python scripts/smoke/serve_dist.py [port] [root]
"""

import functools
import http.server
import os
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 3130
ROOT = sys.argv[2] if len(sys.argv) > 2 else "dist"
# NO_GZIP_HEADER=1 behaves like Vercel or Vite: soffice.*.gz without
# Content-Encoding, so the loader must gunzip the runtime itself (#16).
GZIP_HEADER = os.environ.get("NO_GZIP_HEADER") != "1"


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".mjs": "text/javascript",
        ".js": "text/javascript",
    }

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
