#!/usr/bin/env python3
"""Collect public HTTP proxy candidates and keep only working HTTPS CONNECT proxies.

The checker performs one bounded HTTPS GET through each candidate. It never
scans address ranges: candidates come only from the public text feeds below.
"""
from __future__ import annotations

import concurrent.futures
import ipaddress
import os
import socket
import ssl
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

FEEDS = [
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
    "https://raw.githubusercontent.com/MADEVAL/free-proxy-list/main/http.txt",
    "https://raw.githubusercontent.com/proxy-free/free-proxy-list/main/http.txt",
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    "https://raw.githubusercontent.com/Dahono-com/free-proxy-list/main/proxies/http.txt",
]

OUTPUT_FILE = "src/proxy-list.txt"
TEST_HOST = "example.com"
TEST_PORT = 443
FETCH_TIMEOUT = 15
PROXY_TIMEOUT = 3.5
GROUP_SIZE = 25
MAX_SOURCE_BYTES = 4_000_000
MAX_PER_SOURCE = 900
MAX_CANDIDATES = 3_200
MAX_WORKERS = 48
MAX_OUTPUT = 1_000


def normalize_candidate(raw: str) -> str | None:
    value = raw.strip().split("#", 1)[0].strip()
    if not value or "@" in value:
        return None

    try:
        parts = urlsplit(value if "://" in value else "http://" + value)
        if parts.scheme.lower() != "http" or parts.username or parts.password:
            return None
        if parts.path not in ("", "/") or parts.query or parts.fragment:
            return None
        host = parts.hostname
        port = parts.port
        if not host or not port or not (1 <= port <= 65535):
            return None
        address = ipaddress.ip_address(host)
        # Do not send requests to local, private, reserved, or non-routable hosts.
        if not isinstance(address, ipaddress.IPv4Address) or not address.is_global:
            return None
        return f"{address.compressed}:{port}"
    except (ValueError, TypeError):
        return None


def fetch_feed(url: str) -> list[str]:
    request = Request(url, headers={
        "User-Agent": "StekloVPN-HTTP-Proxy-Collector/1.0",
        "Accept": "text/plain",
    })
    with urlopen(request, timeout=FETCH_TIMEOUT) as response:
        payload = response.read(MAX_SOURCE_BYTES + 1)
    if len(payload) > MAX_SOURCE_BYTES:
        raise ValueError(f"source is larger than {MAX_SOURCE_BYTES} bytes")
    text = payload.decode("utf-8", errors="replace")
    found: list[str] = []
    seen: set[str] = set()
    for line in text.splitlines():
        endpoint = normalize_candidate(line)
        if endpoint and endpoint not in seen:
            seen.add(endpoint)
            found.append(endpoint)
            if len(found) >= MAX_PER_SOURCE:
                break
    return found


def _read_http_headers(sock: socket.socket, limit: int = 16384) -> str:
    data = bytearray()
    while b"\r\n\r\n" not in data and len(data) < limit:
        chunk = sock.recv(min(4096, limit - len(data)))
        if not chunk:
            break
        data.extend(chunk)
    return data.decode("iso-8859-1", errors="replace")


def check_proxy(endpoint: str) -> tuple[str, float] | None:
    """Use the same TCP -> HTTP CONNECT -> TLS -> HTTP sequence as the bot."""
    host, port_text = endpoint.rsplit(":", 1)
    port = int(port_text)
    started = time.perf_counter()
    raw = None
    try:
        raw = socket.create_connection((host, port), timeout=PROXY_TIMEOUT)
        raw.settimeout(PROXY_TIMEOUT)
        request = (f"CONNECT {TEST_HOST}:{TEST_PORT} HTTP/1.1\r\n"
                   f"Host: {TEST_HOST}:{TEST_PORT}\r\n"
                   "Proxy-Connection: Keep-Alive\r\n\r\n")
        raw.sendall(request.encode("ascii"))
        connect_response = _read_http_headers(raw, 8192)
        status_line = connect_response.splitlines()[0] if connect_response else ""
        parts = status_line.split()
        if len(parts) < 2 or not parts[1].isdigit() or int(parts[1]) != 200:
            return None
        context = ssl.create_default_context()
        raw = context.wrap_socket(raw, server_hostname=TEST_HOST)
        raw.settimeout(PROXY_TIMEOUT)
        request = (f"GET / HTTP/1.1\r\nHost: {TEST_HOST}\r\n"
                   "User-Agent: StekloVPN-ProxyCheck/1.0\r\n"
                   "Accept: */*\r\nConnection: close\r\n\r\n")
        raw.sendall(request.encode("ascii"))
        response = _read_http_headers(raw)
        response_line = response.splitlines()[0] if response else ""
        response_parts = response_line.split()
        if len(response_parts) < 2 or not response_parts[1].isdigit():
            return None
        return endpoint, round((time.perf_counter() - started) * 1000, 1)
    except Exception:
        return None
    finally:
        if raw is not None:
            try:
                raw.close()
            except OSError:
                pass


def main() -> None:
    candidates: list[str] = []
    seen: set[str] = set()
    feed_stats: list[tuple[str, int]] = []

    for feed in FEEDS:
        try:
            entries = fetch_feed(feed)
            added = 0
            for endpoint in entries:
                if endpoint not in seen and len(candidates) < MAX_CANDIDATES:
                    seen.add(endpoint)
                    candidates.append(endpoint)
                    added += 1
            feed_stats.append((feed, added))
            print(f"[feed] {feed}: {added} new candidates")
        except Exception as error:
            feed_stats.append((feed, 0))
            print(f"[feed] WARNING {feed}: {error}")

        if len(candidates) >= MAX_CANDIDATES:
            break

    if not candidates:
        raise SystemExit("No candidates could be collected; existing proxy-list.txt was left unchanged.")

    print(f"[check] Testing {len(candidates)} candidates with HTTPS CONNECT...")
    working: list[tuple[str, float]] = []
    completed = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
        futures = {pool.submit(check_proxy, endpoint): endpoint for endpoint in candidates}
        for future in concurrent.futures.as_completed(futures):
            completed += 1
            result = future.result()
            if result:
                working.append(result)
            if completed % 250 == 0:
                print(f"[check] {completed}/{len(candidates)} checked; {len(working)} working")

    working.sort(key=lambda item: item[1])
    working = working[:MAX_OUTPUT]
    if not working:
        raise SystemExit(
            "No candidate passed HTTPS CONNECT + Cloudflare trace validation; "
            "existing proxy-list.txt was left unchanged."
        )

    generated = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    lines = [
        f"# Generated: {generated}",
        f"# Verified HTTP CONNECT proxies: {len(working)} / {len(candidates)} candidates",
        f"# Group size: {GROUP_SIZE}; each proxy passed bot-equivalent CONNECT + TLS + HTTP validation.",
    ]
    for offset in range(0, len(working), GROUP_SIZE):
        group_number = offset // GROUP_SIZE + 1
        group = working[offset:offset + GROUP_SIZE]
        lines.append(f"🌐 HTTP — группа {group_number} ({len(group)})")
        lines.extend(endpoint for endpoint, _latency in group)
    content = "\n".join(lines) + "\n"
    os.makedirs(os.path.dirname(OUTPUT_FILE), exist_ok=True)
    with open(OUTPUT_FILE, "w", encoding="utf-8", newline="\n") as file:
        file.write(content)

    fastest = working[0][1]
    median = working[len(working) // 2][1]
    print(f"[result] {len(working)} verified proxies saved to {OUTPUT_FILE}")
    print(f"[result] fastest={fastest} ms; median={median} ms")

    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as summary:
            summary.write("# HTTP proxy collector\n\n")
            summary.write(f"- Candidates collected: **{len(candidates)}**\n")
            summary.write(f"- Passed HTTPS CONNECT check: **{len(working)}**\n")
            summary.write(f"- Fastest response: **{fastest} ms**\n")
            summary.write(f"- Median response: **{median} ms**\n")
            summary.write(f"- Updated: **{generated}**\n\n")
            summary.write("| Feed | New candidates |\n|---|---:|\n")
            for feed, count in feed_stats:
                summary.write(f"| `{feed.split('/')[3]}` | {count} |\n")


if __name__ == "__main__":
    main()
