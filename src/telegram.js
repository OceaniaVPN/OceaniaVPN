async function tgRequest(token, method, body) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Telegram ${method}: HTTP ${response.status}, invalid JSON response`);
  }

  if (!response.ok || data?.ok !== true) {
    const description = data?.description || `HTTP ${response.status}`;
    console.error(`[Telegram] ${method} failed:`, description, data);
    throw new Error(`Telegram ${method} failed: ${description}`);
  }

  return data;
}

function navigationPanel() {
  return {
    inline_keyboard: [
      [{ text: "🏠 Главная", callback_data: "menu" }, { text: "📋 Подписка", callback_data: "my" }],
      [{ text: "📡 Серверы", callback_data: "list" }, { text: "🌐 Прокси", callback_data: "proxy" }],
      [{ text: "➕ Добавить", callback_data: "add_prompt" }, { text: "🔍 Декодер", callback_data: "decode" }],
      [{ text: "📤 Экспорт", callback_data: "export" }, { text: "ℹ️ Помощь", callback_data: "help" }],
    ],
  };
}

function withNavigation(markup) {
  const base = markup?.inline_keyboard ? markup.inline_keyboard.map((row) => Array.isArray(row) ? [...row] : row) : [];
  const hasHome = base.some((row) => row.some((b) => b?.callback_data === "menu" || b?.text?.includes("Главная") || b?.text?.includes("Главное меню")));
  if (!hasHome) base.push([{ text: "🏠 Главное меню", callback_data: "menu" }]);
  return { ...(markup || {}), inline_keyboard: base };
}

export async function sendMessage(token, chatId, text, replyMarkup = null, parseMode = "HTML") {
  const body = {
    chat_id: chatId,
    text,
    parse_mode: parseMode,
    disable_web_page_preview: true,
    reply_markup: replyMarkup ? withNavigation(replyMarkup) : navigationPanel(),
  };
  return tgRequest(token, "sendMessage", body);
}

export async function editMessage(token, chatId, messageId, text, replyMarkup = null) {
  return tgRequest(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    reply_markup: replyMarkup ? withNavigation(replyMarkup) : navigationPanel(),
  });
}

export async function sendDocument(
  token,
  chatId,
  content,
  filename,
  caption = "",
  contentType = "text/plain;charset=utf-8",
  replyMarkup = null
) {
  const url = `https://api.telegram.org/bot${token}/sendDocument`;
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("document", new Blob([content], { type: contentType }), filename);
  if (caption) form.append("caption", caption);
  if (replyMarkup) form.append("reply_markup", JSON.stringify(withNavigation(replyMarkup)));

  const response = await fetch(url, { method: "POST", body: form });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Telegram sendDocument: HTTP ${response.status}, invalid JSON response`);
  }
  if (!response.ok || data?.ok !== true) {
    throw new Error(`Telegram sendDocument failed: ${data?.description || `HTTP ${response.status}`}`);
  }
  return data;
}

export async function getTelegramFile(token, fileId) {
  const info = await tgRequest(token, "getFile", { file_id: fileId });
  const path = info?.result?.file_path;
  if (!path) return null;
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${path}`);
  if (!res.ok) return null;
  return await res.text();
}

export async function answerCallback(token, callbackId) {
  return tgRequest(token, "answerCallbackQuery", { callback_query_id: callbackId });
}
