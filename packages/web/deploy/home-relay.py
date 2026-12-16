# /// script
# requires-python = ">=3.11"
# dependencies = ["curl_cffi"]
# ///
"""Home relay: fetches pages for the server's MCP worker from a home connection.

Letterboxd, Reddit, MediaMarkt and a few others refuse the server's datacenter IP
and tell a script's TLS handshake from a browser's. This runs on a home machine on
the same tailnet as the server and fetches with Chrome's TLS fingerprint
(curl_cffi), so those sites see an ordinary browser on a home connection.

Listens only on the machine's tailnet address. A request is
  POST /  x-relay-key: <key>  x-relay-url: <url>  x-relay-method: GET
          x-relay-headers: <JSON of request headers>  body: the request body
and gets the upstream status, content type and body back. Only HOSTS are fetched.

Config in ~/.config/truescore-relay.env: RELAY_KEY (shared with the server's
TRUESCORE_HOME_RELAY_KEY) and RELAY_BIND (this machine's tailnet IP).
Runs under launchd: ~/Library/LaunchAgents/com.mohamed.truescore-home-relay.plist.
"""

import gzip
import hmac
import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from curl_cffi import requests

for line in (Path.home() / ".config/truescore-relay.env").read_text().splitlines():
    if "=" in line and not line.startswith("#"):
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())

KEY = os.environ["RELAY_KEY"].encode()
BIND = os.environ["RELAY_BIND"]
PORT = int(os.environ.get("RELAY_PORT", "8787"))
HOSTS = re.compile(
    r"(^|\.)(letterboxd\.com|ltrbxd\.com|reddit\.com|booking\.com|ikea\.com"
    r"|instagram\.com|cdninstagram\.com|fbcdn\.net"  # bjj-stats' instagram-post photos.py, read logged out
    r"|mediamarkt\.(de|at|nl|be|es|it|ch|pl|hu|pt|se|lu)|saturn\.de"
    r"|decathlon\.(mt|de|fr|es|it|nl|be|at|ch|lu|pl|pt|co\.uk|ie|se|dk|fi|cz|sk|hu|ro|hr|si|gr|bg|lt|lv|ee))$"
)
MAX_HOPS = 5
# The impersonation sets these to match its own Chrome; the caller's would contradict it.
DROP = re.compile(r"^(user-agent|accept-encoding|content-length|host|connection|sec-ch-.*)$", re.I)
local = threading.local()


def session():
    if not hasattr(local, "s"):
        local.s = requests.Session(impersonate="chrome")
    return local.s


def relayed(url):
    parts = urlsplit(url)
    return parts.scheme == "https" and bool(HOSTS.search(parts.hostname or ""))


class Relay(BaseHTTPRequestHandler):
    # Kept-alive connections spare each fetch a fresh handshake over the tailnet's round trip.
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        # Read first: an unread body would be taken for the next request on the connection.
        size = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(size) if size else None
        if not hmac.compare_digest(self.headers.get("x-relay-key", "").encode(), KEY):
            return self.reply(401, b"bad key")
        url = self.headers.get("x-relay-url", "")
        if not relayed(url):
            return self.reply(403, b"host not relayed")
        headers = {k: v for k, v in json.loads(self.headers.get("x-relay-headers") or "{}").items() if not DROP.match(k)}
        method = self.headers.get("x-relay-method", "GET")
        # Redirects are followed by hand, each hop checked against HOSTS like the first.
        for _ in range(MAX_HOPS + 1):
            try:
                r = session().request(method, url, headers=headers, data=body, timeout=30, allow_redirects=False)
            except Exception as e:  # noqa: BLE001 — any upstream failure is the caller's 502
                return self.reply(502, str(e).encode())
            location = r.headers.get("location")
            if r.status_code not in (301, 302, 303, 307, 308) or not location:
                return self.reply(r.status_code, r.content, r.headers.get("content-type"), url)
            url = urljoin(url, location)
            if not relayed(url):
                return self.reply(403, b"redirect leaves the relayed hosts")
            if r.status_code == 303 or (r.status_code in (301, 302) and method == "POST"):
                method, body = "GET", None
        self.reply(508, b"too many redirects")

    def reply(self, status, body, content_type=None, final_url=None):
        self.send_response(status)
        # Pages go back compressed: a home connection's upload is the slowest leg of a relayed fetch.
        if len(body) > 1024 and "gzip" in self.headers.get("accept-encoding", ""):
            body = gzip.compress(body, compresslevel=5)
            self.send_header("content-encoding", "gzip")
        if content_type:
            self.send_header("content-type", content_type)
        if final_url:
            self.send_header("x-relay-final-url", final_url)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


class Server(ThreadingHTTPServer):
    request_queue_size = 64
    daemon_threads = True


Server((BIND, PORT), Relay).serve_forever()
