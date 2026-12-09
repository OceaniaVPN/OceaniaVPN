#!/usr/bin/env python3
"""Collect public HTTP proxy candidates and keep only working HTTPS CONNECT proxies.

The checker performs one bounded HTTPS GET through each candidate. It never
scans address ranges: candidates come only from the public text feeds below.
"""
from __future__ import annotations

import concurrent.futures
import ipaddress
import os
import time
from datetime import datetime, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener, urlopen

FEEDS = [
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
    "https://raw.githubusercontent.com/MADEVAL/free-proxy-list/main/http.txt",
    "https://raw.githubusercontent.com/proxy-free/free-proxy-list/main/http.txt",
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    "https://raw.githubusercontent.com/Dahono-com/free-proxy-list/main/proxies/http.txt",
]

OUTPUT_FILE = "src/proxy-list.txt"
TEST_URL = "https://www.cloudflare.com/cdn-cgi/trace"
FETCH_TIMEOUT = 15
PROXY_TIMEOUT = 4.5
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


def check_proxy(endpoint: str) -> tuple[str, float] | None:
    proxy_url = "http://" + endpoint
    opener = build_opener(ProxyHandler({
        "http": proxy_url,
        "https": proxy_url,
    }))
    request = Request(TEST_URL, headers={
        "User-Agent": "StekloVPN-Proxy-Healthcheck/1.0",
        "Accept": "text/plain",
        "Connection": "close",
    })
    started = time.perf_counter()
    try:
        with opener.open(request, timeout=PROXY_TIMEOUT) as response:
            if response.status != 200:
                return None
            body = response.read(4096).decode("utf-8", errors="replace")
            # Cloudflare's trace response includes the observed egress IP.
            # Requiring this marker rejects fake proxy banners and error pages.
            if "ip=" not in body or "http=" not in body:
                return None
        elapsed_ms = (time.perf_counter() - started) * 1000
        return endpoint, round(elapsed_ms, 1)
    except (HTTPError, URLError, TimeoutError, OSError, ValueError):
        return None
    except Exception:
        return None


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
        "# Each entry passed HTTPS CONNECT and a complete HTTP response check.",
        "🌐 Проверенные HTTP",
        *(endpoint for endpoint, _latency in working),
    ]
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
