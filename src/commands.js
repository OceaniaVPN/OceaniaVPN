import { sendMessage, editMessage, answerCallback, sendDocument, getTelegramFile } from "./telegram.js";
import { createOrUpdateFile, deleteFile, getFileContent, listAllUsers } from "./github.js";
import { getState, setState, clearState, STEPS, STEP_MSG } from "./state.js";
import { decodeSubscription, checkServersAlive } from "./decoder.js";
import { parseJson } from "./parsers.js";
import { buildProfileExport } from "./profile-export.js";
import { probeHttpProxyTarget } from "./subscription-http.js";
import { decryptCrypt5 } from "./crypt5.js";
import { pingServers, cmdDev, cmdDevPing, cmdDevDiag, cmdDevMetrics } from "./devtools.js";
import { buildFile } from "./build.js";
import { escapeHtml } from "./config.js";
import { COUNTRIES, matchesCountryKey, detectCountryFromText } from "./contries.js";
import { cmdProxy, addProxyLink } from "./proxy.js";
import { HTTP_PROXY_COUNTRIES, checkCountryProxies, checkProxyTcp, isKnownHttpProxyEndpoint, parseHttpProxyEndpoint, refreshHttpProxyCountries } from "./proxy-check.js";
import { getProxyPreference, getActiveProxyPreference, setProxyPreference, getLastDecodedProfile, setLastDecodedProfile, setDecodedProfileProxyPreference } from "./proxy-preferences.js";
import { listSubscriptions, getActiveSubscription, getActiveFilename, createSubscription, setActiveSubscription, deleteSubscriptionRecord, updateSubscriptionSettings, makeSubscriptionDeviceKey } from "./subscriptions.js";
import { listScheduledChanges, addScheduledChange, cancelScheduledChange } from "./scheduler.js";
import { getAutoDecodeConfig, setAutoDecodeSource, setAutoDecodeEnabled, runAutoDecodeOnce } from "./auto-decode.js";

function splitSubscriptionFile(content) {
  const lines = content.split("\n");
  const headers = [];
  const links = [];
  for (const line of lines) {
    if (line.startsWith("#") || line.trim() === "") headers.push(line);
    else links.push(line);
  }
  return { headers, links };
}

function detectCountry(uri) {
  const hashIndex = uri.lastIndexOf("#");
  const remark = hashIndex !== -1 ? decodeURIComponent(uri.substring(hashIndex + 1)) : "";
  const fromRemark = detectCountryFromText(remark);
  if (fromRemark) return fromRemark;
  const hostMatch = uri.match(/@([^:/]+)/);
  const host = hostMatch ? hostMatch[1] : "";
  return detectCountryFromText(host);
}

function protocolOf(uri) {
  const idx = uri.indexOf("://");
  return idx === -1 ? "?" : uri.substring(0, idx).toUpperCase();
}

async function userUrls(cfg, chatId) {
  const active = await getActiveSubscription(cfg, chatId);
  const suffix = active?.id ? `&s=${encodeURIComponent(active.id)}` : "";
  return {
    subUrl: `${cfg.workerOrigin}/sub?u=${chatId}${suffix}`,
    pageUrl: `${cfg.workerOrigin}/page?u=${chatId}${suffix}`,
  };
}

async function platformSubscriptionUrl(cfg, chatId, platform) {
  const active = await getActiveSubscription(cfg, chatId);
  const base = `${cfg.workerOrigin}/sub?u=${encodeURIComponent(chatId)}`;
  if (active?.id) {
    return `${base}&s=${encodeURIComponent(active.id)}&p=${encodeURIComponent(platform)}`;
  }
  const decodedFilename = await getLastDecodedProfile(cfg, chatId);
  if (decodedFilename) {
    return `${base}&f=${encodeURIComponent(decodedFilename)}&p=${encodeURIComponent(platform)}`;
  }
  return null;
}

function isTelegramProxyLink(value) {
  const raw = String(value || "").trim();
  if (/^tg:\/\/proxy\?/i.test(raw)) return true;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    return u.protocol === "https:" &&
      (host === "t.me" || host === "telegram.me" || host === "www.t.me" || host === "www.telegram.me") &&
      u.pathname === "/proxy";
  } catch {
    return false;
  }
}

function mainMenu(isAdmin = false) {
  const rows = [
    [{ text: "🚀  Создать подписку", callback_data: "create" }],
    [{ text: "📋  Мои подписки", callback_data: "subs" }, { text: "📡  Серверы", callback_data: "list" }],
    [{ text: "📝  Черновики", callback_data: "schedule" }],
    [{ text: "🌐  Прокси-подписка", callback_data: "proxy" }, { text: "🧪 Проверка прокси", callback_data: "px_home" }],
    [{ text: "🔍  Декодер", callback_data: "decode" }, { text: "📤  Экспорт", callback_data: "export" }],
    [{ text: "⚡  Полезные функции", callback_data: "features" }],
    [{ text: "🧰  Инструменты", callback_data: "tools" }, { text: "ℹ️  Помощь", callback_data: "help" }],
  ];
  if (isAdmin) rows.push([{ text: "🛠  DEV Control Center", callback_data: "dev" }]);
  return { inline_keyboard: rows };
}

function backToMenuKeyboard() {
  return { inline_keyboard: [[{ text: "🏠 Главное меню", callback_data: "menu" }]] };
}

const THEME_LIST = [
  { id: "beach", label: "🏖 Пляж" },
  { id: "forest", label: "🌲 Лес" },
  { id: "gori", label: "⛰ Горы" },
  { id: "ocean", label: "🌊 Океан" },
  { id: "pustinya", label: "🏜 Пустыня" },
  { id: "site", label: "🌐 Сайт" },
];

async function handleScheduleStep(cfg, chatId, text, state) {
  const value = String(text || "").trim();
  if (state.step === "schedule_date") {
    const match = value.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})$/);
    if (!match) {
      await sendMessage(cfg.telegramToken, chatId, "❌ Неверный формат. Отправь дату и время так: <code>2026-10-08 21:30</code>", { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "schedule_cancel_flow" }]] });
      return;
    }
    await setState(cfg, chatId, { step: "schedule_uri", scheduleAction: state.scheduleAction, scheduleDate: match[1], scheduleTime: match[2] });
    await sendMessage(cfg.telegramToken, chatId,
      `${state.scheduleAction === "add" ? "➕" : "🗑"} <b>${state.scheduleAction === "add" ? "Добавление" : "Удаление"} сервера</b>\n\n⏰ <b>${escapeHtml(match[1])} ${escapeHtml(match[2])} МСК</b>\n\nТеперь отправь VLESS/VMess/Trojan/SS ссылку сервера.\n\n<i>Изменение будет применено к активной подписке.</i>`,
      { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "schedule_cancel_flow" }]] });
    return;
  }
  if (state.step === "schedule_uri") {
    if (!value || !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      await sendMessage(cfg.telegramToken, chatId, "❌ Похоже, это не ссылка сервера. Отправь VLESS/VMess/Trojan/SS URI.", { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "schedule_cancel_flow" }]] });
      return;
    }
    try {
      const item = await addScheduledChange(cfg, chatId, { action: state.scheduleAction, date: state.scheduleDate, time: state.scheduleTime, uri: value });
      await clearState(cfg, chatId);
      await sendMessage(cfg.telegramToken, chatId, `✅ <b>Черновик создан</b>\n\n⏰ <b>${escapeHtml(state.scheduleDate)} ${escapeHtml(state.scheduleTime)} МСК</b>\n${state.scheduleAction === "add" ? "➕ Добавить" : "🗑 Удалить"} сервер\n📡 <code>${escapeHtml(value)}</code>\n📝 ID: <code>${escapeHtml(item.id)}</code>`, { inline_keyboard: [[{ text: "📝 Все черновики", callback_data: "schedule" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
    } catch (error) {
      await sendMessage(cfg.telegramToken, chatId, `❌ <b>Не удалось создать черновик</b>\n\n<code>${escapeHtml(error.message || String(error))}</code>`, { inline_keyboard: [[{ text: "📝 Черновики", callback_data: "schedule" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
    }
  }
}

async function handleStepAnswer(cfg, chatId, text, state) {
  const step = state.step;
  const val = text.trim();
  state[step] = val.toLowerCase() === "none" ? null : val;
  const idx = STEPS.indexOf(step);
  if (idx < STEPS.length - 1) {
    state.step = STEPS[idx + 1];
    await setState(cfg, chatId, state);
    await sendMessage(cfg.telegramToken, chatId, STEP_MSG[state.step]);
  } else {
    await finalizeSubscription(cfg, chatId, state, []);
  }
}

async function finalizeSubscription(cfg, chatId, state, uris = []) {
  try {
    const subscription = await createSubscription(cfg, chatId, { title: state.title || "Моя подписка" });
    const content = buildFile(state, uris);
    const res = await createOrUpdateFile(cfg, subscription.filename, content, `Create subscription ${subscription.id} for user ${chatId}`);
    if (res.content || res.sha) {
      const { subUrl, pageUrl } = await userUrls(cfg, chatId);
      const kb = { inline_keyboard: [
        [{ text: "📋 Моя подписка", callback_data: "my" }, { text: "🔀 Все подписки", callback_data: "subs" }],
        [{ text: "🎨 Страница подписки", url: pageUrl }, { text: "🖼 Сменить тему", callback_data: "theme_pick" }],
        [{ text: "📡 Список серверов", callback_data: "list" }],
        [{ text: "➕ Добавить сервер", callback_data: "add_prompt" }],
        [{ text: "🗑 Удалить подписку", callback_data: "delete" }],
      ] };
      await sendMessage(cfg.telegramToken, chatId,
        `✅ <b>Подписка создана</b>\n\n━━━━━━━━━━━━━━━━━━━━\n🏷 Название: <b>${escapeHtml(subscription.title)}</b>\n📡 Серверов: <code>${uris.length}</code>\n🔗 Ссылка:\n<code>${subUrl}</code>\n━━━━━━━━━━━━━━━━━━━━\n\n💡 Можно иметь несколько подписок и переключаться между ними через «🔀 Все подписки».`, kb);
    } else {
      await deleteSubscriptionRecord(cfg, chatId, subscription.id);
      await sendMessage(cfg.telegramToken, chatId, `❌ Ошибка: ${res.message || "неизвестно"}`);
    }
  } catch (error) {
    await sendMessage(cfg.telegramToken, chatId, `❌ <b>Не удалось создать подписку.</b>\n\n<code>${escapeHtml(error.message || String(error))}</code>`);
  } finally {
    await clearState(cfg, chatId);
  }
}

export async function cmdStart(cfg, chatId) {
  let content = null;
  let storageAvailable = true;

  // /start must remain usable even when D1 is unavailable or over quota.
  // State cleanup and subscription status are best-effort only.
  try {
    await clearState(cfg, chatId);
  } catch (error) {
    storageAvailable = false;
    console.error("[Command] /start state cleanup skipped:", error);
  }

  if (storageAvailable) {
    try {
      content = await getFileContent(cfg, await getActiveFilename(cfg, chatId));
    } catch (error) {
      storageAvailable = false;
      console.error("[Command] /start subscription lookup skipped:", error);
    }
  }

  const links = content ? splitSubscriptionFile(content).links : [];
  const hasSubscription = Boolean(content);
  const status = !storageAvailable
    ? "🟡 БАЗА ВРЕМЕННО НЕДОСТУПНА"
    : hasSubscription
      ? "🟢 АКТИВНА"
      : "⚪ НЕ НАСТРОЕНА";
  const servers = hasSubscription ? links.length : 0;
  const admin = chatId === cfg.adminId;

  await sendMessage(
    cfg.telegramToken,
    chatId,
    `🔷 <b>STEKLO VPN</b>\n<i>Control Center · быстрый доступ ко всему</i>\n\n` +
    `╭────────────────────╮\n` +
    `│ ${status}\n` +
    `│ 📡 Серверов: <b>${servers}</b>\n` +
    `│ 🔐 Профиль: <b>${storageAvailable ? (hasSubscription ? "готов" : "пуст") : "данные временно недоступны"}</b>\n` +
    `╰────────────────────╯\n\n` +
    `<b>Что делаем?</b>\n` +
    `Создаём профиль, проверяем серверы, декодируем подписки или открываем полезные функции.` +
    (storageAvailable ? "" : "\n\n⚠️ Команды, которым нужна база данных, заработают после снятия лимита D1."),
    mainMenu(admin)
  );
}
export async function cmdHelp(cfg, chatId) {
  await sendMessage(cfg.telegramToken, chatId,
    `ℹ️ <b>STEKLO VPN · Справка</b>\n\n` +
    `<b>Основное</b>\n/start · главное меню\n/create · создать подписку\n/my · активная подписка\n/subs · все подписки и переключение\n/schedule · черновики: запланировать добавление/удаление сервера\n/list · серверы + проверка\n/add · добавить сервер/подписку\n/replace N · заменить сервер\n/delete N · удалить сервер\n/export · ссылки\n/decode · импортировать подписку\n/proxy · прокси-подписки\n\n` +
    `<b>Полезные функции</b>\n/check · проверить серверы\n/best · найти самый быстрый сервер\n/clean · удалить дубли\n/analytics · аналитика профиля\n/share · поделиться подпиской\n/cancel · отменить операцию\n\n` +
    `<b>Для разработчика</b>\n/users · пользователи\n/stats · статистика\n/dev · DEV Control Center\n\n` +
    `<b>Декодер</b>\nYAML · JSON · Base64 · URI · Happ/INCY/V2RayTun redirect · вложенные ссылки\n\n` +
    `<b>Мониторинг</b>\nTCP latency в миллисекундах и проверка доступности серверов.`,
    backToMenuKeyboard());
}

export async function cmdCreate(cfg, chatId) {
  await setState(cfg, chatId, { step: "title" });
  await sendMessage(cfg.telegramToken, chatId, STEP_MSG.title);
}

export async function cmdCancel(cfg, chatId) {
  const state = await getState(cfg, chatId);
  if (state) { await clearState(cfg, chatId); await sendMessage(cfg.telegramToken, chatId, `❌ <b>Создание отменено.</b>`); }
  else await sendMessage(cfg.telegramToken, chatId, `ℹ️ Нет активного процесса.`);
}

function decodePlatformKeyboard() {
  return { inline_keyboard: [
    [{ text: "📱 Android", callback_data: "decode_platform_android" }, { text: "🖥 Windows", callback_data: "decode_platform_windows" }],
    [{ text: "❌ Отмена", callback_data: "decode_cancel" }],
  ] };
}

function decodeProxyModeKeyboard(platform) {
  return { inline_keyboard: [
    [{ text: "🚫 Без прокси", callback_data: `decode_proxy_off_${platform}` }],
    [{ text: "🌐 С прокси", callback_data: `decode_proxy_on_${platform}` }],
    [{ text: "⬅️ К выбору платформы", callback_data: "decode_back_platform" }],
    [{ text: "❌ Отмена", callback_data: "decode_cancel" }],
  ] };
}

function decodeProxyCountryKeyboard(platform) {
  const rows = HTTP_PROXY_COUNTRIES.map((country, index) => [{
    text: `${country.flag} ${country.name} — ${country.servers.length} серверов`,
    callback_data: `decode_country_${platform}_${index}`,
  }]);
  rows.push([{ text: "⬅️ К режиму прокси", callback_data: `decode_back_mode_${platform}` }]);
  rows.push([{ text: "❌ Отмена", callback_data: "decode_cancel" }]);
  return { inline_keyboard: rows };
}

async function beginDecodeFlow(cfg, chatId, url) {
  await setState(cfg, chatId, { step: "decode_platform", decodeUrl: String(url || "").trim() });
  return sendMessage(cfg.telegramToken, chatId,
    `🔍 <b>Шаг 2/4 — платформа</b>\n\nСсылка принята. Выбери Android или Windows, затем режим прокси. Декодирование начнётся только после выбора всех настроек.`,
    decodePlatformKeyboard());
}

async function decodeStateOrRestart(cfg, chatId) {
  const state = await getState(cfg, chatId).catch(() => null);
  if (!state?.decodeUrl || !String(state.step || "").startsWith("decode_")) {
    await sendMessage(cfg.telegramToken, chatId,
      `⚠️ <b>Шаг декодирования устарел.</b>\n\nЗапусти <code>/decode</code> заново и пройди выборы по порядку.`,
      { inline_keyboard: [[{ text: "🔍 Начать /decode", callback_data: "decode" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
    return null;
  }
  return state;
}

export async function cmdDecode(cfg, chatId, url) {
  const inputUrl = String(url || "").trim();
  if (isTelegramProxyLink(inputUrl)) return addProxyLink(cfg, chatId, inputUrl);

  if (!inputUrl) {
    await setState(cfg, chatId, { step: "decode_url" });
    return sendMessage(cfg.telegramToken, chatId,
      `🔗 <b>Шаг 1/4 — ссылка подписки</b>\n\nОтправь HTTP(S)-ссылку или прямую ссылку <code>happ://crypt5/...</code>. После этого выберешь платформу и прокси.`,
      { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "decode_cancel" }]] });
  }

  if (/^happ:\/\/crypt5\//i.test(inputUrl)) return beginDecodeFlow(cfg, chatId, inputUrl);
  let parsedUrl;
  try { parsedUrl = new URL(inputUrl); } catch { parsedUrl = null; }
  if (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol)) {
    return sendMessage(cfg.telegramToken, chatId,
      `❌ <b>Нужна HTTP(S)-ссылка или happ://crypt5/</b>\n\nИспользуй <code>/decode https://example.com/sub</code>.`);
  }
  return beginDecodeFlow(cfg, chatId, inputUrl);
}

async function handleDecodeFlowText(cfg, chatId, text, state) {
  const value = String(text || "").trim();
  if (isTelegramProxyLink(value)) {
    await clearState(cfg, chatId);
    return addProxyLink(cfg, chatId, value);
  }
  const directCrypt5 = /^happ:\/\/crypt5\//i.test(value);
  let parsedUrl;
  try { parsedUrl = new URL(value); } catch { parsedUrl = null; }
  if (!directCrypt5 && (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol))) {
    return sendMessage(cfg.telegramToken, chatId,
      `❌ Нужна HTTP(S)-ссылка или <code>happ://crypt5/...</code>. Отправь URL ещё раз или нажми «Отмена».`,
      { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "decode_cancel" }]] });
  }
  return beginDecodeFlow(cfg, chatId, value);
}

async function showDecodeProxyCountry(cfg, chatId, platform, index) {
  const country = HTTP_PROXY_COUNTRIES[index];
  if (!country) return sendMessage(cfg.telegramToken, chatId, "❌ Страна не найдена.", decodeProxyCountryKeyboard(platform));
  const state = await decodeStateOrRestart(cfg, chatId);
  if (!state) return;
  if (state.platform !== platform || !["decode_proxy_country", "decode_proxy_select"].includes(state.step)) {
    return sendMessage(cfg.telegramToken, chatId, "⚠️ Шаг выбора прокси устарел. Запусти /decode заново.");
  }
  await setState(cfg, chatId, { ...state, step: "decode_proxy_country", countryIndex: index, checkedProxyEndpoints: [] });
  const rows = country.servers.map((endpoint, i) => [
    { text: `🧪 Проверить сервер ${i + 1}`, callback_data: `decode_check_one_${platform}_${index}_${i}` },
    { text: `🔬 Диагностика ${i + 1}`, callback_data: `decode_probe_${platform}_${index}_${i}` },
  ]);
  // The country-wide check is intentionally at the bottom, as requested.
  rows.push([{ text: "🧪 Проверить все серверы страны", callback_data: `decode_check_all_${platform}_${index}` }]);
  rows.push([{ text: "⬅️ К списку стран", callback_data: `decode_proxy_on_${platform}` }]);
  rows.push([{ text: "❌ Отмена", callback_data: "decode_cancel" }]);
  const addressList = country.servers.map((endpoint, i) => `${i + 1}. <code>${escapeHtml(endpoint)}</code>`).join("\n");
  return sendMessage(cfg.telegramToken, chatId,
    `${country.flag} <b>${escapeHtml(country.name)}</b>\n\n` +
    `Серверов: <b>${country.servers.length}</b>\n${addressList}\n\n` +
    `Сначала запусти проверку. Выбрать можно будет только сервер, который успешно установил туннель по своему протоколу (HTTP CONNECT, HTTPS CONNECT или SOCKS5). Проверка выполняется из Cloudflare, не с устройства.`,
    { inline_keyboard: rows });
}

async function checkDecodeProxyServers(cfg, chatId, platform, countryIndex, onlyServer = -1) {
  const state = await decodeStateOrRestart(cfg, chatId);
  if (!state) return;
  const country = HTTP_PROXY_COUNTRIES[countryIndex];
  if (!country || state.platform !== platform || !["decode_proxy_country", "decode_proxy_select"].includes(state.step) || state.countryIndex !== countryIndex) {
    return sendMessage(cfg.telegramToken, chatId, "⚠️ Выбор страны устарел. Вернись к списку стран и выбери её заново.");
  }
  const one = onlyServer >= 0 ? country.servers[onlyServer] : null;
  if (onlyServer >= 0 && !one) return sendMessage(cfg.telegramToken, chatId, "❌ Сервер не найден.");

  await sendMessage(cfg.telegramToken, chatId,
    `⏳ <b>Проверяю ${escapeHtml(country.name)}</b>\n` +
    (one ? `Сервер: <code>${escapeHtml(one)}</code>` : `Серверов: ${country.servers.length}; параллельная проверка ограничена.`));

  const results = one
    ? [{ endpoint: one, ...(await checkProxyTcp(one)) }]
    : await checkCountryProxies(country);
  const passedNow = results.filter((item) => item.ok).map((item) => item.endpoint);
  const passed = onlyServer >= 0
    ? [...new Set([...(state.checkedProxyEndpoints || []), ...passedNow])]
    : passedNow;
  await setState(cfg, chatId, { ...state, step: "decode_proxy_select", countryIndex, checkedProxyEndpoints: passed });

  const lines = results.map((item) => {
    const status = item.ok
      ? `🟢 ${escapeHtml(item.reason || "Туннель работает")} · <b>${item.ms} мс</b>`
      : `🔴 ${escapeHtml(item.reason)}${item.ms !== null ? ` · ${item.ms} мс` : ""}`;
    return `<code>${escapeHtml(item.endpoint)}</code> — ${status}`;
  });
  const rows = [];
  for (let i = 0; i < country.servers.length; i++) {
    if (passed.includes(country.servers[i])) {
      rows.push([{ text: `✅ Выбрать ${i + 1} (${country.servers[i]})`, callback_data: `decode_use_${platform}_${countryIndex}_${i}` }]);
    }
  }
  rows.push([{ text: "🔄 Проверить все ещё раз", callback_data: `decode_check_all_${platform}_${countryIndex}` }]);
  rows.push([{ text: "⬅️ К серверам страны", callback_data: `decode_country_${platform}_${countryIndex}` }]);
  rows.push([{ text: "❌ Отмена", callback_data: "decode_cancel" }]);
  const summary = `📋 <b>Результат проверки: ${escapeHtml(country.name)}</b>\n\n` +
    `Работают: <b>${passedNow.length}/${results.length}</b> в этой проверке.\n\n${lines.join("\n\n")}\n\n` +
    `<i>Проверка проходит TCP, согласование прокси, TLS и получает HTTP-ответ от example.com. Она выполняется из Cloudflare и не гарантирует доступность каждого адреса с твоего устройства.</i>` +
    (passed.length ? `\n\nВыбери один из проверенных серверов ниже.` : `\n\nРабочих ответов не найдено. Попробуй повторить проверку или выбрать другую страну.`);
  return sendMessage(cfg.telegramToken, chatId, summary, { inline_keyboard: rows });
}

async function runDecodeProxyDiagnostic(cfg, chatId, platform, countryIndex, serverIndex) {
  const state = await decodeStateOrRestart(cfg, chatId);
  if (!state) return;
  const country = HTTP_PROXY_COUNTRIES[countryIndex];
  const endpoint = country?.servers?.[serverIndex];
  if (!country || !endpoint || !isKnownHttpProxyEndpoint(endpoint) ||
      state.platform !== platform ||
      !["decode_proxy_country", "decode_proxy_select"].includes(state.step) ||
      (state.countryIndex !== undefined && state.countryIndex !== countryIndex)) {
    return sendMessage(cfg.telegramToken, chatId, "⚠️ Диагностика устарела. Вернись к списку стран и выбери страну заново.");
  }

  let targetUrl = String(state.decodeUrl || "").trim();
  if (/^happ:\/\/crypt5\//i.test(targetUrl)) {
    targetUrl = String(decryptCrypt5(targetUrl) || "").trim();
  }
  let target;
  try { target = new URL(targetUrl); } catch { target = null; }
  if (!target || !["http:", "https:"].includes(target.protocol)) {
    return sendMessage(cfg.telegramToken, chatId, "❌ Не удалось получить HTTP(S)-адрес из ссылки. Для Crypt5 сначала проверь, что ссылка расшифровывается.");
  }

  await sendMessage(cfg.telegramToken, chatId,
    `⏳ <b>Диагностика через прокси</b>\n\n🌐 Прокси: <code>${escapeHtml(endpoint)}</code>\n🎯 Хост подписки: <code>${escapeHtml(target.hostname)}</code>\n\nПроверяю контрольный адрес и запрос с теми же платформенными заголовками Happ, что использует декодер. Тело подписки не попадает в отчёт.`);

  const common = {
    proxyEndpoint: endpoint,
    timeoutMs: 6000,
    apiToken: cfg.subscriptionApiSecret || "",
    apiOrigin: cfg.workerOrigin || "",
    upstreamSecret: cfg.subscriptionUpstreamSecret || "",
    upstreamOrigin: cfg.subscriptionUpstreamOrigin || "",
  };
  const requestHeaders = platform === "android" ? buildAndroidHappHeaders(cfg) : buildWindowsHappHeaders(cfg);

  const [control, subscription] = await Promise.all([
    probeHttpProxyTarget("https://www.gstatic.com/generate_204", {
      proxyEndpoint: endpoint, timeoutMs: 6000, headers: requestHeaders,
    }),
    probeHttpProxyTarget(target.toString(), { ...common, headers: requestHeaders }),
  ]);

  const render = (label, result, expectedStatus = null) => {
    if (result.status === null || result.status === undefined) {
      return `🔴 <b>${label}:</b> HTTP-ответа нет · ${escapeHtml(result.error || "неизвестная ошибка")} · ${result.ms} мс`;
    }
    const expected = expectedStatus !== null ? result.status === expectedStatus : result.status >= 200 && result.status < 300;
    return `${expected ? "🟢" : "🟠"} <b>${label}:</b> HTTP ${result.status} · ${result.ms} мс` +
      (expectedStatus !== null && result.status !== expectedStatus ? ` (ожидался ${expectedStatus})` : "");
  };

  let conclusion;
  if (control.status !== 204) {
    conclusion = "Контрольный адрес не вернул 204. Сначала нужно проверить доступность выбранного прокси.";
  } else if (subscription.status === null) {
    conclusion = "Прокси подключается, но целевой хост не ответил по HTTP. Проверь сетевой маршрут и логи источника.";
  } else if (subscription.status === 401 || subscription.status === 403) {
    conclusion = "Источник отклонил запрос на HTTP-уровне. Нужен разрешённый API/service-auth путь; смена User-Agent не меняет TLS ClientHello.";
  } else if (subscription.status >= 400) {
    conclusion = "Источник вернул HTTP-ошибку. Соединение дошло до HTTP-уровня; причину отказа нужно смотреть на стороне источника.";
  } else {
    conclusion = "Источник ответил по HTTP. Если импорт не проходит, проверь формат полученного тела и логи источника.";
  }

  const report = `🔬 <b>Результат диагностики</b>\n\n` +
    `🌐 Прокси: <code>${escapeHtml(endpoint)}</code>\n🎯 Хост подписки: <code>${escapeHtml(target.hostname)}</code>\n\n` +
    `${render("generate_204 (ожидается 204)", control, 204)}\n` +
    `${render("Подписка · заголовки Happ", subscription)}\n\n` +
    `<b>Вывод:</b> ${escapeHtml(conclusion)}\n\n<i>Проверка выполняется из Cloudflare через выбранный прокси. Содержимое подписки и URL с параметрами в отчёт не выводятся.</i>`;
  return sendMessage(cfg.telegramToken, chatId, report, {
    inline_keyboard: [
      [{ text: "🔁 Повторить диагностику", callback_data: `decode_probe_${platform}_${countryIndex}_${serverIndex}` }],
      [{ text: "⬅️ К серверам страны", callback_data: `decode_country_${platform}_${countryIndex}` }],
      [{ text: "❌ Отмена", callback_data: "decode_cancel" }],
    ],
  });
}

function buildAndroidHappHeaders(cfg = {}) {
  const sessionId = String(cfg.happAndroidSessionId || "").trim();
  const hwid = String(cfg.happAndroidHwid || "").trim();
  return {
    "User-Agent": `Happ/4.8.0/Android${sessionId ? `/${sessionId}` : ""}`,
    "Accept": "text/plain, application/json;q=0.9",
    "Accept-Language": "ru-RU,en,*",
    ...(hwid ? { "X-HWID": hwid } : {}),
    "X-App-Version": "4.8.0",
    "X-Device-Locale": "ru",
    "X-Device-Os": "Android",
    "X-Device-Model": "2311DRK48G",
    "X-Ver-Os": "16",
  };
}

function buildWindowsHappHeaders(cfg = {}) {
  const sessionId = String(cfg.happWindowsSessionId || Date.now());
  const hwid = String(cfg.happWindowsHwid || "").trim();
  return {
    "User-Agent": `Happ/4.8.0/Windows/${sessionId}`,
    "Accept": "text/plain, application/json;q=0.9",
    "Accept-Language": "ru-RU,en,*",
    ...(hwid ? { "X-HWID": hwid } : {}),
    "X-App-Version": "4.8.0",
    "X-Device-Locale": "RU",
    "X-Device-Os": "Windows",
    "X-Device-Model": "DESKTOP-AMMPFKL_x86_64",
    "X-Ver-Os": "10_10.0.19045",
  };
}

async function runDecodeWithProfile(cfg, chatId, url, selection) {
  const inputRawUrl = String(url || "").trim();
  const directCrypt5 = /^happ:\/\/crypt5\//i.test(inputRawUrl);
  const platform = selection?.platform;
  const mode = selection?.mode;
  if (!["android", "windows"].includes(platform) || !["on", "off"].includes(mode)) {
    return sendMessage(cfg.telegramToken, chatId, `⚠️ Сначала пройди все шаги /decode: платформа и режим прокси.`);
  }
  if (mode === "on" && !isKnownHttpProxyEndpoint(selection?.endpoint)) {
    return sendMessage(cfg.telegramToken, chatId, `❌ Выбранный прокси отсутствует в разрешённом списке. Вернись к выбору страны и проверь сервер.`);
  }
  let parsedUrl;
  try { parsedUrl = new URL(inputRawUrl); } catch { parsedUrl = null; }
  if (!directCrypt5 && (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol))) {
    return sendMessage(cfg.telegramToken, chatId, `❌ <b>Нужна HTTP(S)-ссылка или happ://crypt5/</b>`);
  }
  // Keep the exact URL string supplied by the user; parsedUrl is validation/metadata only.
  url = inputRawUrl;
  const proxyDetails = mode === "on" ? parseHttpProxyEndpoint(selection.endpoint) : null;
  console.log(JSON.stringify({
    event: "decode",
    platform,
    requestIdentity: `Happ/${platform === "android" ? "Android" : "Windows"}`,
    userAgent: (platform === "android" ? buildAndroidHappHeaders(cfg) : buildWindowsHappHeaders(cfg))["User-Agent"],
    proxyAddress: proxyDetails?.hostname || null,
    proxyPort: proxyDetails?.port || null,
    proxyProtocol: proxyDetails?.protocol || null,
    proxyEndpoint: mode === "on" ? selection.endpoint : null,
    proxyEnabled: mode === "on",
    sourceHost: directCrypt5 ? "crypt5" : parsedUrl.hostname,
  }));
  await clearState(cfg, chatId).catch(() => {});
  let loadingMsgId = null;
  try {
    if (directCrypt5) {
      const revealed = String(decryptCrypt5(inputRawUrl) || "").trim();
      let revealedUrl;
      try { revealedUrl = new URL(revealed); } catch { revealedUrl = null; }
      if (!revealedUrl || !["http:", "https:"].includes(revealedUrl.protocol)) {
        throw new Error("crypt5 расшифровался, но результат не является HTTP(S)-ссылкой");
      }
      url = revealedUrl.toString();
      parsedUrl = revealedUrl;
      await sendMessage(cfg.telegramToken, chatId, `🔓 Crypt5-ссылка раскрыта; продолжаю декодирование после выбранных настроек…`);
    }
    const loadingMsg = await sendMessage(cfg.telegramToken, chatId,
      `⏳ <b>Декодирую подписку</b>\n\n` +
      `🌐 Источник: <code>${escapeHtml(directCrypt5 ? "crypt5 → " + (parsedUrl?.hostname || "subscription") : parsedUrl.hostname)}</code>\n` +
      `🖥 Платформа: <b>${platform === "android" ? "Android" : "Windows"}</b>\n` +
      `🌐 Прокси: <b>${mode === "on" ? `${escapeHtml(selection.country || "Страна")}, ${escapeHtml(selection.endpoint)}` : "выключен"}</b>\n\n` +
      `📄 Сохраняю исходное тело и начальные метаданные подписки; формат содержимого не пересобираю…`);
    if (loadingMsg?.result?.message_id) loadingMsgId = loadingMsg.result.message_id;
    const result = await decodeSubscription(url, false, false, {
      apiToken: cfg.subscriptionApiSecret || "",
      apiOrigin: cfg.workerOrigin || "",
      upstreamSecret: cfg.subscriptionUpstreamSecret || "",
      upstreamOrigin: cfg.subscriptionUpstreamOrigin || "",
      proxyEndpoint: mode === "on" ? selection.endpoint : "",
      deviceHeaders: platform === "android" ? buildAndroidHappHeaders(cfg) : buildWindowsHappHeaders(cfg),
    });
    if (!result.ok) {
      const errorMsg = `❌ <b>Не удалось расшифровать</b>\n\n${escapeHtml(result.error || "Неизвестная ошибка")}`;
      if (loadingMsgId) await editMessage(cfg.telegramToken, chatId, loadingMsgId, errorMsg); else await sendMessage(cfg.telegramToken, chatId, errorMsg);
      return;
    }
    const savedLineCount = String(result.rawContent || "").split(/\r?\n/).filter((line) => line.trim()).length;
    if (loadingMsgId) await editMessage(cfg.telegramToken, chatId, loadingMsgId, "⏳ <b>Получено содержимое подписки</b>\n\n📄 Строк после удаления заголовков: " + savedLineCount + "\n💾 Сохраняю исходное тело без пересборки…");
    const timestamp = Date.now().toString(36);
    const filename = `decoded_${chatId}_${timestamp}.txt`;
    const hostname = directCrypt5 ? "crypt5" : (parsedUrl.hostname || "subscription");
    // Raw payload is the source of truth. No protocol-based reconstruction or name rewriting.
    const content = typeof result.rawContent === "string" ? result.rawContent : ""; 
    if (!content.trim()) throw new Error("После удаления заголовков не осталось содержимого.");
    const res = await createOrUpdateFile(cfg, filename, content, `Decode from ${hostname}`);
    if (!(res.content || res.sha)) {
      const errorMsg = `❌ <b>Ошибка сохранения</b>\n\n${escapeHtml(res.message || "неизвестно")}`;
      if (loadingMsgId) await editMessage(cfg.telegramToken, chatId, loadingMsgId, errorMsg); else await sendMessage(cfg.telegramToken, chatId, errorMsg);
      return;
    }

    const parsedUris = [...new Set((Array.isArray(result.uris) ? result.uris : [])
      .map(uri => String(uri || "").trim())
      .filter(isSupportedServerUri))];
    // Keep a pointer to the exact decoded source file when the upstream body
    // is a full Xray/Sing-box JSON document. Do not use parser-generated URIs
    // for the JSON import button.
    const rawJsonBody = stripLeadingPayloadHeaders(content);
    const isRawJson = /^[{\[]/.test(rawJsonBody);
    const rawJsonDocuments = isRawJson ? splitRawJsonDocuments(rawJsonBody) : null;
    const rawJsonConfigCount = isRawJson ? Math.max(rawJsonDocuments?.length || 0, 1) : 0;
    const jsonServerCount = isRawJson ? countJsonServerOutbounds(rawJsonBody) : 0;
    if (cfg.store) {
      if (parsedUris.length || rawJsonConfigCount) {
        await cfg.store.put(`parsedcache_${chatId}`, JSON.stringify({
          uris: parsedUris,
          rawJsonFilename: rawJsonConfigCount ? filename : null,
          rawJsonCount: rawJsonConfigCount,
          sourceHost: hostname,
          savedAt: Date.now(),
        }), { expirationTtl: 86400 });
      } else {
        await cfg.store.delete(`parsedcache_${chatId}`).catch(() => {});
      }
    }

    // Store the current run's exact choice per generated profile. Never consult
    // a previous Android/Windows proxy preference for this decoded filename.
    await setDecodedProfileProxyPreference(cfg, chatId, filename, platform, {
      mode,
      endpoint: mode === "on" ? selection.endpoint : null,
      country: mode === "on" ? selection.country : null,
    });
    await setLastDecodedProfile(cfg, chatId, filename).catch((error) => {
      console.warn("[Proxy] Could not store last decoded profile:", error?.message || error);
    });

    const profileUrl = `${cfg.workerOrigin}/sub?u=${encodeURIComponent(chatId)}&f=${encodeURIComponent(filename)}&p=${encodeURIComponent(platform)}&scope=decode`;
    const platformLabel = platform === "android" ? "Android" : "Windows";
    const proxyLabel = mode === "on" ? (selection.country + " · " + selection.endpoint) : "Без прокси";
    const kb = { inline_keyboard: [
      ...(rawJsonConfigCount
        ? [[{ text: "➕ Добавить исходный JSON в мою подписку", callback_data: "add_parsed_to_sub" }]]
        : (parsedUris.length ? [[{ text: "➕ Добавить распознанные серверы в подписку", callback_data: "add_parsed_to_sub" }]] : [])),
      [{ text: "📄 Скачать JSON", callback_data: "decoded_export_json" }, { text: "🔗 Скачать URI", callback_data: "decoded_export_uri" }],
      [{ text: "🔗 Итоговый профиль · " + platformLabel, url: profileUrl }],
      [{ text: "🔄 Декодировать другую ссылку", callback_data: "decode" }],
      [{ text: "🏠 Главное меню", callback_data: "menu" }],
    ] };
    const successMsg = "✅ <b>Содержимое подписки сохранено</b>\n\n" +
      "━━━━━━━━━━━━━━━━━━━━\n📄 Строк передано: <code>" + savedLineCount + "</code>\n" +
      (isRawJson
        ? "🔎 Серверов найдено внутри JSON (outbounds): <code>" + jsonServerCount + "</code>\n📦 JSON-документов для импорта: <code>" + rawJsonConfigCount + "</code>\n"
        : "🔎 Распознано серверов для добавления: <code>" + parsedUris.length + "</code>\n") +
      "Исходное тело сохранено без конвертации в VLESS. При выдаче известные метаданные переносятся в HTTP-заголовки; поля JSON и имена узлов не пересобирались.\n" +
      "━━━━━━━━━━━━━━━━━━━━\n\n" +
      "<b>Источник:</b> " + escapeHtml(hostname) + "\n" +
      "<b>Платформа:</b> " + platformLabel + "\n" +
      "<b>Прокси получения:</b> " + escapeHtml(proxyLabel) + "\n\n" +
      "🔗 <b>Ссылка профиля:</b>\n<code>" + escapeHtml(profileUrl) + "</code>";
    if (loadingMsgId) await editMessage(cfg.telegramToken, chatId, loadingMsgId, successMsg, kb); else await sendMessage(cfg.telegramToken, chatId, successMsg, kb);
  } catch (err) {
    const errorMsg = `⚠️ <b>Ошибка декодирования</b>\n\n<code>${escapeHtml(err.message || String(err))}</code>`;
    if (loadingMsgId) { try { await editMessage(cfg.telegramToken, chatId, loadingMsgId, errorMsg); } catch { await sendMessage(cfg.telegramToken, chatId, errorMsg); } } else await sendMessage(cfg.telegramToken, chatId, errorMsg);
  }
}

export async function cmdSchedule(cfg, chatId, args) {
  const action = String(args?.[0] || "").toLowerCase();
  if (!action || action === "list") return cmdScheduledList(cfg, chatId);

  if (action === "cancel" || action === "delete") {
    const id = String(args?.[1] || "");
    if (!id) return sendMessage(cfg.telegramToken, chatId, `🗑 <b>Удаление черновика</b>\\n\\nИспользуй: <code>/schedule cancel ID</code>`);
    const item = await cancelScheduledChange(cfg, chatId, id);
    return sendMessage(cfg.telegramToken, chatId,
      item
        ? `✅ Черновик <code>${escapeHtml(id)}</code> отменён.`
        : `❌ Черновик <code>${escapeHtml(id)}</code> не найден.`,
      { inline_keyboard: [[{ text: "📝 Черновики", callback_data: "schedule" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }

  if (action !== "add" && action !== "remove") {
    return sendMessage(cfg.telegramToken, chatId,
      `📝 <b>Черновики подписки</b>\\n\\n` +
      `Добавить сервер:\\n<code>/schedule add 2026-10-08 21:30 vless://...</code>\\n\\n` +
      `Удалить сервер:\\n<code>/schedule remove 2026-10-08 21:30 vless://...</code>\\n\\n` +
      `Время — московское (UTC+3).`);
  }

  const date = args?.[1];
  const time = args?.[2];
  const uri = args?.slice(3).join(" ").trim();
  if (!date || !time || !uri) {
    return sendMessage(cfg.telegramToken, chatId, `❌ Формат: <code>/schedule ${action} YYYY-MM-DD HH:mm URI</code>`);
  }

  try {
    const item = await addScheduledChange(cfg, chatId, { action, date, time, uri });
    await sendMessage(cfg.telegramToken, chatId,
      `✅ <b>Изменение запланировано</b>\\n\\n` +
      `⏰ <b>${escapeHtml(date)} ${escapeHtml(time)} МСК</b>\\n` +
      `${action === "add" ? "➕ Добавить" : "🗑 Удалить"} сервер\\n` +
      `📡 <code>${escapeHtml(uri)}</code>\\n` +
      `📝 ID: <code>${escapeHtml(item.id)}</code>`,
      { inline_keyboard: [[{ text: "📝 Все черновики", callback_data: "schedule" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  } catch (error) {
    await sendMessage(cfg.telegramToken, chatId, `❌ <b>Не удалось запланировать</b>\\n\\n<code>${escapeHtml(error.message || String(error))}</code>`);
  }
}

export async function cmdScheduledList(cfg, chatId) {
  const items = await listScheduledChanges(cfg, chatId);
  if (!items.length) {
    return sendMessage(cfg.telegramToken, chatId,
      `📝 <b>ЧЕРНОВИКИ</b>\\n\\nЗапланированных изменений нет.\\n\\nВыбери действие:`,
      { inline_keyboard: [
        [{ text: "➕ Запланировать добавление", callback_data: "schedule_add" }],
        [{ text: "🗑 Запланировать удаление", callback_data: "schedule_remove" }],
        [{ text: "🏠 Меню", callback_data: "menu" }]
      ] });
  }

  let text = `📝 <b>ЧЕРНОВИКИ ПОДПИСОК</b>\\n\\n`;
  const rows = [];
  for (const item of items.slice(0, 20)) {
    const when = new Date(item.executeAt).toLocaleString("ru-RU", {
      timeZone: "Europe/Moscow",
      day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
    });
    text += `<b>${escapeHtml(when)} МСК</b> · ${item.action === "add" ? "➕" : "🗑"} ${escapeHtml(item.subscriptionTitle || "Подписка")}\\n`;
    text += `<code>${escapeHtml(item.uri)}</code>\\nID: <code>${escapeHtml(item.id)}</code>\\n\\n`;
    rows.push([{ text: `❌ Отменить ${item.id}`, callback_data: `schedule_cancel_${item.id}` }]);
  }
  rows.push([{ text: "➕ Добавить сервер", callback_data: "schedule_add" }, { text: "🗑 Удалить сервер", callback_data: "schedule_remove" }]);
  rows.push([{ text: "🏠 Меню", callback_data: "menu" }]);
  return sendMessage(cfg.telegramToken, chatId, text, { inline_keyboard: rows });
}

export async function cmdSubscriptions(cfg, chatId) {
  const items = await listSubscriptions(cfg, chatId);
  const active = await getActiveSubscription(cfg, chatId);
  if (!items.length) {
    return sendMessage(cfg.telegramToken, chatId, `📭 <b>Подписок пока нет.</b>`, { inline_keyboard: [[{ text: "🚀 Создать подписку", callback_data: "create" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }

  const rows = items.map((item, index) => [
    { text: `${item.id === active?.id ? "🟢" : "⚪️"} ${index + 1}. ${item.title || "Моя подписка"}`, callback_data: `sub_switch_${item.id}` }
  ]);
  rows.push([{ text: "➕ Создать ещё", callback_data: "create" }]);
  rows.push([{ text: "🏠 Главное меню", callback_data: "menu" }]);

  await sendMessage(cfg.telegramToken, chatId,
    `🔀 <b>МОИ ПОДПИСКИ</b>\n\nВсего: <code>${items.length}</code>\n🟢 Выбрана: <b>${escapeHtml(active?.title || "—")}</b>\n\nНажми на подписку, чтобы сделать её активной для кнопок «Серверы», «Экспорт», «Проверка» и ссылки.`,
    { inline_keyboard: rows });
}

export async function cmdSwitchSubscription(cfg, chatId, id) {
  const item = await setActiveSubscription(cfg, chatId, id);
  if (!item) return sendMessage(cfg.telegramToken, chatId, `❌ <b>Подписка не найдена.</b>`, { inline_keyboard: [[{ text: "🔀 Все подписки", callback_data: "subs" }]] });
  const { subUrl } = await userUrls(cfg, chatId);
  await sendMessage(cfg.telegramToken, chatId,
    `🟢 <b>Подписка выбрана</b>\n\n🏷 ${escapeHtml(item.title)}\n🔗 <code>${escapeHtml(subUrl)}</code>`,
    { inline_keyboard: [[{ text: "📋 Открыть", callback_data: "my" }], [{ text: "🔀 Все подписки", callback_data: "subs" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
}

export async function cmdMy(cfg, chatId) {
  const active = await getActiveSubscription(cfg, chatId);
  if (!active) {
    return sendMessage(cfg.telegramToken, chatId,
      `📭 <b>Подписка ещё не создана</b>\n\nСоздай профиль или импортируй URL.`,
      { inline_keyboard: [[{ text: "🚀 Создать", callback_data: "create" }, { text: "🔍 Декодировать", callback_data: "decode" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }

  const parsedLimit = Number.parseInt(active.deviceLimit, 10);
  const limit = Number.isInteger(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 3;
  let registeredDevices = 0;
  try {
    if (cfg.db?.countSubscriptionDevices) {
      const countResult = await cfg.db.countSubscriptionDevices(makeSubscriptionDeviceKey(chatId, active.id));
      registeredDevices = Number(typeof countResult === "object" ? countResult?.count : countResult) || 0;
    }
  } catch (error) {
    console.error("[Command] device count lookup failed:", error?.message || error);
  }

  const limitLabel = limit === 0 ? "без лимита" : `${registeredDevices}/${limit}`;
  const formatLabel = active.format === "json" ? "Happ JSON" : "VLESS/URI список";
  const profileTitle = escapeHtml(String(active.title || "Моя подписка").slice(0, 80));
  const { pageUrl, subUrl } = await userUrls(cfg, chatId);

  // Never load or include subscription contents in the profile card.
  // Auto-decoded subscriptions can be very large; server entries and metadata
  // are available through their dedicated buttons, not in this summary message.
  const profileKeyboard = { inline_keyboard: [
    [{ text: "🧾 Формат подписки", callback_data: `sub_format_menu_${active.id}` }, { text: "📱 Устройства", callback_data: `dev_manage_${active.id}` }],
    [{ text: "🔗 Открыть подписку", url: subUrl }],
    [{ text: "🎨 Страница", url: pageUrl }, { text: "🖼 Тема", callback_data: "theme_pick" }],
    [{ text: "📡 Серверы", callback_data: "list" }, { text: "📤 Экспорт", callback_data: "export" }],
    [{ text: "🔁 Auto Decode · 5 ч", callback_data: "autodecode" }],
    [{ text: "🔀 Все подписки", callback_data: "subs" }],
    [{ text: "⚡ Проверка", callback_data: "check" }, { text: "📊 Аналитика", callback_data: "analytics" }],
    [{ text: "🗑 Удалить", callback_data: "delete" }],
    [{ text: "🏠 Меню", callback_data: "menu" }]
  ] };

  const deviceLimitReached = limit > 0 && registeredDevices >= limit;
  const statusLine = deviceLimitReached
    ? "⚠️ Список серверов скрыт: достигнут лимит устройств."
    : "Список серверов и параметры профиля не выводятся в карточке.";
  const msg = `📋 <b>МОЙ ПРОФИЛЬ</b>\n\n🟢 Статус: <b>АКТИВЕН</b>\n🏷 Подписка: <b>${profileTitle}</b>\n🧾 Формат: <b>${formatLabel}</b>\n📱 Устройства: <code>${limitLabel}</code>\n\n<i>${statusLine}</i>`;
  return sendMessage(cfg.telegramToken, chatId, msg, profileKeyboard);
}

async function cmdAutoDecodeSettings(cfg, chatId) {
  const active = await getActiveSubscription(cfg, chatId);
  if (!active) {
    return sendMessage(cfg.telegramToken, chatId, "📭 <b>Сначала создай подписку.</b>", {
      inline_keyboard: [[{ text: "🚀 Создать подписку", callback_data: "create" }], [{ text: "🏠 Меню", callback_data: "menu" }]]
    });
  }
  const config = await getAutoDecodeConfig(cfg, chatId, active.id);
  const sourceHost = (() => {
    if (!config?.sourceUrl) return "не задан";
    if (/^happ:\/\/crypt5\//i.test(config.sourceUrl)) return "Crypt5";
    try { return new URL(config.sourceUrl).hostname; } catch { return "источник задан"; }
  })();
  const formatTime = value => value ? new Date(value).toLocaleString("ru-RU", {
    timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
  }) : "—";
  const rows = [[{ text: "🔗 Указать / сменить ссылку", callback_data: "autodecode_set" }]];
  if (config?.sourceUrl) {
    rows.push([{ text: "▶️ Расшифровать и обновить сейчас", callback_data: "autodecode_run" }]);
    rows.push([{ text: config.enabled ? "⏸ Отключить автообновление" : "✅ Включить каждый час", callback_data: config.enabled ? "autodecode_off" : "autodecode_on" }]);
  }
  rows.push([{ text: "📋 Мой профиль", callback_data: "my" }, { text: "🏠 Меню", callback_data: "menu" }]);
  const status = !config?.sourceUrl ? "не настроен" : config.enabled ? "включён" : "на паузе";
  let body = `🔁 <b>AUTO DECODE · 5 ЧАСОВ</b>\n\n📋 Подписка: <b>${escapeHtml(active.title || "Моя подписка")}</b>\n⚙️ Статус: <b>${status}</b>\n🌐 Источник: <code>${escapeHtml(sourceHost)}</code>\n\n`;
  if (config?.lastRunAt) body += `🕒 Последний запуск: <code>${escapeHtml(formatTime(config.lastRunAt))}</code>\n`;
  if (config?.enabled && config?.nextRunAt) body += `⏭ Следующий запуск примерно: <code>${escapeHtml(formatTime(config.nextRunAt))}</code>\n`;
  if (Number.isFinite(config?.lastCount)) body += `📡 Серверов из источника: <code>${config.lastCount}</code>\n`;
  if (config?.lastError) body += `\n⚠️ Последняя ошибка: <code>${escapeHtml(String(config.lastError).slice(0, 250))}</code>\n`;
  body += `\nКогда функция включена, источник повторно расшифровывается примерно каждые 5 часов. Серверы из этого источника обновляются; остальные серверы и заголовки подписки сохраняются.`;
  return sendMessage(cfg.telegramToken, chatId, body, { inline_keyboard: rows });
}

async function handleAutoDecodeUrl(cfg, chatId, text, state) {
  const value = String(text || "").trim();
  const subscriptionId = String(state?.autoDecodeSubscriptionId || "");
  if (!subscriptionId) {
    await clearState(cfg, chatId).catch(() => {});
    return sendMessage(cfg.telegramToken, chatId, "⚠️ Подписка для настройки не найдена. Открой Auto Decode заново.");
  }
  try {
    const subscriptions = await listSubscriptions(cfg, chatId);
    const active = subscriptions.find(item => String(item.id) === subscriptionId);
    if (!active) throw new Error("Подписка уже удалена.");
    const config = await setAutoDecodeSource(cfg, chatId, subscriptionId, value);
    await clearState(cfg, chatId).catch(() => {});
    const sourceHost = /^happ:\/\/crypt5\//i.test(config.sourceUrl)
      ? "Crypt5"
      : new URL(config.sourceUrl).hostname;
    return sendMessage(cfg.telegramToken, chatId,
      `✅ <b>Источник Auto Decode сохранён</b>\n\n📋 Подписка: <b>${escapeHtml(active.title || "Моя подписка")}</b>\n🌐 Источник: <code>${escapeHtml(sourceHost)}</code>\n⏰ Автообновление включено; первый запуск начнётся в ближайшую минуту, затем примерно каждые 5 часов.`,
      { inline_keyboard: [[{ text: "▶️ Запустить сейчас", callback_data: "autodecode_run" }], [{ text: "🔁 Настройки Auto Decode", callback_data: "autodecode" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  } catch (error) {
    return sendMessage(cfg.telegramToken, chatId,
      `❌ <b>Не удалось сохранить источник</b>\n\n<code>${escapeHtml(error?.message || String(error))}</code>\n\nОтправь HTTP(S)-ссылку или happ://crypt5/...`,
      { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "autodecode_cancel" }]] });
  }
}

async function cmdSubscriptionFormatMenu(cfg, chatId, subscriptionId) {
  const item = (await listSubscriptions(cfg, chatId)).find((entry) => entry.id === subscriptionId);
  if (!item) return sendMessage(cfg.telegramToken, chatId, "❌ Подписка не найдена.", { inline_keyboard: [[{ text: "📋 Моя подписка", callback_data: "my" }]] });
  const isJson = item.format === "json";
  await sendMessage(cfg.telegramToken, chatId,
    `🧾 <b>ФОРМАТ ПОДПИСКИ</b>\n\nПодписка: <b>${escapeHtml(item.title || "Моя подписка")}</b>\nТекущий формат: <b>${isJson ? "Happ JSON" : "VLESS/URI список"}</b>\n\nВыбери один формат. Ответ никогда не будет содержать вперемешку JSON и ссылки.\n\n<i>В JSON-режиме преобразуются VLESS, VMess, Trojan и Shadowsocks. Протоколы, несовместимые с Xray JSON, не могут быть добавлены в этот формат.</i>`,
    { inline_keyboard: [
      [{ text: `${!isJson ? "✅ " : ""}VLESS / URI`, callback_data: `sub_fmt_${item.id}_links` }, { text: `${isJson ? "✅ " : ""}Happ JSON`, callback_data: `sub_fmt_${item.id}_json` }],
      [{ text: "📄 Экспорт JSON", callback_data: `sub_export_${item.id}_json` }, { text: "🔗 Экспорт URI", callback_data: `sub_export_${item.id}_uri` }],
      [{ text: "↩️ Моя подписка", callback_data: "my" }]
    ] });
}

async function cmdSetSubscriptionFormat(cfg, chatId, subscriptionId, format) {
  const item = await updateSubscriptionSettings(cfg, chatId, subscriptionId, { format });
  if (!item) return sendMessage(cfg.telegramToken, chatId, "❌ Подписка не найдена.");
  await sendMessage(cfg.telegramToken, chatId, `✅ Формат подписки изменён на <b>${format === "json" ? "Happ JSON" : "VLESS/URI список"}</b>.\nСсылка остаётся прежней; при следующем обновлении Happ получит выбранный формат.`, { inline_keyboard: [[{ text: "📋 Моя подписка", callback_data: "my" }, { text: "🧾 Формат", callback_data: `sub_format_menu_${item.id}` }]] });
}

async function cmdDeviceSettings(cfg, chatId, subscriptionId) {
  const item = (await listSubscriptions(cfg, chatId)).find((entry) => entry.id === subscriptionId);
  if (!item) return sendMessage(cfg.telegramToken, chatId, "❌ Подписка не найдена.", { inline_keyboard: [[{ text: "📋 Моя подписка", callback_data: "my" }]] });
  if (!cfg.db?.listSubscriptionDevices) return sendMessage(cfg.telegramToken, chatId, "⚠️ Учёт устройств недоступен: нужна D1 Database.");

  const deviceKey = makeSubscriptionDeviceKey(chatId, item.id);
  const devices = await cfg.db.listSubscriptionDevices(deviceKey);
  const limit = Number.isInteger(item.deviceLimit) ? item.deviceLimit : 3;
  let text = `📱 <b>УСТРОЙСТВА ПОДПИСКИ</b>\n\nПодписка: <b>${escapeHtml(item.title || "Моя подписка")}</b>\nЗарегистрировано: <code>${devices.length}</code>\nЛимит: <code>${limit === 0 ? "без лимита" : limit}</code>\n\n`;
  const rows = [];
  if (!devices.length) text += "Пока нет зарегистрированных устройств. Они появятся после первого запроса подписки из Happ или другого клиента с HWID.\n";
  devices.slice(0, 12).forEach((device, index) => {
    const label = [device.device_model, device.device_os].filter(Boolean).join(" · ") || `Устройство ${index + 1}`;
    const seen = device.last_seen ? new Date(device.last_seen).toLocaleString("ru-RU", { timeZone: "Europe/Belgrade", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "неизвестно";
    text += `\n<b>${index + 1}. ${escapeHtml(label)}</b>\nHWID: <code>…${escapeHtml(String(device.hwid || "").slice(-8))}</code>\nПоследний запрос: <code>${escapeHtml(seen)}</code>\n`;
    rows.push([{ text: `🗑 Удалить: ${label.slice(0, 22)}`, callback_data: `dev_rm_${item.id}_${device.device_ref}` }]);
  });
  rows.push([{ text: "Лимит: 1", callback_data: `dev_limit_${item.id}_1` }, { text: "2", callback_data: `dev_limit_${item.id}_2` }, { text: "3", callback_data: `dev_limit_${item.id}_3` }]);
  rows.push([{ text: "5", callback_data: `dev_limit_${item.id}_5` }, { text: "10", callback_data: `dev_limit_${item.id}_10` }, { text: "∞ Без лимита", callback_data: `dev_limit_${item.id}_0` }]);
  rows.push([{ text: "↻ Обновить", callback_data: `dev_manage_${item.id}` }, { text: "📋 Моя подписка", callback_data: "my" }]);
  await sendMessage(cfg.telegramToken, chatId, text, { inline_keyboard: rows });
}

async function cmdSetDeviceLimit(cfg, chatId, subscriptionId, limitValue) {
  const limit = Number.parseInt(limitValue, 10);
  if (![0, 1, 2, 3, 5, 10].includes(limit)) return;
  const item = await updateSubscriptionSettings(cfg, chatId, subscriptionId, { deviceLimit: limit });
  if (!item) return sendMessage(cfg.telegramToken, chatId, "❌ Подписка не найдена.");
  const count = cfg.db?.countSubscriptionDevices
    ? await cfg.db.countSubscriptionDevices(makeSubscriptionDeviceKey(chatId, item.id))
    : 0;
  if (limit > 0 && count > limit && cfg.db?.trimSubscriptionDevices) {
    await cfg.db.trimSubscriptionDevices(makeSubscriptionDeviceKey(chatId, item.id), limit);
  }
  await sendMessage(cfg.telegramToken, chatId, `✅ Лимит устройств: <b>${limit === 0 ? "без лимита" : limit}</b>.`, { inline_keyboard: [[{ text: "📱 Устройства", callback_data: `dev_manage_${item.id}` }, { text: "📋 Моя подписка", callback_data: "my" }]] });
  return cmdDeviceSettings(cfg, chatId, item.id);
}

async function cmdRemoveDevice(cfg, chatId, subscriptionId, deviceRef) {
  const item = (await listSubscriptions(cfg, chatId)).find((entry) => entry.id === subscriptionId);
  if (!item || !cfg.db?.removeSubscriptionDevice) return sendMessage(cfg.telegramToken, chatId, "❌ Не удалось найти устройство или база недоступна.");
  const removed = await cfg.db.removeSubscriptionDevice(makeSubscriptionDeviceKey(chatId, item.id), deviceRef);
  await sendMessage(cfg.telegramToken, chatId, removed ? "✅ Устройство удалено. Один слот освобождён." : "⚠️ Устройство уже удалено или не найдено.");
  return cmdDeviceSettings(cfg, chatId, item.id);
}

export async function cmdList(cfg, chatId, page = 0) {
  const content = await getFileContent(cfg, await getActiveFilename(cfg, chatId));
  if (!content) return sendMessage(cfg.telegramToken, chatId, `📭 <b>Нет серверов</b>`);
  const { links } = splitSubscriptionFile(content);
  const pageSize = 10;
  const totalPages = Math.max(1, Math.ceil(links.length / pageSize));
  page = Math.max(0, Math.min(page, totalPages - 1));
  const start = page * pageSize;
  const slice = links.slice(start, start + pageSize);
  let text = `📡 <b>СЕРВЕРЫ</b>\n\n`;
  if (!slice.length) text += `Список пуст.`;
  else slice.forEach((u, i) => { text += `${start + i + 1}. <code>${escapeHtml(u)}</code>\n`; });
  const kb = [];
  if (page > 0) kb.push([{ text: "⬅️", callback_data: `list_page_${page - 1}` }]);
  if (page < totalPages - 1) { if (kb.length) kb[0].push({ text: "➡️", callback_data: `list_page_${page + 1}` }); else kb.push([{ text: "➡️", callback_data: `list_page_${page + 1}` }]); }
  kb.push([{ text: "⚡ Проверить", callback_data: "check" }, { text: "🏆 Лучший", callback_data: "best" }]);
  if (links.length) kb.push([{ text: "🗑 Удалить все серверы", callback_data: "delete_all_servers" }]);
  kb.push([{ text: "🏠 Меню", callback_data: "menu" }]);
  await sendMessage(cfg.telegramToken, chatId, text, { inline_keyboard: kb });
}

function profileExportKeyboard(format, options = {}, includeCopyText = false, payload = "") {
  const rows = [];
  if (includeCopyText && payload.length > 0 && payload.length <= 256) {
    rows.push([{
      text: format === "json" ? "📋 Копировать JSON" : "📋 Копировать URI",
      copy_text: { text: payload },
    }]);
  }
  if (options.otherCallback) {
    rows.push([{
      text: format === "json" ? "🔗 Получить URI" : "📄 Получить JSON",
      callback_data: options.otherCallback,
    }]);
  }
  if (options.backCallback) {
    rows.push([{ text: options.backText || "↩️ Назад", callback_data: options.backCallback }]);
  }
  rows.push([{ text: "🏠 Главное меню", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

async function sendProfileExport(cfg, chatId, content, format, options = {}) {
  const exported = buildProfileExport(content);
  const payload = format === "json" ? exported.json : exported.uri;
  const formatLabel = format === "json" ? "JSON" : "URI";

  if (!payload) {
    const message = format === "uri"
      ? "⚠️ JSON сохранён, но в нём не удалось распознать поддерживаемые VPN-серверы для преобразования в URI."
      : "⚠️ В подписке пока нет JSON-конфигов или URI-серверов, из которых можно собрать JSON.";
    return sendMessage(
      cfg.telegramToken,
      chatId,
      message,
      profileExportKeyboard(format, options)
    );
  }

  const details = format === "json"
    ? \`JSON-конфигов: <code>\${exported.jsonCount}</code>\`
    : \`URI-серверов: <code>\${exported.uriCount}</code>\`;
  const otherHint = format === "json"
    ? "При необходимости выбери экспорт URI."
    : "При необходимости выбери экспорт JSON.";

  if (payload.length <= 256) {
    return sendMessage(
      cfg.telegramToken,
      chatId,
      \`✅ <b>Экспорт \${formatLabel} готов</b>\\n\${details}\\n\\n<code>\${escapeHtml(payload)}</code>\`,
      profileExportKeyboard(format, options, true, payload)
    );
  }

  const filename = format === "json" ? "profile.json" : "profile-uri.txt";
  const caption = \`📦 Экспорт \${formatLabel} · \${format === "json" ? exported.jsonCount + " конфигов" : exported.uriCount + " URI"}\`;
  await sendDocument(
    cfg.telegramToken,
    chatId,
    payload,
    filename,
    caption,
    format === "json" ? "application/json;charset=utf-8" : "text/plain;charset=utf-8",
    profileExportKeyboard(format, options)
  );
  return true;
}

async function sendSubscriptionExport(cfg, chatId, subscriptionId, format, options = {}) {
  const item = (await listSubscriptions(cfg, chatId))
    .find(entry => String(entry.id) === String(subscriptionId));
  if (!item) {
    return sendMessage(cfg.telegramToken, chatId, "❌ Подписка не найдена или уже удалена.");
  }
  const content = await getFileContent(cfg, item.filename);
  if (!content) return sendMessage(cfg.telegramToken, chatId, "📭 В подписке пока нет содержимого.");
  return sendProfileExport(cfg, chatId, content, format, options);
}

async function sendActiveSubscriptionExport(cfg, chatId, format) {
  const active = await getActiveSubscription(cfg, chatId);
  if (!active) {
    return sendMessage(cfg.telegramToken, chatId, "📭 <b>Нет активной подписки.</b>", {
      inline_keyboard: [[{ text: "🚀 Создать подписку", callback_data: "create" }]],
    });
  }
  return sendSubscriptionExport(cfg, chatId, active.id, format, {
    otherCallback: format === "json" ? "export_uri" : "export_json",
    backCallback: "my",
    backText: "📋 Мой профиль",
  });
}

async function sendDecodedProfileExport(cfg, chatId, format) {
  const filename = await getLastDecodedProfile(cfg, chatId);
  if (!filename) {
    return sendMessage(cfg.telegramToken, chatId, "⚠️ Сначала выполни /decode — последний результат уже не найден.");
  }
  const content = await getFileContent(cfg, filename);
  if (!content) return sendMessage(cfg.telegramToken, chatId, "⚠️ Сохранённый результат декодирования не найден.");
  return sendProfileExport(cfg, chatId, content, format, {
    otherCallback: format === "json" ? "decoded_export_uri" : "decoded_export_json",
    backCallback: "decode",
    backText: "🔍 Декодер",
  });
}

export async function cmdExport(cfg, chatId) {
  const content = await getFileContent(cfg, await getActiveFilename(cfg, chatId));
  if (!content) return sendMessage(cfg.telegramToken, chatId, \`📭 <b>Нет подписки</b>\`);
  const { subUrl, pageUrl } = await userUrls(cfg, chatId);
  await sendMessage(cfg.telegramToken, chatId,
    \`📤 <b>ЭКСПОРТ</b>\\n\\n🔗 Подписка:\\n<code>\${escapeHtml(subUrl)}</code>\\n\\n🎨 Страница:\\n<code>\${escapeHtml(pageUrl)}</code>\\n\\nВыбери формат содержимого: JSON сохраняет структуру конфига, URI выдаёт распознанные серверные ссылки.\`,
    { inline_keyboard: [
      [{ text: "📄 JSON", callback_data: "export_json" }, { text: "🔗 URI", callback_data: "export_uri" }],
      [{ text: "📋 Подписка", url: subUrl }, { text: "🎨 Страница", url: pageUrl }],
      [{ text: "📤 Поделиться", callback_data: "share" }],
      [{ text: "🏠 Меню", callback_data: "menu" }],
    ] });
}

function parseAddJsonPayload(value) {
  const source = String(value || "").replace(/^\uFEFF/, "").trim();
  if (!/^[\[{]/.test(source)) return null;

  const splitJsonDocuments = (input) => {
    const documents = [];
    let index = 0;

    while (index < input.length) {
      while (index < input.length && /\s/.test(input[index])) index++;
      if (index >= input.length) break;

      const start = index;
      const first = input[index];
      if (first !== "{" && first !== "[") return null;

      const stack = [first === "{" ? "}" : "]"];
      let inString = false;
      let escaped = false;
      index++;

      while (index < input.length && stack.length) {
        const ch = input[index];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
        } else if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          stack.push("}");
        } else if (ch === "[") {
          stack.push("]");
        } else if (ch === "}" || ch === "]") {
          if (stack.pop() !== ch) return null;
        }
        index++;
      }

      if (stack.length || inString) return null;
      const document = input.slice(start, index).trim();
      try { JSON.parse(document); } catch { return null; }
      documents.push(document);

      while (index < input.length && /\s/.test(input[index])) index++;
      if (input[index] === ",") index++;
    }

    return documents;
  };

  const documents = splitJsonDocuments(source);
  if (!documents?.length) return { configs: [], error: "Не удалось разобрать JSON." };

  const configs = [];
  for (const document of documents) {
    let parsed;
    try { parsed = JSON.parse(document); }
    catch { return { configs: [], error: "В JSON обнаружена синтаксическая ошибка." }; }

    const items = Array.isArray(parsed) ? parsed : [parsed];
    if (!items.length || items.some(item =>
      !item || typeof item !== "object" || Array.isArray(item) || !Array.isArray(item.outbounds)
    )) {
      return {
        configs: [],
        error: "Ожидается полный Xray/Sing-box JSON-конфиг с массивом outbounds.",
      };
    }

    // Keep the complete source JSON. Do not extract outbounds or convert it to URI.
    if (Array.isArray(parsed)) {
      for (const item of items) configs.push(JSON.stringify(item));
    } else {
      configs.push(document);
    }
  }

  return { configs };
}

function encodeRawJsonConfig(value) {
  const bytes = new TextEncoder().encode(String(value));
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function stripLeadingPayloadHeaders(value) {
  const source = String(value || "").replace(/^\uFEFF/, "");
  const lines = source.split(/\r?\n/);
  let first = 0;
  while (first < lines.length) {
    const line = lines[first].trim();
    if (!line || line.startsWith("#")) first++;
    else break;
  }
  return lines.slice(first).join("\n").trim();
}

function splitRawJsonDocuments(value) {
  const input = String(value || "").replace(/^\uFEFF/, "").trim();
  if (!input) return null;

  const documents = [];
  let index = 0;

  while (index < input.length) {
    while (index < input.length && /\s/.test(input[index])) index++;
    if (index >= input.length) break;

    const start = index;
    const first = input[index];
    if (first !== "{" && first !== "[") return null;

    const stack = [first === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;
    index++;

    while (index < input.length && stack.length) {
      const ch = input[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        stack.push("}");
      } else if (ch === "[") {
        stack.push("]");
      } else if (ch === "}" || ch === "]") {
        if (stack.pop() !== ch) return null;
      }
      index++;
    }

    if (stack.length || inString) return null;
    const document = input.slice(start, index).trim();
    try {
      JSON.parse(document);
    } catch {
      return null;
    }
    documents.push(document);

    while (index < input.length && /\s/.test(input[index])) index++;
    if (input[index] === ",") index++;
  }

  return documents.length ? documents : null;
}

function countJsonServerOutbounds(value) {
  const documents = splitRawJsonDocuments(value);
  if (!documents) return 0;

  const proxyProtocols = new Set([
    "vless", "vmess", "trojan", "shadowsocks", "ss",
    "socks", "socks5", "http", "hysteria", "hysteria2",
    "tuic", "wireguard", "wg", "ssh", "shadowtls",
    "anytls", "mieru", "juicity", "naive",
  ]);

  let count = 0;
  for (const document of documents) {
    let parsed;
    try {
      parsed = JSON.parse(document);
    } catch {
      continue;
    }
    const configs = Array.isArray(parsed) ? parsed : [parsed];
    for (const config of configs) {
      if (!config || typeof config !== "object" || Array.isArray(config)) continue;
      const outbounds = Array.isArray(config.outbounds) ? config.outbounds : [];
      for (const outbound of outbounds) {
        const protocol = String(outbound?.protocol || outbound?.type || "").toLowerCase();
        if (proxyProtocols.has(protocol)) count++;
      }
    }
  }
  return count;
}



export async function cmdAdd(cfg, chatId, value) {
  const text = String(value || "").trim();
  if (!text) return sendMessage(cfg.telegramToken, chatId, "➕ <b>Добавление</b>\n\nОтправь VLESS/VMess/Trojan/SS, URL подписки или полный JSON-конфиг.");
  if (isTelegramProxyLink(text)) return addProxyLink(cfg, chatId, text);

  const jsonPayload = parseAddJsonPayload(text);
  if (jsonPayload) {
    if (!jsonPayload.configs.length) {
      const parsedJson = parseJson(text);
      const parsedUris = parsedJson.ok && Array.isArray(parsedJson.uris)
        ? [...new Set(parsedJson.uris.map(uri => String(uri || "").trim()).filter(isSupportedServerUri))]
        : [];
      if (!parsedUris.length) {
        return sendMessage(cfg.telegramToken, chatId,
          "❌ <b>JSON не добавлен.</b>\n\n" +
          escapeHtml(parsedJson.error || jsonPayload.error || "В JSON не найдено поддерживаемых VPN-серверов."));
      }

      const active = await getActiveSubscription(cfg, chatId);
      if (!active) {
        return sendMessage(cfg.telegramToken, chatId,
          "📭 <b>Сначала создай подписку.</b>",
          { inline_keyboard: [[{ text: "🚀 Создать подписку", callback_data: "create" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
      }
      const current = await getFileContent(cfg, active.filename);
      const split = current ? splitSubscriptionFile(current) : { headers: [], links: [] };
      const existing = new Set(split.links.map(uri => uri.trim()));
      const additions = parsedUris.filter(uri => !existing.has(uri));
      if (!additions.length) {
        return sendMessage(cfg.telegramToken, chatId,
          "ℹ️ JSON разобран, но все распознанные URI уже есть в подписке.\n\nСерверов найдено: <code>" + parsedUris.length + "</code>.");
      }
      const saved = await createOrUpdateFile(cfg, active.filename,
        [...split.headers, ...split.links, ...additions].join("\n"),
        "Add " + additions.length + " URI entries from JSON for " + chatId);
      if (!(saved.content || saved.sha || saved.commit)) {
        return sendMessage(cfg.telegramToken, chatId, "❌ Не удалось сохранить URI-серверы из JSON.");
      }
      return sendMessage(cfg.telegramToken, chatId,
        "✅ <b>JSON разобран и добавлен.</b>\n\n🔎 Распознано: <code>" + parsedUris.length + "</code>\n➕ Добавлено: <code>" + additions.length + "</code> URI-серверов.",
        { inline_keyboard: [[{ text: "📋 Мой профиль", callback_data: "my" }], [{ text: "📤 Экспорт JSON / URI", callback_data: "export" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
    }

    const active = await getActiveSubscription(cfg, chatId);
    if (!active) {
      return sendMessage(cfg.telegramToken, chatId,
        "📭 <b>Сначала создай подписку.</b>",
        { inline_keyboard: [[{ text: "🚀 Создать подписку", callback_data: "create" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
    }

    const filename = active.filename;
    const content = await getFileContent(cfg, filename);
    const split = content ? splitSubscriptionFile(content) : { headers: [], links: [] };
    const markerPrefix = "#x-raw-json-config-b64:";
    const existing = new Set(split.headers
      .filter(line => line.startsWith(markerPrefix))
      .map(line => line.slice(markerPrefix.length).trim()));
    const encoded = jsonPayload.configs
      .map(encodeRawJsonConfig)
      .filter(value => !existing.has(value));

    if (!encoded.length) {
      await updateSubscriptionSettings(cfg, chatId, active.id, { format: "json" });
      return sendMessage(cfg.telegramToken, chatId,
        "ℹ️ Эти JSON-конфиги уже есть в подписке.\n\n📦 Конфигов: <code>" + jsonPayload.configs.length + "</code>\n📄 Формат выдачи: <b>JSON без конвертации</b>.",
        { inline_keyboard: [[{ text: "📋 Открыть подписку", callback_data: "my" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
    }

    const rawJsonHeaders = encoded.map(value => markerPrefix + value);
    const nextContent = [...split.headers, ...rawJsonHeaders, ...split.links].join("\n");
    const saved = await createOrUpdateFile(cfg, filename, nextContent,
      "Add " + encoded.length + " full JSON configs for " + chatId);
    if (!(saved.content || saved.sha || saved.commit)) {
      return sendMessage(cfg.telegramToken, chatId, "❌ Не удалось сохранить JSON-конфиги.");
    }

    await updateSubscriptionSettings(cfg, chatId, active.id, { format: "json" });
    return sendMessage(cfg.telegramToken, chatId,
      "✅ <b>Полные JSON-конфиги сохранены.</b>\n\n📦 Добавлено: <code>" + encoded.length + "</code>\n📄 Формат подписки переключён на <b>JSON</b>.\n\nВсе поля исходных конфигов сохранены. Серверы не преобразовывались в VLESS-ссылки.",
      { inline_keyboard: [[{ text: "📋 Моя подписка", callback_data: "my" }], [{ text: "📤 Экспорт", callback_data: "export" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }

  const content = await getFileContent(cfg, await getActiveFilename(cfg, chatId));
  const lines = content ? splitSubscriptionFile(content).links : [];
  if (/^(vless|vmess|trojan|ss|hysteria2|hy2):\/\//i.test(text)) {
    lines.push(text);
    const oldHeaders = content ? splitSubscriptionFile(content).headers : [];
    const newContent = [...oldHeaders, ...lines].join("\n");
    const res = await createOrUpdateFile(cfg, await getActiveFilename(cfg, chatId), newContent, "Add server for " + chatId);
    if (res.content || res.sha) return sendMessage(cfg.telegramToken, chatId, "✅ <b>Сервер добавлен.</b>\n\n📡 Всего: <code>" + lines.length + "</code>", { inline_keyboard: [[{ text: "📡 Список", callback_data: "list" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
    return sendMessage(cfg.telegramToken, chatId, "❌ Не удалось сохранить сервер.");
  }
  return cmdDecode(cfg, chatId, text);
}

function parseServerIndex(value) {
  const raw = String(value || "").trim();
  if (!/^\d+$/.test(raw)) return null;
  const idx = Number(raw);
  return Number.isSafeInteger(idx) && idx >= 1 ? idx : null;
}

function isSupportedServerUri(value) {
  return /^(vless|vmess|trojan|ss|hysteria2|hy2|tuic|wireguard|wg):\/\/\S+$/i.test(String(value || "").trim());
}

export async function cmdReplaceServer(cfg, chatId, value) {
  const raw = String(value || "").trim();
  const match = raw.match(/^(\d+)\s+(.+)$/s);
  const idx = parseServerIndex(match?.[1]);
  const uri = match?.[2]?.trim() || "";
  if (!idx || !uri || !isSupportedServerUri(uri)) {
    return sendMessage(cfg.telegramToken, chatId, `❌ <b>Неверный формат</b>\n\nИспользуй:\n<code>/replace 2 vless://...</code>\n\nПоддерживаются VLESS, VMess, Trojan, SS и Hysteria.`);
  }
  const content = await getFileContent(cfg, await getActiveFilename(cfg, chatId));
  if (!content) return sendMessage(cfg.telegramToken, chatId, `📭 <b>Нет подписки.</b>`);
  const parsed = splitSubscriptionFile(content);
  if (idx > parsed.links.length) return sendMessage(cfg.telegramToken, chatId, `❌ Сервер №${idx} не найден.\n\nВ подписке серверов: <code>${parsed.links.length}</code>`);
  parsed.links[idx - 1] = uri;
  const newContent = [...parsed.headers, ...parsed.links].join("\n");
  const res = await createOrUpdateFile(cfg, await getActiveFilename(cfg, chatId), newContent, `Replace server ${idx} for ${chatId}`);
  if (res.content || res.sha) {
    return sendMessage(cfg.telegramToken, chatId, `✅ <b>Сервер №${idx} заменён.</b>\n\nНовый сервер сохранён в подписке.`, { inline_keyboard: [[{ text: "📡 Список серверов", callback_data: "list" }], [{ text: "📋 Моя подписка", callback_data: "my" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }
  return sendMessage(cfg.telegramToken, chatId, `❌ <b>Не удалось сохранить изменения.</b>`);
}

export async function cmdDeleteServer(cfg, chatId, n) {
  const idx = parseServerIndex(n);
  const content = await getFileContent(cfg, await getActiveFilename(cfg, chatId));
  if (!content) return sendMessage(cfg.telegramToken, chatId, `📭 <b>Нет подписки.</b>`);
  const parsed = splitSubscriptionFile(content);
  if (!idx || idx > parsed.links.length) return sendMessage(cfg.telegramToken, chatId, `❌ Сервер не найден.`);
  parsed.links.splice(idx - 1, 1);
  const newContent = [...parsed.headers, ...parsed.links].join("\n");
  const res = await createOrUpdateFile(cfg, await getActiveFilename(cfg, chatId), newContent, `Delete server ${idx} for ${chatId}`);
  if (res.content || res.sha) return sendMessage(cfg.telegramToken, chatId, `✅ <b>Сервер №${idx} удалён.</b>`);
  return sendMessage(cfg.telegramToken, chatId, `❌ Не удалось сохранить изменения.`);
}

export async function cmdDeleteAllServers(cfg, chatId) {
  const filename = await getActiveFilename(cfg, chatId);
  const content = await getFileContent(cfg, filename);
  if (content === null) return sendMessage(cfg.telegramToken, chatId, "📭 <b>Нет подписки.</b>");
  const { headers, links } = splitSubscriptionFile(content);
  if (!links.length) {
    return sendMessage(cfg.telegramToken, chatId, "ℹ️ В подписке уже нет серверов.", {
      inline_keyboard: [[{ text: "📡 Список серверов", callback_data: "list" }], [{ text: "🏠 Меню", callback_data: "menu" }]]
    });
  }
  const nextContent = headers.join("\n");
  const res = await createOrUpdateFile(cfg, filename, nextContent, `Delete all ${links.length} servers for ${chatId}`);
  if (!(res.content || res.sha || res.commit)) {
    return sendMessage(cfg.telegramToken, chatId, "❌ Не удалось удалить серверы: GitHub не подтвердил сохранение.");
  }
  return sendMessage(cfg.telegramToken, chatId,
    `🗑 <b>Все серверы удалены</b>\n\nУдалено: <code>${links.length}</code>\nЗаголовки и настройки подписки сохранены.`,
    { inline_keyboard: [[{ text: "➕ Добавить сервер", callback_data: "add_prompt" }], [{ text: "📋 Мой профиль", callback_data: "my" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
}

export async function cmdDelete(cfg, chatId) {
  const active = await getActiveSubscription(cfg, chatId);
  if (!active) return sendMessage(cfg.telegramToken, chatId, `📭 <b>Нет подписок.</b>`, { inline_keyboard: [[{ text: "🚀 Создать", callback_data: "create" }]] });
  const res = await deleteFile(cfg, active.filename, `Delete subscription ${active.id} for ${chatId}`);
  if (res.content || res.sha) {
    await deleteSubscriptionRecord(cfg, chatId, active.id);
    if (cfg.store) await cfg.store.delete(`autodecode_${chatId}_${active.id}`).catch(() => {});
    const remaining = await listSubscriptions(cfg, chatId);
    return sendMessage(cfg.telegramToken, chatId,
      `🗑 <b>Подписка «${escapeHtml(active.title)}» удалена.</b>\n\nОсталось подписок: <code>${remaining.length}</code>`,
      { inline_keyboard: remaining.length
        ? [[{ text: "🔀 Выбрать подписку", callback_data: "subs" }], [{ text: "🚀 Создать новую", callback_data: "create" }], [{ text: "🏠 Меню", callback_data: "menu" }]]
        : [[{ text: "🚀 Создать подписку", callback_data: "create" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }
  return sendMessage(cfg.telegramToken, chatId, `❌ Не удалось удалить подписку.`);
}

async function cmdAddParsedToSubscription(cfg, chatId) {
  const cached = cfg.store ? await cfg.store.get(`parsedcache_${chatId}`, "json") : null;

  // JSON decode result: import the saved original body, not its parsed URI list.
  if (cached?.rawJsonFilename) {
    const sourceFile = await getFileContent(cfg, cached.rawJsonFilename);
    const rawJson = stripLeadingPayloadHeaders(sourceFile);
    const rawDocuments = splitRawJsonDocuments(rawJson);
    if (!rawDocuments?.length) {
      return sendMessage(cfg.telegramToken, chatId,
        "❌ <b>Исходный JSON не найден или повреждён.</b>\n\nЗапусти /decode ещё раз, чтобы сохранить исходный конфиг.",
        { inline_keyboard: [[{ text: "🔍 Декодер", callback_data: "decode" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
    }

    const active = await getActiveSubscription(cfg, chatId);
    if (!active) {
      return sendMessage(cfg.telegramToken, chatId,
        "📭 <b>Сначала создай подписку.</b>",
        { inline_keyboard: [[{ text: "🚀 Создать подписку", callback_data: "create" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
    }

    const filename = active.filename;
    const currentContent = await getFileContent(cfg, filename);
    if (currentContent === null) {
      return sendMessage(cfg.telegramToken, chatId, "📭 <b>Файл активной подписки не найден.</b>");
    }
    const split = currentContent ? splitSubscriptionFile(currentContent) : { headers: [], links: [] };
    const markerPrefix = "#x-raw-json-config-b64:";
    const existing = new Set(split.headers
      .filter(line => line.startsWith(markerPrefix))
      .map(line => line.slice(markerPrefix.length).trim()));
    const configsToStore = [];
    for (const document of rawDocuments) {
      let parsed;
      try {
        parsed = JSON.parse(document);
      } catch {
        continue;
      }
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        // Keep the exact original text for standalone JSON/NDJSON objects.
        // When the source is a JSON array, store each config as a document.
        configsToStore.push(Array.isArray(parsed) ? JSON.stringify(item) : document);
      }
    }
    if (!configsToStore.length) {
      return sendMessage(cfg.telegramToken, chatId,
        "❌ <b>В JSON не найдено ни одного объекта конфигурации.</b>\n\nПроверь исходную подписку и повтори декодирование.");
    }
    const encoded = [...new Set(configsToStore.map(encodeRawJsonConfig))]
      .filter(value => !existing.has(value));

    // Remove the URI copies that the previous decoder version may already
    // have inserted for this exact decoded source. Keep unrelated manual links.
    const decodedUris = new Set((Array.isArray(cached?.uris) ? cached.uris : [])
      .map(uri => String(uri || "").trim())
      .filter(isSupportedServerUri));
    const preservedLinks = split.links.filter(uri => !decodedUris.has(uri));
    const removedOldUriCopies = preservedLinks.length !== split.links.length;

    if (encoded.length || removedOldUriCopies) {
      const rawJsonHeaders = encoded.map(value => markerPrefix + value);
      const nextContent = [...split.headers, ...rawJsonHeaders, ...preservedLinks].join("\n");
      const saved = await createOrUpdateFile(cfg, filename, nextContent,
        "Import original decoded JSON for " + chatId);
      if (!(saved.content || saved.sha || saved.commit)) {
        return sendMessage(cfg.telegramToken, chatId, "❌ Не удалось сохранить исходный JSON в подписку.");
      }
    }

    await updateSubscriptionSettings(cfg, chatId, active.id, { format: "json" });
    return sendMessage(cfg.telegramToken, chatId,
      encoded.length
        ? "✅ <b>Исходный JSON добавлен в подписку.</b>\n\n📦 Конфигов: <code>" + encoded.length + "</code>\n📄 Выдача: <b>полный JSON без конвертации в VLESS</b>.\n\nПоля dns, routing, inbounds, outbounds, streamSettings, remarks и meta сохранены."
        : "ℹ️ <b>Этот исходный JSON уже есть в подписке.</b>\n\nФормат выдачи установлен: <b>JSON без конвертации</b>.",
      { inline_keyboard: [[{ text: "📋 Моя подписка", callback_data: "my" }], [{ text: "📤 Экспорт", callback_data: "export" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }

  // Backward-compatible path for older URI-only decode cache entries.
  const parsedUris = [...new Set((Array.isArray(cached?.uris) ? cached.uris : [])
    .map(uri => String(uri || "").trim())
    .filter(isSupportedServerUri))];
  if (!parsedUris.length) {
    return sendMessage(cfg.telegramToken, chatId,
      "⌛ <b>Нет распознанных данных для добавления.</b>\n\nЗапусти декодер ещё раз.",
      { inline_keyboard: [[{ text: "🔍 Декодер", callback_data: "decode" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }
  const filename = await getActiveFilename(cfg, chatId);
  const content = await getFileContent(cfg, filename);
  if (content === null) {
    return sendMessage(cfg.telegramToken, chatId,
      "📭 <b>Сначала создай подписку.</b>",
      { inline_keyboard: [[{ text: "🚀 Создать подписку", callback_data: "create" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }
  const { headers, links } = splitSubscriptionFile(content);
  const existing = new Set(links);
  const added = parsedUris.filter(uri => !existing.has(uri));
  if (!added.length) {
    return sendMessage(cfg.telegramToken, chatId,
      `ℹ️ Все распознанные серверы уже есть в подписке.\n\n📡 В подписке: <code>${links.length}</code>\n🔎 Проверено: <code>${parsedUris.length}</code>`,
      { inline_keyboard: [[{ text: "📡 Серверы", callback_data: "list" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }
  const nextContent = [...headers, ...links, ...added].join("\n");
  const res = await createOrUpdateFile(cfg, filename, nextContent, `Append ${added.length} decoded servers for ${chatId}`);
  if (!(res.content || res.sha || res.commit)) {
    return sendMessage(cfg.telegramToken, chatId, "❌ Не удалось добавить серверы: GitHub не подтвердил сохранение.");
  }
  return sendMessage(cfg.telegramToken, chatId,
    `✅ <b>Распознанные серверы добавлены</b>\n\n➕ Добавлено: <code>${added.length}</code>\n📡 Всего в подписке: <code>${links.length + added.length}</code>\n♻️ Повторы пропущены, текущие серверы сохранены.`,
    { inline_keyboard: [[{ text: "📡 Список серверов", callback_data: "list" }], [{ text: "📋 Мой профиль", callback_data: "my" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
}

async function getUserLinks(cfg, chatId) {
  const content = await getFileContent(cfg, await getActiveFilename(cfg, chatId));
  return content ? splitSubscriptionFile(content) : { headers: [], links: [] };
}

export async function cmdCheck(cfg, chatId) {
  const { links } = await getUserLinks(cfg, chatId);
  if (!links.length) return sendMessage(cfg.telegramToken, chatId, `📭 <b>Нет серверов для проверки.</b>\n\nДобавь сервер или импортируй подписку.`, backToMenuKeyboard());
  const limited = links.slice(0, 40);
  await sendMessage(cfg.telegramToken, chatId, `⏳ <b>Проверяю серверы…</b>\n\n📡 Проверяю до 40 серверов с TCP timeout 2.5 сек.`);
  const results = await pingServers(limited, { concurrency: 6, timeoutMs: 2500 });
  const alive = results.filter(r => r?.ok);
  const times = alive.map(r => r.ms).sort((a, b) => a - b);
  const avg = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null;
  const best = times.length ? times[0] : null;
  let text = `⚡ <b>ПРОВЕРКА СЕРВЕРОВ</b>\n\n` +
    `🟢 Онлайн: <b>${alive.length}</b> / ${limited.length}\n` +
    `🔴 Offline: <b>${limited.length - alive.length}</b>\n` +
    `📊 Средний ping: <b>${avg === null ? "—" : avg + " ms"}</b>\n` +
    `🏆 Лучший: <b>${best === undefined ? "—" : best + " ms"}</b>\n\n`;
  results.slice(0, 20).forEach((r, i) => {
    text += `${r?.ok ? "🟢" : "🔴"} <b>${i + 1}.</b> ${protocolOf(limited[i])} · <code>${r?.ok ? r.ms + " ms" : "timeout"}</code>\n`;
  });
  if (limited.length < links.length) text += `\n<i>Показаны первые ${limited.length} из ${links.length}.</i>`;
  await sendMessage(cfg.telegramToken, chatId, text, { inline_keyboard: [[{ text: "🔄 Проверить снова", callback_data: "check" }, { text: "🏆 Лучший", callback_data: "best" }], [{ text: "📡 Серверы", callback_data: "list" }, { text: "🏠 Меню", callback_data: "menu" }]] });
}

export async function cmdBest(cfg, chatId) {
  const { links } = await getUserLinks(cfg, chatId);
  if (!links.length) return sendMessage(cfg.telegramToken, chatId, `📭 <b>Нет серверов.</b>`, backToMenuKeyboard());
  const limited = links.slice(0, 40);
  await sendMessage(cfg.telegramToken, chatId, `⏳ <b>Ищу самый быстрый сервер…</b>`);
  const results = await pingServers(limited, { concurrency: 6, timeoutMs: 2500 });
  let bestIndex = -1;
  let bestMs = Infinity;
  for (let i = 0; i < results.length; i++) {
    if (results[i]?.ok && results[i].ms < bestMs) { bestMs = results[i].ms; bestIndex = i; }
  }
  if (bestIndex === -1) return sendMessage(cfg.telegramToken, chatId, `❌ <b>Не найдено доступных серверов.</b>\n\nПопробуй проверить подписку позже.`, { inline_keyboard: [[{ text: "🔄 Повторить", callback_data: "best" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  const uri = limited[bestIndex];
  await sendMessage(cfg.telegramToken, chatId,
    `🏆 <b>САМЫЙ БЫСТРЫЙ СЕРВЕР</b>\n\n` +
    `🥇 №${bestIndex + 1}\n⚡ TCP latency: <b>${bestMs} ms</b>\n🔌 Протокол: <b>${escapeHtml(protocolOf(uri))}</b>\n\n<code>${escapeHtml(uri)}</code>`,
    { inline_keyboard: [[{ text: "🔄 Найти заново", callback_data: "best" }], [{ text: "📡 Список", callback_data: "list" }, { text: "🏠 Меню", callback_data: "menu" }]] });
}

export async function cmdClean(cfg, chatId) {
  const { headers, links } = await getUserLinks(cfg, chatId);
  if (!links.length) return sendMessage(cfg.telegramToken, chatId, `📭 <b>Нет серверов для очистки.</b>`, backToMenuKeyboard());
  const unique = [...new Set(links)];
  const removed = links.length - unique.length;
  if (!removed) return sendMessage(cfg.telegramToken, chatId, `✨ <b>Дубликатов нет.</b>\n\n📡 Серверов: <code>${links.length}</code>`, { inline_keyboard: [[{ text: "📡 Серверы", callback_data: "list" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  const content = [...headers, ...unique].join("\n");
  const res = await createOrUpdateFile(cfg, await getActiveFilename(cfg, chatId), content, `Remove ${removed} duplicate servers for ${chatId}`);
  if (!(res.content || res.sha)) return sendMessage(cfg.telegramToken, chatId, `❌ <b>Не удалось сохранить очистку.</b>`);
  await sendMessage(cfg.telegramToken, chatId, `🧹 <b>Готово!</b>\n\nУдалено дублей: <code>${removed}</code>\nОсталось серверов: <code>${unique.length}</code>`, { inline_keyboard: [[{ text: "📡 Список", callback_data: "list" }], [{ text: "⚡ Проверить", callback_data: "check" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
}

export async function cmdAnalytics(cfg, chatId) {
  const { links } = await getUserLinks(cfg, chatId);
  if (!links.length) return sendMessage(cfg.telegramToken, chatId, `📭 <b>Нет данных для аналитики.</b>`, backToMenuKeyboard());
  const protocols = {};
  const countries = {};
  for (const uri of links) {
    const protocol = protocolOf(uri);
    protocols[protocol] = (protocols[protocol] || 0) + 1;
    const country = detectCountry(uri);
    const name = country?.name || "🌍 Рандом";
    countries[name] = (countries[name] || 0) + 1;
  }
  const protocolText = Object.entries(protocols).sort((a, b) => b[1] - a[1]).map(([k, v]) => `🔌 ${escapeHtml(k)}: <b>${v}</b>`).join("\n");
  const countryText = Object.entries(countries).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `• ${escapeHtml(k)} — <b>${v}</b>`).join("\n");
  await sendMessage(cfg.telegramToken, chatId, `📊 <b>АНАЛИТИКА ПРОФИЛЯ</b>\n\n📡 Всего серверов: <b>${links.length}</b>\n\n<b>Протоколы</b>\n${protocolText || "нет данных"}\n\n<b>Страны</b>\n${countryText || "нет данных"}`, { inline_keyboard: [[{ text: "⚡ Проверка", callback_data: "check" }, { text: "🏆 Лучший", callback_data: "best" }], [{ text: "🧹 Убрать дубли", callback_data: "clean" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
}

export async function cmdShare(cfg, chatId) {
  const content = await getFileContent(cfg, await getActiveFilename(cfg, chatId));
  if (!content) return sendMessage(cfg.telegramToken, chatId, `📭 <b>Нет подписки для отправки.</b>`, backToMenuKeyboard());
  const { subUrl, pageUrl } = await userUrls(cfg, chatId);
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(subUrl)}&text=${encodeURIComponent("Моя подписка StekloVPN")}`;
  await sendMessage(cfg.telegramToken, chatId, `🔗 <b>ПОДЕЛИТЬСЯ ПОДПИСКОЙ</b>\n\nСсылка на подписку:\n<code>${escapeHtml(subUrl)}</code>\n\nСтраница:\n<code>${escapeHtml(pageUrl)}</code>`, { inline_keyboard: [[{ text: "📤 Поделиться в Telegram", url: shareUrl }], [{ text: "📋 Открыть подписку", url: subUrl }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
}

export async function cmdUsers(cfg, chatId, userId) {
  if (userId !== cfg.adminId) return sendMessage(cfg.telegramToken, chatId, `⛔️ Нет прав`);
  const users = await listAllUsers(cfg);
  await sendMessage(cfg.telegramToken, chatId, `👥 <b>Пользователи</b>\n\nВсего: <code>${users.length}</code>`, { inline_keyboard: [[{ text: "🧰 DEV Center", callback_data: "dev" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
}

export async function cmdStats(cfg, chatId, userId) {
  if (userId !== cfg.adminId) return sendMessage(cfg.telegramToken, chatId, `⛔️ Нет прав`);
  const users = await listAllUsers(cfg);
  await sendMessage(cfg.telegramToken, chatId, `📊 <b>Статистика StekloVPN</b>\n\n👥 Пользователей: <code>${users.length}</code>\n📁 Профилей: <code>${users.length}</code>\n🧰 DEV-инструменты: <b>online</b>`, { inline_keyboard: [[{ text: "🧰 DEV Center", callback_data: "dev" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
}

function proxyPlatformKeyboard() {
  return { inline_keyboard: [
    [{ text: "📱 Android", callback_data: "px_platform_android" }, { text: "🖥 Windows", callback_data: "px_platform_windows" }],
    [{ text: "🏠 Главное меню", callback_data: "menu" }],
  ] };
}

function proxyModeKeyboard(platform) {
  return { inline_keyboard: [
    [{ text: "🚫 Без прокси", callback_data: `px_off_${platform}` }],
    [{ text: "🌐 С прокси", callback_data: `px_on_${platform}` }],
    [{ text: "⬅️ Назад", callback_data: "px_home" }],
  ] };
}

function proxyCountriesKeyboard(platform) {
  const rows = HTTP_PROXY_COUNTRIES.map((country, index) => [{
    text: `${country.flag} ${country.name} — ${country.servers.length} сервер${country.servers.length === 1 ? "" : country.servers.length < 5 ? "а" : "ов"}`,
    callback_data: `px_country_${platform}_${index}`,
  }]);
  rows.push([{ text: "⬅️ Назад", callback_data: `px_mode_${platform}` }]);
  return { inline_keyboard: rows };
}

async function proxySelectionMessage(cfg, chatId, platform, country, endpoint) {
  const subUrl = await platformSubscriptionUrl(cfg, chatId, platform);
  const hasProfileUrl = Boolean(subUrl);
  const humanPlatform = platform === "android" ? "Android" : "Windows";
  let text = `✅ <b>Прокси выбран и проверен</b>

` +
    `${country.flag} Страна: <b>${escapeHtml(country.name)}</b>
` +
    `📱 Платформа: <b>${humanPlatform}</b>
` +
    `🌐 Адрес: <code>${escapeHtml(endpoint)}</code>

` +
    `Для поддерживаемых узлов Happ JSON будет добавлена цепочка через этот HTTP-прокси. HTTP-прокси передаёт TCP; UDP-зависимые узлы могут не работать через такую цепочку.

`;
  if (hasProfileUrl) {
    text += `🔗 <b>Ссылка профиля для ${humanPlatform}:</b>
<code>${escapeHtml(subUrl)}</code>

Добавь эту ссылку в Happ как отдельную подписку. В обычной ссылке без параметра <code>p</code> выбранный прокси не применяется.`;
  } else {
    text += `Прокси сохранён, но активная подписка ещё не найдена. Сначала создай или декодируй подписку — после этого здесь появится ссылка профиля.`;
  }
  const rows = [];
  if (hasProfileUrl) rows.push([{ text: "🔗 Открыть ссылку профиля", url: subUrl }]);
  rows.push([{ text: "🌍 Выбрать другую страну", callback_data: `px_on_${platform}` }]);
  rows.push([{ text: "🚫 Отключить прокси", callback_data: `px_off_${platform}` }]);
  rows.push([{ text: "🏠 Главное меню", callback_data: "menu" }]);
  return sendMessage(cfg.telegramToken, chatId, text, { inline_keyboard: rows });
}

async function showProxyCountry(cfg, chatId, platform, index) {
  const country = HTTP_PROXY_COUNTRIES[index];
  if (!country) return sendMessage(cfg.telegramToken, chatId, "❌ Страна не найдена.", proxyPlatformKeyboard());
  const current = await getProxyPreference(cfg, chatId, platform);
  const rows = [];
  country.servers.forEach((endpoint, i) => {
    const selected = current?.mode === "on" && current.endpoint === endpoint;
    rows.push([
      { text: `${selected ? "✅ " : "☑️ "}Выбрать ${i + 1}`, callback_data: `px_select_${platform}_${index}_${i}` },
      { text: `🧪 Проверить ${i + 1}`, callback_data: `px_check_one_${platform}_${index}_${i}` },
    ]);
  });
  rows.push([{ text: "🧪 Проверить все серверы", callback_data: `px_check_${platform}_${index}` }]);
  rows.push([{ text: "⬅️ К странам", callback_data: `px_on_${platform}` }]);
  await sendMessage(cfg.telegramToken, chatId,
    `${country.flag} <b>${escapeHtml(country.name)}</b>

` +
    `Серверов: <b>${country.servers.length}</b>
` +
    `${current?.mode === "on" && current.country === country.name ? `Сейчас выбран: <code>${escapeHtml(current.endpoint)}</code>

` : ""}` +
    `Сначала проверяй адрес, затем выбирай его. Выбранный адрес сохраняется для этой платформы.

` +
    `<i>Проверка измеряет время до HTTP CONNECT-ответа для example.com:443. Это не гарантирует доступ к каждому порту VPN-сервера.</i>`,
    { inline_keyboard: rows });
}

async function runProxyCountryCheck(cfg, chatId, platform, index, onlyServer = -1) {
  const country = HTTP_PROXY_COUNTRIES[index];
  if (!country) return sendMessage(cfg.telegramToken, chatId, "❌ Страна не найдена.", proxyPlatformKeyboard());
  const selected = onlyServer >= 0 ? country.servers[onlyServer] : null;
  if (onlyServer >= 0 && !selected) return sendMessage(cfg.telegramToken, chatId, "❌ Сервер не найден.", proxyCountriesKeyboard(platform));

  const countryName = String(country.name || "Неизвестная страна").slice(0, 100);
  await sendMessage(cfg.telegramToken, chatId, `⏳ <b>Проверяю ${escapeHtml(countryName)}…</b>
Платформа: <b>${platform === "android" ? "Android" : "Windows"}</b>
Лимит ожидания: 2,5 секунды на сервер.`);

  const results = selected
    ? [{ endpoint: selected, ...(await checkProxyTcp(selected)) }]
    : await checkCountryProxies(country);

  // Telegram limits a message to 4096 characters. Keep a wide safety margin
  // (including HTML markup and UTF-16 emoji length) and split only between rows.
  const MAX_REPORT_LENGTH = 3400;
  const okCount = results.filter((item) => item.ok).length;
  const header = [
    `📋 <b>Результат проверки: ${escapeHtml(countryName)}</b>`,
    `HTTP CONNECT подтверждён: <b>${okCount}/${results.length}</b>`,
  ].join("\n");
  const continuationHeader = `📋 <b>Результат проверки: ${escapeHtml(countryName)} (продолжение)</b>`;
  const footer = `<i>Проверка идёт с Cloudflare Worker через CONNECT к example.com:443, не с телефона/ПК. Маршрут с устройства может отличаться; результат не гарантирует доступ к каждому VPN-узлу.</i>`;

  const buttons = [];
  if (selected && results[0]?.ok) buttons.push([{ text: "✅ Использовать этот прокси", callback_data: `px_select_${platform}_${index}_${onlyServer}` }]);
  buttons.push([{ text: "🔄 Проверить снова", callback_data: onlyServer >= 0 ? `px_check_one_${platform}_${index}_${onlyServer}` : `px_check_${platform}_${index}` }]);
  buttons.push([{ text: "⬅️ К стране", callback_data: `px_country_${platform}_${index}` }]);

  const blocks = results.map((item) => {
    const endpoint = String(item.endpoint || "адрес не указан").slice(0, 180);
    const reason = String(item.reason || "Причина не указана").slice(0, 180);
    const elapsed = Number.isFinite(item.ms) ? ` — ${Math.max(0, Math.round(item.ms))} мс` : "";
    const status = item.ok
      ? `🟢 HTTP CONNECT работает — <b>${Math.max(0, Math.round(item.ms || 0))} мс</b>`
      : `🔴 ${escapeHtml(reason)}${elapsed}`;
    return `<code>${escapeHtml(endpoint)}</code>\n${status}`;
  });

  // Build chunks using whole result blocks, so no HTML tag is ever cut in half.
  const messages = [];
  let currentHeader = header;
  let currentBlocks = [];
  let currentLength = currentHeader.length + 2 + footer.length;
  for (const block of blocks) {
    const additionLength = 2 + block.length;
    if (currentBlocks.length && currentLength + additionLength > MAX_REPORT_LENGTH) {
      messages.push(`${currentHeader}\n\n${currentBlocks.join("\n\n")}`);
      currentHeader = continuationHeader;
      currentBlocks = [];
      currentLength = currentHeader.length + 2 + footer.length;
    }
    currentBlocks.push(block);
    currentLength += additionLength;
  }
  messages.push(`${currentHeader}\n\n${currentBlocks.join("\n\n")}\n\n${footer}`);

  // Send sequentially; attach the action keyboard only to the last part.
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const isLast = messageIndex === messages.length - 1;
    await sendMessage(
      cfg.telegramToken,
      chatId,
      messages[messageIndex],
      isLast ? { inline_keyboard: buttons } : { inline_keyboard: [] }
    );
  }
}

async function selectProxyAfterCheck(cfg, chatId, platform, countryIndex, serverIndex) {
  const country = HTTP_PROXY_COUNTRIES[countryIndex];
  const endpoint = country?.servers?.[serverIndex];
  if (!country || !endpoint || !isKnownHttpProxyEndpoint(endpoint)) {
    return sendMessage(cfg.telegramToken, chatId, "❌ Сервер не найден в списке разрешённых прокси.", proxyPlatformKeyboard());
  }
  await sendMessage(cfg.telegramToken, chatId, `⏳ Проверяю <code>${escapeHtml(endpoint)}</code> перед сохранением…`);
  const result = await checkProxyTcp(endpoint);
  if (!result.ok) {
    return sendMessage(cfg.telegramToken, chatId,
      `❌ <b>Не сохраняю прокси: проверка не пройдена</b>

<code>${escapeHtml(endpoint)}</code>
${escapeHtml(result.reason)}

Проверь другой сервер из списка.`,
      { inline_keyboard: [[{ text: "🧪 Проверить другие", callback_data: `px_country_${platform}_${countryIndex}` }], [{ text: "⬅️ К странам", callback_data: `px_on_${platform}` }]] });
  }
  try {
    await setProxyPreference(cfg, chatId, platform, { mode: "on", endpoint, country: country.name });
  } catch (error) {
    return sendMessage(cfg.telegramToken, chatId, `❌ Не удалось сохранить выбор: ${escapeHtml(error?.message || String(error))}`);
  }
  return proxySelectionMessage(cfg, chatId, platform, country, endpoint);
}

export async function handleCallback(cfg, cb, options = {}) {
  const chatId = cb.message?.chat?.id;
  const userId = cb.from?.id || chatId;

  // Обычные callback-кнопки из сообщений бота всегда содержат message.
  // Если Telegram прислал inline callback без message, нельзя выдумывать chat_id.
  if (!chatId) {
    console.warn("[Callback] Missing message.chat.id:", {
      id: cb?.id,
      data: cb?.data,
      inlineMessageId: cb?.inline_message_id,
    });
    return;
  }

  if (!options.callbackAlreadyAnswered) {
    await answerCallback(cfg.telegramToken, cb.id);
  }

  const data = String(cb.data || "").trim();
  if (/^(?:decode_proxy_|px_|proxy(?:_|$))/.test(data)) {
    await refreshHttpProxyCountries(cfg.proxyListUrl, cfg.githubToken);
  }
  if (!data) {
    console.warn("[Callback] Empty callback_data");
    return;
  }
  if (data === "decode_cancel") {
    await clearState(cfg, chatId).catch(() => {});
    return sendMessage(cfg.telegramToken, chatId, `❌ Настройка /decode отменена.`,
      { inline_keyboard: [[{ text: "🔍 Начать заново", callback_data: "decode" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }
  if (data === "decode_back_platform") {
    const state = await decodeStateOrRestart(cfg, chatId);
    if (!state) return;
    await setState(cfg, chatId, { step: "decode_platform", decodeUrl: state.decodeUrl });
    return sendMessage(cfg.telegramToken, chatId, `🖥 <b>Шаг 2/4 — платформа</b>\n\nВыбери платформу для итогового профиля.`, decodePlatformKeyboard());
  }
  {
    const match = data.match(/^decode_platform_(android|windows)$/);
    if (match) {
      const state = await decodeStateOrRestart(cfg, chatId);
      if (!state) return;
      if (state.step !== "decode_platform") return sendMessage(cfg.telegramToken, chatId, `⚠️ Сначала отправь ссылку через /decode.`, { inline_keyboard: [[{ text: "🔍 /decode", callback_data: "decode" }]] });
      const platform = match[1];
      await setState(cfg, chatId, { step: "decode_proxy_mode", decodeUrl: state.decodeUrl, platform });
      return sendMessage(cfg.telegramToken, chatId,
        `🖥 <b>Шаг 3/4 — прокси</b>\n\nПлатформа: <b>${platform === "android" ? "Android" : "Windows"}</b>\n\nВыбери режим для этой ссылки. Этот выбор действует только на текущий результат декодирования.`,
        decodeProxyModeKeyboard(platform));
    }
  }
  {
    const match = data.match(/^decode_proxy_off_(android|windows)$/);
    if (match) {
      const state = await decodeStateOrRestart(cfg, chatId);
      if (!state) return;
      const platform = match[1];
      if (state.step !== "decode_proxy_mode" || state.platform !== platform) return sendMessage(cfg.telegramToken, chatId, `⚠️ Шаг выбора режима устарел. Запусти /decode заново.`);
      return runDecodeWithProfile(cfg, chatId, state.decodeUrl, { platform, mode: "off" });
    }
  }
  {
    const match = data.match(/^decode_proxy_on_(android|windows)$/);
    if (match) {
      const state = await decodeStateOrRestart(cfg, chatId);
      if (!state) return;
      const platform = match[1];
      if (state.step !== "decode_proxy_mode" || state.platform !== platform) return sendMessage(cfg.telegramToken, chatId, `⚠️ Шаг выбора режима устарел. Запусти /decode заново.`);
      await setState(cfg, chatId, { step: "decode_proxy_country", decodeUrl: state.decodeUrl, platform, checkedProxyEndpoints: [] });
      return sendMessage(cfg.telegramToken, chatId,
        `🌐 <b>Шаг 4/4 — выбери страну прокси</b>\n\nПосле выбора страны проверь один сервер или все серверы. Декодирование начнётся только после выбора проверенного сервера.`,
        decodeProxyCountryKeyboard(platform));
    }
  }
  {
    const match = data.match(/^decode_back_mode_(android|windows)$/);
    if (match) {
      const state = await decodeStateOrRestart(cfg, chatId);
      if (!state) return;
      const platform = match[1];
      if (state.platform !== platform) return;
      await setState(cfg, chatId, { step: "decode_proxy_mode", decodeUrl: state.decodeUrl, platform });
      return sendMessage(cfg.telegramToken, chatId, `🖥 <b>Выбор режима</b>\n\nПлатформа: ${platform === "android" ? "Android" : "Windows"}`, decodeProxyModeKeyboard(platform));
    }
  }
  {
    const match = data.match(/^decode_country_(android|windows)_(\d+)$/);
    if (match) return showDecodeProxyCountry(cfg, chatId, match[1], Number(match[2]));
  }
  {
    const match = data.match(/^decode_check_all_(android|windows)_(\d+)$/);
    if (match) return checkDecodeProxyServers(cfg, chatId, match[1], Number(match[2]));
  }
  {
    const match = data.match(/^decode_check_one_(android|windows)_(\d+)_(\d+)$/);
    if (match) return checkDecodeProxyServers(cfg, chatId, match[1], Number(match[2]), Number(match[3]));
  }
  {
    const match = data.match(/^decode_probe_(android|windows)_(\d+)_(\d+)$/);
    if (match) return runDecodeProxyDiagnostic(cfg, chatId, match[1], Number(match[2]), Number(match[3]));
  }
  {
    const match = data.match(/^decode_use_(android|windows)_(\d+)_(\d+)$/);
    if (match) {
      const [, platform, countryText, serverText] = match;
      const countryIndex = Number(countryText), serverIndex = Number(serverText);
      const state = await decodeStateOrRestart(cfg, chatId);
      if (!state) return;
      const country = HTTP_PROXY_COUNTRIES[countryIndex];
      const endpoint = country?.servers?.[serverIndex];
      if (state.step !== "decode_proxy_select" || state.platform !== platform || state.countryIndex !== countryIndex || !endpoint || !(state.checkedProxyEndpoints || []).includes(endpoint) || !isKnownHttpProxyEndpoint(endpoint)) {
        return sendMessage(cfg.telegramToken, chatId, `❌ Этот сервер не подтверждён последней проверкой. Проверь его ещё раз перед выбором.`,
          { inline_keyboard: [[{ text: "🧪 Вернуться к проверке", callback_data: `decode_country_${platform}_${countryIndex}` }], [{ text: "❌ Отмена", callback_data: "decode_cancel" }]] });
      }
      return runDecodeWithProfile(cfg, chatId, state.decodeUrl, { platform, mode: "on", endpoint, country: country.name });
    }
  }
  if (data === "px_home") {
    const activeProxy = await getActiveProxyPreference(cfg, chatId);
    const pref = activeProxy.preference;
    const selectedText = pref?.mode === "on" && isKnownHttpProxyEndpoint(pref.endpoint)
      ? `\nТекущий выбор (${activeProxy.platform}): <code>${escapeHtml(pref.endpoint)}</code>`
      : `\nСейчас: <b>без прокси</b>`;
    return sendMessage(cfg.telegramToken, chatId,
      `🌐 <b>Прокси для профиля</b>\n\nВыбери платформу и режим.${selectedText}\n\n` +
      `При выборе прокси отдельная Happ JSON-подписка направит TCP-соединение VPN-клиента к VPN-узлу через выбранный HTTP-прокси. Сам запрос, которым Happ загружает подписку с Worker, остаётся обычным HTTPS-запросом.`,
      proxyPlatformKeyboard());
  }
  if (data === "px_platform_android" || data === "px_platform_windows") {
    const platform = data.endsWith("android") ? "android" : "windows";
    const pref = await getProxyPreference(cfg, chatId, platform);
    const currentText = pref?.mode === "on" && isKnownHttpProxyEndpoint(pref.endpoint)
      ? `\n\nСейчас выбран: <code>${escapeHtml(pref.country || "")}</code> · <code>${escapeHtml(pref.endpoint)}</code>`
      : pref?.mode === "off" ? `\n\nСейчас: без прокси` : "";
    await setProxyPreference(cfg, chatId, platform, pref?.mode === "on" && isKnownHttpProxyEndpoint(pref.endpoint)
      ? pref
      : { mode: "off" });
    return sendMessage(cfg.telegramToken, chatId,
      `🌐 <b>Прокси — ${platform === "android" ? "Android" : "Windows"}</b>${currentText}\n\nИспользовать HTTP-прокси или оставить прямое подключение?`,
      proxyModeKeyboard(platform));
  }
  if (data.startsWith("px_mode_")) {
    const platform = data.endsWith("android") ? "android" : "windows";
    return sendMessage(cfg.telegramToken, chatId, `🌐 <b>Прокси — ${platform === "android" ? "Android" : "Windows"}</b>\n\nВыбери режим.`, proxyModeKeyboard(platform));
  }
  if (data.startsWith("px_off_")) {
    const platform = data.endsWith("android") ? "android" : "windows";
    try { await setProxyPreference(cfg, chatId, platform, { mode: "off" }); }
    catch (error) { return sendMessage(cfg.telegramToken, chatId, `❌ Не удалось сохранить режим: ${escapeHtml(error?.message || String(error))}`); }
    const subUrl = await platformSubscriptionUrl(cfg, chatId, platform);
    const humanPlatform = platform === "android" ? "Android" : "Windows";
    const text = `🚫 <b>Прокси отключён для ${humanPlatform}.</b>\n\n` +
      `В профиле <code>p=${platform}</code> цепочка через выбранный прокси не используется. Если профиль уже импортирован в Happ, обнови его.` +
      (subUrl ? `\n\n🔗 <b>Ссылка профиля без прокси:</b>\n<code>${escapeHtml(subUrl)}</code>` : "\n\nСначала создай или декодируй подписку, чтобы получить ссылку профиля.");
    const rows = [];
    if (subUrl) rows.push([{ text: "🔗 Открыть ссылку профиля", url: subUrl }]);
    rows.push([{ text: "🌐 Выбрать прокси", callback_data: `px_on_${platform}` }]);
    rows.push([{ text: "⬅️ К выбору платформы", callback_data: "px_home" }]);
    rows.push([{ text: "🏠 Главное меню", callback_data: "menu" }]);
    return sendMessage(cfg.telegramToken, chatId, text, { inline_keyboard: rows });
  }
  if (data.startsWith("px_on_")) {
    const platform = data.endsWith("android") ? "android" : "windows";
    // Keep the currently selected working proxy until the new candidate passes its test.
    return sendMessage(cfg.telegramToken, chatId, `🌐 <b>Выбор страны прокси — ${platform === "android" ? "Android" : "Windows"}</b>\n\nВыбери страну, затем сначала проверь адрес и нажми «Выбрать».`, proxyCountriesKeyboard(platform));
  }
  {
    const match = data.match(/^px_country_(android|windows)_(\d+)$/);
    if (match) return showProxyCountry(cfg, chatId, match[1], Number(match[2]));
  }
  {
    const match = data.match(/^px_check_(android|windows)_(\d+)$/);
    if (match) return runProxyCountryCheck(cfg, chatId, match[1], Number(match[2]));
  }
  {
    const match = data.match(/^px_check_one_(android|windows)_(\d+)_(\d+)$/);
    if (match) return runProxyCountryCheck(cfg, chatId, match[1], Number(match[2]), Number(match[3]));
  }
  {
    const match = data.match(/^px_select_(android|windows)_(\d+)_(\d+)$/);
    if (match) return selectProxyAfterCheck(cfg, chatId, match[1], Number(match[2]), Number(match[3]));
  }
  if (data === "menu") await cmdStart(cfg, chatId);
  else if (data === "features") await sendMessage(cfg.telegramToken, chatId, `⚡ <b>ПОЛЕЗНЫЕ ФУНКЦИИ</b>\n\nПять быстрых инструментов для любого пользователя:`, { inline_keyboard: [[{ text: "⚡ Проверить серверы", callback_data: "check" }], [{ text: "🏆 Найти лучший", callback_data: "best" }], [{ text: "🧹 Убрать дубли", callback_data: "clean" }], [{ text: "📊 Аналитика", callback_data: "analytics" }], [{ text: "📤 Поделиться", callback_data: "share" }], [{ text: "🏠 Главное меню", callback_data: "menu" }]] });
  else if (data === "check") await cmdCheck(cfg, chatId);
  else if (data === "best") await cmdBest(cfg, chatId);
  else if (data === "clean") await cmdClean(cfg, chatId);
  else if (data === "analytics") await cmdAnalytics(cfg, chatId);
  else if (data === "share") await cmdShare(cfg, chatId);
  else if (data === "tools") await sendMessage(cfg.telegramToken, chatId, `🧰 <b>Инструменты</b>\n\n📡 Серверы — ping и latency\n🔍 Декодер — импорт подписки\n📤 Экспорт — ссылки\n🌐 Прокси-подписка — общий каталог\n🎨 Оформление — темы\n⚡ Полезные функции — проверка, лучший сервер, очистка, аналитика, шаринг`, { inline_keyboard: [[{ text: "📡 Серверы", callback_data: "list" }, { text: "🔍 Декодер", callback_data: "decode" }], [{ text: "🌐 Прокси", callback_data: "proxy" }, { text: "🧪 Проверка", callback_data: "px_home" }], [{ text: "📤 Экспорт", callback_data: "export" }], [{ text: "⚡ Функции", callback_data: "features" }], [{ text: "🎨 Темы", callback_data: "theme_pick" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  else if (data === "proxy") await cmdProxy(cfg, chatId);
  else if (data === "dev") await cmdDev(cfg, chatId, userId);
  else if (data === "dev_ping") await cmdDevPing(cfg, chatId, userId);
  else if (data === "dev_diag") await cmdDevDiag(cfg, chatId, userId);
  else if (data === "dev_metrics") await cmdDevMetrics(cfg, chatId, userId);
  else if (data === "create") { await setState(cfg, chatId, { step: "title" }); await sendMessage(cfg.telegramToken, chatId, STEP_MSG.title); }
  else if (data === "decode") await cmdDecode(cfg, chatId, "");
  else if (data === "my") await cmdMy(cfg, chatId);
  else if (data === "autodecode") await cmdAutoDecodeSettings(cfg, chatId);
  else if (data === "autodecode_set") {
    const active = await getActiveSubscription(cfg, chatId);
    if (!active) return cmdAutoDecodeSettings(cfg, chatId);
    await setState(cfg, chatId, { step: "auto_decode_url", autoDecodeSubscriptionId: active.id });
    return sendMessage(cfg.telegramToken, chatId,
      "🔁 <b>Источник Auto Decode</b>\n\nОтправь HTTP(S)-ссылку на подписку или прямую ссылку <code>happ://crypt5/...</code>. Бот будет расшифровывать её каждые 5 часов и обновлять серверы в текущей подписке.\n\nЧтобы отменить, нажми кнопку ниже.",
      { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "autodecode_cancel" }]] });
  }
  else if (data === "autodecode_cancel") {
    await clearState(cfg, chatId).catch(() => {});
    return cmdAutoDecodeSettings(cfg, chatId);
  }
  else if (data === "autodecode_on" || data === "autodecode_off") {
    const active = await getActiveSubscription(cfg, chatId);
    if (!active) return cmdAutoDecodeSettings(cfg, chatId);
    try {
      await setAutoDecodeEnabled(cfg, chatId, active.id, data === "autodecode_on");
      await sendMessage(cfg.telegramToken, chatId, data === "autodecode_on"
        ? "✅ Auto Decode включён. Первый запуск запланирован на ближайшую минуту, дальше — примерно каждые 5 часов."
        : "⏸ Автообновление выключено. Настройка и источник сохранены.");
    } catch (error) {
      await sendMessage(cfg.telegramToken, chatId, `❌ ${escapeHtml(error?.message || String(error))}`);
    }
    return cmdAutoDecodeSettings(cfg, chatId);
  }
  else if (data === "autodecode_run") {
    const active = await getActiveSubscription(cfg, chatId);
    if (!active) return cmdAutoDecodeSettings(cfg, chatId);
    await sendMessage(cfg.telegramToken, chatId, "⏳ <b>Запускаю Auto Decode</b>\n\nИсточник расшифровывается, распознанные серверы будут обновлены в выбранной подписке.");
    const result = await runAutoDecodeOnce(cfg, chatId, active.id, { automatic: false, notify: false });
    if (result.ok) await sendMessage(cfg.telegramToken, chatId,
      `✅ <b>Подписка обновлена</b>\n\n📡 Серверов источника: <code>${result.parsedCount}</code>\n📋 Всего серверов: <code>${result.totalCount}</code>`,
      { inline_keyboard: [[{ text: "📡 Серверы", callback_data: "list" }], [{ text: "🔁 Настройки Auto Decode", callback_data: "autodecode" }]] });
    else await sendMessage(cfg.telegramToken, chatId,
      `⚠️ <b>Не удалось обновить подписку</b>\n\n<code>${escapeHtml(result.error || "Неизвестная ошибка")}</code>`,
      { inline_keyboard: [[{ text: "🔁 Настройки Auto Decode", callback_data: "autodecode" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }
  else if (data === "add_parsed_to_sub") await cmdAddParsedToSubscription(cfg, chatId);
  else if (data === "delete_all_servers") await sendMessage(cfg.telegramToken, chatId,
    "⚠️ <b>Удалить все серверы из текущей подписки?</b>\n\nЗаголовки и параметры профиля останутся. Это действие нельзя отменить.",
    { inline_keyboard: [[{ text: "🗑 Да, удалить всё", callback_data: "delete_all_confirm" }], [{ text: "↩️ Отмена", callback_data: "list" }]] });
  else if (data === "delete_all_confirm") await cmdDeleteAllServers(cfg, chatId);
  else if (data === "subs") await cmdSubscriptions(cfg, chatId);
  else if (data === "schedule") await cmdScheduledList(cfg, chatId);
  else if (data === "schedule_add" || data === "schedule_remove") {
    const scheduleAction = data === "schedule_add" ? "add" : "remove";
    await setState(cfg, chatId, { step: "schedule_date", scheduleAction });
    await sendMessage(cfg.telegramToken, chatId,
      `${scheduleAction === "add" ? "➕" : "🗑"} <b>${scheduleAction === "add" ? "Запланировать добавление" : "Запланировать удаление"}</b>\n\nОтправь дату и время в формате <code>YYYY-MM-DD HH:mm</code>.\nНапример: <code>2026-10-08 21:30</code> (МСК).\n\n<i>Изменение будет применено к активной подписке.</i>`,
      { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "schedule_cancel_flow" }]] });
  }
  else if (data === "schedule_cancel_flow") {
    await clearState(cfg, chatId);
    await cmdScheduledList(cfg, chatId);
  }
  else if (data.startsWith("schedule_cancel_")) {
    const id = data.substring("schedule_cancel_".length);
    const item = await cancelScheduledChange(cfg, chatId, id);
    await sendMessage(cfg.telegramToken, chatId, item ? `✅ Черновик <code>${escapeHtml(id)}</code> отменён.` : `❌ Черновик не найден.`, { inline_keyboard: [[{ text: "📝 Черновики", callback_data: "schedule" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  }
  else if (data.startsWith("sub_format_menu_")) await cmdSubscriptionFormatMenu(cfg, chatId, data.substring("sub_format_menu_".length));
  else if (data.startsWith("sub_fmt_") && /_json$/.test(data)) {
    const id = data.slice("sub_fmt_".length, -"_json".length);
    await cmdSetSubscriptionFormat(cfg, chatId, id, "json");
  }
  else if (data.startsWith("sub_fmt_") && /_links$/.test(data)) {
    const id = data.slice("sub_fmt_".length, -"_links".length);
    await cmdSetSubscriptionFormat(cfg, chatId, id, "links");
  }
  else if (data.startsWith("dev_manage_")) await cmdDeviceSettings(cfg, chatId, data.substring("dev_manage_".length));
  else if (data.startsWith("dev_limit_")) {
    const match = data.match(/^dev_limit_(.+)_(0|1|2|3|5|10)$/);
    if (match) await cmdSetDeviceLimit(cfg, chatId, match[1], match[2]);
  }
  else if (data.startsWith("dev_rm_")) {
    const match = data.match(/^dev_rm_(.+)_([a-f0-9]{8,16})$/i);
    if (match) await cmdRemoveDevice(cfg, chatId, match[1], match[2]);
  }
  else if (data.startsWith("sub_switch_")) await cmdSwitchSubscription(cfg, chatId, data.substring("sub_switch_".length));
  else if (data === "list") await cmdList(cfg, chatId, 0);
  else if (data.indexOf("list_page_") === 0) { const page = parseInt(data.substring("list_page_".length), 10) || 0; await cmdList(cfg, chatId, page); }
  else if (data === "delsrv_prompt") await sendMessage(cfg.telegramToken, chatId, `🗑 <b>Удаление</b>\n\n<code>/delete N</code>`);
  else if (data === "replacesrv_prompt") await sendMessage(cfg.telegramToken, chatId, `🔁 <b>Замена</b>\n\n<code>/replace N vless://...</code>`);
  else if (data === "add_prompt") await sendMessage(cfg.telegramToken, chatId, `➕ <b>Добавить сервер</b>\n\nОтправь VLESS/VMess/Trojan/SS или URL подписки.`, { inline_keyboard: [[{ text: "📋 Профиль", callback_data: "my" }], [{ text: "🏠 Меню", callback_data: "menu" }]] });
  else if (data === "export") await cmdExport(cfg, chatId);
  else if (data === "export_json") await sendActiveSubscriptionExport(cfg, chatId, "json");
  else if (data === "export_uri") await sendActiveSubscriptionExport(cfg, chatId, "uri");
  else if (data === "decoded_export_json") await sendDecodedProfileExport(cfg, chatId, "json");
  else if (data === "decoded_export_uri") await sendDecodedProfileExport(cfg, chatId, "uri");
  else if (data.startsWith("sub_export_")) {
    const match = data.match(/^sub_export_(.+)_(json|uri)$/);
    if (match) {
      const [, subscriptionId, format] = match;
      await sendSubscriptionExport(cfg, chatId, subscriptionId, format, {
        otherCallback: `sub_export_${subscriptionId}_${format === "json" ? "uri" : "json"}`,
        backCallback: `sub_format_menu_${subscriptionId}`,
        backText: "⚙️ Настройки подписки",
      });
    }
  }
  else if (data === "theme_pick") {
    const { pageUrl } = await userUrls(cfg, chatId);
    const themeUrl = (themeId = null) => { try { const u = new URL(pageUrl); if (themeId) u.searchParams.set("theme", themeId); return u.toString(); } catch { return pageUrl; } };
    const kb = { inline_keyboard: [] };
    for (let i = 0; i < THEME_LIST.length; i += 2) kb.inline_keyboard.push(THEME_LIST.slice(i, i + 2).map(t => ({ text: t.label, url: themeUrl(t.id) })));
    kb.inline_keyboard.push([{ text: "🎲 Случайная тема", url: themeUrl() }], [{ text: "🏠 Меню", callback_data: "menu" }]);
    await sendMessage(cfg.telegramToken, chatId, `🎨 <b>Оформление</b>\n\nВыбери тему страницы подписки.`, kb);
  }
  else if (data === "delete") await sendMessage(cfg.telegramToken, chatId, `⚠️ <b>Удалить подписку?</b>\n\nСерверы можно будет добавить заново.`, { inline_keyboard: [[{ text: "🗑 Да, удалить", callback_data: "delete_confirm" }], [{ text: "↩️ Отмена", callback_data: "my" }]] });
  else if (data === "delete_confirm") await cmdDelete(cfg, chatId);
  else if (data === "save_alive") { const cached = await cfg.store.get(`pingcache_${chatId}`, "json"); if (!cached || !cached.uris?.length) await sendMessage(cfg.telegramToken, chatId, `⌛ <b>Кэш устарел</b>\n\nЗапусти /decode заново.`); else { const userFile = await getActiveFilename(cfg, chatId); const content = buildFile({ title: cached.title, interval: 1 }, cached.uris); const res = await createOrUpdateFile(cfg, userFile, content, `Save ${cached.uris.length} alive servers`); if (res.content || res.sha) await sendMessage(cfg.telegramToken, chatId, `✅ <b>Подписка сохранена</b>\n\n🟢 Серверов: <code>${cached.uris.length}</code>`, { inline_keyboard: [[{ text: "📡 Серверы", callback_data: "list" }], [{ text: "🏠 Меню", callback_data: "menu" }]] }); else await sendMessage(cfg.telegramToken, chatId, `❌ Ошибка сохранения`); } }
  else if (data === "help") await cmdHelp(cfg, chatId);
  else {
    console.warn("[Callback] Unknown callback_data:", data);
    await sendMessage(cfg.telegramToken, chatId, `⚠️ <b>Кнопка устарела.</b>\\n\\nОткрой меню заново.`, { inline_keyboard: [[{ text: "🏠 Главное меню", callback_data: "menu" }]] });
  }
}

export async function handleMessage(cfg, msg) {
  const chatId = msg.chat.id;
  const text = msg.text || "";
  const trimmed = text.trim();
  if (/^\/(?:proxy|decode)(?:@\w+)?(?:\s|$)/i.test(trimmed)) {
    await refreshHttpProxyCountries(cfg.proxyListUrl, cfg.githubToken);
  }

  if (msg.document) {
    const document = msg.document;
    const filename = String(document.file_name || "");
    const mimeType = String(document.mime_type || "").toLowerCase();
    const isJsonDocument = /\.json$/i.test(filename) || mimeType === "application/json" || mimeType.endsWith("+json");
    if (isJsonDocument) {
      const maxJsonFileSize = 2 * 1024 * 1024;
      if (Number(document.file_size || 0) > maxJsonFileSize) {
        return sendMessage(cfg.telegramToken, chatId, "⚠️ JSON-файл слишком большой. Максимальный размер для импорта — 2 МБ.");
      }
      try {
        const documentText = await getTelegramFile(cfg.telegramToken, document.file_id);
        if (!documentText || documentText.length > maxJsonFileSize) {
          return sendMessage(cfg.telegramToken, chatId, "❌ Не удалось прочитать JSON-файл или его размер превышает 2 МБ.");
        }
        return cmdAdd(cfg, chatId, documentText);
      } catch (error) {
        return sendMessage(cfg.telegramToken, chatId,
          `❌ <b>Не удалось прочитать JSON-файл.</b>\n\n<code>${escapeHtml(error?.message || String(error))}</code>`);
      }
    }
    return sendMessage(
      cfg.telegramToken,
      chatId,
      `⛔️ <b>Для импорта отправь файл с расширением .json.</b>\n\nДля прокси по-прежнему нужна ссылка Telegram-прокси.`
    );
  }

  // Route slash commands BEFORE touching D1 state. This is critical when D1
  // is over quota: /start, /help and other non-storage commands must still work.
  if (trimmed.startsWith("/")) {
    const parts = trimmed.split(/\s+/);
    const cmd = parts[0].split("@")[0].toLowerCase();
    const userId = msg.from?.id || chatId;

    if (cmd === "/start") return cmdStart(cfg, chatId);
    if (cmd === "/help") return cmdHelp(cfg, chatId);
    if (cmd === "/create") return cmdCreate(cfg, chatId);
    if (cmd === "/decode") return cmdDecode(cfg, chatId, parts.slice(1).join(" "));
    if (cmd === "/my") return cmdMy(cfg, chatId);
    if (cmd === "/subs") return cmdSubscriptions(cfg, chatId);
    if (cmd === "/schedule") return cmdSchedule(cfg, chatId, parts.slice(1));
    if (cmd === "/list") return cmdList(cfg, chatId, parts[1] ? (parseInt(parts[1], 10) - 1) : 0);
    if (cmd === "/export") return cmdExport(cfg, chatId);
    if (cmd === "/proxy") return cmdProxy(cfg, chatId);
    if (cmd === "/check") return cmdCheck(cfg, chatId);
    if (cmd === "/best") return cmdBest(cfg, chatId);
    if (cmd === "/clean") return cmdClean(cfg, chatId);
    if (cmd === "/analytics") return cmdAnalytics(cfg, chatId);
    if (cmd === "/share") return cmdShare(cfg, chatId);
    if (cmd === "/add") return cmdAdd(cfg, chatId, trimmed.slice(parts[0].length).trim());
    if (cmd === "/replace") return cmdReplaceServer(cfg, chatId, parts.slice(1).join(" "));
    if (cmd === "/delete") {
      if (String(parts[1] || "").toLowerCase() === "all") return cmdDeleteAllServers(cfg, chatId);
      if (parts.length > 1) return cmdDeleteServer(cfg, chatId, parts[1]);
      return cmdDelete(cfg, chatId);
    }
    if (cmd === "/cancel") return cmdCancel(cfg, chatId);
    if (cmd === "/users") return cmdUsers(cfg, chatId, userId);
    if (cmd === "/stats") return cmdStats(cfg, chatId, userId);
    if (cmd === "/dev") return cmdDev(cfg, chatId, userId);

    return;
  }

  if (!trimmed) return;

  // A URL sent during the decoder wizard is the answer to its current step;
  // otherwise, a bare URL starts the normal decoder setup flow.
  if (/^https?:\/\//i.test(trimmed)) {
    let pendingState = null;
    try { pendingState = await getState(cfg, chatId); } catch {}
    if (pendingState?.step === "auto_decode_url") {
      return handleAutoDecodeUrl(cfg, chatId, trimmed, pendingState);
    }
    if (pendingState?.step && String(pendingState.step).startsWith("decode_")) {
      return handleDecodeFlowText(cfg, chatId, trimmed, pendingState);
    }
    return cmdDecode(cfg, chatId, trimmed);
  }

  if (isTelegramProxyLink(trimmed)) {
    try {
      return await addProxyLink(cfg, chatId, trimmed);
    } catch (error) {
      return sendMessage(
        cfg.telegramToken,
        chatId,
        `❌ <b>База данных сейчас недоступна.</b>\n\nЭта функция требует сохранения данных.\n<code>${escapeHtml(error.message || String(error))}</code>`
      );
    }
  }

  // Non-command conversation steps may need D1 state. Only these flows should
  // be blocked when the database is over quota.
  let state;
  try {
    state = await getState(cfg, chatId);
  } catch (error) {
    console.error("[Command] D1 state unavailable:", error);
    return sendMessage(
      cfg.telegramToken,
      chatId,
      "⚠️ <b>База данных временно недоступна.</b>\n\nКоманды без базы продолжают работать. Эта операция требует чтения/записи данных."
    );
  }

  if (state?.step === "schedule_date" || state?.step === "schedule_uri") {
    return handleScheduleStep(cfg, chatId, trimmed, state);
  }

  if (state?.step === "auto_decode_url") {
    return handleAutoDecodeUrl(cfg, chatId, trimmed, state);
  }

  if (state?.step && String(state.step).startsWith("decode_")) {
    return handleDecodeFlowText(cfg, chatId, trimmed, state);
  }

  if (state?.step) {
    return handleStepAnswer(cfg, chatId, trimmed, state);
  }

  if (/^[\\s\\uFEFF]*[\\[{]/.test(trimmed)) {
    return cmdAdd(cfg, chatId, trimmed);
  }
}
