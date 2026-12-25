import yaml from "js-yaml";

// ═══════════════════════════════════════════
// УТИЛИТЫ
// ═══════════════════════════════════════════
export function safeBase64(data) {
  try {
    const clean = data.replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/");
    const padded = clean + "=".repeat((4 - clean.length % 4) % 4);
    return atob(padded);
  } catch {
    return null;
  }
}

export function extractHeaders(content) {
  const meta = {};
  for (const line of content.split("\n")) {
    if (line.startsWith("#")) {
      const m = line.match(/^#([a-z0-9-]+):\s*(.+)$/i);
      if (m) meta[m[1]] = m[2].trim();
    }
  }
  return meta;
}

// ═══════════════════════════════════════════
// YAML PROXY → URI (Clash / Mihomo)
// ═══════════════════════════════════════════
export function proxyToUri(p) {
  if (!p || !p.type) return null;
  const t = p.type.toLowerCase();
  const name = p.name || "Server";

  if (t === "vless") {
    const params = new URLSearchParams();
    if (p.network) params.set("type", p.network);
    if (p["ws-opts"]?.path) params.set("path", p["ws-opts"].path);
    if (p["ws-opts"]?.headers?.Host) params.set("host", p["ws-opts"].headers.Host);
    if (p["grpc-opts"]?.["grpc-service-name"]) params.set("serviceName", p["grpc-opts"]["grpc-service-name"]);
    if (p["reality-opts"]?.["public-key"]) params.set("pbk", p["reality-opts"]["public-key"]);
    if (p["reality-opts"]?.["short-id"]) params.set("sid", p["reality-opts"]["short-id"]);
    if (p.tls) params.set("security", "tls");
    else if (p["reality-opts"]) params.set("security", "reality");
    if (p.sni) params.set("sni", p.sni);
    if (p["client-fingerprint"]) params.set("fp", p["client-fingerprint"]);
    if (p.flow) params.set("flow", p.flow);
    const q = params.toString();
    return `vless://${p.uuid}@${p.server}:${p.port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  if (t === "vmess") {
    const v = {
      v: "2", ps: name, add: p.server, port: p.port, id: p.uuid,
      aid: p.alterId || 0, net: p.network || "tcp", type: "none",
      host: p["ws-opts"]?.headers?.Host || "", path: p["ws-opts"]?.path || "",
      tls: p.tls ? "tls" : "", sni: p.sni || "",
    };
    return `vmess://${btoa(JSON.stringify(v))}`;
  }

  if (t === "trojan") {
    const params = new URLSearchParams();
    params.set("security", "tls");
    if (p.network) params.set("type", p.network);
    if (p["ws-opts"]?.path) params.set("path", p["ws-opts"].path);
    if (p["ws-opts"]?.headers?.Host) params.set("host", p["ws-opts"].headers.Host);
    if (p.sni) params.set("sni", p.sni);
    const q = params.toString();
    return `trojan://${p.password}@${p.server}:${p.port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  if (t === "ss" || t === "shadowsocks") {
    const ui = btoa(`${p.cipher}:${p.password}`);
    return `ss://${ui}@${p.server}:${p.port}#${encodeURIComponent(name)}`;
  }

  if (t === "hysteria" || t === "hysteria2") {
    const params = new URLSearchParams();
    if (p.sni) params.set("sni", p.sni);
    if (p["obfs-password"]) params.set("obfs-password", p["obfs-password"]);
    params.set("upmbps", String(p.up || 100).replace(/\D/g, "") || "100");
    params.set("downmbps", String(p.down || 100).replace(/\D/g, "") || "100");
    const q = params.toString();
    return `hysteria2://${p.password}@${p.server}:${p.port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  if (t === "tuic") {
    const params = new URLSearchParams();
    if (p.sni) params.set("sni", p.sni);
    if (p.alpn) params.set("alpn", Array.isArray(p.alpn) ? p.alpn.join(",") : p.alpn);
    if (p["congestion-controller"]) params.set("congestion_control", p["congestion-controller"]);
    const q = params.toString();
    return `tuic://${p.uuid}:${p.password}@${p.server}:${p.port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  if (t === "wireguard" || t === "wg") {
    const params = new URLSearchParams();
    if (p["private-key"]) params.set("private_key", p["private-key"]);
    if (p["public-key"]) params.set("peer_public_key", p["public-key"]);
    if (p.ip) params.set("address", p.ip);
    const q = params.toString();
    return `wg://${p.server}:${p.port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  return null;
}

// ═══════════════════════════════════════════
// XRAY OUTBOUND → URI
// ═══════════════════════════════════════════
export function xrayToUri(ob) {
  if (!ob || !ob.protocol) return null;
  const proto = ob.protocol.toLowerCase();
  const name = ob.tag || "Server";
  const ss = ob.streamSettings || {};

  if (proto === "vless") {
    const settings = ob.settings || {};
    // Prefer the current simplified Xray VLESS schema; keep support for legacy vnext input.
    const legacyServer = settings.vnext?.[0];
    const srv = legacyServer || settings;
    const usr = legacyServer?.users?.[0] || {
      id: settings.id,
      flow: settings.flow,
      encryption: settings.encryption,
    };
    if (!srv.address || !srv.port || !usr?.id) return null;

    const params = new URLSearchParams();
    const network = ss.network === "raw" ? "tcp" : ss.network;
    if (network) params.set("type", network);
    if (ss.security) params.set("security", ss.security);
    if (ss.network === "ws") {
      if (ss.wsSettings?.path) params.set("path", ss.wsSettings.path);
      if (ss.wsSettings?.headers?.Host) params.set("host", ss.wsSettings.headers.Host);
    }
    if (ss.network === "grpc" && ss.grpcSettings?.serviceName) {
      params.set("serviceName", ss.grpcSettings.serviceName);
    }
    if (ss.realitySettings) {
      params.set("security", "reality");
      if (ss.realitySettings.serverName) params.set("sni", ss.realitySettings.serverName);
      const realityPublicKey = ss.realitySettings.publicKey || ss.realitySettings.password;
      if (realityPublicKey) params.set("pbk", realityPublicKey);
      if (ss.realitySettings.shortId) params.set("sid", ss.realitySettings.shortId);
      if (ss.realitySettings.fingerprint) params.set("fp", ss.realitySettings.fingerprint);
      if (ss.realitySettings.spiderX) params.set("spx", ss.realitySettings.spiderX);
    }
    if (ss.network === "tcp" || ss.network === "raw") {
      const headerType = ss.tcpSettings?.header?.type;
      if (headerType && headerType !== "none") params.set("headerType", headerType);
    }
    if (ss.tlsSettings?.serverName) params.set("sni", ss.tlsSettings.serverName);
    if (ss.tlsSettings?.fingerprint) params.set("fp", ss.tlsSettings.fingerprint);
    if (ss.tlsSettings?.allowInsecure) params.set("allowInsecure", "1");
    if (Array.isArray(ss.tlsSettings?.alpn) && ss.tlsSettings.alpn.length) {
      params.set("alpn", ss.tlsSettings.alpn.join(","));
    }
    const flow = usr.flow || settings.flow;
    if (flow) params.set("flow", flow);
    const q = params.toString();
    return `vless://${usr.id}@${srv.address}:${srv.port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  if (proto === "vmess" && ob.settings?.vnext?.[0]) {
    const srv = ob.settings.vnext[0];
    const usr = srv.users?.[0];
    if (!usr) return null;
    const v = {
      v: "2", ps: name, add: srv.address, port: srv.port, id: usr.id,
      aid: usr.alterId || 0, net: ss.network || "tcp", type: "none",
      host: ss.wsSettings?.headers?.Host || "", path: ss.wsSettings?.path || "",
      tls: ss.security === "tls" ? "tls" : "",
    };
    return `vmess://${btoa(JSON.stringify(v))}`;
  }

  if (proto === "trojan" && ob.settings?.servers?.[0]) {
    const srv = ob.settings.servers[0];
    const params = new URLSearchParams();
    params.set("security", "tls");
    if (ss.network) params.set("type", ss.network);
    if (ss.tlsSettings?.serverName) params.set("sni", ss.tlsSettings.serverName);
    if (ss.tlsSettings?.fingerprint) params.set("fp", ss.tlsSettings.fingerprint);
    const q = params.toString();
    return `trojan://${srv.password}@${srv.address}:${srv.port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  if (proto === "shadowsocks" && ob.settings?.servers?.[0]) {
    const srv = ob.settings.servers[0];
    const ui = btoa(`${srv.method}:${srv.password}`);
    return `ss://${ui}@${srv.address}:${srv.port}#${encodeURIComponent(name)}`;
  }

  return null;
}

// ═══════════════════════════════════════════
// SING-BOX OUTBOUND → URI (Happ / Hiddify)
// ═══════════════════════════════════════════
export function singboxToUri(ob) {
  if (!ob || !ob.type || !ob.server || !ob.server_port) return null;
  const t = ob.type.toLowerCase();
  const name = ob.tag || "Server";
  const server = ob.server;
  const port = ob.server_port;

  if (t === "vless") {
    const params = new URLSearchParams();
    const tr = ob.transport || {};
    const tls = ob.tls || {};
    if (tr.type) params.set("type", tr.type);
    if (tr.type === "ws") {
      if (tr.path) params.set("path", tr.path);
      if (tr.headers?.Host) params.set("host", tr.headers.Host);
    }
    if (tr.type === "grpc" && tr.service_name) params.set("serviceName", tr.service_name);
    if (tls.enabled) {
      params.set("security", tls.reality?.enabled ? "reality" : "tls");
      if (tls.server_name) params.set("sni", tls.server_name);
      if (tls.reality?.public_key) params.set("pbk", tls.reality.public_key);
      if (tls.reality?.short_id) params.set("sid", tls.reality.short_id);
      if (tls.utls?.fingerprint) params.set("fp", tls.utls.fingerprint);
    }
    if (ob.flow) params.set("flow", ob.flow);
    const q = params.toString();
    return `vless://${ob.uuid}@${server}:${port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  if (t === "vmess") {
    const tr = ob.transport || {};
    const tls = ob.tls || {};
    const v = {
      v: "2", ps: name, add: server, port, id: ob.uuid,
      aid: ob.alter_id || 0, net: tr.type || "tcp", type: "none",
      host: tr.headers?.Host || "", path: tr.path || "",
      tls: tls.enabled ? "tls" : "", sni: tls.server_name || "",
    };
    return `vmess://${btoa(JSON.stringify(v))}`;
  }

  if (t === "trojan") {
    const params = new URLSearchParams();
    const tls = ob.tls || {};
    params.set("security", "tls");
    if (ob.transport?.type) params.set("type", ob.transport.type);
    if (ob.transport?.path) params.set("path", ob.transport.path);
    if (ob.transport?.headers?.Host) params.set("host", ob.transport.headers.Host);
    if (tls.server_name) params.set("sni", tls.server_name);
    if (tls.utls?.fingerprint) params.set("fp", tls.utls.fingerprint);
    const q = params.toString();
    return `trojan://${ob.password}@${server}:${port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  if (t === "shadowsocks") {
    const ui = btoa(`${ob.method}:${ob.password}`);
    return `ss://${ui}@${server}:${port}#${encodeURIComponent(name)}`;
  }

  if (t === "hysteria2" || t === "hysteria") {
    const params = new URLSearchParams();
    if (ob.tls?.server_name) params.set("sni", ob.tls.server_name);
    if (ob.obfs?.password) params.set("obfs-password", ob.obfs.password);
    const q = params.toString();
    return `hysteria2://${ob.password}@${server}:${port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  if (t === "tuic") {
    const params = new URLSearchParams();
    if (ob.tls?.server_name) params.set("sni", ob.tls.server_name);
    if (ob.congestion_control) params.set("congestion_control", ob.congestion_control);
    const q = params.toString();
    return `tuic://${ob.uuid}:${ob.password}@${server}:${port}${q ? "?" + q : ""}#${encodeURIComponent(name)}`;
  }

  return null;
}

// ═══════════════════════════════════════════
// ПАРСЕРЫ ФОРМАТОВ
// ═══════════════════════════════════════════
export function parseVlessList(content) {
  const uris = [];
  for (const line of content.split("\n")) {
    const l = line.trim();
    if (l && !l.startsWith("#") && /^[a-z0-9]+:\/\//i.test(l)) {
      uris.push(l);
    }
  }
  return { ok: true, uris, metadata: extractHeaders(content) };
}

export function parseBase64(content) {
  const decoded = safeBase64(content.replace(/\s/g, ""));
  if (!decoded) return { ok: false, error: "Invalid base64" };
  return parseVlessList(decoded);
}

export function parseYaml(content) {
  try {
    const cfg = yaml.load(content);
    const uris = [];
    const proxies = cfg?.proxies || [];
    for (const p of proxies) {
      const uri = proxyToUri(p);
      if (uri) uris.push(uri);
    }
    return {
      ok: true,
      uris,
      metadata: extractHeaders(content),
      title: cfg?.["profile-title"] || cfg?.name,
      interval: cfg?.["profile-update-interval"],
    };
  } catch (e) {
    return { ok: false, error: `YAML: ${e.message}` };
  }
}

function isNonServerOutbound(ob) {
  const protocol = String(ob?.type || ob?.protocol || "").toLowerCase();
  const tag = String(ob?.tag || ob?.name || "").trim().toLowerCase();
  const nonServerProtocols = new Set([
    "direct", "freedom", "block", "blackhole", "dns", "selector",
    "urltest", "fallback", "balancer", "loopback", "dns-out",
  ]);
  if (nonServerProtocols.has(protocol)) return true;
  if (/^(?:direct|block|dns|selector|urltest|fallback|balancer|load[-_ ]?balance)(?:[-_ ]|$)/i.test(tag)) return true;
  if (/(?:балансировщик|балансер|balancer|load[-_ ]?balanc|urltest|selector|fallback)/i.test(tag)) return true;
  // These are internal labels used by our own generated subscription JSON,
  // not standalone user-facing nodes.
  if (/^proxy-\d+$/i.test(tag)) return true;
  return false;
}

function canonicalUriKey(uri) {
  const value = String(uri || "").trim();
  if (/^vmess:\/\//i.test(value)) {
    try {
      const payload = value.slice(value.indexOf("://") + 3).split("#")[0];
      const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
      const decoded = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
      const data = JSON.parse(decoded);
      delete data.ps;
      delete data.remark;
      delete data.name;
      return "vmess://" + JSON.stringify(data);
    } catch {}
  }
  try {
    const url = new URL(value);
    url.hash = "";
    url.hostname = url.hostname.toLowerCase();
    url.searchParams.sort();
    return url.toString();
  } catch {
    return value.replace(/#.*$/, "");
  }
}

export function parseJson(content) {
  try {
    const data = JSON.parse(content);
    const uris = [];

    const tryConvert = (ob) => {
      if (isNonServerOutbound(ob)) return null;
      let uri = singboxToUri(ob);
      if (!uri) uri = xrayToUri(ob);
      if (!uri) uri = proxyToUri(ob);
      return uri;
    };

    const collectOutbounds = (outbounds) => {
      for (const ob of outbounds) {
        if (isNonServerOutbound(ob)) continue;
        const uri = tryConvert(ob);
        if (uri) uris.push(uri);
      }
    };

    // Clash/Mihomo JSON commonly stores nodes in a top-level proxies array.
    if (Array.isArray(data?.proxies)) {
      for (const proxy of data.proxies) {
        const uri = proxyToUri(proxy);
        if (uri) uris.push(uri);
      }
    }

    // 1. { outbounds: [...] } — одиночный Xray / Sing-box конфиг.
    if (Array.isArray(data?.outbounds)) collectOutbounds(data.outbounds);

    // 2. Hiddify: { configs: [{ url }] }
    if (Array.isArray(data?.configs)) {
      for (const c of data.configs) {
        if (typeof c === "string" && c.includes("://")) uris.push(c.trim());
        else if (typeof c?.url === "string" && c.url.includes("://")) uris.push(c.url.trim());
        else if (typeof c?.config === "string" && c.config.includes("://")) uris.push(c.config.trim());
        else if (Array.isArray(c?.outbounds)) collectOutbounds(c.outbounds);
      }
    }

    // 3. Массив строк или объектов (включая массив полных конфигов Xray/Sing-box).
    if (Array.isArray(data)) {
      for (const item of data) {
        if (typeof item === "string" && item.includes("://")) {
          uris.push(item.trim());
        } else if (item?.type || item?.protocol) {
          const uri = tryConvert(item);
          if (uri) uris.push(uri);
        } else if (Array.isArray(item?.outbounds)) {
          collectOutbounds(item.outbounds);
        } else if (Array.isArray(item?.proxies)) {
          for (const proxy of item.proxies) {
            const uri = proxyToUri(proxy);
            if (uri) uris.push(uri);
          }
        } else if (Array.isArray(item?.configs)) {
          for (const config of item.configs) {
            if (typeof config === "string" && config.includes("://")) uris.push(config.trim());
            else if (typeof config?.url === "string" && config.url.includes("://")) uris.push(config.url.trim());
            else if (typeof config?.config === "string" && config.config.includes("://")) uris.push(config.config.trim());
            else if (Array.isArray(config?.outbounds)) collectOutbounds(config.outbounds);
          }
        }
      }
    }

    // 4. Один объект без outbounds, но с type/protocol.
    if ((data?.type || data?.protocol) && !Array.isArray(data)) {
      const uri = tryConvert(data);
      if (uri) uris.push(uri);
    }

    // Deduplicate by connection parameters, not display remark. JSON arrays often
    // repeat the same node with different tags/names; keep the first readable name.
    const seen = new Set();
    const uniqueUris = uris.filter((uri) => {
      const key = canonicalUriKey(uri);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    if (uniqueUris.length === 0) {
      return { ok: false, error: "JSON не содержит распознаваемых серверных конфигов после фильтрации балансировщиков и дублей" };
    }

    return { ok: true, uris: uniqueUris, metadata: {} };
  } catch (e) {
    return { ok: false, error: `JSON: ${e.message}` };
  }
}

// 🔧 ЧЕСТНАЯ ОБРАБОТКА crypt5/crypt4.
// Раньше здесь была попытка декодировать содержимое как обычный base64 — но
// crypt5/crypt4 в Happ/Hiddify это НАСТОЯЩЕЕ AES-шифрование (см. официальный
// API https://crypto.happ.su/api-v2.php), а не просто base64. Такая попытка
// никогда не могла сработать и была мёртвым кодом, который вводил в заблуждение
// (создавал видимость, что бот "иногда умеет" расшифровывать crypt-ссылки).
// Бот эту функцию не реализует — сразу честно объясняем это и подсказываем
// единственный реальный способ (экспорт из самого приложения).
export function parseCrypt(content) {
  const m = content.match(/^crypt[45]:\/\/(.+)$/i);
  if (!m) return { ok: false, error: "Некорректный crypt формат" };
  return {
    ok: false,
    error: `⚠️ <b>crypt5/crypt4</b> — зашифрованный формат Happ/Hiddify\n\n` +
      `Это настоящее AES-шифрование, бот не умеет его расшифровывать — это технически невозможно без ключа.\n\n` +
      `💡 <b>Решение:</b> открой ссылку в Happ или Hiddify → экспортируй как обычную vless-подписку → отправь мне уже её.`
  };
}
