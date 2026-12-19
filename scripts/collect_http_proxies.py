#!/usr/bin/env python3
"""Сборщик публичных HTTP-прокси для декодера StekloVPN.

Конвейер:
  1. Скачивает кандидатов из нескольких фидов (справедливо, по кругу — ни один
     фид не вытесняет остальные) и добавляет прокси из прошлого списка.
  2. Проверяет каждый: TCP -> HTTP CONNECT -> TLS (с проверкой сертификата)
     -> реальный HTTP-ответ от контрольного сайта (защита от MITM/подмены).
     Сначала проверка в Cloudflare Worker бота (как делает бот), при сбое
     отдельных батчей они добираются локально на раннере.
  3. Определяет страну по IP (ip-api.com batch, запасной api.country.is).
  4. Пишет src/proxy-list.txt в формате «заголовок страны + IP:port»,
     который напрямую понимает декодер (parseProxyList в src/proxy-check.js).

Если ничего не прошло проверку — старый список остаётся нетронутым.
"""
from __future__ import annotations

import base64
import concurrent.futures
import ipaddress
import itertools
import json
import os
import re
import socket
import ssl
import threading
import time
from collections import defaultdict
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
    "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt",
    "https://raw.githubusercontent.com/officialputuid/KangProxy/KangProxy/http/http.txt",
    "https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt",
]

OUTPUT_FILE = "src/proxy-list.txt"

# --- лимиты -----------------------------------------------------------------
FETCH_TIMEOUT = 15
MAX_SOURCE_BYTES = 4_000_000
MAX_PER_SOURCE = 1_200
MAX_CANDIDATES = 3_600
MAX_OUTPUT = 400            # всего прокси в итоговом списке
MAX_PER_COUNTRY = 12        # на одну страну (в Telegram-клавиатуре не больше 12 строк)
MIN_PER_COUNTRY = 1
MAX_COUNTRIES = 25
MAX_LIST_BYTES = 190_000    # декодер отвергает список > 200 000 символов
MAX_LATENCY_MS = 4_000

# --- проверка через Worker ---------------------------------------------------
WORKER_CHECK_URL = "https://phantom-crete-zloy.novogodniysait.workers.dev/proxy-collector/check"
OIDC_AUDIENCE = "steklo-http-proxy-collector"
OIDC_REFRESH_SKEW_SECONDS = 60
CHECK_BATCH_SIZE = 8
CHECK_REQUEST_WORKERS = 4
WORKER_UNAVAILABLE_CODES = {400, 403, 404, 405, 410, 413, 530}
MAX_WORKER_BATCH_FAILURES = 25   # дальше считаем Worker недоступным

# --- локальная проверка ------------------------------------------------------
LOCAL_CHECK_TIMEOUT = 5.0
LOCAL_CHECK_WORKERS = 96
# Контрольные цели: должны ответить корректно ОБА (проверка CONNECT на разные хосты).
LOCAL_TARGETS = [
    ("example.com", 443, "/", b"Example Domain"),
    ("www.gstatic.com", 443, "/generate_204", None),   # ожидаем 204
]

# --- геолокация --------------------------------------------------------------
GEO_BATCH = 100
GEO_PAUSE_SECONDS = 4.5   # бесплатный лимит ip-api: 15 запросов/мин

# Названия стран — ровно те, что знает FLAG_BY_COUNTRY в src/proxy-check.js.
COUNTRY_RU = {
    "US": "США", "FR": "Франция", "TR": "Турция", "PL": "Польша", "GR": "Греция",
    "IT": "Италия", "ES": "Испания", "GB": "Великобритания", "BG": "Болгария",
    "DE": "Германия", "NL": "Нидерланды", "RO": "Румыния", "UA": "Украина",
    "AT": "Австрия", "CZ": "Чехия", "CA": "Канада", "SE": "Швеция", "FI": "Финляндия",
    "NO": "Норвегия", "DK": "Дания", "CH": "Швейцария", "BE": "Бельгия",
    "PT": "Португалия", "IE": "Ирландия", "HU": "Венгрия", "LT": "Литва",
    "LV": "Латвия", "EE": "Эстония", "SK": "Словакия", "RS": "Сербия",
    "MD": "Молдова", "KZ": "Казахстан", "GE": "Грузия", "AM": "Армения",
    "AZ": "Азербайджан", "BY": "Беларусь", "IL": "Израиль", "AE": "ОАЭ",
    "IN": "Индия", "JP": "Япония", "KR": "Южная Корея", "SG": "Сингапур",
    "HK": "Гонконг", "TW": "Тайвань", "CN": "Китай", "TH": "Таиланд",
    "VN": "Вьетнам", "ID": "Индонезия", "MY": "Малайзия", "PH": "Филиппины",
    "AU": "Австралия", "NZ": "Новая Зеландия", "BR": "Бразилия", "AR": "Аргентина",
    "MX": "Мексика", "CL": "Чили", "CO": "Колумбия", "EC": "Эквадор",
    "ZA": "ЮАР", "EG": "Египет", "KE": "Кения", "NG": "Нигерия", "BD": "Бангладеш",
    "PK": "Пакистан", "KH": "Камбоджа", "NP": "Непал", "IR": "Иран", "IQ": "Ирак",
    "SA": "Саудовская Аравия", "RU": "Россия", "PE": "Перу", "VE": "Венесуэла",
    "BO": "Боливия", "PY": "Парагвай", "UY": "Уругвай", "LK": "Шри-Ланка",
    "MN": "Монголия", "UZ": "Узбекистан", "KG": "Киргизия", "SI": "Словения",
    "HR": "Хорватия", "BA": "Босния и Герцеговина", "MK": "Северная Македония",
    "AL": "Албания", "LU": "Люксембург", "IS": "Исландия", "CY": "Кипр",
}
# Приоритет порядка стран в списке (остальные — по числу прокси).
COUNTRY_PRIORITY = ["US", "DE", "NL", "FR", "GB", "PL", "TR", "IT", "ES", "RO", "UA"]
UNKNOWN_COUNTRY = "Другие"

_oidc_token_cache: str | None = None
_oidc_token_refresh_at = 0.0
_oidc_token_lock = threading.Lock()


class WorkerUnavailable(RuntimeError):
    """Worker не может проверять прокси (не задеплоен, токен отклонён, лежит)."""


# =============================================================================
# Кандидаты
# =============================================================================
def normalize_candidate(raw: str) -> str | None:
    value = raw.strip().split("#", 1)[0].strip()
    if not value or "@" in value:
        return None
    # Фиды иногда отдают «http://1.2.3.4:80», «1.2.3.4:80 ...», «1.2.3.4:80,US».
    value = re.split(r"[\s,;|]", value, maxsplit=1)[0]
    try:
        parts = urlsplit(value if "://" in value else "http://" + value)
        if parts.scheme.lower() != "http" or parts.username or parts.password:
            return None
        if parts.path not in ("", "/") or parts.query or parts.fragment:
            return None
        host, port = parts.hostname, parts.port
        if not host or not port or not (1 <= port <= 65535):
            return None
        address = ipaddress.ip_address(host)
        if not isinstance(address, ipaddress.IPv4Address) or not address.is_global:
            return None
        if address.is_multicast or address.is_reserved:
            return None
        return f"{address.compressed}:{port}"
    except (ValueError, TypeError):
        return None


def fetch_feed(url: str) -> list[str]:
    request = Request(url, headers={
        "User-Agent": "StekloVPN-HTTP-Proxy-Collector/2.0",
        "Accept": "text/plain",
    })
    with urlopen(request, timeout=FETCH_TIMEOUT) as response:
        payload = response.read(MAX_SOURCE_BYTES + 1)
    if len(payload) > MAX_SOURCE_BYTES:
        raise ValueError(f"source is larger than {MAX_SOURCE_BYTES} bytes")
    found: list[str] = []
    seen: set[str] = set()
    for line in payload.decode("utf-8", errors="replace").splitlines():
        endpoint = normalize_candidate(line)
        if endpoint and endpoint not in seen:
            seen.add(endpoint)
            found.append(endpoint)
            if len(found) >= MAX_PER_SOURCE:
                break
    return found


def read_previous_list() -> list[str]:
    """Прокси из прошлого списка: перепроверяем их первыми, они уже были живыми."""
    try:
        with open(OUTPUT_FILE, encoding="utf-8") as file:
            items = [normalize_candidate(line) for line in file if not line.startswith("#")]
        return [item for item in items if item]
    except OSError:
        return []


def collect_candidates() -> tuple[list[str], list[tuple[str, int]]]:
    feed_lists: list[list[str]] = []
    stats: list[tuple[str, int]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(FEEDS)) as pool:
        futures = {pool.submit(fetch_feed, feed): feed for feed in FEEDS}
        results: dict[str, list[str]] = {}
        for future in concurrent.futures.as_completed(futures):
            feed = futures[future]
            try:
                results[feed] = future.result()
            except Exception as error:  # один сломанный фид не должен ронять сборку
                results[feed] = []
                print(f"[feed] WARNING {feed}: {error}")
    for feed in FEEDS:
        feed_lists.append(results.get(feed, []))

    candidates: list[str] = []
    seen: set[str] = set()
    added_by_feed = defaultdict(int)

    def add(endpoint: str, feed: str | None) -> None:
        if endpoint in seen or len(candidates) >= MAX_CANDIDATES:
            return
        seen.add(endpoint)
        candidates.append(endpoint)
        if feed is not None:
            added_by_feed[feed] += 1

    previous = read_previous_list()
    for endpoint in previous:
        add(endpoint, None)
    print(f"[feed] previous list: {len(candidates)} candidates")

    # Round-robin: по одному адресу из каждого фида по кругу.
    for row in itertools.zip_longest(*feed_lists):
        for feed, endpoint in zip(FEEDS, row):
            if endpoint:
                add(endpoint, feed)
        if len(candidates) >= MAX_CANDIDATES:
            break

    for feed in FEEDS:
        stats.append((feed, added_by_feed[feed]))
        print(f"[feed] {feed}: {added_by_feed[feed]} new candidates")
    return candidates, stats


# =============================================================================
# Проверка через Worker
# =============================================================================
def get_github_oidc_token(force_refresh: bool = False) -> str:
    global _oidc_token_cache, _oidc_token_refresh_at
    with _oidc_token_lock:
        now = time.time()
        if not force_refresh and _oidc_token_cache and now < _oidc_token_refresh_at:
            return _oidc_token_cache

        request_url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", "").strip()
        request_token = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "").strip()
        if not request_url or not request_token:
            raise WorkerUnavailable("GitHub OIDC token is unavailable (нужен id-token: write).")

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
        try:
            segment = token.split(".")[1]
            claims = json.loads(base64.urlsafe_b64decode(segment + "=" * ((4 - len(segment) % 4) % 4)))
            expiry = float(claims["exp"])
        except (IndexError, KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
            raise RuntimeError("GitHub OIDC token has no valid exp claim") from error

        _oidc_token_cache = token
        _oidc_token_refresh_at = max(now, expiry - OIDC_REFRESH_SKEW_SECONDS)
        return token


def check_batch_with_worker(batch: list[str]) -> list[tuple[str, float]]:
    payload = json.dumps({"endpoints": batch}).encode("utf-8")
    result = None
    last_error: Exception | None = None

    for attempt in range(1, 4):
        token = get_github_oidc_token(force_refresh=attempt > 1)
        request = Request(WORKER_CHECK_URL, data=payload, method="POST", headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "StekloVPN-HTTP-Proxy-Collector/2.0",
        })
        try:
            with urlopen(request, timeout=90) as response:
                result = json.loads(response.read(500_000).decode("utf-8"))
            last_error = None
            break
        except HTTPError as error:
            detail = error.read(1000).decode("utf-8", errors="replace")
            last_error = RuntimeError(f"Worker returned HTTP {error.code}: {detail[:300]}")
            if error.code in WORKER_UNAVAILABLE_CODES:
                raise WorkerUnavailable(str(last_error)) from error
            if error.code not in {401, 408, 425, 429, 500, 502, 503, 504}:
                raise last_error from error
        except (URLError, TimeoutError, OSError, ValueError) as error:
            last_error = error
        if attempt < 3:
            time.sleep(min(3 * 2 ** (attempt - 1), 12))

    if result is None:
        raise RuntimeError(f"Worker batch failed after 3 attempts: {last_error}")

    results = result.get("results") if isinstance(result, dict) else None
    if not isinstance(results, list):
        raise RuntimeError("Worker returned a malformed batch")

    expected = set(batch)
    seen: set[str] = set()
    working: list[tuple[str, float]] = []
    for item in results:
        if not isinstance(item, dict):
            continue
        endpoint = item.get("endpoint")
        if endpoint not in expected or endpoint in seen:
            continue
        seen.add(endpoint)
        latency = item.get("ms")
        if item.get("ok") is True and isinstance(latency, (int, float)) and 0 <= latency <= MAX_LATENCY_MS:
            working.append((endpoint, float(latency)))
    return working


def check_candidates_via_worker(candidates: list[str]) -> tuple[list[tuple[str, float]], list[str]]:
    """Возвращает (прошедшие, непроверенные). Падение батча не обнуляет результат."""
    batches = [candidates[i:i + CHECK_BATCH_SIZE] for i in range(0, len(candidates), CHECK_BATCH_SIZE)]
    if not batches:
        return [], []
    print(f"[check] Worker: {len(candidates)} candidates, {len(batches)} batches of ≤{CHECK_BATCH_SIZE}")

    # Первый батч — проба доступности Worker и OIDC (WorkerUnavailable пробрасывается наверх).
    working = check_batch_with_worker(batches[0])
    unchecked: list[str] = []
    failures = 0
    completed = 1

    with concurrent.futures.ThreadPoolExecutor(max_workers=CHECK_REQUEST_WORKERS) as pool:
        futures = {pool.submit(check_batch_with_worker, batch): batch for batch in batches[1:]}
        for future in concurrent.futures.as_completed(futures):
            batch = futures[future]
            if future.cancelled():
                continue
            try:
                working.extend(future.result())
            except WorkerUnavailable:
                unchecked.extend(batch)
                failures += MAX_WORKER_BATCH_FAILURES
            except Exception as error:
                unchecked.extend(batch)
                failures += 1
                print(f"[check] batch {batch[0]}… failed: {error}")
            if failures >= MAX_WORKER_BATCH_FAILURES:
                for pending in futures:
                    pending.cancel()
            completed += 1
            if completed % 25 == 0 or completed == len(batches):
                print(f"[check] {completed}/{len(batches)} batches; {len(working)} passed")

    # Отменённые фьючерсы тоже считаем непроверенными.
    done_endpoints = {endpoint for endpoint, _ in working}
    for future, batch in futures.items():
        if future.cancelled():
            unchecked.extend(batch)
    unchecked = [e for e in dict.fromkeys(unchecked) if e not in done_endpoints]
    return working, unchecked


# =============================================================================
# Локальная проверка (запасная / добор)
# =============================================================================
def _read_head(sock, limit: int = 16384) -> bytes:
    data = b""
    while b"\r\n\r\n" not in data and len(data) < limit:
        chunk = sock.recv(4096)
        if not chunk:
            break
        data += chunk
    return data


def _read_all(sock, limit: int = 65536) -> bytes:
    data = b""
    while len(data) < limit:
        try:
            chunk = sock.recv(4096)
        except (ssl.SSLError, OSError):
            break
        if not chunk:
            break
        data += chunk
    return data


def _status(head: bytes) -> int | None:
    line = head.split(b"\n", 1)[0].decode("latin-1", errors="replace").split()
    if len(line) >= 2 and line[0].upper().startswith("HTTP/") and line[1].isdigit():
        return int(line[1])
    return None


def _probe_target(host: str, port: int, path: str, marker: bytes | None, endpoint: str) -> bool:
    proxy_host, _, proxy_port = endpoint.rpartition(":")
    raw = None
    try:
        raw = socket.create_connection((proxy_host, int(proxy_port)), timeout=LOCAL_CHECK_TIMEOUT)
        raw.settimeout(LOCAL_CHECK_TIMEOUT)
        target = f"{host}:{port}"
        raw.sendall(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n"
                    "Proxy-Connection: Keep-Alive\r\n\r\n".encode("ascii"))
        if _status(_read_head(raw, 8192)) != 200:
            return False
        context = ssl.create_default_context()   # сертификат проверяется: MITM-прокси отсеиваются
        with context.wrap_socket(raw, server_hostname=host) as tls:
            raw = None
            tls.settimeout(LOCAL_CHECK_TIMEOUT)
            tls.sendall(f"GET {path} HTTP/1.1\r\nHost: {host}\r\n"
                        "User-Agent: StekloVPN-ProxyCheck/2.0\r\nAccept: */*\r\n"
                        "Connection: close\r\n\r\n".encode("ascii"))
            reply = _read_all(tls)
        status = _status(reply)
        if marker is None:
            return status == 204
        return status == 200 and marker in reply
    except (OSError, ssl.SSLError, ValueError, UnicodeError):
        return False
    finally:
        if raw is not None:
            try:
                raw.close()
            except OSError:
                pass


def check_endpoint_locally(endpoint: str) -> float | None:
    started = time.monotonic()
    for host, port, path, marker in LOCAL_TARGETS:
        if not _probe_target(host, port, path, marker, endpoint):
            return None
    elapsed = (time.monotonic() - started) * 1000 / len(LOCAL_TARGETS)
    return round(elapsed, 1) if elapsed <= MAX_LATENCY_MS else None


def check_candidates_locally(candidates: list[str]) -> list[tuple[str, float]]:
    print(f"[check] Local: {len(candidates)} candidates, {LOCAL_CHECK_WORKERS} threads")
    working: list[tuple[str, float]] = []
    done = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=LOCAL_CHECK_WORKERS) as pool:
        futures = {pool.submit(check_endpoint_locally, ep): ep for ep in candidates}
        for future in concurrent.futures.as_completed(futures):
            done += 1
            try:
                latency = future.result()
            except Exception:
                latency = None
            if latency is not None:
                working.append((futures[future], latency))
            if done % 500 == 0 or done == len(candidates):
                print(f"[check] local {done}/{len(candidates)}; {len(working)} passed")
    return working


# =============================================================================
# Геолокация
# =============================================================================
def _http_json(request: Request, timeout: int = 20):
    with urlopen(request, timeout=timeout) as response:
        return json.loads(response.read(2_000_000).decode("utf-8"))


def geolocate(ips: list[str]) -> dict[str, str]:
    """IP -> ISO-код страны. Неизвестные IP в результат не попадают."""
    result: dict[str, str] = {}
    for offset in range(0, len(ips), GEO_BATCH):
        chunk = ips[offset:offset + GEO_BATCH]
        try:
            body = json.dumps([{"query": ip, "fields": "status,countryCode,query"} for ip in chunk]).encode()
            data = _http_json(Request("http://ip-api.com/batch", data=body, method="POST",
                                      headers={"Content-Type": "application/json"}))
            for item in data:
                code = item.get("countryCode")
                if item.get("status") == "success" and isinstance(code, str) and len(code) == 2:
                    result[item["query"]] = code.upper()
        except Exception as error:
            print(f"[geo] ip-api batch failed: {error}")
        time.sleep(GEO_PAUSE_SECONDS)

    missing = [ip for ip in ips if ip not in result]
    if missing:
        print(f"[geo] {len(missing)} IP без страны, пробую api.country.is")
        for ip in missing:
            try:
                data = _http_json(Request(f"https://api.country.is/{ip}",
                                          headers={"User-Agent": "StekloVPN-HTTP-Proxy-Collector/2.0"}), timeout=8)
                code = data.get("country")
                if isinstance(code, str) and len(code) == 2:
                    result[ip] = code.upper()
            except Exception:
                pass
            if len(result) >= len(ips):
                break
    return result


# =============================================================================
# Сборка списка
# =============================================================================
def build_country_groups(working: list[tuple[str, float]]) -> list[tuple[str, list[str]]]:
    """[(заголовок страны, [endpoint, ...]), ...] — быстрые прокси первыми."""
    working = sorted(working, key=lambda item: item[1])
    geo = geolocate(sorted({endpoint.rpartition(":")[0] for endpoint, _ in working}))
    print(f"[geo] resolved {len(geo)} / {len({e.rpartition(':')[0] for e, _ in working})} IP")

    by_country: dict[str, list[str]] = defaultdict(list)
    seen_ip_port: set[str] = set()
    for endpoint, _latency in working:
        if endpoint in seen_ip_port:
            continue
        seen_ip_port.add(endpoint)
        code = geo.get(endpoint.rpartition(":")[0], "")
        name = COUNTRY_RU.get(code, UNKNOWN_COUNTRY)
        if len(by_country[name]) < MAX_PER_COUNTRY:
            by_country[name].append(endpoint)

    def sort_key(item: tuple[str, list[str]]):
        name, servers = item
        priority = next((i for i, c in enumerate(COUNTRY_PRIORITY) if COUNTRY_RU[c] == name), 999)
        return (name == UNKNOWN_COUNTRY, priority, -len(servers), name)

    groups = [(n, s) for n, s in by_country.items() if len(s) >= MIN_PER_COUNTRY]
    groups.sort(key=sort_key)
    groups = groups[:MAX_COUNTRIES]

    # Общий потолок на размер списка.
    total = 0
    limited: list[tuple[str, list[str]]] = []
    for name, servers in groups:
        room = MAX_OUTPUT - total
        if room <= 0:
            break
        servers = servers[:room]
        limited.append((name, servers))
        total += len(servers)
    return limited


def render_list(groups, verifier: str, total_candidates: int, total_checked_ok: int) -> str:
    generated = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    shown = sum(len(servers) for _, servers in groups)
    lines = [
        f"# Generated: {generated}",
        f"# Verified HTTP CONNECT proxies: {shown} / {total_candidates} candidates",
        f"# Countries: {len(groups)}; passed: {total_checked_ok}; verifier: {verifier}; "
        "each proxy passed CONNECT + TLS + HTTP validation.",
    ]
    for name, servers in groups:
        lines.append(name)
        lines.extend(servers)
    return "\n".join(lines) + "\n"


def main() -> None:
    candidates, feed_stats = collect_candidates()
    if not candidates:
        print("[result] WARNING no candidates; existing proxy-list.txt left unchanged.")
        return

    verifier = "cloudflare-worker"
    working: list[tuple[str, float]] = []
    try:
        working, unchecked = check_candidates_via_worker(candidates)
        if unchecked:
            print(f"[check] Worker не проверил {len(unchecked)} адресов — добираю локально")
            working.extend(check_candidates_locally(unchecked))
            verifier = "cloudflare-worker+github-runner"
    except Exception as error:
        print(f"[check] WARNING Worker verification unavailable: {error}")
        verifier = "github-runner"
        try:
            working = check_candidates_locally(candidates)
        except Exception as local_error:
            print(f"[check] WARNING local verification failed: {local_error}")
            working = []

    if not working:
        print("[result] WARNING no candidate passed; existing proxy-list.txt left unchanged.")
        return

    groups = build_country_groups(working)
    if not groups:
        print("[result] WARNING no groups built; existing proxy-list.txt left unchanged.")
        return

    content = render_list(groups, verifier, len(candidates), len(working))
    if len(content.encode("utf-8")) > MAX_LIST_BYTES:
        print("[result] WARNING list too large; existing proxy-list.txt left unchanged.")
        return

    os.makedirs(os.path.dirname(OUTPUT_FILE), exist_ok=True)
    with open(OUTPUT_FILE, "w", encoding="utf-8", newline="\n") as file:
        file.write(content)

    shown = sum(len(s) for _, s in groups)
    latencies = sorted(latency for _, latency in working)
    fastest = f"{latencies[0]:.0f} ms"
    median = f"{latencies[len(latencies) // 2]:.0f} ms"
    print(f"[result] {shown} proxies in {len(groups)} countries saved to {OUTPUT_FILE} ({verifier})")
    print(f"[result] fastest={fastest}; median={median}")

    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as summary:
            summary.write("# HTTP proxy collector\n\n")
            summary.write(f"- Candidates: **{len(candidates)}**\n")
            summary.write(f"- Passed verification: **{len(working)}** (verifier: {verifier})\n")
            summary.write(f"- In list: **{shown}** in **{len(groups)}** countries\n")
            summary.write(f"- Fastest / median: **{fastest}** / **{median}**\n\n")
            summary.write("| Country | Proxies |\n|---|---:|\n")
            for name, servers in groups:
                summary.write(f"| {name} | {len(servers)} |\n")
            summary.write("\n| Feed | New candidates |\n|---|---:|\n")
            for feed, count in feed_stats:
                summary.write(f"| `{feed.split('/')[3]}/{feed.split('/')[4]}` | {count} |\n")


if __name__ == "__main__":
    main()
