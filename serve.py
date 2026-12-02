#!/usr/bin/env python3
"""Local static server for PoseTrack.

`python3 -m http.server` relies on the OS MIME table for Content-Type headers
and lets the browser cache files. On some systems `.css` resolves to
`text/plain`, which makes Chrome/Firefox ignore the stylesheet, and edited
files can appear stale after a normal reload.

This server always sends the correct MIME types, disables caching, and serves
the folder containing this script regardless of the current directory.

Usage:
    python3 serve.py            # http://localhost:8000
    python3 serve.py -p 8080    # different port
"""

from __future__ import annotations

import argparse
import http.server
from pathlib import Path

ROOT = Path(__file__).resolve().parent

# Keys include the leading dot to match SimpleHTTPRequestHandler.extensions_map.
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".wasm": "application/wasm",
    ".task": "application/octet-stream",
    ".txt": "text/plain; charset=utf-8",
}


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        **MIME_TYPES,
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve PoseTrack for local development.")
    parser.add_argument("-p", "--port", type=int, default=8000)
    parser.add_argument("-b", "--bind", default="127.0.0.1", help="address to bind (default: 127.0.0.1)")
    args = parser.parse_args()

    with http.server.ThreadingHTTPServer((args.bind, args.port), Handler) as httpd:
        print(f"PoseTrack running at http://localhost:{args.port}/  (Ctrl+C to stop)")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.")


if __name__ == "__main__":
    main()
