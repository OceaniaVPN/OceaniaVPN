#!/usr/bin/env python3
"""Collect public HTTP proxy candidates and verify them from the bot Cloudflare Worker."""
from __future__ import annotations

import base64
import concurrent.futures
import ipaddress
import json
import os
import threading
import time
from datetime import datetime, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from urllib.request import Request, urlopen

FEEDS = [
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
    "https://raw.githubusercontent.com/MADEVAL/free-proxy-list/main/http.txt",
    "https://raw.githubusercontent.com/proxy-free/free-proxy-list/main/http.txt",
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    "https://raw.githubusercontent.com/Dahono-com/free-proxy-list/main/proxies/http.txt",
]

OUTPUT_FILE = "src/proxy-list.txt"
FETCH_TIMEOUT = 15
WORKER_CHECK_URL = "https://phantom-crete-zloy.novogodniysait.workers.dev/proxy-collector/check"
OIDC_AUDIENCE = "steklo-http-proxy-collector"
CHECK_BATCH_SIZE = 8
CHECK_REQUEST_WORKERS = 4
GROUP_SIZE = 25
MAX_SOURCE_BYTES = 4_000_000
MAX_PER_SOURCE = 900
MAX_CANDIDATES = 3_200
MAX_OUTPUT = 1_000
OIDC_REFRESH_SKEW_SECONDS = 60

_oidc_token_cache: str | None = None
_oidc_token_refresh_at = 0.0
_oidc_token_lock = threading.Lock()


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


def get_github_oidc_token(force_refresh: bool = False) -> str:
    """Get and cache a GitHub OIDC token only until shortly before its expiry."""
    global _oidc_token_cache, _oidc_token_refresh_at

    with _oidc_token_lock:
        now = time.time()
        if not force_refresh and _oidc_token_cache and now < _oidc_token_refresh_at:
            return _oidc_token_cache

        request_url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", "").strip()
        request_token = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "").strip()
        if not request_url or not request_token:
            raise RuntimeError(
                "GitHub OIDC token is unavailable. The workflow must grant id-token: write."
            )

        parts = urlsplit(request_url)
        query = dict(parse_qsl(parts.query, keep_blank_values=True))
        query["audience"] = OIDC_AUDIENCE
        token_url = urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))
        request = Request(token_url, headers={
            "Authorization": f"Bearer {request_token}",
            "Accept": "application/json",
        })
        with urlopen(request, timeout=15) as response:
            payload = json.loads(response.read(100_000).decode("utf-8"))
        token = payload.get("value")
        if not isinstance(token, str) or not token:
            raise RuntimeError("GitHub OIDC response did not contain an identity token")

        # Read exp only to decide when to refresh the cache. The Worker still
        # validates the JWT signature and every trust claim independently.
        try:
            payload_segment = token.split(".")[1]
            decoded = base64.urlsafe_b64decode(
                payload_segment + "=" * ((4 - len(payload_segment) % 4) % 4)
            )
            claims = json.loads(decoded.decode("utf-8"))
            expiry = float(claims["exp"])
        except (IndexError, KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
            raise RuntimeError("GitHub OIDC token has no valid exp claim") from error

        _oidc_token_cache = token
        _oidc_token_refresh_at = max(now, expiry - OIDC_REFRESH_SKEW_SECONDS)
        return token


def check_batch_with_worker(batch: list[str]) -> list[tuple[str, float]]:
    """Ask the bot's own Cloudflare Worker to perform the real proxy check."""
    payload = json.dumps({"endpoints": batch}).encode("utf-8")
    result = None
    last_error: Exception | None = None

    # Short-lived OIDC tokens and transient Worker/network failures are retried.
    for attempt in range(1, 5):
        identity_token = get_github_oidc_token(force_refresh=attempt > 1)
        request = Request(
            WORKER_CHECK_URL,
            data=payload,
            headers={
                "Authorization": f"Bearer {identity_token}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "StekloVPN-HTTP-Proxy-Collector/1.0",
            },
            method="POST",
        )
        try:
            with urlopen(request, timeout=90) as response:
                result = json.loads(response.read(500_000).decode("utf-8"))
            last_error = None
            break
        except HTTPError as error:
            detail = error.read(1000).decode("utf-8", errors="replace")
            last_error = RuntimeError(f"Worker returned HTTP {error.code}: {detail[:300]}")
            if error.code not in {401, 408, 425, 429, 500, 502, 503, 504}:
                raise last_error from error
        except (URLError, TimeoutError, OSError) as error:
            last_error = error

        if attempt < 4:
            delay = min(3 * (2 ** (attempt - 1)), 15)
            print(
                f"[check] Temporary Worker error on attempt {attempt}/4; "
                f"retrying batch in {delay}s: {last_error}"
            )
            time.sleep(delay)

    if result is None:
        raise RuntimeError(f"Worker batch failed after 4 attempts: {last_error}")

    results = result.get("results") if isinstance(result, dict) else None
    if not isinstance(results, list) or len(results) != len(batch):
        raise RuntimeError("Cloudflare Worker returned an incomplete proxy-check batch")

    expected = set(batch)
    received: set[str] = set()
    working: list[tuple[str, float]] = []
    for item in results:
        if not isinstance(item, dict):
            raise RuntimeError("Cloudflare Worker returned a malformed proxy result")
        endpoint = item.get("endpoint")
        if endpoint not in expected or endpoint in received:
            raise RuntimeError("Cloudflare Worker returned an unexpected or duplicate endpoint")
        received.add(endpoint)
        if item.get("ok") is True:
            latency = item.get("ms")
            if not isinstance(latency, (int, float)) or latency < 0:
                raise RuntimeError("Cloudflare Worker returned an invalid proxy latency")
            working.append((endpoint, float(latency)))

    if received != expected:
        raise RuntimeError("Cloudflare Worker omitted one or more proxy candidates")
    return working


def check_candidates_via_worker(candidates: list[str]) -> list[tuple[str, float]]:
    batches = [
        candidates[offset:offset + CHECK_BATCH_SIZE]
        for offset in range(0, len(candidates), CHECK_BATCH_SIZE)
    ]
    if not batches:
        return []

    print(
        f"[check] Sending {len(candidates)} candidates in {len(batches)} batches of "
        f"up to {CHECK_BATCH_SIZE} to the bot Cloudflare Worker; output groups remain {GROUP_SIZE}... "
        "to the bot's Cloudflare Worker..."
    )

    # Validate the Worker endpoint and OIDC trust with a small first batch before scheduling the rest.
    working = check_batch_with_worker(batches[0])
    completed = 1
    print(f"[check] {completed}/{len(batches)} batches completed; {len(working)} passed")

    remaining = batches[1:]
    if not remaining:
        return working

    pool = concurrent.futures.ThreadPoolExecutor(
        max_workers=min(CHECK_REQUEST_WORKERS, len(remaining))
    )
    futures = {
        pool.submit(check_batch_with_worker, batch): batch
        for batch in remaining
    }
    try:
        for future in concurrent.futures.as_completed(futures):
            batch = futures[future]
            try:
                working.extend(future.result())
            except Exception as error:
                for pending in futures:
                    pending.cancel()
                raise RuntimeError(
                    f"Cloudflare Worker check failed for batch starting at "
                    f"{batch[0]}: {error}"
                ) from error

            completed += 1
            if completed % 8 == 0 or completed == len(batches):
                print(
                    f"[check] {completed}/{len(batches)} batches completed; "
                    f"{len(working)} passed"
                )
    except Exception:
        pool.shutdown(wait=True, cancel_futures=True)
        raise
    else:
        pool.shutdown(wait=True)

    return working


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

    try:
        working = check_candidates_via_worker(candidates)
    except Exception as error:
        raise SystemExit(f"Cloudflare Worker verification failed; existing list was left unchanged: {error}") from error

    working.sort(key=lambda item: item[1])
    working = working[:MAX_OUTPUT]
    if not working:
        raise SystemExit(
            "Cloudflare Worker completed the checks but no candidate passed; "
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

    fastest = working[0][1] if working else None
    median = working[len(working) // 2][1] if working else None
    fastest_label = f"{fastest} ms" if fastest is not None else "n/a"
    median_label = f"{median} ms" if median is not None else "n/a"
    print(f"[result] {len(working)} Cloudflare-verified proxies saved to {OUTPUT_FILE}")
    print(f"[result] fastest={fastest_label}; median={median_label}")

    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as summary:
            summary.write("# HTTP proxy collector\n\n")
            summary.write(f"- Candidates collected: **{len(candidates)}**\n")
            summary.write(f"- Passed HTTPS CONNECT check: **{len(working)}**\n")
            summary.write(f"- Fastest response: **{fastest_label}**\n")
            summary.write(f"- Median response: **{median_label}**\n")
            summary.write(f"- Updated: **{generated}**\n\n")
            summary.write("| Feed | New candidates |\n|---|---:|\n")
            for feed, count in feed_stats:
                summary.write(f"| `{feed.split('/')[3]}` | {count} |\n")


if __name__ == "__main__":
    main()
