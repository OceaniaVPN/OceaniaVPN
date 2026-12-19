import proxyListText from "./proxy-list.txt";
import { connectTcpSocket, upgradeSocketToTls } from "./proxy-transport.js";

const FLAG_BY_COUNTRY = Object.freeze({
  "США": "🇺🇸", "Франция": "🇫🇷", "Турция": "🇹🇷", "Польша": "🇵🇱",
  "Греция": "🇬🇷", "Италия": "🇮🇹", "Испания": "🇪🇸", "Великобритания": "🇬🇧",
  "Болгария": "🇧🇬", "Германия": "🇩🇪", "Нидерланды": "🇳🇱", "Румыния": "🇷🇴",
  "Украина": "🇺🇦", "Австрия": "🇦🇹", "Чехия": "🇨🇿", "Канада": "🇨🇦",
  "Швеция": "🇸🇪", "Финляндия": "🇫🇮", "Норвегия": "🇳🇴", "Дания": "🇩🇰",
  "Швейцария": "🇨🇭", "Бельгия": "🇧🇪", "Португалия": "🇵🇹", "Ирландия": "🇮🇪",
  "Венгрия": "🇭🇺", "Литва": "🇱🇹", "Латвия": "🇱🇻", "Эстония": "🇪🇪",
  "Словакия": "🇸🇰", "Сербия": "🇷🇸", "Молдова": "🇲🇩", "Казахстан": "🇰🇿",
  "Грузия": "🇬🇪", "Армения": "🇦🇲", "Азербайджан": "🇦🇿", "Беларусь": "🇧🇾",
  "Израиль": "🇮🇱", "ОАЭ": "🇦🇪", "Индия": "🇮🇳", "Япония": "🇯🇵",
  "Южная Корея": "🇰🇷", "Сингапур": "🇸🇬", "Гонконг": "🇭🇰", "Тайвань": "🇹🇼",
  "Китай": "🇨🇳", "Таиланд": "🇹🇭", "Вьетнам": "🇻🇳", "Индонезия": "🇮🇩",
  "Малайзия": "🇲🇾", "Филиппины": "🇵🇭", "Австралия": "🇦🇺", "Новая Зеландия": "🇳🇿",
  "Бразилия": "🇧🇷", "Аргентина": "🇦🇷", "Мексика": "🇲🇽", "Чили": "🇨🇱",
  "Колумбия": "🇨🇴", "Эквадор": "🇪🇨", "ЮАР": "🇿🇦", "Египет": "🇪🇬",
  "Кения": "🇰🇪", "Нигерия": "🇳🇬", "Бангладеш": "🇧🇩", "Пакистан": "🇵🇰",
  "Камбоджа": "🇰🇭", "Непал": "🇳🇵", "Иран": "🇮🇷", "Ирак": "🇮🇶",
  "Саудовская Аравия": "🇸🇦", "Россия": "🇷🇺", "Перу": "🇵🇪", "Венесуэла": "🇻🇪",
  "Боливия": "🇧🇴", "Парагвай": "🇵🇾", "Уругвай": "🇺🇾", "Шри-Ланка": "🇱🇰",
  "Монголия": "🇲🇳", "Узбекистан": "🇺🇿", "Киргизия": "🇰🇬", "Словения": "🇸🇮",
  "Хорватия": "🇭🇷", "Босния и Герцеговина": "🇧🇦", "Северная Македония": "🇲🇰", "Албания": "🇦🇱",
  "Люксембург": "🇱🇺", "Исландия": "🇮🇸", "Кипр": "🇨🇾",
});

function parseEndpointShape(endpoint) {
  const value = String(endpoint || "").trim();
  if (!value) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    return null;
  }
  const protocol = url.protocol.toLowerCase().replace(":", "");
  if (!["http", "https", "socks5"].includes(protocol)) return null;
  if (url.username || url.password || (url.pathname && url.pathname !== "/") || url.search || url.hash) return null;
  const hostname = url.hostname;
  // WHATWG URL omits default ports (HTTP 80 / HTTPS 443) from url.port.
  // Read the explicitly supplied port from the original authority as a fallback.
  const authority = value
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .split(/[/?#]/, 1)[0];
  const explicitPort = authority.match(/:(\d{1,5})$/);
  const port = Number(url.port || explicitPort?.[1] || 0);
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  // Accept IPv4 addresses and DNS names; IPv6 URL hostnames are also valid.
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) &&
      !/^[a-z0-9.-]+$/i.test(hostname) && !hostname.includes(":")) return null;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname)) {
    if (hostname.split(".").some(part => Number(part) > 255)) return null;
  }
  return { hostname, port, protocol };
}

function isProxyEntry(line) {
  // Keep the list parser and endpoint validator in sync (IPv4, DNS, IPv6).
  return Boolean(parseEndpointShape(line));
}

function parseProxyList(source) {
  const countries = [];
  let current = null;
  for (const rawLine of String(source || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (isProxyEntry(line)) {
      if (current) current.servers.push(line);
      continue;
    }
    if (current?.servers.length) countries.push(current);
    // Accept headings both with and without a flag, e.g. "США" / "США 🇺🇸".
    const knownCountry = Object.keys(FLAG_BY_COUNTRY).find(
      (name) => line === name || line.startsWith(name + " ")
    );
    current = {
      name: knownCountry || line,
      flag: knownCountry ? FLAG_BY_COUNTRY[knownCountry] : "🌐",
      servers: [],
    };
  }
  if (current?.servers.length) countries.push(current);
  return countries;
}

// Legacy IP:port values remain supported as HTTP CONNECT proxies.
export let HTTP_PROXY_COUNTRIES = parseProxyList(proxyListText);

let remoteProxyListRefreshedAt = 0;
let remoteProxyListUrl = "";
let remoteProxyListPromise = null;
const REMOTE_PROXY_LIST_TTL_MS = 5 * 60 * 1000;

// Optional live source: plain text country headings + IP:port rows.
// The bundled list remains a fallback if the remote source is unavailable.
export async function refreshHttpProxyCountries(sourceUrl = "", githubToken = "") {
  const requestedUrl = String(sourceUrl || "").trim();
  if (!requestedUrl) return HTTP_PROXY_COUNTRIES;
  if (requestedUrl === remoteProxyListUrl && Date.now() - remoteProxyListRefreshedAt < REMOTE_PROXY_LIST_TTL_MS) {
    return HTTP_PROXY_COUNTRIES;
  }
  if (remoteProxyListPromise) return remoteProxyListPromise;

  remoteProxyListPromise = (async () => {
    try {
      const url = new URL(requestedUrl);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("PROXY_LIST_URL должен быть HTTP(S)");
      const requestHeaders = { Accept: "application/vnd.github.raw+json, text/plain" };
      // Never forward the GitHub token to raw URLs or arbitrary third-party hosts.
      if (url.hostname === "api.github.com" && githubToken) requestHeaders.Authorization = "Bearer " + githubToken;
      const response = await fetch(url.toString(), { headers: requestHeaders });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const body = await response.text();
      if (!body.trim() || body.length > 200000) throw new Error("Пустой или слишком большой список прокси");
      const parsed = parseProxyList(body);
      const count = parsed.reduce((total, country) => total + country.servers.length, 0);
      // A generated zero-result list is authoritative: do not silently fall
      // back to stale endpoints that have already failed the live Worker test.
      const isGeneratedCollectorList =
        body.includes("# Generated:") &&
        body.includes("# Verified HTTP CONNECT proxies:");
      if (!count && !isGeneratedCollectorList) {
        throw new Error("В удалённом источнике не найдено адресов IP:port");
      }
      HTTP_PROXY_COUNTRIES = parsed;
      remoteProxyListUrl = requestedUrl;
      remoteProxyListRefreshedAt = Date.now();
      console.log("[ProxyList] Refreshed from remote source:", count, "endpoints");
    } catch (error) {
      remoteProxyListUrl = requestedUrl;
      remoteProxyListRefreshedAt = Date.now();
      console.warn("[ProxyList] Remote refresh failed; keeping last known list:", error?.message || error);
    } finally {
      remoteProxyListPromise = null;
    }
    return HTTP_PROXY_COUNTRIES;
  })();

  return remoteProxyListPromise;
}

export function findHttpProxy(endpoint) {
  const value = String(endpoint || "").trim();
  for (const country of HTTP_PROXY_COUNTRIES) {
    if (country.servers.includes(value)) return { country, endpoint: value };
  }
  return null;
}

export function isKnownHttpProxyEndpoint(endpoint) {
  return Boolean(findHttpProxy(endpoint) && parseEndpointShape(endpoint));
}

export function parseHttpProxyEndpoint(endpoint) {
  const known = findHttpProxy(endpoint);
  const parsed = parseEndpointShape(endpoint);
  if (!known || !parsed) return null;
  return { ...parsed, country: known.country.name };
}

const TIMEOUT_MS = 3500;

function withTimeout(promise, ms = TIMEOUT_MS) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function readWithTimeout(reader, ms = TIMEOUT_MS) {
  try {
    return await withTimeout(reader.read(), ms);
  } catch (error) {
    // Promise.race does not cancel the pending reader.read() when its timer wins.
    // Cancel the stream read first so finally blocks can safely release the lock.
    if (error?.message === "timeout") {
      try { await reader.cancel(error); } catch {}
    }
    throw error;
  }
}

async function writeBytes(socket, bytes) {
  const writer = socket.writable.getWriter();
  try { await writer.write(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); }
  finally { writer.releaseLock(); }
}

const readerBuffers = new WeakMap();

async function readExact(reader, length) {
  let pending = readerBuffers.get(reader) || new Uint8Array(0);
  while (pending.length < length) {
    const part = await readWithTimeout(reader);
    if (part.done) throw new Error("Соединение закрыто во время согласования протокола");
    const joined = new Uint8Array(pending.length + part.value.length);
    joined.set(pending, 0);
    joined.set(part.value, pending.length);
    pending = joined;
  }
  const result = pending.slice(0, length);
  readerBuffers.set(reader, pending.slice(length));
  return result;
}

async function socks5Tunnel(socket, hostname, port) {
  await writeBytes(socket, Uint8Array.of(5, 1, 0));
  let reader = socket.readable.getReader();
  try {
    const greeting = await readExact(reader, 2);
    if (greeting[0] !== 5) throw new Error("Ответ не похож на SOCKS5");
    if (greeting[1] === 255) throw new Error("SOCKS5 не принимает подключение без авторизации");
    if (greeting[1] !== 0) throw new Error("SOCKS5 выбрал неподдерживаемый способ авторизации");

    const hostBytes = new TextEncoder().encode(hostname);
    if (hostBytes.length > 255) throw new Error("Слишком длинное имя целевого хоста");
    const request = new Uint8Array(7 + hostBytes.length);
    request.set([5, 1, 0, 3, hostBytes.length], 0);
    request.set(hostBytes, 5);
    request[5 + hostBytes.length] = (port >> 8) & 255;
    request[6 + hostBytes.length] = port & 255;
    await writeBytes(socket, request);

    const head = await readExact(reader, 4);
    if (head[0] !== 5) throw new Error("Некорректный ответ SOCKS5");
    if (head[1] !== 0) {
      const reasons = { 1: "общая ошибка", 2: "доступ запрещён", 3: "сеть недоступна", 4: "хост недоступен", 5: "соединение отклонено", 6: "TTL истёк", 7: "команда не поддерживается", 8: "тип адреса не поддерживается" };
      throw new Error(`SOCKS5: ${reasons[head[1]] || `ошибка ${head[1]}`}`);
    }
    const addressLength = head[3] === 1 ? 4 : head[3] === 4 ? 16 : head[3] === 3 ? (await readExact(reader, 1))[0] : 0;
    if (!addressLength) throw new Error("SOCKS5 вернул неизвестный тип адреса");
    await readExact(reader, addressLength + 2);
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

async function httpConnectTunnel(socket, hostname, port) {
  await writeBytes(socket, new TextEncoder().encode(
    `CONNECT ${hostname}:${port} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nProxy-Connection: Keep-Alive\r\n\r\n`
  ));
  const reader = socket.readable.getReader();
  try {
    let response = "";
    while (!response.includes("\r\n\r\n") && response.length < 8192) {
      const part = await readWithTimeout(reader);
      if (part.done) break;
      response += new TextDecoder().decode(part.value, { stream: true });
    }
    const statusLine = response.split(/\r?\n/, 1)[0] || "";
    const match = statusLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
    const status = match ? Number(match[1]) : null;
    if (status !== 200) {
      if (status === 407) throw new Error("HTTP-прокси требует авторизацию");
      throw new Error(status ? `HTTP-прокси ответил ${status}` : "HTTP CONNECT не получил корректный ответ");
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

async function probeHttpResponse(socket, hostname) {
  await writeBytes(socket, new TextEncoder().encode(
    `GET / HTTP/1.1\r\nHost: ${hostname}\r\nUser-Agent: StekloVPN-ProxyCheck/1.0\r\nAccept: */*\r\nConnection: close\r\n\r\n`
  ));
  const reader = socket.readable.getReader();
  try {
    let response = "";
    while (!response.includes("\r\n\r\n") && response.length < 16384) {
      const part = await readWithTimeout(reader);
      if (part.done) break;
      response += new TextDecoder().decode(part.value, { stream: true });
    }
    const statusLine = response.split(/\r?\n/, 1)[0] || "";
    const match = statusLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
    if (!match) throw new Error("TLS установился, но HTTP-заголовки не пришли");
    return Number(match[1]);
  } finally {
    try { await reader.cancel(); } catch {}
    try { reader.releaseLock(); } catch {}
  }
}

async function checkParsedProxyTcp(endpoint, proxy) {
  const started = Date.now();
  let socket = null;
  try {
    // This is the same Cloudflare TCP -> CONNECT -> target TLS -> HTTP test
    // used by the bot when a user checks a proxy.
    socket = connectTcpSocket(proxy.hostname, proxy.port);
    await withTimeout(socket.opened, TIMEOUT_MS);

    if (proxy.protocol === "https") {
      socket = upgradeSocketToTls(socket, proxy.hostname);
    }

    if (proxy.protocol === "socks5") {
      await socks5Tunnel(socket, "example.com", 443);
    } else {
      await httpConnectTunnel(socket, "example.com", 443);
    }

    socket = upgradeSocketToTls(socket, "example.com");
    const httpStatus = await probeHttpResponse(socket, "example.com");
    return {
      ok: true,
      ms: Date.now() - started,
      reason: `${proxy.protocol.toUpperCase()} CONNECT + TLS + HTTP ${httpStatus}`,
      protocol: proxy.protocol,
      httpStatus,
    };
  } catch (error) {
    const message = String(error?.message || error || "");
    return {
      ok: false,
      ms: Date.now() - started,
      reason: /timeout|deadline/i.test(message)
        ? `Тайм-аут ${TIMEOUT_MS} мс при подключении через прокси`
        : message.slice(0, 180) || "Не удалось установить соединение",
      protocol: proxy.protocol,
    };
  } finally {
    if (socket) {
      try { await socket.close(); } catch {}
    }
  }
}

// Normal bot checks accept only endpoints already in the published proxy list.
export async function checkProxyTcp(endpoint) {
  const proxy = parseHttpProxyEndpoint(endpoint);
  if (!proxy) return { ok: false, ms: null, reason: "Некорректный или отсутствующий в списке адрес" };
  return checkParsedProxyTcp(endpoint, proxy);
}

// The scheduled collector submits fresh candidates to this same Worker.
// It uses the identical transport/test function, but candidates do not need
// to be present in the currently published list yet.
export async function checkProxyTcpCandidate(endpoint) {
  const proxy = parseEndpointShape(endpoint);
  if (!proxy || proxy.protocol !== "http") {
    return { ok: false, ms: null, reason: "Некорректный HTTP proxy endpoint" };
  }
  return checkParsedProxyTcp(endpoint, proxy);
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
}

export async function checkCountryProxies(country) {
  return mapLimit(country.servers, 4, async (endpoint) => ({ endpoint, ...(await checkProxyTcp(endpoint)) }));
}
