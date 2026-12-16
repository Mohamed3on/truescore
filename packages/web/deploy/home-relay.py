# /// script
# requires-python = ">=3.11"
# dependencies = ["curl_cffi", "cryptography"]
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

Letterboxd is read signed in, as the extension reads it: with the cookies of this machine's Chrome (Default profile), decrypted in memory with its
"Chrome Safe Storage" key from the login keychain (macOS asks once to allow it).
They go only on GETs and the watched-films lookup, never on anything that could
change the account. (Goodreads stays off the relay: its AWS WAF challenges a home
connection's scripted fetches, while the server's own IP reads it fine.)
"""

import gzip
import hashlib
import hmac
import json
import os
import re
import sqlite3
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, urljoin, urlsplit

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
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

SIGNED_IN = re.compile(r"(^|\.)letterboxd\.com$")
# Letterboxd's metadata lookup is a POST that only reads: which of some films are watched, and their ratings.
READ_POSTS = {"/ajax/letterboxd-metadata/"}
CHROME_COOKIES = Path.home() / "Library/Application Support/Google/Chrome/Default/Cookies"
# Cloudflare binds its clearance to the browser that earned it, whose TLS fingerprint this isn't.
SKIP_COOKIES = {"cf_clearance"}
COOKIES_FOR_S = 300
jar_lock = threading.Lock()
jar = {"at": 0.0, "cookies": []}
chrome_key = []


def decrypt(blob, version):
    if not chrome_key:
        password = subprocess.run(
            ["security", "find-generic-password", "-w", "-s", "Chrome Safe Storage"],
            capture_output=True, check=True, text=True,
        ).stdout.strip()
        chrome_key.append(hashlib.pbkdf2_hmac("sha1", password.encode(), b"saltysalt", 1003, 16))
    decryptor = Cipher(algorithms.AES(chrome_key[0]), modes.CBC(b" " * 16)).decryptor()
    padded = decryptor.update(blob[3:]) + decryptor.finalize()
    plain = padded[: -padded[-1]]
    # From version 24 a value starts with the SHA-256 of its host.
    return (plain[32:] if version >= 24 else plain).decode()


def chrome_cookies(host):
    with jar_lock:
        if time.time() - jar["at"] > COOKIES_FOR_S:
            # Immutable: Chrome holds the file locked while it runs.
            db = sqlite3.connect(f"file:{quote(str(CHROME_COOKIES))}?immutable=1", uri=True)
            try:
                version = int(db.execute("SELECT value FROM meta WHERE key = 'version'").fetchone()[0])
                # Chrome counts microseconds from 1601; 0 is a session cookie.
                now = int((time.time() + 11644473600) * 1e6)
                rows = db.execute(
                    "SELECT host_key, name, value, encrypted_value FROM cookies"
                    " WHERE host_key LIKE '%letterboxd.com'"
                    " AND (expires_utc = 0 OR expires_utc > ?)",
                    (now,),
                ).fetchall()
            finally:
                db.close()
            jar["cookies"] = [
                (h, n, v or decrypt(e, version)) for h, n, v, e in rows if n not in SKIP_COOKIES
            ]
            jar["at"] = time.time()
        cookies = jar["cookies"]
    return {n: v for h, n, v in cookies if host == h.lstrip(".") or (h.startswith(".") and host.endswith(h))}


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
            host = urlsplit(url).hostname or ""
            s = session()
            cookies = None
            if SIGNED_IN.search(host):
                # Only the user's own cookies, and only on reads: none a response set linger in the session.
                for c in [c for c in s.cookies.jar if SIGNED_IN.search(c.domain.lstrip("."))]:
                    s.cookies.jar.clear(c.domain, c.path, c.name)
                if method == "GET" or urlsplit(url).path in READ_POSTS:
                    try:
                        cookies = chrome_cookies(host)
                    except Exception as e:  # noqa: BLE001 — unreadable cookies: the page is read signed out
                        print(f"chrome cookies: {e}", flush=True)
            try:
                r = s.request(method, url, headers=headers, data=body, cookies=cookies, timeout=30, allow_redirects=False)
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


# Asked at start, so macOS's keychain prompt comes up now rather than in the middle of a read.
threading.Thread(target=chrome_cookies, args=("letterboxd.com",), daemon=True).start()
Server((BIND, PORT), Relay).serve_forever()
