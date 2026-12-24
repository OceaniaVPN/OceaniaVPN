import { createD1Store } from "./d1.js";
export function getConfig(env) {
  const d1 = createD1Store(env.BOT_DB);
  const botRepoOwner = String(env.BOT_REPO_OWNER || env.GITHUB_OWNER || env.CONFIG_REPO_OWNER || "").trim();
  const botRepoName = String(env.BOT_REPO_NAME || "StekloVPN").trim();
  const configRepoOwner = String(env.CONFIG_REPO_OWNER || botRepoOwner).trim();
  return {
    telegramToken: env.TELEGRAM_BOT_TOKEN,
    githubToken: env.GITHUB_TOKEN,
    adminId: parseInt(env.ADMIN_ID || "0"),
    configRepoOwner,
    configRepoName: env.CONFIG_REPO_NAME || "StekloVPN",
    // GitHub repository containing the bot theme pages and proxy-list.txt.
    botRepoOwner,
    botRepoName,
    configsFolder: env.CONFIGS_FOLDER || "configs",
    // Publishing full VPN URIs exposes their credentials in the public StekloVPN repository.
    // Disabled by default; enable only after intentionally making those server credentials public.
    publishServerUris: /^(?:1|true|yes)$/i.test(String(env.PUBLISH_SERVER_URIS || "").trim()),
    branch: env.BRANCH || "main",
    proxyListUrl: (env.PROXY_LIST_URL || `https://api.github.com/repos/${botRepoOwner}/${botRepoName}/contents/src/proxy-list.txt?ref=main`).trim(),
    db: d1,
    // D1 is the primary state store. BOT_STATE remains available only during
    // the one-time KV -> D1 migration window.
    store: d1 || env.BOT_STATE,
    legacyKv: env.BOT_STATE || null,
    // 🎨 Нужен для сборки ссылки на тематическую страницу подписки (/page —
    // см. index.js). Задай в переменных Worker'а (Settings → Variables):
    // WORKER_ORIGIN = https://твой-воркер.workers.dev (без слэша в конце).
    workerOrigin: (env.WORKER_ORIGIN || "").replace(/\/$/, ""),
    subscriptionSecret: env.SUBSCRIPTION_SECRET || env.TELEGRAM_BOT_TOKEN || "",
    webhookSecret: env.TELEGRAM_WEBHOOK_SECRET || "",
    // Separate, narrowly-scoped credentials for service-to-service requests.
    // Do not reuse SUBSCRIPTION_SECRET or TELEGRAM_BOT_TOKEN for these.
    subscriptionApiSecret: env.SUBSCRIPTION_API_SECRET || "",
    subscriptionUpstreamSecret: env.SUBSCRIPTION_UPSTREAM_SECRET || "",
    // Default only to the known StekloVPN source. The HTTP layer sends X-Bot-Secret
    // only to this exact origin and /sub, never to arbitrary subscription hosts.
    subscriptionUpstreamOrigin: (env.SUBSCRIPTION_UPSTREAM_ORIGIN || "https://steklovpnzloy.dimastekolnikov13.workers.dev").replace(/\/$/, ""),
    // Optional decoder identity values; configure from an authorized real client log.
    happWindowsHwid: (env.HAPP_WINDOWS_HWID || "").trim(),
    happWindowsSessionId: (env.HAPP_WINDOWS_SESSION_ID || "").trim(),
    happAndroidHwid: (env.HAPP_ANDROID_HWID || "").trim(),
    happAndroidSessionId: (env.HAPP_ANDROID_SESSION_ID || "").trim(),
  };
}

export function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return toHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

export async function signSubscriptionPath(cfg, kind, value) {
  if (!cfg.subscriptionSecret) throw new Error("SUBSCRIPTION_SECRET is not configured");
  return hmacSha256(cfg.subscriptionSecret, `${kind}:${value}`);
}

export async function verifySubscriptionPath(cfg, kind, value, signature) {
  if (!cfg.subscriptionSecret || !signature || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = await hmacSha256(cfg.subscriptionSecret, `${kind}:${value}`);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

export function isValidChatId(value) {
  return /^-?\d{1,20}$/.test(String(value || ""));
}

export function isSafeConfigFilename(value) {
  return /^(?:user_-?\d{1,20}(?:_[a-z0-9-]{1,64})?|decoded_-?\d{1,20}_[a-z0-9]+)\.txt$/i.test(String(value || ""));
}
