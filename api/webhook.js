// =====================================================================
// ПРИВАТНИЙ БОТ
// Доступ мають лише адміністратор (ADMIN_ID) і люди, яких додано командою /adduser.
// Таблиці в Supabase: users (з колонкою opts), packs, allowed_users.
// Українська й англійська (/lang), пакунки з власними посиланнями, обкладинка,
// продовження пакунку, налаштування списку, скарги, ефекти (/effects), нарізка, /extract.
// =====================================================================


const sharp = require("sharp");
const ffmpegPath = require("ffmpeg-static");
const { execFile } = require("child_process");
const { promisify } = require("util");
const fs = require("fs");
const path = require("path");

const execFileP = promisify(execFile);

// Значення змінних очищаємо від пробілів, переносів рядків і лапок (часта причина помилки 401)
const env = (k) => String(process.env[k] || "").trim().replace(/^["']+|["']+$/g, "").trim();
const TOKEN = env("BOT_TOKEN");
const BOT_USERNAME = env("BOT_USERNAME").replace(/^@/, "");
const SB_URL = env("SUPABASE_URL").replace(/\/rest\/v1\/?$/, "").replace(/\/+$/, "");
const SB_KEY = env("SUPABASE_KEY");
const SECRET = env("WEBHOOK_SECRET");
const ADMIN_ID = String(process.env.ADMIN_ID || "").trim();
const API = `https://api.telegram.org/bot${TOKEN}`;

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };


// ---------- Мова, черга, допоміжні функції ----------
const { AsyncLocalStorage } = require("async_hooks");
const crypto = require("crypto");
const als = new AsyncLocalStorage();
const curLang = () => ((als.getStore() || {}).lang === "en" ? "en" : "uk");
// L("текст українською", "text in English"): вибирає текст за мовою людини
const L = (uk, en) => (curLang() === "en" ? en : uk);
const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const CRON_SECRET = process.env.CRON_SECRET || "";
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const coded = (code, message) => Object.assign(new Error(message), { code });

// ---------- Мережа: повтори при збоях ----------
// Після «сну» сервера старі з'єднання мертві, і перший запит падає з "fetch failed".
// Тому запит повторюємо кілька разів із паузою й обмеженням часу.
async function netFetch(url, init, timeoutMs = 30000, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fetch(url, { ...(init || {}), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await sleep(400 * (i + 1) * (i + 1));
    }
  }
  throw lastErr;
}
const netErr = (e) => ({
  ok: false,
  error_code: 0,
  description: `network error: ${(e && ((e.cause && e.cause.code) || e.message)) || e}`,
});

// ---------- Telegram ----------
async function tg(method, body, attempt = 0) {
  let res;
  try {
    const r = await netFetch(`${API}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    res = await r.json();
  } catch (e) {
    console.error(`tg ${method} failed:`, (e && e.cause) || e);
    return netErr(e);
  }
  // Telegram просить трохи зачекати: чекаємо й пробуємо ще раз
  const wait = res && res.parameters && res.parameters.retry_after;
  if (!res.ok && res.error_code === 429 && wait && wait <= 5 && attempt < 2) {
    await sleep(wait * 1000 + 200);
    return tg(method, body, attempt + 1);
  }
  return res;
}

async function tgForm(method, form) {
  try {
    const r = await netFetch(`${API}/${method}`, { method: "POST", body: form }, 90000, 2);
    return await r.json();
  } catch (e) {
    console.error(`tgForm ${method} failed:`, (e && e.cause) || e);
    return netErr(e);
  }
}

const send = (chatId, text, markup, extra) =>
  tg("sendMessage", {
    chat_id: chatId,
    text,
    ...(markup ? { reply_markup: markup } : {}),
    ...(extra || {}),
  });

const sendHtml = (chatId, text, markup) =>
  send(chatId, text, markup, { parse_mode: "HTML", disable_web_page_preview: true });

const edit = (chatId, messageId, text, markup, extra) =>
  tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...(markup ? { reply_markup: markup } : {}),
    ...(extra || {}),
  });

async function downloadFile(fileId) {
  const info = await tg("getFile", { file_id: fileId });
  const netMsg = L(
    "Не вдалося зв'язатися з Telegram. Спробуй ще раз за хвилину.",
    "Couldn't reach Telegram. Try again in a minute."
  );
  if (!info.ok && /network error/i.test(info.description || "")) throw coded("NET", netMsg);
  if (!info.ok) {
    throw coded(
      "TOO_BIG",
      L(
        "Не вдалося взяти файл: Telegram дозволяє боту брати до 20 МБ. Стисни або обріж його.",
        "Couldn't get the file: Telegram lets bots download up to 20 MB. Compress or trim it."
      )
    );
  }
  let res;
  try {
    res = await netFetch(`https://api.telegram.org/file/bot${TOKEN}/${info.result.file_path}`, {}, 60000, 3);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } catch (e) {
    console.error("downloadFile failed:", (e && e.cause) || e);
    throw coded("NET", netMsg);
  }
}

// ---------- Зрозумілі помилки ----------
function explain(desc) {
  const d = String(desc || "");
  if (/network error/i.test(d)) {
    return L(
      "Не вдалося зв'язатися з Telegram. Спробуй ще раз за хвилину.",
      "Couldn't reach Telegram. Try again in a minute."
    );
  }
  const wait = d.match(/retry after (\d+)/i);
  if (wait) {
    const min = Math.max(1, Math.ceil(Number(wait[1]) / 60));
    return L(
      `Telegram тимчасово обмежив створення. Спробуй приблизно за ${min} хв.`,
      `Telegram has temporarily limited this. Try again in about ${min} min.`
    );
  }
  if (/name is already occupied/i.test(d)) {
    return L(
      "Це посилання вже зайняте. Надішли інше посилання, а потім файл ще раз.",
      "That link is already taken. Send a different link, then the file again."
    );
  }
  if (/name is invalid|SHORT_NAME|NAME_INVALID|name can/i.test(d)) {
    return L(
      "Це посилання не підходить. Надішли інше посилання, а потім файл ще раз.",
      "That link isn't valid. Send a different link, then the file again."
    );
  }
  if (/title/i.test(d) && /invalid|empty|long/i.test(d)) {
    return L(
      "Назва не підходить. Спробуй іншу (до 64 символів).",
      "That title doesn't work. Try another one (up to 64 characters)."
    );
  }
  if (/STICKERS_TOO_MUCH|too much|too many stickers|set is full/i.test(d)) {
    return L(
      "Пакунок заповнений (до 120 наліпок або 200 емоджі).",
      "This pack is full (up to 120 stickers or 200 emoji)."
    );
  }
  if (/too many requests|flood/i.test(d)) {
    return L(
      "Забагато запитів. Зачекай хвилинку й спробуй ще раз.",
      "Too many requests. Wait a minute and try again."
    );
  }
  if (/STICKER_VIDEO_BIG|STICKER_PNG_TOOBIG|too big|too large|file is too big/i.test(d)) {
    return L(
      "Файл завеликий для Telegram. Надішли менший або коротший.",
      "The file is too big for Telegram. Send a smaller or shorter one."
    );
  }
  if (/dimension|wrong sticker size|image size|STICKER_PNG_DIMENSIONS/i.test(d)) {
    return L(
      "Telegram не прийняв розміри. Надішли інше зображення, а бот сам підлаштує розмір.",
      "Telegram didn't accept the size. Send another image and the bot will fit it."
    );
  }
  if (/wrong file type|STICKER_PNG_NOPNG|STICKER_VIDEO_NOWEBM|file type|wrong file/i.test(d)) {
    return L(
      "Telegram не прийняв формат файлу. Спробуй PNG, JPG, WEBP, GIF чи MP4.",
      "Telegram didn't accept the file format. Try PNG, JPG, WEBP, GIF or MP4."
    );
  }
  if (/emoji/i.test(d) && /invalid|STICKER_EMOJI/i.test(d)) {
    return L(
      "Telegram не прийняв це емоджі. Спробуй інше, звичайне.",
      "Telegram didn't accept that emoji. Try a different, regular one."
    );
  }
  if (/blocked|chat not found|user not found|PEER_ID/i.test(d)) {
    return L("Спершу натисни Start у боті.", "Press Start in the bot first.");
  }
  return L(`Telegram каже: ${d || "невідома помилка"}`, `Telegram says: ${d || "unknown error"}`);
}

function explainErr(e) {
  const m = String((e && e.message) || e || "");
  if (e && e.code) return m;
  if (/timed out|timeout|SIGTERM|killed/i.test(m)) {
    return L(
      "Відео занадто довге чи складне, і я не встигла його обробити. Надішли коротше або простіше.",
      "The video is too long or complex and I ran out of time. Send a shorter or simpler one."
    );
  }
  if (/Input buffer|unsupported image|Invalid|corrupt|ffmpeg|Command failed/i.test(m)) {
    return L(
      "Не вдалося прочитати файл. Можливо, формат не підтримується. Спробуй PNG, JPG, WEBP, GIF чи MP4.",
      "Couldn't read the file. The format may be unsupported. Try PNG, JPG, WEBP, GIF or MP4."
    );
  }
  return m;
}

const fail = (chatId, why) =>
  send(chatId, L(`Не вийшло 😕\n${why}`, `That didn't work 😕\n${why}`));

// ---------- Повідомлення адміністратору про збої ----------
const KNOWN_TG =
  /network error|retry after|name is already occupied|name is invalid|SHORT_NAME|NAME_INVALID|name can|title|STICKERS_TOO_MUCH|too much|too many|set is full|flood|STICKER_VIDEO_BIG|STICKER_PNG_TOOBIG|too big|too large|dimension|wrong sticker size|image size|wrong file|STICKER_PNG_NOPNG|STICKER_VIDEO_NOWEBM|file type|emoji|blocked|chat not found|user not found|PEER_ID|STICKERSET_INVALID|not found/i;
const KNOWN_LOCAL =
  /timed out|timeout|SIGTERM|killed|Input buffer|unsupported image|corrupt|Invalid|ffmpeg|Command failed|стиснути|compress/i;
const alertSeen = new Map();
let alertWindow = { start: 0, n: 0 };
async function alertAdmin(title, err, ctx) {
  if (!ADMIN_ID) return;
  try {
    const now = Date.now();
    const key = `${title}:${String((err && err.message) || err)}`.slice(0, 120);
    if (alertSeen.has(key) && now - alertSeen.get(key) < 10 * 60 * 1000) return; // той самий збій не повторюємо
    alertSeen.set(key, now);
    if (now - alertWindow.start > 3600 * 1000) alertWindow = { start: now, n: 0 };
    if (++alertWindow.n > 15) return; // не засипаємо адміністратора
    const s = ctx || als.getStore() || {};
    await tg("sendMessage", {
      chat_id: Number(ADMIN_ID),
      text:
        `⚠️ ${title}\n` +
        (s.uid ? `Користувач: ${s.uid}\n` : "") +
        (s.what ? `Дія: ${s.what}\n` : "") +
        `\n${String((err && (err.stack || err.message)) || err).slice(0, 900)}`,
    });
  } catch (e) {
    console.error("alertAdmin failed:", e);
  }
}

async function failTg(chatId, res) {
  const d = (res && res.description) || "";
  if (d && !KNOWN_TG.test(d)) await alertAdmin("Невідома помилка Telegram", new Error(d));
  return fail(chatId, explain(d));
}
async function failErr(chatId, e) {
  const m = String((e && e.message) || e || "");
  if (!(e && e.code) && !KNOWN_LOCAL.test(m)) await alertAdmin("Помилка обробки файлу", e);
  return fail(chatId, explainErr(e));
}

// ---------- Прогрес ----------
const bar = (done, total, width = 12) => {
  const n = total > 0 ? Math.min(width, Math.round((done / total) * width)) : 0;
  return "▰".repeat(n) + "▱".repeat(width - n) + `  ${done}/${total}`;
};

// Повідомлення з прогрес-смужкою, яке оновлюється на місці
async function progress(chatId, label) {
  const m = await send(chatId, `${label}\n${bar(0, 1)}`);
  const id = m && m.ok ? m.result.message_id : null;
  let last = 0;
  return {
    async set(done, total) {
      if (!id || Date.now() - last < 1500) return;
      last = Date.now();
      await edit(chatId, id, `${label}\n${bar(done, total)}`);
    },
    async end(text, markup, extra) {
      if (!id) return send(chatId, text, markup, extra);
      const r = await edit(chatId, id, text, markup, extra);
      if (!r.ok && !/not modified/i.test(r.description || "")) return send(chatId, text, markup, extra);
      return r;
    },
  };
}

// Реакція на повідомлення (щоб не засмічувати чат під час альбомів)
const react = (chatId, messageId, emoji = "👍") =>
  tg("setMessageReaction", {
    chat_id: chatId,
    message_id: messageId,
    reaction: [{ type: "emoji", emoji }],
  });

// Чистимо старі тимчасові файли, якщо щось лишилось після збою
function cleanTmp() {
  try {
    const now = Date.now();
    for (const f of fs.readdirSync("/tmp")) {
      if (!/^(in|out)_\d+_/.test(f)) continue;
      const p = path.join("/tmp", f);
      if (now - fs.statSync(p).mtimeMs > 10 * 60 * 1000) fs.unlinkSync(p);
    }
  } catch (e) {}
}

// ---------- Черга дій однієї людини ----------
// Дії однієї людини виконуються по черзі, тому швидкі натискання не збивають одна одну
const queues = new Map();
function runSerial(key, fn) {
  const prev = queues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(key, next);
  next.finally(() => {
    if (queues.get(key) === next) queues.delete(key);
  }).catch(() => {});
  return next;
}

// Telegram іноді присилає те саме оновлення вдруге; такі дублі пропускаємо
const seenUpdates = new Map();
function isDuplicate(updateId) {
  if (updateId === undefined) return false;
  const now = Date.now();
  for (const [k, v] of seenUpdates) if (now - v > 10 * 60 * 1000) seenUpdates.delete(k);
  if (seenUpdates.has(updateId)) return true;
  seenUpdates.set(updateId, now);
  return false;
}


// ---------- Supabase ----------
const sbHeaders = {
  apikey: SB_KEY,
  "Content-Type": "application/json",
  // Старий ключ (eyJ...) це JWT і потребує Bearer. Новий (sb_secret_...) ні.
  ...(SB_KEY && SB_KEY.startsWith("eyJ")
    ? { Authorization: `Bearer ${SB_KEY}` }
    : {}),
};

// Запасна пам'ять на випадок, якщо база даних недоступна
const mem = new Map();

async function getState(userId) {
  const local = mem.get(userId);
  // Якщо останній запис у базу не вдався, віримо пам'яті
  if (local && local.dirty) return local.data;
  try {
    const r = await netFetch(
      `${SB_URL}/rest/v1/users?user_id=eq.${userId}&select=*`,
      { headers: sbHeaders }
    );
    const rows = await r.json();
    if (!r.ok) {
      console.error("Supabase GET error:", r.status, JSON.stringify(rows));
      return local ? local.data : {};
    }
    if (Array.isArray(rows) && rows[0]) return rows[0];
    return local ? local.data : {};
  } catch (e) {
    console.error("Supabase GET exception:", e);
    return local ? local.data : {};
  }
}

// Зберігає стан у базу і в пам'ять. Повертає true, якщо база прийняла запис.
async function saveState(userId, fields) {
  const prev = (mem.get(userId) || {}).data || {};
  const data = { ...prev, ...fields };
  let ok = false;
  try {
    const r = await netFetch(`${SB_URL}/rest/v1/users?on_conflict=user_id`, {
      method: "POST",
      headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({ user_id: userId, ...fields }),
    });
    ok = r.ok;
    if (!r.ok) console.error("Supabase SAVE error:", r.status, await r.text());
  } catch (e) {
    console.error("Supabase SAVE exception:", e);
  }
  mem.set(userId, { data, dirty: !ok });
  return ok;
}

// Додаткові налаштування користувача зберігаються в колонці opts (текст із JSON)
function parseOpts(st) {
  try {
    return JSON.parse((st && st.opts) || "{}") || {};
  } catch (e) {
    return {};
  }
}

async function patchOpts(userId, fn) {
  const st = await getState(userId);
  const o = parseOpts(st);
  const next = fn(o) || o;
  const ok = await saveState(userId, { opts: JSON.stringify(next) });
  return { opts: next, ok };
}

async function setTmp(userId, tmp) {
  await patchOpts(userId, (o) => {
    o.tmp = tmp;
    return o;
  });
}

const EMOJI_RE = /\p{Extended_Pictographic}\uFE0F?(?:\u200D\p{Extended_Pictographic}\uFE0F?)*/gu;
const stickerFormat = (sk) => (sk.is_video ? "video" : sk.is_animated ? "animated" : "static");

async function debugSupabase(userId) {
  const keyType = !SB_KEY
    ? "НЕМАЄ"
    : SB_KEY.startsWith("eyJ")
    ? "старий JWT-ключ"
    : SB_KEY.startsWith("sb_secret_")
    ? "новий secret-ключ"
    : SB_KEY.startsWith("sb_publishable_")
    ? "publishable (НЕ ПІДХОДИТЬ, потрібен secret/service_role)"
    : "невідомий формат";
  const lines = [
    `SUPABASE_URL: ${SB_URL ? "є" : "НЕМАЄ"}`,
    `SUPABASE_KEY: ${keyType}`,
  ];

  try {
    const g = await netFetch(
      `${SB_URL}/rest/v1/users?user_id=eq.${userId}&select=*`,
      { headers: sbHeaders }
    );
    lines.push(`Читання: ${g.status} ${(await g.text()).slice(0, 250)}`);
  } catch (e) {
    lines.push(`Читання: помилка з'єднання ${e.message}`);
  }

  try {
    const w = await netFetch(`${SB_URL}/rest/v1/users?on_conflict=user_id`, {
      method: "POST",
      headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({ user_id: userId }),
    });
    lines.push(`Запис: ${w.status} ${(await w.text()).slice(0, 250)}`);
  } catch (e) {
    lines.push(`Запис: помилка з'єднання ${e.message}`);
  }

  for (const t of ["users", "packs"]) {
    try {
      const a = await netFetch(`${SB_URL}/rest/v1/${t}?select=*&limit=1`, { headers: sbHeaders });
      lines.push(`${t}: ${a.status} ${a.ok ? "ок" : (await a.text()).slice(0, 200)}`);
    } catch (e) {
      lines.push(`${t}: помилка з'єднання ${e.message}`);
    }
  }

  return lines.join("\n");
}


// ---------- Список дозволених користувачів ----------
async function isAllowed(userId) {
  try {
    const r = await netFetch(
      `${SB_URL}/rest/v1/allowed_users?user_id=eq.${userId}&select=user_id`,
      { headers: sbHeaders }
    );
    const rows = await r.json();
    if (!r.ok) {
      console.error("allowed_users GET error:", r.status, JSON.stringify(rows));
      return false;
    }
    return Array.isArray(rows) && rows.length > 0;
  } catch (e) {
    console.error("allowed_users GET exception:", e);
    return false;
  }
}

async function addAllowed(id) {
  try {
    const r = await netFetch(`${SB_URL}/rest/v1/allowed_users?on_conflict=user_id`, {
      method: "POST",
      headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({ user_id: Number(id) }),
    });
    if (r.ok) return { ok: true };
    const t = await r.text();
    console.error("allowed_users ADD error:", r.status, t);
    return { ok: false, info: `${r.status} ${t.slice(0, 300)}` };
  } catch (e) {
    console.error("allowed_users ADD exception:", e);
    return { ok: false, info: `помилка з'єднання: ${e.message}` };
  }
}

async function removeAllowed(id) {
  try {
    const r = await netFetch(`${SB_URL}/rest/v1/allowed_users?user_id=eq.${Number(id)}`, {
      method: "DELETE",
      headers: sbHeaders,
    });
    if (r.ok) return { ok: true };
    const t = await r.text();
    console.error("allowed_users DEL error:", r.status, t);
    return { ok: false, info: `${r.status} ${t.slice(0, 300)}` };
  } catch (e) {
    console.error("allowed_users DEL exception:", e);
    return { ok: false, info: `помилка з'єднання: ${e.message}` };
  }
}

async function listAllowed() {
  try {
    const r = await netFetch(
      `${SB_URL}/rest/v1/allowed_users?select=user_id&order=added_at.asc`,
      { headers: sbHeaders }
    );
    const rows = await r.json();
    if (!r.ok || !Array.isArray(rows)) return null;
    return rows.map((x) => x.user_id);
  } catch (e) {
    return null;
  }
}


// ---------- Набори користувача (таблиця packs) ----------
const makePackName = (ts, userId) => `p${ts}u${userId}_by_${BOT_USERNAME}`;
// Кожна нова назва набору унікальна, навіть якщо їх створюють у ту саму мілісекунду
let lastTs = 0;
const newTs = () => {
  lastTs = Math.max(Date.now(), lastTs + 1);
  return lastTs.toString(36);
};
const tsOf = (name) => ((name || "").match(/^p([0-9a-z]+)u\d+_by_/i) || [])[1];
const byRe = new RegExp(`_by_${BOT_USERNAME}$`, "i");
const shortName = (name) => String(name || "").replace(byRe, "");

// Короткий ідентифікатор набору для кнопок (ліміт Telegram: 64 байти в callback_data)
const packIdOf = (name) =>
  tsOf(name) || "h" + crypto.createHash("sha1").update(String(name)).digest("hex").slice(0, 10);

async function sbJson(path, opts = {}) {
  try {
    const r = await netFetch(`${SB_URL}/rest/v1/${path}`, { headers: sbHeaders, ...opts }, 20000, 3);
    if (!r.ok) {
      console.error("Supabase error:", path, r.status, await r.text());
      return null;
    }
    const t = await r.text();
    return t ? JSON.parse(t) : [];
  } catch (e) {
    console.error("Supabase exception:", path, e);
    return null;
  }
}

async function recordPack(row) {
  const res = await sbJson("packs?on_conflict=pack_name", {
    method: "POST",
    headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify(row),
  });
  return res !== null;
}

const listPacks = (userId, limit = 50) =>
  sbJson(`packs?user_id=eq.${userId}&select=*&order=created_at.desc&limit=${limit}`);

async function getPackRow(userId, name) {
  const rows = await sbJson(
    `packs?user_id=eq.${userId}&pack_name=eq.${encodeURIComponent(name)}&select=*`
  );
  return (rows && rows[0]) || null;
}

async function resolvePackName(userId, id) {
  if (/^h[0-9a-f]{10}$/.test(id || "")) {
    const rows = (await listPacks(userId, 200)) || [];
    const row = rows.find((r) => packIdOf(r.pack_name) === id);
    return row ? row.pack_name : null;
  }
  return makePackName(id, userId);
}

const deletePackRow = (name) =>
  sbJson(`packs?pack_name=eq.${encodeURIComponent(name)}`, { method: "DELETE" });

const updatePackRow = (name, fields) =>
  sbJson(`packs?pack_name=eq.${encodeURIComponent(name)}`, {
    method: "PATCH",
    body: JSON.stringify(fields),
  });

// Набір записується в список лише після того, як він справді створений
async function recordCreated(userId, st) {
  await recordPack({
    pack_name: st.pack_name,
    user_id: userId,
    title: st.title,
    kind: st.kind,
    variant: st.variant,
  });
  await touchPack(userId, st.pack_name);
}

// Запам'ятовуємо, коли набором користувались востаннє (для сортування списку)
async function touchPack(userId, name) {
  await patchOpts(userId, (o) => {
    o.used = o.used || {};
    o.used[name] = Date.now();
    const keys = Object.keys(o.used);
    if (keys.length > 200) {
      keys
        .sort((a, b) => o.used[a] - o.used[b])
        .slice(0, keys.length - 200)
        .forEach((k) => delete o.used[k]);
    }
    return o;
  });
}

function setLink(st) {
  const base = st.kind === "emoji" ? "addemoji" : "addstickers";
  return `https://t.me/${base}/${st.pack_name}`;
}

// ---------- Посилання на пакунок ----------
// Вихід: { base: "addstickers"|"addemoji"|null, name } або null
function parseSetRef(text) {
  const s = String(text || "").trim();
  const m = s.match(/(?:t\.me|telegram\.me)\/(addstickers|addemoji)\/([A-Za-z0-9_]+)/i);
  if (m) return { base: m[1].toLowerCase(), name: m[2] };
  if (/^[A-Za-z][A-Za-z0-9_]{2,63}$/.test(s)) return { base: null, name: s };
  return null;
}

// Перевірка власного посилання для нового пакунку.
// Приймає і коротку назву, і повне посилання разом із t.me
function checkLinkInput(text) {
  let s = String(text || "").trim();
  const m = s.match(/(?:t\.me|telegram\.me)\/(?:addstickers|addemoji)\/([^\s/?#]+)/i);
  if (m) s = m[1];
  s = s.replace(byRe, "");
  if (!s) return { ok: false, why: "empty" };
  if (!/^[A-Za-z]/.test(s)) return { ok: false, why: "start" };
  if (!/^[A-Za-z0-9_]+$/.test(s)) return { ok: false, why: "chars" };
  if (/__/.test(s) || /_$/.test(s)) return { ok: false, why: "underscore" };
  if (s.length < 3) return { ok: false, why: "short" };
  const full = `${s}_by_${BOT_USERNAME}`;
  if (full.length > 64) return { ok: false, why: "long", max: 64 - `_by_${BOT_USERNAME}`.length };
  return { ok: true, name: full, short: s };
}

function linkProblem(c) {
  if (c.why === "start") return L("Посилання має починатись з літери (латиниця).", "The link must start with a letter (a–z).");
  if (c.why === "chars") return L("Можна лише латиницю, цифри та «_».", "Only Latin letters, digits and “_” are allowed.");
  if (c.why === "underscore") return L("Не став «_» двічі поспіль чи в кінці.", "No double underscores and no underscore at the end.");
  if (c.why === "short") return L("Закоротке, потрібно хоча б 3 символи.", "Too short, use at least 3 characters.");
  if (c.why === "long") return L(`Задовге, максимум ${c.max} символів.`, `Too long, max ${c.max} characters.`);
  return L("Надішли посилання текстом.", "Send the link as text.");
}



function mainMenu() {
  return {
    inline_keyboard: [
      [
        { text: L("🖼 Наліпки", "🖼 Stickers"), callback_data: "mn:sticker" },
        { text: L("😀 Емоджі", "😀 Emoji"), callback_data: "mn:emoji" },
      ],
      [{ text: L("📚 Мої пакунки", "📚 My packs"), callback_data: "my:list" }],
      [{ text: L("📥 Скопіювати пакунок", "📥 Copy a pack"), callback_data: "cl:start" }],
      [{ text: L("📤 Наліпка у файл", "📤 Sticker to file"), callback_data: "ex:start" }],
    ],
  };
}
const EXTRA_COMMANDS = [
  ["effects", "Ефекти", "Effects"],
  ["stickers", "Меню наліпок", "Stickers menu"],
  ["emojis", "Меню емоджі", "Emoji menu"],
];
const EXTRA_HELP_UK =
  "/effects — ефекти (окремо для наліпок і емоджі): обводка, фон, форма, обрізка, нарізка, швидкість\n" +
  "/stickers, /emojis — меню з ефектами\n";
const EXTRA_HELP_EN =
  "/effects — effects (for stickers and emoji separately): outline, background, shape, crop, slicing, speed\n" +
  "/stickers, /emojis — menus with effects\n";
const ADMIN_HELP = () =>
  L(
    "\n\nКоманди адміністратора:\n/adduser 123456789 — дати доступ\n/removeuser 123456789 — забрати доступ\n/users — хто має доступ\n/debug — перевірка бази",
    "\n\nAdmin commands:\n/adduser 123456789 — grant access\n/removeuser 123456789 — revoke access\n/users — who has access\n/debug — database check"
  );
const getFx = (st) => fxOf(st);

// ---------- Кнопки і тексти ----------
const btnCancel = () => [{ text: L("❌ Скасувати", "❌ Cancel"), callback_data: "cx:go" }];

function stickerTypes() {
  return {
    inline_keyboard: [
      [
        { text: L("🎞 Анімовані", "🎞 Animated"), callback_data: "t:sticker:video" },
        { text: L("🖼 Звичайні", "🖼 Regular"), callback_data: "t:sticker:static" },
      ],
      [{ text: L("🔀 Змішані (обидва типи)", "🔀 Mixed (both types)"), callback_data: "t:sticker:mixed" }],
    ],
  };
}

function emojiTypes() {
  return {
    inline_keyboard: [
      [{ text: L("🎨 Адаптивні (міняють колір)", "🎨 Adaptive (change color)"), callback_data: "t:emoji:adaptive" }],
      [{ text: L("😀 Звичайні", "😀 Regular"), callback_data: "t:emoji:mixed" }],
    ],
  };
}

function labelOf(kind, variant) {
  const k = `${kind}:${variant}`;
  const M = {
    "sticker:static": L("звичайні наліпки", "regular stickers"),
    "sticker:video": L("анімовані наліпки", "animated stickers"),
    "sticker:mixed": L("змішані наліпки", "mixed stickers"),
    "emoji:static": L("звичайні емоджі", "regular emoji"),
    "emoji:adaptive": L("адаптивні емоджі", "adaptive emoji"),
    "emoji:video": L("анімовані емоджі", "animated emoji"),
    "emoji:mixed": L("звичайні емоджі", "regular emoji"),
  };
  return M[k] || "";
}

const VALID_TYPES = [
  "sticker:static", "sticker:video", "sticker:mixed",
  "emoji:static", "emoji:adaptive", "emoji:video", "emoji:mixed",
];

function whatToSend(kind, variant) {
  const k = `${kind}:${variant}`;
  const M = {
    "sticker:static": L(
      "Надсилай картинки. Для прозорого фону бери «Файл» (скріпка → Файл).",
      "Send images. For a transparent background, send them as a File (clip → File)."
    ),
    "sticker:video": L(
      "Надсилай відео чи GIF. Беру перші 3 секунди, без звуку.",
      "Send videos or GIFs. I use the first 3 seconds, no sound."
    ),
    "sticker:mixed": L(
      "Надсилай що хочеш: картинки стануть звичайними наліпками, відео й GIF анімованими (перші 3 с).",
      "Send anything: images become regular stickers, videos and GIFs become animated (first 3 s)."
    ),
    "emoji:static": L(
      "Надсилай картинки, вони стануть квадратними 100×100. Для прозорості бери «Файл».",
      "Send images, they'll become square 100×100. For transparency send as a File."
    ),
    "emoji:adaptive": L(
      "Надсилай фото, картинки, відео, GIF чи готові наліпки та емоджі. Усе стане однотонним силуетом, який підлаштується під колір тексту. Найкраще виходять прості іконки на прозорому тлі.",
      "Send photos, images, videos, GIFs, stickers or emoji. Everything becomes a one-color silhouette that matches the text color. Simple icons on transparent backgrounds work best."
    ),
    "emoji:video": L(
      "Надсилай відео чи GIF. Беру перші 3 секунди, без звуку, 100×100.",
      "Send videos or GIFs. I use the first 3 seconds, no sound, 100×100."
    ),
    "emoji:mixed": L(
      "Надсилай що хочеш: картинки, відео, GIF, кастомні емоджі чи звичайні наліпки. Усе стане емоджі 100×100.",
      "Send anything: images, videos, GIFs, custom emoji or regular stickers. Everything becomes a 100×100 emoji."
    ),
  };
  return M[k] || "";
}

const DONE_HINT = () => L("Щоб закінчити, натисни /done.", "To finish, press /done.");

function commandList(lang) {
  const uk = lang === "uk";
  const base = [
    ["start", uk ? "Почати" : "Start"],
    ["newsticker", uk ? "Створити пакунок стікерів" : "Create a sticker pack"],
    ["newemoji", uk ? "Створити пакунок емоджі" : "Create an emoji pack"],
    ["packs", uk ? "Мої пакунки" : "My packs"],
    ["clonepack", uk ? "Скопіювати пакунок" : "Copy a pack"],
    ["extract", uk ? "Наліпка у файл" : "Sticker to file"],
    ["setemoji", uk ? "Емоджі для всіх наліпок" : "Emoji for all stickers"],
    ["settings", uk ? "Налаштування" : "Settings"],
    ["lang", uk ? "Мова" : "Language"],
    ["report", uk ? "Поскаржитись на пакунок" : "Report a pack"],
    ["done", uk ? "Завершити" : "Finish"],
    ["cancel", uk ? "Скасувати" : "Cancel"],
    ["help", uk ? "Допомога" : "Help"],
  ];
  return base
    .concat(EXTRA_COMMANDS.map(([c, u, e]) => [c, uk ? u : e]))
    .map(([command, description]) => ({ command, description }));
}

function helpText(isAdmin) {
  return (
    L(
      "Я роблю наліпки та кастомні емоджі 🙂\n\n" +
        "/newsticker — створити пакунок стікерів\n" +
        "/newemoji — створити пакунок емоджі\n" +
        "/packs — мої пакунки: додати, видалити елемент, перейменувати, обкладинка, порядок, копія, видалення\n" +
        "/clonepack — скопіювати пакунок за посиланням чи наліпкою\n" +
        "/extract — наліпка у файл (PNG, GIF, WEBM, TGS)\n" +
        "/setemoji 😎 — емоджі для всіх нових наліпок поточного пакунку\n" +
        EXTRA_HELP_UK +
        "/settings — вигляд і порядок списку, мова\n" +
        "/lang — змінити мову\n" +
        "/report — поскаржитись на пакунок\n" +
        "/done — завершити, /cancel — скасувати\n" +
        "/id — мій Telegram ID\n\n" +
        "Як це працює: обираєш тип, пишеш назву й посилання, надсилаєш файли, і кожен потрапляє в пакунок. Емоджі до файлу можна дописати в підпису; підпис до альбому діє на всі файли альбому.",
      "I make stickers and custom emoji 🙂\n\n" +
        "/newsticker — create a sticker pack\n" +
        "/newemoji — create an emoji pack\n" +
        "/packs — my packs: add, delete an item, rename, cover, order, copy, delete\n" +
        "/clonepack — copy a pack by link or sticker\n" +
        "/extract — sticker to file (PNG, GIF, WEBM, TGS)\n" +
        "/setemoji 😎 — emoji for all new stickers of the current pack\n" +
        EXTRA_HELP_EN +
        "/settings — list view and order, language\n" +
        "/lang — change language\n" +
        "/report — report a pack\n" +
        "/done — finish, /cancel — cancel\n" +
        "/id — my Telegram ID\n\n" +
        "How it works: pick a type, write a title and a link, send files, and each one goes into the pack. Add an emoji in the caption; an album caption applies to the whole album."
    ) + (isAdmin ? ADMIN_HELP() : "")
  );
}


// ---------- Обробка зображень ----------
// mode: "auto" (як є), "alpha" (форма з прозорості), "luma" (видно темні пікселі)
async function toAdaptive(buf, opts = {}) {
  // Робимо з картинки білий силует: колір потім підставить сам Telegram
  const { data, info } = await sharp(buf)
    .resize(100, 100, { fit: "inside" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let mode = opts.mode || "auto";
  if (mode === "auto") {
    let hasAlpha = false;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 250) {
        hasAlpha = true;
        break;
      }
    }
    mode = hasAlpha ? "alpha" : "luma";
  }

  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 4) {
    let alpha = data[i + 3];
    if (mode === "luma") {
      // Немає прозорості: видно темні пікселі (або світлі, якщо увімкнено інверсію)
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const k = Math.max(0, Math.min(255, opts.invert ? lum : 255 - lum));
      alpha = Math.round((alpha * k) / 255);
    }
    out[i] = 255;
    out[i + 1] = 255;
    out[i + 2] = 255;
    out[i + 3] = alpha;
  }

  return sharp(out, {
    raw: { width: info.width, height: info.height, channels: 4 },
  })
    .resize(100, 100, { fit: "contain", background: TRANSPARENT })
    .png()
    .toBuffer();
}

// ---------- Ефекти для картинок (прості піксельні перетворення) ----------
const FX_DEFAULT = {
  outline: false,
  outlineColor: "white",
  outlineWidth: "mid",
  removeBg: false,
  trim: false,
  crop: "off",
  shape: "none",
  scale: 100,
  speed: 1,
  reverse: false,
  start: 0,
  chroma: false,
  grid: "off",
  invert: false,
};

// Налаштування ефектів окремо для наліпок (fxs) і емоджі (fxe)
const fxOf = (st, kind) => {
  const o = parseOpts(st);
  const k = (kind || st.kind) === "emoji" ? "fxe" : "fxs";
  return { ...FX_DEFAULT, ...(o[k] || o.fx || {}) };
};

const hasImageFx = (fx) =>
  !!(fx.outline || fx.removeBg || fx.trim || fx.crop !== "off" || fx.shape !== "none" || (fx.scale && fx.scale < 100));

async function hasTransparency(buf) {
  const { data } = await sharp(buf)
    .resize(64, 64, { fit: "inside" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 250) return true;
  }
  return false;
}

function colorDist(d, i, r, g, b) {
  const dr = d[i] - r;
  const dg = d[i + 1] - g;
  const db = d[i + 2] - b;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

// Прибирає однотонний фон, який стикається з краєм картинки
function removeSolidBackground(img, tol = 38) {
  const { data, width: w, height: h } = img;
  const cs = [0, (w - 1) * 4, (h - 1) * w * 4, ((h - 1) * w + (w - 1)) * 4];
  let r = 0, g = 0, b = 0;
  for (const c of cs) {
    // кут уже прозорий: фон прибрано
    if (data[c + 3] < 20) return img;
    r += data[c];
    g += data[c + 1];
    b += data[c + 2];
  }
  r /= 4; g /= 4; b /= 4;
  // кути мають бути одного кольору, інакше фон не однотонний
  for (const c of cs) {
    if (colorDist(data, c, r, g, b) > 40) return img;
  }

  const marked = new Uint8Array(w * h);
  const stack = [];
  const tryPush = (x, y) => {
    const p = y * w + x;
    if (marked[p]) return;
    if (colorDist(data, p * 4, r, g, b) <= tol) {
      marked[p] = 1;
      stack.push(p);
    }
  };
  for (let x = 0; x < w; x++) { tryPush(x, 0); tryPush(x, h - 1); }
  for (let y = 0; y < h; y++) { tryPush(0, y); tryPush(w - 1, y); }
  while (stack.length) {
    const p = stack.pop();
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0) tryPush(x - 1, y);
    if (x < w - 1) tryPush(x + 1, y);
    if (y > 0) tryPush(x, y - 1);
    if (y < h - 1) tryPush(x, y + 1);
  }

  const out = Buffer.from(data);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (marked[p]) {
        out[p * 4 + 3] = 0;
        continue;
      }
      // м'який край: пікселі поруч із прибраним фоном стають напівпрозорими
      let near = false;
      for (let dy = -1; dy <= 1 && !near; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h && marked[yy * w + xx]) {
            near = true;
            break;
          }
        }
      }
      if (near) {
        const d = colorDist(data, p * 4, r, g, b);
        const k = Math.max(0, Math.min(1, (d - tol) / tol));
        out[p * 4 + 3] = Math.round(data[p * 4 + 3] * k);
      }
    }
  }
  return { data: out, width: w, height: h };
}

// Обрізає прозорі краї
function trimTransparent(img, thr = 10) {
  const { data, width: w, height: h } = img;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > thr) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return img;
  const nw = x1 - x0 + 1;
  const nh = y1 - y0 + 1;
  if (nw === w && nh === h) return img;
  const out = Buffer.alloc(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    data.copy(out, y * nw * 4, ((y0 + y) * w + x0) * 4, ((y0 + y) * w + x0 + nw) * 4);
  }
  return { data: out, width: nw, height: nh };
}

// Квадратна обрізка по центру
function squareCrop(img) {
  const { data, width: w, height: h } = img;
  const s = Math.min(w, h);
  if (w === h) return img;
  const ox = Math.floor((w - s) / 2);
  const oy = Math.floor((h - s) / 2);
  const out = Buffer.alloc(s * s * 4);
  for (let y = 0; y < s; y++) {
    data.copy(out, y * s * 4, ((oy + y) * w + ox) * 4, ((oy + y) * w + ox + s) * 4);
  }
  return { data: out, width: s, height: s };
}

// ---------- Фігури (u, v від -1 до 1) ----------
function pointInPolygon(poly, u, v) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > v !== yj > v && u < ((xj - xi) * (v - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const STAR_POLY = Array.from({ length: 10 }, (_, k) => {
  const a = -Math.PI / 2 + (k * Math.PI) / 5;
  const r = k % 2 === 0 ? 1 : 0.42;
  return [r * Math.cos(a), r * Math.sin(a)];
});
const HEX_POLY = Array.from({ length: 6 }, (_, k) => {
  const a = -Math.PI / 2 + (k * Math.PI) / 3;
  return [Math.cos(a), Math.sin(a)];
});

const heartIn = (x, y) => (x * x + y * y - 1) ** 3 - x * x * y ** 3 <= 0;
// Розміри серця рахуємо один раз, щоб воно заповнювало квадрат
const HEART = (() => {
  let x0 = 9, x1 = -9, y0 = 9, y1 = -9;
  for (let x = -2; x <= 2; x += 0.01) {
    for (let y = -2; y <= 2; y += 0.01) {
      if (heartIn(x, y)) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, s: Math.max(x1 - x0, y1 - y0) / 2 };
})();

const SHAPE_TEST = {
  circle: (u, v) => u * u + v * v <= 1,
  diamond: (u, v) => Math.abs(u) + Math.abs(v) <= 1,
  heart: (u, v) => heartIn(u * HEART.s + HEART.cx, HEART.cy - v * HEART.s),
  star: (u, v) => pointInPolygon(STAR_POLY, u, v),
  hexagon: (u, v) => pointInPolygon(HEX_POLY, u, v),
};

// Накладає форму на картинку (для всіх, крім заокруглення, картинка має бути квадратною)
function applyShapeMask(img, shape) {
  const { data, width: w, height: h } = img;
  const out = Buffer.from(data);

  if (shape === "rounded") {
    const rad = Math.max(2, Math.round(Math.min(w, h) * 0.2));
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = Math.max(rad - x - 0.5, x + 0.5 - (w - rad), 0);
        const dy = Math.max(rad - y - 0.5, y + 0.5 - (h - rad), 0);
        const cover = Math.max(0, Math.min(1, rad - Math.sqrt(dx * dx + dy * dy) + 0.5));
        if (cover < 1) out[(y * w + x) * 4 + 3] = Math.round(out[(y * w + x) * 4 + 3] * cover);
      }
    }
    return { data: out, width: w, height: h };
  }

  const test = SHAPE_TEST[shape];
  if (!test) return img;
  const S = 3; // згладжування країв: 3×3 точки на піксель
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let hit = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const u = ((x + (sx + 0.5) / S) / w) * 2 - 1;
          const v = ((y + (sy + 0.5) / S) / h) * 2 - 1;
          if (test(u, v)) hit++;
        }
      }
      if (hit < S * S) {
        const i = (y * w + x) * 4;
        out[i + 3] = Math.round((out[i + 3] * hit) / (S * S));
      }
    }
  }
  return { data: out, width: w, height: h };
}

const OUTLINE_COLORS = {
  white: [255, 255, 255],
  black: [0, 0, 0],
  pink: [255, 105, 180],
  blue: [30, 144, 255],
  purple: [148, 0, 211],
  red: [230, 30, 50],
  yellow: [255, 214, 10],
  green: [50, 205, 50],
};
const OUTLINE_PAD = {
  sticker: { thin: 6, mid: 10, thick: 16 },
  emoji: { thin: 2, mid: 3, thick: 5 },
};

// Кольорова обводка навколо силуету
function addOutline(img, radius, color = [255, 255, 255]) {
  const { data, width: w, height: h } = img;
  const offs = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy <= radius * radius) offs.push([dx, dy]);
    }
  }
  const out = Buffer.from(data);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = data[i + 3];
      if (a === 255) continue;
      let oa = 0;
      for (const [dx, dy] of offs) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const na = data[(yy * w + xx) * 4 + 3];
        if (na > oa) {
          oa = na;
          if (oa === 255) break;
        }
      }
      if (oa <= a) continue;
      // оригінал поверх шару обводки
      const A = a + oa * (1 - a / 255);
      for (let c = 0; c < 3; c++) {
        out[i + c] = Math.round((data[i + c] * a + color[c] * oa * (1 - a / 255)) / A);
      }
      out[i + 3] = Math.round(A);
    }
  }
  return { data: out, width: w, height: h };
}

async function resizeRaw(img, w, h) {
  const { data, info } = await sharp(img.data, {
    raw: { width: img.width, height: img.height, channels: 4 },
  })
    .resize(w, h, { fit: "fill" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

function placeCentered(img, T) {
  const canvas = Buffer.alloc(T * T * 4);
  const ox = Math.floor((T - img.width) / 2);
  const oy = Math.floor((T - img.height) / 2);
  for (let y = 0; y < img.height; y++) {
    img.data.copy(canvas, ((oy + y) * T + ox) * 4, y * img.width * 4, (y + 1) * img.width * 4);
  }
  return { data: canvas, width: T, height: T };
}

// target: 512 для наліпок, 100 для емоджі. Повертає PNG
async function processImageFx(buf, target, fx, isEmoji) {
  const { data, info } = await sharp(buf)
    .rotate()
    .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let img = { data, width: info.width, height: info.height };

  if (fx.removeBg) img = removeSolidBackground(img);
  const crop = fx.crop === "off" && fx.trim ? "trim" : fx.crop;
  if (crop === "trim" || fx.removeBg) img = trimTransparent(img);
  const shape = fx.shape || "none";
  const rectShape = shape === "none" || shape === "rounded";
  if (crop === "square" || !rectShape) img = squareCrop(img);

  const pad = fx.outline ? OUTLINE_PAD[isEmoji ? "emoji" : "sticker"][fx.outlineWidth || "mid"] : 0;
  const scalePct = fx.scale || 100;
  const box = Math.max(4, Math.round(((target - 2 * pad) * scalePct) / 100));
  const scale = Math.min(box / img.width, box / img.height);
  const nw = Math.max(1, Math.round(img.width * scale));
  const nh = Math.max(1, Math.round(img.height * scale));
  img = await resizeRaw(img, nw, nh);

  if (shape !== "none") img = applyShapeMask(img, shape);
  if (fx.outline || scalePct < 100 || isEmoji) img = placeCentered(img, target);
  if (fx.outline) {
    img = addOutline(img, Math.max(1, pad - 1), OUTLINE_COLORS[fx.outlineColor] || OUTLINE_COLORS.white);
  }

  return sharp(img.data, {
    raw: { width: img.width, height: img.height, channels: 4 },
  })
    .png()
    .toBuffer();
}

// ---------- Обробка відео (ffmpeg) ----------
function getFfmpeg() {
  if (!ffmpegPath) throw new Error(L("ffmpeg недоступний на сервері.", "ffmpeg is unavailable on the server."));
  const dest = "/tmp/ffmpeg";
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(ffmpegPath, dest);
    fs.chmodSync(dest, 0o755);
  }
  return dest;
}

const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const WHITE = "lutrgb=r=255:g=255:b=255";

// Чи є прозорість у першому кадрі: true / false, або null, якщо не вдалося прочитати
async function videoHasAlpha(ff, input, decoderArgs) {
  try {
    const { stdout } = await execFileP(
      ff,
      [
        "-v", "error",
        ...decoderArgs,
        "-i", input,
        "-frames:v", "1",
        "-vf", "scale=64:64",
        "-f", "rawvideo",
        "-pix_fmt", "rgba",
        "pipe:1",
      ],
      { encoding: "buffer", timeout: 20000, maxBuffer: 10 * 1024 * 1024 }
    );
    for (let i = 3; i < stdout.length; i += 4) {
      if (stdout[i] < 250) return true;
    }
    return stdout.length > 0 ? false : null;
  } catch (e) {
    return null;
  }
}

// adaptive = true: перетворюємо відео на білий силует, колір підставить Telegram
// fx: { speed, reverse, start, chroma }, extra: { crop: {cols, rows, c, r}, maxBytes }
async function toWebm(buf, isEmoji, adaptive = false, fx = {}, extra = {}) {
  const ff = getFfmpeg();
  const id = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const input = path.join("/tmp", `in_${id}`);
  const output = path.join("/tmp", `out_${id}.webm`);
  fs.writeFileSync(input, buf);

  const speed = fx.speed || 1;
  const reverse = !!fx.reverse;
  let start = fx.start || 0;
  const chroma = !!fx.chroma;
  const crop = extra.crop;
  const maxBytes = extra.maxBytes || 256 * 1024;
  // Скільки секунд вхідного відео читаємо, щоб вийшло 3 секунди результату
  const readSeconds = Math.min(reverse ? 6 : 12, 3 * speed);

  // WEBM з прозорістю треба читати декодером libvpx
  let decoderArgs = buf.subarray(0, 4).equals(WEBM_MAGIC) ? ["-c:v", "libvpx-vp9"] : [];

  let silhouette = "";
  if (adaptive) {
    let hasAlpha = chroma ? true : await videoHasAlpha(ff, input, decoderArgs);
    if (!chroma && hasAlpha === null && decoderArgs.length) {
      decoderArgs = [];
      hasAlpha = await videoHasAlpha(ff, input, decoderArgs);
    }
    silhouette = hasAlpha
      ? `${WHITE},`
      : // Немає прозорості: темні пікселі стають непрозорими
        `split[a][b];[a]format=gray,negate[m];[b]${WHITE}[w];[w][m]alphamerge,format=rgba,`;
  }

  const size = isEmoji
    ? "scale=100:100:force_original_aspect_ratio=decrease,pad=100:100:(ow-iw)/2:(oh-ih)/2:color=0x00000000"
    : "scale='if(gt(iw,ih),512,-2)':'if(gt(iw,ih),-2,512)'";

  // Пробуємо від кращої якості до більш стиснутої, поки не влізе в ліміт
  const attempts =
    maxBytes < 100 * 1024
      ? [
          { crf: 45, fps: 20 },
          { crf: 52, fps: 15 },
          { crf: 58, fps: 12 },
          { crf: 63, fps: 10 },
        ]
      : [
          { crf: 34, fps: 30 },
          { crf: 42, fps: 30 },
          { crf: 50, fps: 24 },
          { crf: 58, fps: 20 },
        ];

  const buildArgs = (a, dec, ss) => {
    const pre = [];
    if (reverse) pre.push("reverse");
    if (speed !== 1) pre.push(`setpts=PTS/${speed}`);
    pre.push(`fps=${a.fps}`);
    if (crop) {
      pre.push(
        `crop=iw/${crop.cols}:ih/${crop.rows}:iw/${crop.cols}*${crop.c}:ih/${crop.rows}*${crop.r}`
      );
    }
    if (chroma) pre.push("chromakey=color=0x00ff00:similarity=0.28:blend=0.08");
    return [
      "-y",
      ...(ss > 0 ? ["-ss", String(ss)] : []),
      "-t", String(readSeconds),
      ...dec,
      "-i", input,
      "-t", "3",
      "-an",
      "-vf", `${pre.join(",")},format=rgba,${silhouette}${size}`,
      "-c:v", "libvpx-vp9",
      "-pix_fmt", "yuva420p",
      "-b:v", "0",
      "-crf", String(a.crf),
      "-auto-alt-ref", "0",
      "-row-mt", "1",
      "-deadline", "good",
      "-cpu-used", "5",
      output,
    ];
  };
  const opts = { timeout: 40000, maxBuffer: 20 * 1024 * 1024 };

  const runOnce = async (a) => {
    try {
      await execFileP(ff, buildArgs(a, decoderArgs, start), opts);
    } catch (e) {
      if (decoderArgs.length) {
        decoderArgs = []; // можливо, це не VP9, пробуємо звичайний декодер
        return runOnce(a);
      }
      if (start > 0) {
        start = 0; // відео коротше за вибраний початок
        return runOnce(a);
      }
      throw e;
    }
  };

  try {
    for (const a of attempts) {
      await runOnce(a);
      let out = fs.readFileSync(output);
      if (out.length < 1000 && start > 0) {
        start = 0;
        await runOnce(a);
        out = fs.readFileSync(output);
      }
      if (out.length <= maxBytes) return out;
    }
    throw new Error(
      L(
        `Не вдалося стиснути відео до ${Math.round(maxBytes / 1024)} КБ. Спробуй коротше або простіше.`,
        `Couldn't compress the video to ${Math.round(maxBytes / 1024)} KB. Try a shorter or simpler one.`
      )
    );
  } finally {
    for (const f of [input, output]) {
      try { fs.unlinkSync(f); } catch (e) {}
    }
  }
}

// WEBM-наліпка в GIF (для команди «Витягнути файл»)
async function webmToGif(buf) {
  const ff = getFfmpeg();
  const id = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const input = path.join("/tmp", `in_${id}`);
  const output = path.join("/tmp", `out_${id}.gif`);
  fs.writeFileSync(input, buf);
  let dec = buf.subarray(0, 4).equals(WEBM_MAGIC) ? ["-c:v", "libvpx-vp9"] : [];
  const args = (d) => [
    "-y",
    ...d,
    "-i", input,
    "-t", "3",
    "-vf",
    "fps=15,scale=320:-1:flags=lanczos,split[s0][s1];[s0]palettegen=reserve_transparent=1[p];[s1][p]paletteuse=alpha_threshold=128",
    "-loop", "0",
    output,
  ];
  const opts = { timeout: 40000, maxBuffer: 20 * 1024 * 1024 };
  try {
    try {
      await execFileP(ff, args(dec), opts);
    } catch (e) {
      if (!dec.length) throw e;
      await execFileP(ff, args([]), opts);
    }
    return fs.readFileSync(output);
  } finally {
    for (const f of [input, output]) {
      try { fs.unlinkSync(f); } catch (e) {}
    }
  }
}

async function prepare(buf, kind, variant, fx = FX_DEFAULT) {
  if (variant === "video" || variant === "adaptive_video") {
    return {
      buffer: await toWebm(buf, kind === "emoji", variant === "adaptive_video", fx),
      mime: "video/webm",
      filename: "sticker.webm",
    };
  }

  const imgFx = hasImageFx(fx);

  if (kind === "emoji") {
    let out;
    if (variant === "adaptive") {
      // Обводка в білому силуеті не має сенсу, тому її вимикаємо
      const src = imgFx ? await processImageFx(buf, 100, { ...fx, outline: false }, true) : buf;
      const mode = imgFx
        ? fx.removeBg || fx.shape !== "none" || (await hasTransparency(buf))
          ? "alpha"
          : "luma"
        : "auto";
      out = await toAdaptive(src, { mode, invert: fx.invert });
    } else if (imgFx) {
      out = await processImageFx(buf, 100, fx, true);
    } else {
      out = await sharp(buf)
        .resize(100, 100, { fit: "contain", background: TRANSPARENT })
        .png()
        .toBuffer();
    }
    // Емоджі завжди рівно 100×100 (неквадратні картинки вирівнюємо)
    const meta = await sharp(out).metadata();
    if (meta.width !== 100 || meta.height !== 100) {
      out = await sharp(out).resize(100, 100, { fit: "contain", background: TRANSPARENT }).png().toBuffer();
    }
    return { buffer: out, mime: "image/png", filename: "emoji.png" };
  }

  // Звичайна наліпка: WEBP, більша сторона 512, до 512 КБ
  const src = imgFx ? await processImageFx(buf, 512, fx, false) : buf;
  let out;
  for (const q of [90, 75, 60, 40]) {
    out = await sharp(src)
      .resize(512, 512, { fit: "inside" })
      .webp({ quality: q })
      .toBuffer();
    if (out.length <= 500 * 1024) break;
  }
  return { buffer: out, mime: "image/webp", filename: "sticker.webp" };
}


// ---------- Текст на наліпці (мем) ----------
// Шрифт вбудований у код (Roboto Condensed Black, ліцензія Apache 2.0), тому нічого додатково підключати не треба.
const MEME_FONT_B64 = "AAEAAAAPAIAAAwBwR0RFRjJsMOcAAK6MAAABLEdQT1Mj2HJeAACvuAAANHBHU1VCkxWCFgAA5CgAAAA2T1MvMnclAkMAAAF4AAAAYFNUQVRfnUJOAADkYAAAAFpjbWFw0HmSSgAAC6AAAAOEZ2FzcAAIABkAAK6AAAAADGdseWa9lugGAAAUDAAAmaBoZWFkDiIbFAAAAPwAAAA2aGhlYQopDysAAAE0AAAAJGhtdHgSyn/MAAAB2AAACchsb2NhgPJbJQAADyQAAATmbWF4cAKFANEAAAFYAAAAIG5hbWUQEiVeAACtrAAAALJwb3N0/20AZAAArmAAAAAgAAEAAAADA9f8baNWXw889QAbCAAAAAAAxPARLgAAAADnRruC+jz9/Ah+B5MAAAAJAAIAAAAAAAAAAQAAB2z+DAAACIX6PP4oCH4IAAAAAAAAAAAAAAAAAAAAAnIAAQAAAnIAcAAIAF8ABwABAAAAAAAAAAAAAAAAAAMAAQAEBB4DhAADAAAFmgUzAAABHwWaBTMAAAPRAGYCAAAAAgAAAAAAAAAAAIAAAgcAAAAKAAAAAAAAAABHT09HAEAAICEiBgD+AABmB5oCAAAAAJcAAAAABDoFsAAAACAAAwMjAGgB2AAAAh4AZAKKABoEGwAqBBcAVAUlAF0ExQA5ATwALAKZAHUClgA3A7kAGwO2ADYCKAArA18AogJsAHUCev/wBBcAVgQXAJ0EFwA9BBcAMwQXAEIEFwBFBBcAUwQXADwEFwBZBBcAVAJVAHkCPABGA5UANQQhAH0DmwBwA60AJAYiAD0E2AAKBIwAYwSUAEsEfgBjA+gAYwPNAGMEuwBUBOAAYwI+AHQD8wArBHYAYwPVAGMGEgBjBN4AYwTUAE0EmQBjBNQATwSJAGQEaABEBHAAMASfAGAErgAKBfMAIASBAA8EawALBEYAPAIkAGMDFv/2AiQAIwM1ACkDKgAUArgANwO7ADMD9QBbA6sAOQP1ADUD3gBDAqcAFgQPADgD+QBQAhcAWAIL/7UD7QBbAhcAaAXmAF0D+QBRA/MAOQP1AFsD9AA1AsIAWgOfACkCgAAbA/kAUgOuABAE/wAdA6oAFwOxAAgDqgBJAlkAMQIMAK0CWQA9BFUAWQJPAHgEMABiBD4AbAV2AEUD1gAZAg0AdwR7AF4D9QBfBkkAVgMhAH8DtQA9A90AfwZJAFYD0AC0Ay4AfgPLAF0CtAA6ArQAMQK0AFoElgB9A3kAVgJuAIECFABVArQAjgNBAHIDtgBNBOoAbQU4AFgFwwBWA6oATAaMABwDuwA1BNAATwRXAGkEnQCABdQAQgP5ADoD/QBFA/QAOwPyAFgEngA1BR8AMgIvAHMEVQBuBAgALQJuACwE7QBlA/QAUgbHAF8GKQBSAgAAVwJB/9ADvwBIA7MAXgOIADQDoABeAjMAawKjAHcCYQAjA4IAdgMfACUAAPyCA+sAYgTkAGEFOwAfA6gADgVvADUFLQAgBIgAQgc3ADAHJgBiBR8AHgTPAEsEWgBkBTQAFAdpABwEbQBCBMsATwTnADMEagATBfIASwVwAE0E6wB7BrkAXQdbAF0FYAA2BhoAYwRgAGUEawANBsAAaQP8/6gEFABRA/IAbQL3AFEEnAAmBmMAKgOmAD8D8gBRBBsAbgP0ABcFYABtA/IAUQPyAFEDwAApBRkANgRhAFED9ABSBdgAUQaoAFIEwAAyBg0AbQQCAG0DjgAuBZcAcwP8ACoD+f/VA44ALwX6ABoF8gBRA/T/3gPyAFEG4gBcBd0ATwQBAAMGJABPBUcAWgTtABEEEAATBsEAZAXEAFEGLwBUBR8AVAg+AHQHKQBzA5j/4AOqAAgE1QBUA+8AOASRABUDpgAOBNUAVAP0ADsG5wBcBcQAYAbiAFwF3QBPBDMASQPEAFEEWwBkAAD9FQAA/R8AAP4rAAD+HAAA+jwAAPqTBZQATwTQAFEEAQADBFgAZAPuAFsD7ABlA1wAUgR6AGID3QBSCAsAHAbrACoFcgBhBOkAbgTPAGQEeABuBcQAGwUoAEQFpwBjBNIAUQbIAGQE2QBSB00AZAX9AFIF5gBVBL8ASQTUAA8D+AAXBjUAKATlAEQFsAB7BNcAUgTDAFAD+ABUBP4AfgUu/8MENf++BKkAZAQsAG4FqAAzBNAAFwTlAGID9ABSBaIAYwTNAFEG0gBjBhIAbQTWAEAECQBEBAwARwRJACoDRAASBTEADwRUABcDYgCiA2IAogRGAJAFMwBkAxkABwH0AG8B5wBKAiQAYAGnAEkDQwB3A0gAWANHAGADswA9BBsAbwL2AIcD+AB6BZIAegJPAHYCUgBvAjQAUAMeABgEFwBfBuoAZgR0AH4BmAAdArQAOgK0AI4CtAAxArQAQAOSAI0EhgBhAeUAdAHmAE8CDP+5AdgAAANfAKIEnAAKBJwACgQX//AEcAAwAoD/6gTYAAoE2AAKBNgACgTYAAoE2AAKBNgACgSUAEsD6ABjA+gAYwPoAGMD6ABjAj7/kgI+AHQCPv+jAj7/gATeAGME1ABNBNQATQTUAE0E1ABNBNQATQSfAGAEnwBgBJ8AYASfAGAEawALA7sAMwO7ADMDuwAzA7sAMwO7ADEDuwAzA6sAOQPeAEMD3gBDA94AQwPeADICL/+NAi8AcwIv/54CL/97A/kAUQPzADkD8wA5A/MAOQPzADkD8wA5A/kAUgP5AFID+QBSA/kAUgOxAAgDsQAIBNgACgO7ADME2AAKA7sAMwTYAAoDuwAzBJQASwOrADkElABLA6sAOQSUAEsDqwA5BJQASwOrADkEfgAKBIsANQPoAGMD3gBDA+gAYwPeAEMD6ABjA94AQwPoAGMD3gBDA+gAYwPeAEIEuwBUBA8AOAS7AFQEDwA4BLsAVAQPADgEuwBUBA8AOATgAGMD+QBQAj7/ywIv/8YCPv/vAi//6gI+/6sCL/+mAj4AJQIXAB0CPgB0BjEAdAQiAFgD8wArAkH/iwR2AGMD7QBbA9UAYwIXAGgD1QBjAhcAXwPVAGMCrQBoA9UAYwLzAGgE3gBjA/kAUQTeAGMD+QBRBN4AYwP5AFED+f+TBNQATQPzADkE1ABNA/MAOQTUAE0D8wA5BIkAZALCAFoEiQBkAsIAUgSJAGQCwv/iBGgARAOfACkEaABEA58AKQRoAEQDnwApBGgARAOfACkEcAAwAoAAGwRwADACqAAbBJ8AYAP5AFIEnwBgA/kAUgSfAGAD+QBSBJ8AYAP5AFIEnwBgA/kAUgSfAGAD+QBSBfMAIAT/AB0EawALA7EACARrAAsERgA8A6oASQRGADwDqgBJBEYAPAOqAEMD6ABjA+sAYgRoAEQCPgB0Aj7/gAPzACsEhgBhBHYAYwRqABME2AAKBIwAYwPrAGID6ABjBMsATwYSAGME4ABjBNQATQTkAGEEmQBjBJQASwRwADAEgQAPA7sAMwPeAEMD8gBRA/MAOQP1AFsDqwA5A7EACAOqABcD3gAyAvcAUQOfACkCFwBYAi//ewIL/7UEGwBuA7EACAPoAGMEywBPA94AQwPyAFEFOwAfBW8ANQSRABUDpv/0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ABpjeXJsABpncmVrABpsYXRuABoABAAAAAD//wABAAAAAWtlcm4ACAAAAAIAAQAAAAIABjOaAAIACAACAAogJAABAjoABAAAARgEbhzyHPIElB12HSQdTh36Hb4Ewh1gHWAfthz4HWAdYB36HSoGsAcCHoAdPB0MHdIf4B0eB0wdqB4iHcgHhghQCFofEB8QHggeIhz+CPwecgk2HfQecglQHiIJigs0DHYN6B1gDu4QQB3SEa4dYB1gHjQdYB1gHWASQBNWHWAfGhO8FEoUxBUCFcwfBhYuHfQW6BcGF+AeIhlWGYwaYhu8HiIawBsqG0gbkhu8HXYeCB08HnIb1h4iHzQfBh3SHfQfth+2H7YdYB3SHfQdYB1gHfofBh3SHfQc8hv0HPIc8hzyHfod+h6AHXYddh12HXYddh12HU4dvh2+Hb4dvh1gHWAdYB1gHWAd+h36Hfod+h36H+AdqB2oHagdqB2oHagdyB3IHcgdyB8QHggeCB4IHggeCB5yHnIddh2oHXYdqB12HagdTh1OHU4dTh36Hb4dyB2+Hcgdvh3IHb4dyB2+HcgdYB8QHWAdYB1gHWAdYB+2HPgc+Bz4HPgdYB8QHWAfEB1gHxAfEB36Hggd+h4IHfoeCBz+HP4c/h6AHoAdDB/gHnIf4B0eHR4dHh2+HzQdYB1gH7Yfth40HXYdJB80Hb4dYB1gHfodKh1OHoAd0h2oHcgeCB4iHnId9B3IHwYech2+HcgdPB5yHU4f4B5yHWAd0h30HWAddh2oHXYdqB2+HcgdyB3IHdId9B36HggeCB4iHjQech40HnIeNB5yHoAfNB8GHxAfGh80H7Yf4AABARgAAQADAAgACQAiACMAJAAlACYAJwApACoALAAtAC4ALwAwADEAMgAzADUANwA4ADkAOgA7ADwAQgBDAEYARwBJAEwATgBPAFAAUQBTAFUAVwBYAFkAWgBcAIcAowClAKYApwCoAKkAqgCrAKwArQCuAK8AsQCyALMAtAC1ALYAtwC4ALkAugC7ALwAvQC+AL8AwADCAMcAyADJAMwAzQDPANAA0QDUANUA1gDbAN4A6QDqAOsA8wD/AQABAQEEAQUBBgEIAQoBDAEUARUBJQEnASkBLQEuAS8BNQE2ATgBOQE6AVQBVQFXAVkBWgFbAVwBXQFeAV8BYAFhAWIBYwFkAWUBZgFnAWgBaQFqAWsBbAFtAXIBcwF0AXUBdgF3AXgBegF7AXwBfQGCAYMBhAGFAYYBhwGMAY0BjgGPAZABkQGSAZMBlAGWAZgBmgGcAZ4BnwGgAaEBogGjAaQBpQGmAacBsAGxAbIBtAG2AbgBugG/AcEBwwHFAccByQHKAcsBzAHNAc4BzwHQAdEB0gHTAdQB1QHXAdkB2wHkAeYB9AH2AfcB+AH5AfsB/QH/AgACAgIDAgUCBgIHAggCCQIKAgsCDQIOAg8CEQISAhMCFAIVAhYCGAIZAhsCHAIdAh4CJAIlAicCKwIsAjECMwI0AjUCNgI3AjgCOQI6AjsCPAI/AkACQgJDAkQCRQJMAk0CUQJTAlQCVQJWAlcCWAJZAl4CYgJjAmYCaAJpAmsCbQAJADX/xACj/8QAp//EAQr/xAEW/8QB5P/EAeb/xAIT/8QCXv/EAAsANwAUADgAJgA6ABYA6gAUAXIAFgH0ACYB9gAWAfgAFgIrABQCMwAWAm0AFgB7AA3+7gAP/u4AIv9AACv/MAA1ABQAQv/eAET/6wBF/+sARv/rAEj/6wBQ/+sAUv/rAFP/5gBW/+oAV//oAFr/6ACR/+sAowAUAKcAFADI/+sA1P/rAN7/QADp/+sA6//oAO//6wDz/+sBCgAUARP/6wEWABQBN/7uATv+7gE//u4BQP7uAVn/QAFa/0ABW/9AAVz/QAFd/0ABXv9AAXP/3gF0/94Bdf/eAXb/3gF3/94BeP/eAXn/6wF6/+sBe//rAXz/6wF9/+sBg//rAYT/6wGF/+sBhv/rAYf/6wGI/+oBif/qAYr/6gGL/+oBjP/oAY3/6AGO/0ABj//eAZD/QAGR/94Bkv9AAZP/3gGV/+sBl//rAZn/6wGb/+sBnf/rAZ//6wGh/+sBo//rAaX/6wGn/+sBqf/rAav/6wGt/+sBr//rAb3/MAHR/+sB0//rAdX/6wHkABQB5gAUAen/6gHr/+oB7f/qAe//6gHx/+oB8//qAff/6AIE/zACCP9AAhMAFAIV/94CFv/rAhj/6wIa/+sCG//oAh3/6wIk/+gCJ//rAiz/6AIt/+sCMv/rAjT/6AI5/0ACOv/eAjv/QAI8/94CQP/rAkL/6wJD/+sCTf/rAk//6wJR/+sCVf/oAlf/6AJZ/+gCXgAUABQANf/fADf/5AA4/+wAOv/dAKP/3wCn/98A6v/kAQr/3wEW/98Bcv/dAeT/3wHm/98B9P/sAfb/3QH4/90CE//fAiv/5AIz/90CXv/fAm3/3QASADX/zgA3/+0AOv/QAKP/zgCn/84A6v/tAQr/zgEW/84Bcv/QAeT/zgHm/84B9v/QAfj/0AIT/84CK//tAjP/0AJe/84Cbf/QAA4AK//uADb/7gFu/+4Bb//uAXD/7gFx/+4Bvf/uAej/7gHq/+4B7P/uAe7/7gHw/+4B8v/uAgT/7gAyAAMAEAAIABAACgAUAD4AEgBE/+gARf/oAEb/6ABI/+gAUv/oAF4AEwCR/+gAyP/oANT/6ADv/+gA8//oARP/6AE1ABABNgAQATgAEAE5ABABOgAQAXn/6AF6/+gBe//oAXz/6AF9/+gBlf/oAZf/6AGZ/+gBm//oAZ3/6AGf/+gBof/oAaP/6AGl/+gBp//oAan/6AGr/+gBrf/oAa//6AIW/+gCGv/oAh3/6AIn/+gCLf/oAjL/6AJA/+gCQv/oAkP/6AJP/+gAAgDH/9YBNv+YACgARP/sAEX/7ABG/+wASP/sAFL/7ACR/+wAyP/sANT/7ADv/+wA8//sARP/7AF5/+wBev/sAXv/7AF8/+wBff/sAZX/7AGX/+wBmf/sAZv/7AGd/+wBn//sAaH/7AGj/+wBpf/sAaf/7AGp/+wBq//sAa3/7AGv/+wCFv/sAhr/7AId/+wCJ//sAi3/7AIy/+wCQP/sAkL/7AJD/+wCT//sAA4AUP/iAOn/4gE2ABgBg//iAYT/4gGF/+IBhv/iAYf/4gHR/+IB0//iAdX/4gIY/+ICTf/iAlH/4gAGAA3/hAAP/4QBN/+EATv/hAE//4QBQP+EAA4AK//sADb/7AFu/+wBb//sAXD/7AFx/+wBvf/sAej/7AHq/+wB7P/sAe7/7AHw/+wB8v/sAgT/7ABqAAP/ygAI/8oANf/SADf/1AA5//QAOv/TAE4AAABPAAAAUQAAAFf/5gBZ/+8AWv/mAKP/0gCn/9IAq//0AK//7QCy/+EAt//UAL0AAAC//+8AwQAAAMIAAADEAAAAxQAAAMYAAADH/8kAyQAAAMsAAADMAAAAz//RANEAAADWAAAA2v/lAOr/1ADr/+YA8f/jAPwAAAEE//QBBf/vAQcAAAEK/9IBC//EAQ0AAAEPAAABFP/0ARX/7wEW/9IBGP/hARr/4QEkAAABJgAAASgAAAEtAAABLv/0AS//7wE1/8oBNv/KATj/ygE5/8oBOv/KAXL/0wGCAAABjP/mAY3/5gHKAAABzAAAAc4AAAHPAAAB5P/SAeb/0gH2/9MB9//mAfj/0wIH/+0CE//SAhT/9AIXAAACGQAAAhv/5gIc/+8CHgAAAiMAAAIk/+YCKAAAAiv/1AIs/+YCM//TAjT/5gI2//QCN//vAkT/9AJF/+8CSQAAAksAAAJU/+0CVf/mAlb/7QJX/+YCWP/tAln/5gJa/+ECXQAAAl7/0gJg/+ECYwAAAm3/0wBQADX/nQA3/8cAOf/wADr/qwBO/9IAT//SAFH/0gCj/50Apf/1AKf/nQCr//AArv/1AK//6gCy/+UAt//BAL3/0gDB/9IAwv/SAMT/0gDF/9IAxv/SAMf/zQDJ/9IAy//SAMz/0gDP/9IA0f/SANb/0gDq/8cA/P/SAQT/8AEH/9IBCv+dAQv/zAEN/9IBD//SART/8AEW/50BGP/lARr/5QEd/98BIf/1AST/0gEm/9IBKP/SAS3/0gEu//ABcv+rAYL/0gHK/9IBzP/SAc7/0gHP/9IB5P+dAeb/nQH2/6sB+P+rAgf/6gIT/50CFP/wAhf/0gIZ/9ICHv/SAiP/0gIo/9ICK//HAjP/qwI2//ACRP/wAkn/0gJL/9ICVP/qAlb/6gJY/+oCWv/lAl3/0gJe/50CYP/lAmP/0gJt/6sAXAAD/7EACP+xADX/ngA3/8UAOf/yADr/qABO/88AT//PAFH/zwBZ/+8Ao/+eAKf/ngCr//IAr//sALL/4QC3/8IAvf/PAL//7wDB/88Awv/PAMT/zwDF/88Axv/PAMf/xgDJ/88Ay//PAMz/zwDP/88A0f/PANb/zwDq/8UA/P/PAQT/8gEF/+8BB//PAQr/ngEL/8ABDf/PAQ//zwEU//IBFf/vARb/ngEY/+EBGv/hAR3/3wEk/88BJv/PASj/zwEt/88BLv/yAS//7wE1/7EBNv+xATj/sQE5/7EBOv+xAXL/qAGC/88Byv/PAcz/zwHO/88Bz//PAeT/ngHm/54B9v+oAfj/qAIH/+wCE/+eAhT/8gIX/88CGf/PAhz/7wIe/88CI//PAij/zwIr/8UCM/+oAjb/8gI3/+8CRP/yAkX/7wJJ/88CS//PAlT/7AJW/+wCWP/sAlr/4QJd/88CXv+eAmD/4QJj/88Cbf+oAEEANf++AE7/4QBP/+EAUf/hAFf/7wBa/+8Ao/++AKf/vgC3/8kAvf/hAMH/4QDC/+EAxP/hAMX/4QDG/+EAx//fAMn/4QDL/+EAzP/hAM//4QDR/+EA1v/hANr/7QDr/+8A8f/rAPz/4QEH/+EBCv++AQv/3wEN/+EBD//hARb/vgEd/+kBJP/hASb/4QEo/+EBLf/hAYL/4QGM/+8Bjf/vAcr/4QHM/+EBzv/hAc//4QHk/74B5v++Aff/7wIT/74CF//hAhn/4QIb/+8CHv/hAiP/4QIk/+8CKP/hAiz/7wI0/+8CSf/hAkv/4QJV/+8CV//vAln/7wJd/+ECXv++AmP/4QBUADX/5gA3/+cAOf/yADr/5wBO/9YAT//WAFH/1gBZ//EAo//mAKf/5gCr//IAr//uALL/6AC3/+YAvf/WAL//8QDB/9YAwv/WAMT/1gDF/9YAxv/WAMf/0ADJ/9YAy//WAMz/1gDP/9YA0f/WANb/1gDq/+cA/P/WAQT/8gEF//EBB//WAQr/5gEL/84BDf/WAQ//1gEU//IBFf/xARb/5gEY/+gBGv/oAST/1gEm/9YBKP/WAS3/1gEu//IBL//xAXL/5wGC/9YByv/WAcz/1gHO/9YBz//WAeT/5gHm/+YB9v/nAfj/5wIH/+4CE//mAhT/8gIX/9YCGf/WAhz/8QIe/9YCI//WAij/1gIr/+cCM//nAjb/8gI3//ECRP/yAkX/8QJJ/9YCS//WAlT/7gJW/+4CWP/uAlr/6AJd/9YCXv/mAmD/6AJj/9YCbf/nAFsAIgAQACT/6AAo/+gAMP/oADL/6AA1/+AAN//gADr/3wCA/+gAkP/oAKP/4ACk/+gApQAQAKf/4ACqABQArgAQALL/4QC3/+AAvgATAMMAEADK/+AA1QAQANn/6ADeABAA6P/oAOr/4ADs/+gA7v/oAPD/6ADy/+gBCv/gARL/6AEW/+ABGP/hARn/4AEa/+EBG//gAR7/4QEhABABIgAQASn/6QFZABABWgAQAVsAEAFcABABXQAQAV4AEAFf/+gBaf/oAWr/6AFr/+gBbP/oAW3/6AFy/98BjgAQAZAAEAGSABABlP/oAZb/6AGY/+gBmv/oAaj/6AGq/+gBrP/oAa7/6AHQ/+gB0v/oAdT/6AHk/+AB5v/gAfb/3wH4/98CCAAQAg//6AIS/+gCE//gAiv/4AIu/+gCMf/oAjP/3wI5ABACOwAQAkz/6AJO/+gCUP/oAlr/4QJb/+ACXv/gAmD/4QJh/+ACbf/fACQAGP/yADX/8QA3//QAOf/0ADr/8ACj//EApf/1AKf/8QCr//QArv/1AK//8wC3//EA6v/0AQT/9AEK//EBFP/0ARb/8QEh//UBLv/0AXL/8AHk//EB5v/xAfb/8AH4//ACB//zAhP/8QIU//QCK//0AjP/8AI2//QCRP/0AlT/8wJW//MCWP/zAl7/8QJt//AARQAiAA8ANf/mADf/5gA5AA4AOv/mAKP/5gClAA4Ap//mAKoAEwCrAA4ArgAOAK8ACwCy/+UAt//mALj/9AC+ABIAwwAPAMf/5wDK/+gAz//nANUADwDeAA8A6v/mAQQADgEK/+YBC//nARQADgEW/+YBGP/lARn/6AEa/+UBG//oAR3/5AEhAA4BIgAPAS4ADgFZAA8BWgAPAVsADwFcAA8BXQAPAV4ADwFy/+YBjgAPAZAADwGSAA8B5P/mAeb/5gH2/+YB+P/mAgcACwIIAA8CE//mAhQADgIr/+YCM//mAjYADgI5AA8COwAPAkQADgJUAAsCVgALAlgACwJa/+UCW//oAl7/5gJg/+UCYf/oAm3/5gAZAAP/vwAI/78AN//JAK//7ACy/+YAt//EAMf/zQDP/9UA6v/JAQv/zAEY/+YBGv/mAR3/3wE1/78BNv+/ATj/vwE5/78BOv+/Agf/7AIr/8kCVP/sAlb/7AJY/+wCWv/mAmD/5gAjADX/4wA5/+UAOv/kAKP/4wCl/+UAp//jAKr/4gCr/+UArv/lAK//6QDD/+oA1f/qAQT/5QEK/+MBFP/lARb/4wEh/+UBIv/qAS7/5QFy/+QB5P/jAeb/4wH2/+QB+P/kAgf/6QIT/+MCFP/lAjP/5AI2/+UCRP/lAlT/6QJW/+kCWP/pAl7/4wJt/+QAHgA1/+IAOf/kAKP/4gCl/+QAp//iAKr/4QCr/+QArv/kAK//6QC+/+QAw//rANX/6wEE/+QBCv/iART/5AEW/+IBIf/kASL/6wEu/+QB5P/iAeb/4gIH/+kCE//iAhT/5AI2/+QCRP/kAlT/6QJW/+kCWP/pAl7/4gAPADX/6wA6//MAo//rAKf/6wEK/+sBFv/rAXL/8wHk/+sB5v/rAfb/8wH4//MCE//rAjP/8wJe/+sCbf/zADIATv/vAE//7wBR/+8AWf/wAL3/7wC+/+4Av//wAMH/7wDC/+8AxP/vAMX/7wDG/+8Ax//uAMn/7wDL/+8AzP/vAM//7wDR/+8A1v/vANr/9ADx//EA/P/vAQX/8AEH/+8BC//vAQ3/7wEP/+8BFf/wAST/7wEm/+8BKP/vAS3/7wEv//ABgv/vAcr/7wHM/+8Bzv/vAc//7wIX/+8CGf/vAhz/8AIe/+8CI//vAij/7wI3//ACRf/wAkn/7wJL/+8CXf/vAmP/7wAYAAP/8gAI//IAV//1AFr/9QDH//QAz//0ANr/9QDr//UBC//1ATX/8gE2//IBOP/yATn/8gE6//IBjP/1AY3/9QH3//UCG//1AiT/9QIs//UCNP/1AlX/9QJX//UCWf/1AC4ATv/uAE//7gBR/+4Avf/uAL4AFADB/+4Awv/uAMT/7gDF/+4Axv/uAMf/7QDJ/+4Ayv/tAMv/7gDM/+4Azf/QAM//7gDR/+4A1v/uAPz/7gEH/+4BC//tAQ3/7gEP/+4BGf/tARv/7QEk/+4BJv/uASj/7gEt/+4Bgv/uAcr/7gHM/+4Bzv/uAc//7gIX/+4CGf/uAh7/7gIj/+4CKP/uAkn/7gJL/+4CW//tAl3/7gJh/+0CY//uAAcAA//1AAj/9QE1//UBNv/1ATj/9QE5//UBOv/1ADYARP/wAEX/8ABG//AASP/wAFD/xwBS//AAkf/wAMj/8ADU//AA6f/HAO3/6wDv//AA8//wARP/8AF5//ABev/wAXv/8AF8//ABff/wAYP/xwGE/8cBhf/HAYb/xwGH/8cBlf/wAZf/8AGZ//ABm//wAZ3/8AGf//ABof/wAaP/8AGl//ABp//wAan/8AGr//ABrf/wAa//8AHR/8cB0//HAdX/xwIW//ACGP/HAhr/8AId//ACJ//wAi3/8AIy//ACQP/wAkL/8AJD//ACTf/HAk//8AJR/8cAXQADAA0ACAANAEL/8ABE/8AARf/AAEb/wABHAA0ASP/AAFD/4gBS/8AAVwALAFoACwCR/8AAvv/IAMP/1wDI/8AA1P/AANX/1wDp/+IA6wALAO3/7ADv/8AA8QAMAPP/wAET/8ABIv/XATUADQE2AA0BOAANATkADQE6AA0Bc//wAXT/8AF1//ABdv/wAXf/8AF4//ABef/AAXr/wAF7/8ABfP/AAX3/wAGD/+IBhP/iAYX/4gGG/+IBh//iAYwACwGNAAsBj//wAZH/8AGT//ABlf/AAZf/wAGZ/8ABm//AAZ3/wAGf/8ABof/AAaP/wAGl/8ABp//AAan/wAGr/8ABrf/AAa//wAHR/+IB0//iAdX/4gH3AAsCFf/wAhb/wAIY/+ICGv/AAhsACwId/8ACJAALAif/wAIsAAsCLf/AAjL/wAI0AAsCOv/wAjz/8AJA/8ACQv/AAkP/wAJN/+ICT//AAlH/4gJVAAsCVwALAlkACwANAL4AFADDABAAx//wAMr/8ADP//AA0gAWANUAEAEL/+YBGf/wARv/3AEiABACW//wAmH/8AA1AET/7gBF/+4ARv/uAEj/7gBS/+4Akf/uAL4AEgDDAA4Ax//jAMj/7gDK/+MAzf+4AM//4wDU/+4A1QAOAO//7gDz/+4BC/+6ARP/7gEZ/+MBG//ZASIADgF5/+4Bev/uAXv/7gF8/+4Bff/uAZX/7gGX/+4Bmf/uAZv/7gGd/+4Bn//uAaH/7gGj/+4Bpf/uAaf/7gGp/+4Bq//uAa3/7gGv/+4CFv/uAhr/7gId/+4CJ//uAi3/7gIy/+4CQP/uAkL/7gJD/+4CT//uAlv/4wJh/+MAFwBX/8AAWv/AAMf/gADK/+4Az//wANr/2wDr/8AA8f/cAQv/RwEZ/+4BG//uAYz/wAGN/8AB9//AAhv/wAIk/8ACLP/AAjT/wAJV/8ACV//AAln/wAJb/+4CYf/uABoAV//0AFn/8ABa//QAvv/vAL//8ADD//MAz//uANX/8wDr//QBBf/wARX/8AEi//MBL//wAYz/9AGN//QB9//0Ahv/9AIc//ACJP/0Aiz/9AI0//QCN//wAkX/8AJV//QCV//0Aln/9AAHAAP/1gAI/9YBNf/WATb/1gE4/9YBOf/WATr/1gASAFn/4AC//+AAx/92AMr/wgDP/9MA2v/ZAPH/2wEF/+ABC/8eARX/4AEZ/8IBG//tAS//4AIc/+ACN//gAkX/4AJb/8ICYf/CAAoAx/9kAMr/0gDP/9kA2v/ZAPH/2wEL/x4BGf/SARv/7QJb/9ICYf/SAAYAx/9qAM//xgDa/9kA8f/bAQv/HgEb/+0ABwAD/9cACP/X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AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAHwANAAEABAAAAAAAAAAAAAgACwAUAAAAAAABACAAAAAAAAAADwAIABkAFQAOAAoAFgAAAAAAAAAAAAAAAAADAAwAEQAAAAUAAAAAAAkAAAAAAAAAAAAJAAkABgAMAAAAGAAAAAAAAAAHAAAAEgAHABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAbABsAAAAAAAAAAAAOAAAAAAAAABwAAAAAAAAAAAAAABsAAAAbAAAAAAAAAAAAAAAdAAAAEgAAAAAAAAAAAAAAAAAAAAAADAAAAAAAAAAAAB4AAAAeAAwAAAAAAAAAAAAeAB4AAAAAAAAAAAAeAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAABgAZAAcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMABMAHQAAAAAADgASAAsAAAALAAAACwAAAAAAAAAAAAAAAAAAAAAAAAAOABIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAB0ADgASAAAAAAAAAAAAAAAQABAAFwAQABAAEAAXAAAAAAAAABcAFwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAQAAAA8AAAACAAIAAgACAAIAAgANAAQABAAEAAQAAAAAAAAAAAAAAAEAAQABAAEAAQAIAAgACAAIAAoAAwADAAMAAwADAAMAEQAFAAUABQAFAAAAAAAAAAAACQAGAAYABgAGAAYAAAAAAAAAAAAHAAcAAgADAAIAAwACAAMADQARAA0AEQANABEADQARAAEAAAAEAAUABAAFAAQABQAEAAUABAAFAAAAAAAAAAAAAAAAAAAAAAAAAAkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAALAAAAFAAAABQAAAAUAAAAFAAAAAAACQAAAAkAAAAJAAkAAQAGAAEABgABAAYAAAAYAAAAGAAAABgAAAAAAAAAAAAAAAAAAAAAAA8AAAAPAAAACAAAAAgAAAAIAAAACAAAAAgAAAAIAAAAFQAAAAoABwAKABYAGgAWABoAFgAaAAQAEwAAAAAAAAAIAAsACwAcAAIAHwATAAQAAAAAAAAAAQAAACAADQAPAA4AAwAFAAAABgAMABEABwASAAUAHQAAAAAAAAAAAAAABwAEAAAABQAAAAAAAAAZAAcAAAAAAAAAAAANABEACgAHAAAADgASAAAAAgADAAIAAwAAAAAABAAFAAAABQAFAA4AEgAAAAAAAAAAAAAAAAABAAYAAAAAAAAABgAAAAwAHAAHABwABwAcAAcAAAAAAAAAAAAPAAAAAAAAABMAHQAAAAAACQAAABsAEwAAAAsAAAAKAAEAAwJvAA4AAAAAAAAAAAAOAAAAAAAAAAAAEwAVABMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAIAAAAAAAAAAgAAAAAAHAAAAAAAAAAAAAIAAAACAAAAEAALAAkAFAARAAwACgASAAAAAAAAAAAAAAAAAAUAAAABAAEAAQAAAAEAAAAAAAAAAAAAAAMAAwAGAAMAAQAAAA0AAAAHAAgAAAAPAAgAFgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACwACABcAAAALAAAAAAAAAAwAAAAAABcAGAAAAAAAGQAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAAAAPAAAAAwADABoAAwADAAMAAAABAAMAGwADAAMAAAAAAAMAAAADAAAAAAABABoAAwAAAAAAAgAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAgAGABQACAACAAAAAgABAAIAAAACAAEAAAAAAAAAAAAAAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAMAA8AAAADAAAAAAALAAAAAAADAAAAAwAAAAAAAgABAAwADwALAAAAGQAbAAAAAAAAAAAAAAAAAAAAFwAaAAAAAwAAAAMAAAADAAAAAAAAAAAAAwAMAA8AAAAAABUAFQAAAA4ADgATAA4ADgAOABMAAAAAAAAAEwATAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABUAAAAAAAAAAAAAAAQABAAEAAQABAAEAAIAAAAAAAAAAAAAAAAAAAAAAAAAAgACAAIAAgACAAkACQAJAAkACgAFAAUABQAFAAUABQABAAEAAQABAAEAAAAAAAAAAAADAAYABgAGAAYABgAHAAcABwAHAAgACAAEAAUABAAFAAQABQACAAEAAgABAAIAAQACAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAgABAAIAAQACAAEAAgABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAAAAwAAAAMAAwACAAYAAgAGAAIABgAAAAAAAAAAAAAAAAAQAA0AEAANABAADQAQAA0ACwAAAAsAAAAJAAcACQAHAAkABwAJAAcACQAHAAkABwARAAAACgAIAAoAEgAWABIAFgASABYAAAAAAAAAAAAAABwAAAAAABgABAAAAAAAAAAAAAAAAAACAAAAAAACAAsADAAFAAEAAwAGAAMAAQAIAA8AAQADAA0AAAAAAAAAAwAIAAAAAAABAAMAAAAAABQACAABAAIAAAAAAAIAAQAKAAgAAAAMAA8AAAAEAAUABAAFAAAAAAAAAAEAAAABAAEADAAPAAAAAAAAAAMAAAADAAIABgACAAEAAgAGAAAAAAAYAAgAGAAIABgACAAZABsAAAADAAsAAAAZABsAAAADAAAAAAAAAAAAAAAAAAAAAAAAAAoAAAAAAAAAFQACAAgAAgAKACIAAQAMAAQAAAABABIAAQABABAAAQAQ/wgAAgAYAAQAAAA2AFgAAgACAAD/2wAA/uMAAQANAAMACAANAA8BNQE2ATcBOAE5AToBOwE/AUAAAgAFAA0ADQABAA8ADwABATcBNwABATsBOwABAT8BQAABAAIABAADAAMAAQAIAAgAAQE1ATYAAQE4AToAAQABAAAACgAyADQABERGTFQAGmN5cmwAJGdyZWsAJGxhdG4AJAAEAAAAAP//AAAAAAAAAAAAAAAAAAEAAQAIAAMAAAAUAAMAAAAsAAJ3ZHRoASUAAHdnaHQBKAABaXRhbAEyAAIABgASAB4AAQAAAAABJgBLAAAAAQABAAABMQOEAAAAAwACAAIBKAAAAAAAAQAAAAA=";
const MEME_FAMILY = "Roboto Condensed Black";
let memeFontPath = null;
function memeFont() {
  if (memeFontPath) return memeFontPath;
  const p = "/tmp/meme_font.ttf";
  if (!fs.existsSync(p)) fs.writeFileSync(p, Buffer.from(MEME_FONT_B64, "base64"));
  memeFontPath = p;
  return p;
}

const pangoEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Підпис до файлу: емоджі йдуть до наліпки, решта стає текстом
function splitCaption(caption) {
  const raw = String(caption || "");
  const emoji = (raw.match(EMOJI_RE) || []).slice(0, 5);
  const text = raw
    .replace(EMOJI_RE, "")
    .replace(/[\uFE0F\u200D]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim()
    .slice(0, 120);
  return { emoji, text };
}

// Один рядок білого тексту з чорною обводкою; розмір шрифту підбирається під ширину й висоту
async function renderMemeLine(text, W, H) {
  const white = await sharp({
    text: {
      text: `<span foreground="#ffffff">${pangoEsc(text)}</span>`,
      font: MEME_FAMILY,
      fontfile: memeFont(),
      width: W,
      height: H,
      rgba: true,
      align: "centre",
    },
  })
    .png()
    .toBuffer();
  const meta = await sharp(white).metadata();
  const r = Math.max(2, Math.round(meta.height / 14));
  const pad = r + 2;
  const black = await sharp(white).modulate({ brightness: 0 }).png().toBuffer();
  const layers = [];
  for (let a = 0; a < 16; a++) {
    layers.push({
      input: black,
      left: pad + Math.round(Math.cos((a * Math.PI) / 8) * r),
      top: pad + Math.round(Math.sin((a * Math.PI) / 8) * r),
    });
  }
  layers.push({ input: white, left: pad, top: pad });
  const buffer = await sharp({
    create: { width: meta.width + 2 * pad, height: meta.height + 2 * pad, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite(layers)
    .png()
    .toBuffer();
  return { buffer, width: meta.width + 2 * pad, height: meta.height + 2 * pad };
}

// «верх//низ»: два написи, інакше один напис унизу
async function addMemeText(file, raw) {
  const hasSep = raw.includes("//");
  const [a, b] = raw.split("//").map((s) => s.trim());
  const top = hasSep ? a : "";
  const bottom = hasSep ? b : a;
  if (!top && !bottom) return file;

  const meta = await sharp(file.buffer).metadata();
  const W = meta.width;
  const H = meta.height;
  const layers = [];
  if (top) {
    const t = await renderMemeLine(top, W - 24, Math.round(H * 0.26));
    layers.push({ input: t.buffer, left: Math.max(0, Math.round((W - t.width) / 2)), top: 6 });
  }
  if (bottom) {
    const t = await renderMemeLine(bottom, W - 24, Math.round(H * 0.3));
    layers.push({ input: t.buffer, left: Math.max(0, Math.round((W - t.width) / 2)), top: Math.max(0, H - t.height - 6) });
  }
  const base = sharp(file.buffer).composite(layers);
  let out;
  for (const q of [92, 80, 65, 45]) {
    out = await base.clone().webp({ quality: q }).toBuffer();
    if (out.length <= 500 * 1024) break;
  }
  return { buffer: out, mime: "image/webp", filename: "sticker.webp" };
}


// ---------- Пошук файлу в повідомленні ----------
// Повертає { file, variant }, де variant це те, як саме обробляти цей файл
function pickFile(msg, variant) {
  const mime = msg.document?.mime_type || "";
  const video =
    msg.video ||
    msg.animation ||
    msg.video_note ||
    (msg.document && (mime.startsWith("video/") || mime === "image/gif")
      ? msg.document
      : null);
  const image = msg.photo
    ? msg.photo[msg.photo.length - 1]
    : msg.document && mime.startsWith("image/")
    ? msg.document
    : null;

  if (variant === "adaptive") {
    if (video) return { file: video, variant: "adaptive_video" };
    if (image) return { file: image, variant: "adaptive" };
    return null;
  }
  if (variant === "video") return video ? { file: video, variant: "video" } : null;
  if (variant === "mixed") {
    if (video) return { file: video, variant: "video" };
    if (image) return { file: image, variant: "static" };
    return null;
  }
  return image ? { file: image, variant } : null;
}

// ---------- Завантаження в Telegram ----------
const isFullErr = (d) => /STICKERS_TOO_MUCH|too much|too many stickers|set is full/i.test(d || "");
const isNameErr = (d) =>
  /name is already occupied|name is invalid|SHORT_NAME|NAME_INVALID/i.test(d || "");

// source: { buffer, mime, filename } для нового файлу або { fileId } для готової наліпки
async function uploadOnce(userId, st, source, emoji, format) {
  const isEmoji = st.kind === "emoji";
  const inputSticker = {
    sticker: source.fileId || "attach://file0",
    format,
    emoji_list: Array.isArray(emoji) ? emoji : [emoji],
  };

  const baseForm = () => {
    const f = new FormData();
    f.append("user_id", String(userId));
    f.append("name", st.pack_name);
    if (source.buffer) {
      f.append("file0", new Blob([source.buffer], { type: source.mime }), source.filename);
    }
    return f;
  };

  const add = () => {
    const f = baseForm();
    f.append("sticker", JSON.stringify(inputSticker));
    return tgForm("addStickerToSet", f);
  };

  const create = () => {
    const f = baseForm();
    f.append("title", st.title || L("Мій пакунок", "My pack"));
    f.append("stickers", JSON.stringify([inputSticker]));
    if (isEmoji) f.append("sticker_type", "custom_emoji");
    if (st.variant === "adaptive") f.append("needs_repainting", "true");
    return tgForm("createNewStickerSet", f);
  };

  // Спершу пробуємо додати (так швидше), а якщо набору ще немає, створюємо
  const first = await add();
  if (first.ok) return first;
  if (!/STICKERSET_INVALID|not found/i.test(first.description || "")) return first;

  const res = await create();
  // Якщо файли прийшли одночасно і набір уже хтось створив, просто додаємо
  if (!res.ok && /already occupied|already exists/i.test(res.description || "")) {
    return add();
  }
  if (res.ok) res.__created = true;
  return res;
}

async function uploadToSet(userId, st, source, emoji, format) {
  const res = await uploadOnce(userId, st, source, emoji, format);
  if (res.ok) {
    if (res.__created) await recordCreated(userId, st);
    return res;
  }
  if (isFullErr(res.description)) return nextPart(userId, st, source, emoji, format);
  if (isNameErr(res.description) && !st.__noRename) {
    // Посилання не підійшло: просимо інше, починати спочатку не треба
    await saveState(userId, { step: "link", pack_name: null });
    st.step = "link";
  }
  return res;
}

// Пакунок заповнився: створюємо наступну частину з тими самими налаштуваннями
// й додаємо туди файл, який не влізло
async function nextPart(userId, st, source, emoji, format) {
  // Можливо, інший запит уже створив наступну частину
  const fresh = await getState(userId);
  if (fresh.pack_name && fresh.pack_name !== st.pack_name) {
    const r = await uploadOnce(userId, { ...st, pack_name: fresh.pack_name, title: fresh.title }, source, emoji, format);
    if (r.ok) {
      st.pack_name = fresh.pack_name;
      st.title = fresh.title;
      return r;
    }
    if (!isFullErr(r.description)) return r;
  }

  const cur = Number(((st.title || "").match(/\((\d+)\)\s*$/) || [])[1] || 1);
  const baseTitle = (st.title || "").replace(/\s*\(\d+\)\s*$/, "");
  const tail = ` (${cur + 1})`;
  const title = baseTitle.slice(0, 64 - tail.length) + tail;

  let name = null;
  if (!tsOf(st.pack_name)) {
    // Своє посилання: додаємо номер частини
    const stem = shortName(st.pack_name).replace(/_\d+$/, "");
    const cand = `${stem}_${cur + 1}_by_${BOT_USERNAME}`;
    if (cand.length <= 64 && !(await tg("getStickerSet", { name: cand })).ok) name = cand;
  }
  if (!name) name = makePackName(newTs(), userId);

  const nst = { ...st, pack_name: name, title };
  const res = await uploadOnce(userId, nst, source, emoji, format);
  if (!res.ok) return res;

  await recordCreated(userId, nst);
  const defE = packEmojiOf(st);
  if (defE) await setPackEmoji(userId, name, defE);
  await saveState(userId, { pack_name: name, title });
  st.pack_name = name;
  st.title = title;
  res.__part = true;
  await send(
    userId,
    L(
      `Пакунок заповнився 📦 Створила наступну частину «${title}»:\n${setLink(nst)}\nПродовжую додавати туди.`,
      `The pack is full 📦 I created the next part “${title}”:\n${setLink(nst)}\nI'll keep adding there.`
    )
  );
  return res;
}

// ---------- Готові наліпки та емоджі ----------
const moreHint = () =>
  L("Надсилай ще або натисни /done.", "Send more or press /done.");

// Додавання готової наліпки (яку користувач переслав боту)
async function importSticker(msg, st, quiet = false) {
  // У тихому режимі помилки повертаємо, а не надсилаємо окремими повідомленнями
  const say = (c, t) => (quiet ? Promise.resolve({ ok: false, err: t }) : send(c, t));
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const sk = msg.sticker;
  const isEmojiPack = st.kind === "emoji";

  if (sk.type === "mask") {
    return say(chatId, L("Маскові наліпки не підтримую 🙂", "I don't support mask stickers 🙂"));
  }
  const isCustomEmoji = sk.type === "custom_emoji";
  if (!isEmojiPack && isCustomEmoji) {
    return say(
      chatId,
      L(
        "Це кастомне емоджі, а зараз ти додаєш наліпки. Для емоджі створи окремий пакунок: /newemoji",
        "This is a custom emoji, but you're adding stickers. Create a separate emoji pack: /newemoji"
      )
    );
  }

  const format = stickerFormat(sk);
  const v = st.variant;
  const ok =
    v === "mixed" ||
    v === "adaptive" ||
    (v === "static" && format === "static") ||
    (v === "video" && format !== "static");
  if (!ok) {
    const why =
      v === "adaptive"
        ? L("В адаптивний пакунок йдуть лише нерухомі зображення й емоджі.", "Adaptive packs take only still images and emoji.")
        : format === "static"
        ? L("Це нерухома наліпка, а пакунок анімований.", "This sticker is still, but the pack is animated.")
        : L("Це анімована наліпка, а пакунок для нерухомих.", "This sticker is animated, but the pack is for still ones.");
    const hint = isEmojiPack
      ? L("Для будь-яких емоджі створи пакунок «Звичайні»: /newemoji", "For any emoji, create a “Regular” pack: /newemoji")
      : L("Створи змішаний пакунок (/newsticker → Змішані), щоб додавати будь-які.", "Create a mixed pack (/newsticker → Mixed) to add any kind.");
    return say(chatId, `${why}\n${hint}`);
  }

  try {
    // Наліпки й готові кастомні емоджі додаємо напряму за file_id.
    // Звичайну наліпку для емоджі та неадаптивне емоджі для адаптивного набору перетворюємо
    // (це вирівнює й неквадратні наліпки до квадрата).
    const direct = !isEmojiPack || (isCustomEmoji && (v !== "adaptive" || sk.needs_repainting));
    let source = { fileId: sk.file_id };
    let fmt = format;

    if (!direct) {
      if (format === "animated") {
        return say(
          chatId,
          L(
            "Анімовані наліпки (TGS) не стають емоджі. Надішли відео, GIF чи готове кастомне емоджі.",
            "Animated (TGS) stickers can't become emoji. Send a video, GIF or a ready custom emoji."
          )
        );
      }
      const buf = await downloadFile(sk.file_id);
      source = await prepare(
        buf,
        "emoji",
        format === "video"
          ? v === "adaptive"
            ? "adaptive_video"
            : "video"
          : v === "adaptive"
          ? "adaptive"
          : "static",
        getFx(st)
      );
      fmt = format === "video" ? "video" : "static";
    }

    const result = await uploadToSet(userId, st, source, packEmojiOf(st) || sk.emoji || "😀", fmt);
    if (!result.ok) {
      return quiet ? { ok: false, err: explain(result.description) } : failTg(chatId, result);
    }
    if (quiet) return { ok: true, added: true };
    return send(
      chatId,
      L(
        `${isEmojiPack ? "Емоджі" : "Наліпку"} додано ✅\n${setLink(st)}\n\n${moreHint()}`,
        `${isEmojiPack ? "Emoji" : "Sticker"} added ✅\n${setLink(st)}\n\n${moreHint()}`
      )
    );
  } catch (e) {
    console.error(e);
    return quiet ? { ok: false, err: explainErr(e) } : failErr(chatId, e);
  }
}

// Підпис до файлу: емоджі для наліпки й текст для напису. В альбомі підпис діє на всі файли.
const ALBUM = new Map();
async function captionFor(msg, st) {
  const userId = msg.from.id;
  const gid = msg.media_group_id;
  const own = splitCaption(msg.caption);
  const fallback = () => packEmojiOf(st) || ["😀"];
  if (own.emoji.length || own.text) {
    if (gid) {
      ALBUM.set(gid, { list: own.emoji, text: own.text, t: Date.now() });
      await patchOpts(userId, (o) => {
        o.album = { id: gid, list: own.emoji, text: own.text };
        return o;
      });
    }
    return { emoji: own.emoji.length ? own.emoji : fallback(), text: own.text };
  }
  if (gid) {
    for (const [k, v] of ALBUM) if (Date.now() - v.t > 10 * 60 * 1000) ALBUM.delete(k);
    let a = ALBUM.get(gid);
    if (!a) {
      const saved = parseOpts(await getState(userId)).album;
      if (saved && saved.id === gid) a = saved;
    }
    if (a) return { emoji: a.list && a.list.length ? a.list : fallback(), text: a.text || "" };
  }
  return { emoji: fallback(), text: "" };
}

async function handleMedia(msg, st) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  if (msg.sticker) return importSticker(msg, st);

  const picked = pickFile(msg, st.variant);
  if (!picked) {
    return send(
      chatId,
      st.variant === "video"
        ? L("Тут потрібне відео чи GIF 🎞", "I need a video or GIF here 🎞")
        : st.variant === "mixed" || st.variant === "adaptive"
        ? L("Надішли картинку, відео чи GIF 🖼🎞", "Send an image, video or GIF 🖼🎞")
        : L("Надішли картинку 🖼 (як файл, щоб зберегти прозорість).", "Send an image 🖼 (as a file to keep transparency).")
    );
  }
  const f = picked.file;
  const variant = picked.variant;

  if (f.file_size && f.file_size > 20 * 1024 * 1024) {
    return fail(
      chatId,
      L(
        "Файл більший за 20 МБ, а Telegram не дає боту такі брати. Стисни або обріж його.",
        "The file is over 20 MB and Telegram doesn't let bots download that. Compress or trim it."
      )
    );
  }

  const cap = await captionFor(msg, st);
  const emoji = cap.emoji;
  const wantText = !!cap.text && st.kind === "sticker" && parseOpts(st).caps !== "off";
  const isVid = variant === "video" || variant === "adaptive_video";
  const inAlbum = !!msg.media_group_id;
  const fx = getFx(st);

  if (fx && fx.grid !== "off") {
    return handleGrid(chatId, userId, st, f, variant, emoji, fx, isVid);
  }
  if (isVid && wantText && !inAlbum) {
    await send(chatId, L("Текст на відео поки не накладаю, додаю без нього.", "I don't add text to videos yet, adding it without text."));
  }
  if (isVid && !inAlbum) await send(chatId, L("⏳ Обробляю відео…", "⏳ Processing the video…"));

  try {
    const buf = await downloadFile(f.file_id);
    let file = await prepare(buf, st.kind, variant, fx);
    if (wantText && !isVid) file = await addMemeText(file, cap.text);
    let result = await uploadToSet(userId, st, file, emoji, isVid ? "video" : "static");

    // Telegram не прийняв розмір: вирівнюємо до квадрата й пробуємо ще раз
    if (
      !result.ok &&
      st.kind === "emoji" &&
      !isVid &&
      /dimension|size|STICKER_PNG/i.test(result.description || "")
    ) {
      file = {
        buffer: await sharp(file.buffer)
          .resize(100, 100, { fit: "contain", background: TRANSPARENT })
          .png()
          .toBuffer(),
        mime: "image/png",
        filename: "emoji.png",
      };
      result = await uploadToSet(userId, st, file, emoji, "static");
    }

    if (!result.ok) return failTg(chatId, result);
    if (inAlbum) return react(chatId, msg.message_id);
    return send(chatId, L(`Готово ✅\n${setLink(st)}\n\n${moreHint()}`, `Done ✅\n${setLink(st)}\n\n${moreHint()}`));
  } catch (e) {
    console.error(e);
    return failErr(chatId, e);
  }
}

// ---------- Кастомні емоджі, надіслані текстом ----------
// Коли людина надсилає кастомне емоджі як звичайне повідомлення, Telegram не показує
// його як наліпку, а лише вкладає в текст позначку. За нею знаходимо справжнє емоджі та його набір.
async function resolveCustomEmoji(msg) {
  if (msg.sticker || !Array.isArray(msg.entities)) return [];
  const ids = [
    ...new Set(
      msg.entities
        .filter((e) => e.type === "custom_emoji" && e.custom_emoji_id)
        .map((e) => e.custom_emoji_id)
    ),
  ].slice(0, 20);
  if (!ids.length) return [];
  const r = await tg("getCustomEmojiStickers", { custom_emoji_ids: ids });
  if (!r.ok || !Array.isArray(r.result)) return [];
  return ids
    .map((id) => r.result.find((s) => s.custom_emoji_id === id))
    .filter(Boolean);
}

// Кілька емоджі в одному повідомленні додаємо в набір усі разом
async function importMany(msg, st, list) {
  const chatId = msg.chat.id;
  const pr = await progress(chatId, L("⏳ Додаю емоджі…", "⏳ Adding emoji…"));
  let added = 0;
  let lastErr = "";
  for (let i = 0; i < list.length; i++) {
    const r = await importSticker({ ...msg, sticker: list[i] }, st, true);
    if (r && r.added) added++;
    else if (r && r.err) lastErr = r.err;
    await pr.set(i + 1, list.length);
  }
  return pr.end(
    L(
      `Додано ${added} із ${list.length} ✅\n${setLink(st)}` + (lastErr && added < list.length ? `\nНе всі: ${lastErr}` : "") + `\n\n${moreHint()}`,
      `Added ${added} of ${list.length} ✅\n${setLink(st)}` + (lastErr && added < list.length ? `\nNot all: ${lastErr}` : "") + `\n\n${moreHint()}`
    )
  );
}


// ---------- Пакетне додавання з ZIP ----------
const zlib = require("zlib");
const IMG_EXT = /\.(png|jpe?g|webp|bmp|tiff?|avif)$/i;
const VID_EXT = /\.(gif|mp4|webm|mov|m4v|mkv)$/i;

const isZipDoc = (msg) =>
  !!(msg.document && (/zip/i.test(msg.document.mime_type || "") || /\.zip$/i.test(msg.document.file_name || "")));

// Мінімальний читач ZIP (без зовнішніх бібліотек): стиснення deflate і «без стиснення»
function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw coded("ZIP", L("Це не схоже на ZIP-архів.", "That doesn't look like a ZIP archive."));
  }
  const count = buf.readUInt16LE(eocd + 10);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOff === 0xffffffff) {
    throw coded("ZIP", L("Такі великі архіви (ZIP64) не підтримую. Розбий на кілька менших.", "Such large archives (ZIP64) aren't supported. Split it into smaller ones."));
  }
  const entries = [];
  let p = cdOff;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString(flags & 0x800 ? "utf8" : "latin1");
    entries.push({ name, method, csize, usize, lho, enc: (flags & 1) !== 0 });
    p += 46 + nlen + elen + clen;
  }
  return entries;
}

function zipRead(buf, e) {
  const o = e.lho;
  if (buf.readUInt32LE(o) !== 0x04034b50) throw coded("ZIP", L("Архів пошкоджений.", "The archive is damaged."));
  const start = o + 30 + buf.readUInt16LE(o + 26) + buf.readUInt16LE(o + 28);
  const raw = buf.slice(start, start + e.csize);
  if (e.method === 0) return raw;
  if (e.method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: 25 * 1024 * 1024 });
  throw coded("ZIP", L("Цей спосіб стиснення в ZIP не підтримую.", "This ZIP compression method isn't supported."));
}

// Як обробляти файл з архіву залежно від типу пакунку (null: не підходить)
function zipVariant(v, isVideo) {
  if (v === "adaptive") return isVideo ? "adaptive_video" : "adaptive";
  if (v === "video") return isVideo ? "video" : null;
  if (v === "mixed") return isVideo ? "video" : "static";
  return isVideo ? null : v;
}

function zipItems(entries, variant) {
  const items = [];
  let skipped = 0;
  for (const e of entries) {
    const base = e.name.split("/").pop();
    if (!base || e.name.endsWith("/") || e.name.startsWith("__MACOSX/") || base.startsWith(".")) continue;
    const isImg = IMG_EXT.test(base);
    const isVid = VID_EXT.test(base);
    const v = isImg || isVid ? zipVariant(variant, isVid) : null;
    if (!v || e.enc || e.usize > 20 * 1024 * 1024) {
      skipped++;
      continue;
    }
    items.push({ e, base, isVideo: isVid, variant: v });
  }
  items.sort((a, b) => a.e.name.localeCompare(b.e.name, undefined, { numeric: true }));
  return { items: items.slice(0, 300), skipped };
}

// Архів надіслано, коли пакунок ще не створено: питаємо, що створювати
async function offerZip(msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  try {
    const buf = await downloadFile(msg.document.file_id);
    const entries = zipEntries(buf);
    const n = zipItems(entries, "mixed").items.length;
    if (!n) {
      return fail(chatId, L("В архіві немає картинок чи відео, які я можу взяти (PNG, JPG, WEBP, GIF, MP4).", "There are no images or videos I can use in the archive (PNG, JPG, WEBP, GIF, MP4)."));
    }
    await patchOpts(userId, (o) => {
      o.zip = { file_id: msg.document.file_id };
      return o;
    });
    return send(
      chatId,
      L(`Знайшла в архіві файлів: ${n} 📦\nСтворити з них пакунок?`, `Found ${n} files in the archive 📦\nCreate a pack from them?`),
      {
        inline_keyboard: [
          [
            { text: L("🖼 Стікери", "🖼 Stickers"), callback_data: "zt:sticker" },
            { text: L("😀 Емоджі", "😀 Emoji"), callback_data: "zt:emoji" },
          ],
          btnCancel(),
        ],
      }
    );
  } catch (e) {
    console.error(e);
    return failErr(chatId, e);
  }
}

// Додає файли з архіву в поточний пакунок; якщо не вистачає часу, зберігає прогрес
async function processZip(chatId, userId, st, fileId, resume) {
  let buf;
  let entries;
  try {
    buf = await downloadFile(fileId);
    entries = zipEntries(buf);
  } catch (e) {
    console.error(e);
    return failErr(chatId, e);
  }
  const { items, skipped } = zipItems(entries, st.variant);
  if (!items.length) {
    return fail(chatId, L("В архіві немає файлів, які підходять до цього пакунку.", "There are no files in the archive that fit this pack."));
  }

  const state = resume || { next: 0, added: 0, failed: 0, skipped, lastErr: "" };
  const pr = await progress(chatId, L("⏳ Додаю файли з архіву…", "⏳ Adding files from the archive…"));
  const deadline = Date.now() + 55000;
  let stopped = false;

  for (; state.next < items.length; state.next++) {
    if (Date.now() > deadline) {
      stopped = true;
      break;
    }
    const it = items[state.next];
    try {
      const data = zipRead(buf, it.e);
      const emoji = (it.base.match(EMOJI_RE) || []).slice(0, 5);
      const file = await prepare(data, st.kind, it.variant, getFx(st));
      const res = await uploadToSet(userId, st, file, emoji.length ? emoji : packEmojiOf(st) || ["😀"], it.isVideo ? "video" : "static");
      if (res.ok) {
        state.added++;
      } else {
        state.failed++;
        state.lastErr = explain(res.description);
        if (isNameErr(res.description)) {
          state.next++;
          break;
        }
      }
    } catch (e) {
      console.error("zip item failed:", it.base, e);
      state.failed++;
      state.lastErr = explainErr(e);
    }
    await pr.set(state.next + 1, items.length);
  }

  if (stopped) {
    await patchOpts(userId, (o) => {
      o.zipjob = { file_id: fileId, state };
      return o;
    });
    return pr.end(
      L(`Додано ${state.added} із ${items.length}. Не вистачило часу за один раз, натисни «Продовжити».`, `Added ${state.added} of ${items.length}. Ran out of time in one go, tap “Continue”.`),
      { inline_keyboard: [[{ text: L("▶️ Продовжити", "▶️ Continue"), callback_data: "zp:go" }]] }
    );
  }

  await patchOpts(userId, (o) => {
    delete o.zipjob;
    return o;
  });
  const fresh = await getState(userId);
  return pr.end(
    L(
      `Готово ✅ Додано ${state.added} із ${items.length}.\n${setLink({ kind: st.kind, pack_name: fresh.pack_name || st.pack_name })}` +
        (state.skipped ? `\nПропущено ${state.skipped} (не підходять за типом чи завеликі).` : "") +
        (state.failed ? `\nНе вдалося: ${state.failed}${state.lastErr ? ` (${state.lastErr})` : ""}.` : "") +
        `\n\n${moreHint()}`,
      `Done ✅ Added ${state.added} of ${items.length}.\n${setLink({ kind: st.kind, pack_name: fresh.pack_name || st.pack_name })}` +
        (state.skipped ? `\nSkipped ${state.skipped} (wrong type or too big).` : "") +
        (state.failed ? `\nFailed: ${state.failed}${state.lastErr ? ` (${state.lastErr})` : ""}.` : "") +
        `\n\n${moreHint()}`
    )
  );
}

// Пакунок щойно став готовим: якщо чекав архів, додаємо з нього
async function afterReady(chatId, userId, st) {
  const z = parseOpts(await getState(userId)).zip;
  if (!z) return false;
  await patchOpts(userId, (o) => {
    delete o.zip;
    return o;
  });
  await processZip(chatId, userId, { ...st, step: "ready" }, z.file_id, null);
  return true;
}

async function resumeZip(chatId, userId) {
  const st = await getState(userId);
  const job = parseOpts(st).zipjob;
  if (!job || !st.pack_name) return send(chatId, L("Немає незавершеного додавання з архіву.", "There's no unfinished archive import."));
  return processZip(chatId, userId, st, job.file_id, job.state);
}


// ---------- Нарізка на частини ----------
function parseGrid(g) {
  const [cols, rows] = String(g).split("x").map(Number);
  return { cols: cols || 1, rows: rows || 1 };
}

async function gridImageFiles(buf, kind, variant, fx) {
  const { cols, rows } = parseGrid(fx.grid);
  const S = kind === "emoji" ? 100 : 512;
  const big = await sharp(buf)
    .rotate()
    .resize(cols * S, rows * S, { fit: "cover" })
    .ensureAlpha()
    .png()
    .toBuffer();
  const mode =
    variant === "adaptive" ? ((await hasTransparency(buf)) ? "alpha" : "luma") : null;

  const files = [];
  for (let idx = 0; idx < cols * rows; idx++) {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    const cell = await sharp(big)
      .extract({ left: c * S, top: r * S, width: S, height: S })
      .png()
      .toBuffer();
    if (kind === "emoji") {
      const out =
        variant === "adaptive" ? await toAdaptive(cell, { mode, invert: fx.invert }) : cell;
      files.push({ buffer: out, mime: "image/png", filename: "emoji.png" });
    } else {
      let out;
      for (const q of [90, 75, 60, 40]) {
        out = await sharp(cell).webp({ quality: q }).toBuffer();
        if (out.length <= 500 * 1024) break;
      }
      files.push({ buffer: out, mime: "image/webp", filename: "sticker.webp" });
    }
  }
  return files;
}

async function handleGrid(chatId, userId, st, f, variant, emoji, fx, isVid) {
  const { cols, rows } = parseGrid(fx.grid);
  const total = cols * rows;
  if (isVid && total > 9) {
    return fail(
      chatId,
      L(
        "Для відео нарізка можлива максимум 3×3, щоб не перевантажувати сервер. Зміни розмір у /effects.",
        "For video, slicing is limited to 3×3 so the server isn't overloaded. Change the size in /effects."
      )
    );
  }
  const pr = await progress(chatId, L(`⏳ Нарізаю на ${total} част.`, `⏳ Slicing into ${total} parts`));

  try {
    const buf = await downloadFile(f.file_id);
    const deadline = Date.now() + 48000;
    const cells = isVid ? null : await gridImageFiles(buf, st.kind, variant, fx);
    let added = 0;
    let failed = 0;
    let done = 0;
    let lastErr = "";

    for (let idx = 0; idx < total; idx++) {
      if (Date.now() > deadline) break;
      done++;
      try {
        const r = Math.floor(idx / cols);
        const c = idx % cols;
        const file = isVid
          ? {
              buffer: await toWebm(buf, st.kind === "emoji", variant === "adaptive_video", fx, {
                crop: { cols, rows, c, r },
              }),
              mime: "video/webm",
              filename: "sticker.webm",
            }
          : cells[idx];
        const result = await uploadToSet(userId, st, file, emoji, isVid ? "video" : "static");
        if (result.ok) added++;
        else {
          failed++;
          lastErr = explain(result.description);
        }
      } catch (e) {
        failed++;
        lastErr = explainErr(e);
      }
      await pr.set(idx + 1, total);
    }

    return pr.end(
      L(`Готово ✅ Додано ${added} із ${total}\n${setLink(st)}`, `Done ✅ Added ${added} of ${total}\n${setLink(st)}`) +
        (done < total ? L(`\nНе вистачило часу на останні ${total - done}.`, `\nRan out of time for the last ${total - done}.`) : "") +
        (failed ? L(`\n(${failed} не вдалося: ${lastErr})`, `\n(${failed} failed: ${lastErr})`) : "") +
        `\n\n${moreHint()}`
    );
  } catch (e) {
    console.error(e);
    return failErr(chatId, e);
  }
}

// ---------- Меню ефектів: окремо для наліпок і для емоджі ----------
const KINDS = { s: "sticker", e: "emoji" };
const shapeLabel = (s) =>
  ({
    none: L("звичайна", "plain"),
    rounded: L("заокруглена", "rounded"),
    circle: L("коло", "circle"),
    heart: L("серце", "heart"),
    star: L("зірка", "star"),
    diamond: L("ромб", "diamond"),
    hexagon: L("шестикутник", "hexagon"),
  }[s]);
const SHAPE_KEYS = ["none", "rounded", "circle", "heart", "star", "diamond", "hexagon"];
const SHAPE_ICON = {
  none: "▫️", rounded: "⬜", circle: "⚪", heart: "❤️", star: "⭐", diamond: "🔷", hexagon: "⬡",
};
const COLOR_ICON = {
  white: "⚪", black: "⚫", pink: "🩷", blue: "🔵", purple: "🟣", red: "🔴", yellow: "🟡", green: "🟢",
};
const colorName = (c) =>
  ({
    white: L("білий", "white"),
    black: L("чорний", "black"),
    pink: L("рожевий", "pink"),
    blue: L("синій", "blue"),
    purple: L("фіолетовий", "purple"),
    red: L("червоний", "red"),
    yellow: L("жовтий", "yellow"),
    green: L("зелений", "green"),
  }[c]);
const WIDTH_KEYS = ["thin", "mid", "thick"];
const widthLabel = (w) => ({ thin: L("тонка", "thin"), mid: L("середня", "medium"), thick: L("товста", "thick") }[w]);
const CROP_ORDER = ["off", "trim", "square"];
const cropLabel = (c) => ({ off: L("вимк.", "off"), trim: L("по краях", "edges"), square: L("квадрат", "square") }[c]);
const FX_SPEEDS = [0.5, 1, 1.5, 2];
const FX_STARTS = [0, 1, 2, 3, 5, 10];
const FX_SCALES = [100, 75, 50];
const nextOf = (arr, v) => arr[(arr.indexOf(v) + 1) % arr.length];
const gridLabel = (g) => (g === "off" ? L("вимк.", "off") : g.replace("x", "×"));

function fxText(code) {
  if (code === "s") {
    return L(
      "🎛 Ефекти наліпок\n\n" +
        "Діють на кожен новий файл, який надсилаєш у пакунок наліпок.\n\n" +
        "Картинки: обводка (колір і товщина), прибрати однотонний фон, обрізка, форма, розмір.\n" +
        "Нарізка: велику картинку чи відео ріже на частини N×M і додає всі.\n" +
        "Відео: швидкість, реверс, з якої секунди брати 3 секунди, зелений фон.\n\n" +
        "Обводка, фон, обрізка, форма й розмір діють лише на картинки.",
      "🎛 Sticker effects\n\n" +
        "They apply to every new file you send into a sticker pack.\n\n" +
        "Images: outline (color and width), remove a solid background, crop, shape, size.\n" +
        "Slicing: cuts a big image or video into N×M parts and adds them all.\n" +
        "Video: speed, reverse, which second to start from, green screen.\n\n" +
        "Outline, background, crop, shape and size work on images only."
    );
  }
  return L(
    "🎛 Ефекти емоджі\n\n" +
      "Діють на кожен новий файл, який надсилаєш у пакунок емоджі.\n\n" +
      "Картинки: обводка (колір і товщина), прибрати однотонний фон, автообрізка, форма.\n" +
      "Обрізка фото: велику картинку чи відео ріже на частини N×M і додає всі.\n" +
      "Відео: швидкість, реверс, з якої секунди брати 3 секунди, зелений фон.\n" +
      "Силует: для адаптивних емоджі без прозорості, малюнок темний чи світлий.\n\n" +
      "Обводка, фон, обрізка й форма діють лише на картинки.",
    "🎛 Emoji effects\n\n" +
      "They apply to every new file you send into an emoji pack.\n\n" +
      "Images: outline (color and width), remove a solid background, auto-crop, shape.\n" +
      "Photo slicing: cuts a big image or video into N×M parts and adds them all.\n" +
      "Video: speed, reverse, which second to start from, green screen.\n" +
      "Silhouette: for adaptive emoji without transparency, is the drawing dark or light.\n\n" +
      "Outline, background, crop and shape work on images only."
  );
}

function fxKeyboard(fx, code) {
  const isE = code === "e";
  const tick = (v) => (v ? "✅" : "▫️");
  const oc = fx.outlineColor in COLOR_ICON ? fx.outlineColor : "white";
  const cb = (key) => `fx:${code}:${key}`;
  const rows = [
    [
      { text: `🖍 ${L("Обводка", "Outline")}: ${fx.outline ? COLOR_ICON[oc] + " " + colorName(oc) : L("вимк.", "off")}`, callback_data: cb("outlinemenu") },
      { text: `${tick(fx.removeBg)} ${L("Прибрати фон", "Remove bg")}`, callback_data: cb("removeBg") },
    ],
    [
      { text: `✂️ ${isE ? L("Автообрізка", "Auto-crop") : L("Обрізка", "Crop")}: ${cropLabel(fx.crop)}`, callback_data: cb("crop") },
      { text: `${SHAPE_ICON[fx.shape]} ${L("Форма", "Shape")}: ${shapeLabel(fx.shape)}`, callback_data: cb("shapemenu") },
    ],
  ];
  if (isE) {
    rows.push([
      { text: `✂️ ${L("Обрізка фото", "Photo slicing")}: ${gridLabel(fx.grid)}`, callback_data: cb("gridmenu") },
      { text: `🎨 ${L("Силует", "Silhouette")}: ${fx.invert ? L("світлий малюнок", "light drawing") : L("темний малюнок", "dark drawing")}`, callback_data: cb("invert") },
    ]);
  } else {
    rows.push([
      { text: `📏 ${L("Розмір", "Size")}: ${fx.scale}%`, callback_data: cb("scale") },
      { text: `🧩 ${L("Нарізка", "Slicing")}: ${gridLabel(fx.grid)}`, callback_data: cb("gridmenu") },
    ]);
  }
  rows.push(
    [
      { text: `⏱ ${L("Швидкість", "Speed")}: ${fx.speed}×`, callback_data: cb("speed") },
      { text: `${tick(fx.reverse)} ${L("Реверс", "Reverse")}`, callback_data: cb("reverse") },
    ],
    [
      { text: `▶️ ${L("Початок відео", "Video start")}: ${fx.start} ${L("с", "s")}`, callback_data: cb("start") },
      { text: `${tick(fx.chroma)} ${L("Зелений фон", "Green screen")}`, callback_data: cb("chroma") },
    ],
    [
      { text: L("♻️ Скинути все", "♻️ Reset all"), callback_data: cb("reset") },
      { text: L("✅ Готово", "✅ Done"), callback_data: cb("done") },
    ]
  );
  return { inline_keyboard: rows };
}

function outlineKeyboard(fx, code) {
  const names = Object.keys(COLOR_ICON);
  const colorBtn = (n) => ({
    text: `${COLOR_ICON[n]}${fx.outline && fx.outlineColor === n ? "✅" : ""}`,
    callback_data: `fc:${code}:${n}`,
  });
  return {
    inline_keyboard: [
      names.slice(0, 4).map(colorBtn),
      names.slice(4).map(colorBtn),
      WIDTH_KEYS.map((w) => ({
        text: `${fx.outlineWidth === w ? "✅ " : ""}${widthLabel(w)}`,
        callback_data: `fw:${code}:${w}`,
      })),
      [
        { text: L("⛔ Без обводки", "⛔ No outline"), callback_data: `fc:${code}:off` },
        { text: L("⬅️ Назад", "⬅️ Back"), callback_data: `fb:${code}:main` },
      ],
    ],
  };
}

function shapeKeyboard(fx, code) {
  const btn = (s) => ({
    text: `${fx.shape === s ? "✅ " : ""}${SHAPE_ICON[s]} ${shapeLabel(s)}`,
    callback_data: `fs:${code}:${s}`,
  });
  return {
    inline_keyboard: [
      [btn("none"), btn("rounded")],
      [btn("circle"), btn("heart")],
      [btn("star"), btn("diamond")],
      [btn("hexagon")],
      [{ text: L("⬅️ Назад", "⬅️ Back"), callback_data: `fb:${code}:main` }],
    ],
  };
}

function gridKeyboard(fx, code) {
  const rows = [];
  for (let r = 1; r <= 5; r++) {
    const row = [];
    for (let c = 1; c <= 5; c++) {
      if (c === 1 && r === 1) {
        row.push({ text: fx.grid === "off" ? "✅ ⛔" : "⛔", callback_data: `fg:${code}:off` });
        continue;
      }
      const key = `${c}x${r}`;
      row.push({ text: `${fx.grid === key ? "✅" : ""}${c}×${r}`, callback_data: `fg:${code}:${key}` });
    }
    rows.push(row);
  }
  rows.push([{ text: L("⬅️ Назад", "⬅️ Back"), callback_data: `fb:${code}:main` }]);
  return { inline_keyboard: rows };
}

function fxView(page, fx, code) {
  if (page === "outline") {
    const oc = fx.outlineColor in COLOR_ICON ? fx.outlineColor : "white";
    const now = fx.outline ? `${COLOR_ICON[oc]} ${colorName(oc)}, ${widthLabel(fx.outlineWidth)}` : L("вимкнено", "off");
    return {
      text: L(
        `🖍 Обводка\n\nОбери колір (два верхні ряди) і товщину. Натискання кольору вмикає обводку.\nЗараз: ${now}.`,
        `🖍 Outline\n\nPick a color (top two rows) and a width. Tapping a color turns the outline on.\nNow: ${now}.`
      ),
      kb: outlineKeyboard(fx, code),
    };
  }
  if (page === "shape") {
    return {
      text: L(
        `🔷 Форма\n\nУ яку форму обрізати картинку. Для всіх форм, крім заокругленої, її спершу обрізає до квадрата по центру.\nЗараз: ${SHAPE_ICON[fx.shape]} ${shapeLabel(fx.shape)}.`,
        `🔷 Shape\n\nWhich shape to cut the image into. For every shape except rounded, it's first cropped to a centered square.\nNow: ${SHAPE_ICON[fx.shape]} ${shapeLabel(fx.shape)}.`
      ),
      kb: shapeKeyboard(fx, code),
    };
  }
  if (page === "grid") {
    return {
      text: L(
        `${code === "e" ? "✂️ Обрізка фото" : "🧩 Нарізка"}\n\n` +
          "Обери формат N×M: N частин у ширину, M у висоту. Наприклад, 3×2 це 6 частин. " +
          "Частини додаються по черзі: зліва направо, зверху вниз.\n" +
          "Для відео не більше 9 частин. У нарізці обводка, фон, форма й обрізка не діють.\n" +
          `Зараз: ${gridLabel(fx.grid)}.\n\n⛔ вимикає нарізку.`,
        `${code === "e" ? "✂️ Photo slicing" : "🧩 Slicing"}\n\n` +
          "Pick an N×M format: N parts wide, M tall. For example, 3×2 is 6 parts. " +
          "Parts are added in order: left to right, top to bottom.\n" +
          "Video is limited to 9 parts. Outline, background, shape and crop don't apply while slicing.\n" +
          `Now: ${gridLabel(fx.grid)}.\n\n⛔ turns slicing off.`
      ),
      kb: gridKeyboard(fx, code),
    };
  }
  return { text: fxText(code), kb: fxKeyboard(fx, code) };
}

function fxSummary(fx, code) {
  const on = [];
  const oc = fx.outlineColor in COLOR_ICON ? fx.outlineColor : "white";
  if (fx.outline) on.push(L(`обводка ${colorName(oc)}`, `${colorName(oc)} outline`));
  if (fx.removeBg) on.push(L("прибрати фон", "remove background"));
  if (fx.crop !== "off") on.push(L(`обрізка: ${cropLabel(fx.crop)}`, `crop: ${cropLabel(fx.crop)}`));
  if (fx.shape !== "none") on.push(L(`форма: ${shapeLabel(fx.shape)}`, `shape: ${shapeLabel(fx.shape)}`));
  if (code === "s" && fx.scale !== 100) on.push(L(`розмір ${fx.scale}%`, `size ${fx.scale}%`));
  if (fx.speed !== 1) on.push(L(`швидкість ${fx.speed}×`, `speed ${fx.speed}×`));
  if (fx.reverse) on.push(L("реверс", "reverse"));
  if (fx.start) on.push(L(`початок з ${fx.start} с`, `start at ${fx.start} s`));
  if (fx.chroma) on.push(L("зелений фон", "green screen"));
  if (fx.grid !== "off") on.push(`${code === "e" ? L("обрізка фото", "photo slicing") : L("нарізка", "slicing")} ${gridLabel(fx.grid)}`);
  if (code === "e" && fx.invert) on.push(L("світлий силует", "light silhouette"));
  return on;
}

// /effects: якщо зараз додаєш у пакунок, показуємо ефекти його типу, інакше питаємо
async function showFxEntry(chatId, userId) {
  const st = await getState(userId);
  if (st.step === "ready" && st.kind) {
    const code = st.kind === "emoji" ? "e" : "s";
    return send(chatId, fxText(code), fxKeyboard(fxOf(st, st.kind), code));
  }
  return send(chatId, L("Ефекти яких пакунків налаштовуємо?", "Effects for which packs?"), {
    inline_keyboard: [
      [{ text: L("🎛 Ефекти наліпок", "🎛 Sticker effects"), callback_data: "fx:s:menu" }],
      [{ text: L("🎛 Ефекти емоджі", "🎛 Emoji effects"), callback_data: "fx:e:menu" }],
    ],
  });
}

async function handleFx(cq, a, code, key) {
  const chatId = cq.message.chat.id;
  const userId = cq.from.id;
  const messageId = cq.message.message_id;

  // Кнопка зі старого меню
  if (code === "menu") return showFxEntry(chatId, userId);
  const kind = KINDS[code];
  if (!kind) return send(chatId, L("Це старе меню ефектів. Відкрий /effects ще раз.", "That's an old effects menu. Open /effects again."));

  const show = async (page) => {
    const fx = fxOf(await getState(userId), kind);
    const v = fxView(page, fx, code);
    return edit(chatId, messageId, v.text, v.kb);
  };

  if (a === "fb") return show("main");
  if (a === "fx") {
    if (key === "menu") return show("main");
    if (key === "outlinemenu") return show("outline");
    if (key === "shapemenu") return show("shape");
    if (key === "gridmenu") return show("grid");
    if (key === "done") {
      const on = fxSummary(fxOf(await getState(userId), kind), code);
      return edit(
        chatId,
        messageId,
        L(`✅ Ефекти ${code === "e" ? "емоджі" : "наліпок"} збережено.\n`, `✅ ${code === "e" ? "Emoji" : "Sticker"} effects saved.\n`) +
          (on.length ? L(`Зараз увімкнено: ${on.join(", ")}.`, `On now: ${on.join(", ")}.`) : L("Зараз усі ефекти вимкнені.", "All effects are off.")) +
          L("\nЗмінити: /effects", "\nChange them: /effects"),
        {
          inline_keyboard: [
            [
              code === "e"
                ? { text: L("➕ Створити емоджі", "➕ Create emoji"), callback_data: "new:emoji" }
                : { text: L("➕ Створити стікер-пак", "➕ Create sticker pack"), callback_data: "new:sticker" },
            ],
          ],
        }
      );
    }
  }

  const { ok } = await patchOpts(userId, (o) => {
    const k = code === "e" ? "fxe" : "fxs";
    const cur = { ...FX_DEFAULT, ...(o[k] || o.fx || {}) };
    if (a === "fx") {
      if (key === "reset") Object.assign(cur, FX_DEFAULT);
      else if (key === "crop") cur.crop = nextOf(CROP_ORDER, cur.crop);
      else if (key === "scale") cur.scale = nextOf(FX_SCALES, cur.scale);
      else if (key === "speed") cur.speed = nextOf(FX_SPEEDS, cur.speed);
      else if (key === "start") cur.start = nextOf(FX_STARTS, cur.start);
      else if (["removeBg", "reverse", "chroma", "invert"].includes(key)) cur[key] = !cur[key];
    } else if (a === "fc") {
      if (key === "off") cur.outline = false;
      else if (COLOR_ICON[key]) {
        cur.outline = true;
        cur.outlineColor = key;
      }
    } else if (a === "fw") {
      if (WIDTH_KEYS.includes(key)) {
        cur.outline = true;
        cur.outlineWidth = key;
      }
    } else if (a === "fs") {
      if (SHAPE_KEYS.includes(key)) cur.shape = key;
    } else if (a === "fg") {
      if (key === "off" || /^[1-5]x[1-5]$/.test(key)) cur.grid = key;
    }
    o[k] = cur;
    return o;
  });

  // Після вибору кольору чи товщини лишаємось у підменю обводки, після форми й нарізки повертаємось
  await show(a === "fc" || a === "fw" ? "outline" : "main");
  if (!ok) {
    await send(
      chatId,
      L(
        "⚠️ Не вдалося зберегти ефекти в базі. Потрібна колонка opts у таблиці users. Поки що ефекти можуть «забуватись».",
        "⚠️ Couldn't save effects to the database. The users table needs an opts column. Effects may be forgotten for now."
      )
    );
  }
}

// ---------- Меню: наліпки й емоджі ----------
function kindMenu(which) {
  if (which === "sticker") {
    return {
      text: L("🖼 Наліпки\n\nНалаштуй ефекти або одразу створи пакунок.", "🖼 Stickers\n\nSet up effects or create a pack right away."),
      kb: {
        inline_keyboard: [
          [{ text: L("🎛 Ефекти наліпок", "🎛 Sticker effects"), callback_data: "fx:s:menu" }],
          [{ text: L("➕ Створити пакунок стікерів", "➕ Create a sticker pack"), callback_data: "new:sticker" }],
          [{ text: L("⬅️ Назад", "⬅️ Back"), callback_data: "mn:main" }],
        ],
      },
    };
  }
  return {
    text: L(
      "😀 Емоджі\n\nНалаштуй ефекти або створи пакунок: адаптивні міняють колір під текст, звичайні можуть бути будь-якими.",
      "😀 Emoji\n\nSet up effects or create a pack: adaptive ones change color with the text, regular ones can be anything."
    ),
    kb: {
      inline_keyboard: [
        [{ text: L("🎛 Ефекти емоджі", "🎛 Emoji effects"), callback_data: "fx:e:menu" }],
        [{ text: L("🎨 Створити адаптивні", "🎨 Create adaptive"), callback_data: "t:emoji:adaptive" }],
        [{ text: L("😀 Створити звичайні", "😀 Create regular"), callback_data: "t:emoji:mixed" }],
        [{ text: L("⬅️ Назад", "⬅️ Back"), callback_data: "mn:main" }],
      ],
    },
  };
}

async function handleMenu(cq, which) {
  const chatId = cq.message.chat.id;
  const messageId = cq.message.message_id;
  const view = which === "main" ? { text: L("Що створюємо?", "What shall we create?"), kb: mainMenu() } : kindMenu(which);
  if (!view || !view.kb) return;
  return edit(chatId, messageId, view.text, view.kb);
}


// ---------- Головна логіка ----------

// ---------- Емоджі для всіх наліпок пакунку ----------
// Зберігається в налаштуваннях: opts.packEmoji[назва_набору] = ["😎", ...]
const packEmojiOf = (st) => {
  const v = (parseOpts(st).packEmoji || {})[st.pack_name];
  return Array.isArray(v) && v.length ? v : null;
};

async function setPackEmoji(userId, packName, list) {
  return patchOpts(userId, (o) => {
    o.packEmoji = o.packEmoji || {};
    if (list && list.length) o.packEmoji[packName] = list;
    else delete o.packEmoji[packName];
    return o;
  });
}

const skipEmojiKb = () => ({
  inline_keyboard: [
    [{ text: L("⏭ Пропустити", "⏭ Skip"), callback_data: "de:skip" }],
    btnCancel(),
  ],
});

function readyText(st) {
  return (
    whatToSend(st.kind, st.variant) +
    "\n\n" +
    (st.kind === "sticker"
      ? L("Підпис до картинки стане текстом на наліпці («верх//низ» для двох написів), емоджі в підписі стануть емоджі наліпки.\n\n", "A caption on an image becomes text on the sticker (“top//bottom” for two lines); emoji in the caption become the sticker's emoji.\n\n")
      : "") +
    (st.kind === "sticker"
      ? L("Можна також пересилати готові наліпки з інших пакунків.", "You can also forward ready stickers from other packs.")
      : L("Можна також пересилати готові кастомні емоджі.", "You can also forward ready custom emoji.")) +
    "\n" +
    DONE_HINT()
  );
}

async function skipDefEmoji(chatId, userId) {
  const st = await getState(userId);
  if (st.step !== "defemoji") return;
  await saveState(userId, { step: "ready" });
  if (await afterReady(chatId, userId, st)) return;
  return send(chatId, L("Добре, без спільного емоджі.\n\n", "Okay, no shared emoji.\n\n") + readyText(st));
}

// ---------- Налаштування та мова ----------
const LV_ORDER = ["both", "name", "link"];
const SORT_ORDER = ["new", "used"];
const nextIn = (arr, v) => arr[(arr.indexOf(v) + 1) % arr.length];

function settingsView(o) {
  const lang = o.lang === "en" ? "en" : "uk";
  const lv = o.lv || "both";
  const so = o.sort || "new";
  const lvName = { both: L("назва і посилання", "title and link"), name: L("лише назва", "title only"), link: L("лише посилання", "link only") }[lv];
  const capsName = o.caps === "off" ? L("вимкнено", "off") : L("увімкнено", "on");
  const soName = { new: L("спершу нові", "newest first"), used: L("спершу ті, що нещодавно використовував(-ла)", "recently used first") }[so];
  return {
    text:
      L("⚙️ Налаштування", "⚙️ Settings") +
      "\n\n" +
      `🌐 ${L("Мова", "Language")}: ${lang === "en" ? "English" : "Українська"}\n` +
      `👁 ${L("Список пакунків", "Pack list")}: ${lvName}\n` +
      `↕️ ${L("Порядок", "Order")}: ${soName}\n` +
      `✍️ ${L("Текст із підпису на наліпці", "Caption text on stickers")}: ${capsName}\n\n` +
      L("Натисни кнопку, щоб змінити.", "Tap a button to change it."),
    kb: {
      inline_keyboard: [
        [{ text: `🌐 ${lang === "en" ? "English" : "Українська"}`, callback_data: "st:lg" }],
        [{ text: `👁 ${lvName}`, callback_data: "st:lv" }],
        [{ text: `↕️ ${so === "new" ? L("Нові першими", "Newest first") : L("Нещодавні першими", "Recent first")}`, callback_data: "st:so" }],
        [{ text: `✍️ ${L("Текст із підпису", "Caption text")}: ${capsName}`, callback_data: "st:cp" }],
      ],
    },
  };
}

async function applyLang(chatId, userId, lang) {
  await patchOpts(userId, (o) => {
    o.lang = lang;
    return o;
  });
  const store = als.getStore();
  if (store) store.lang = lang;
  const cur = await getState(userId);
  if ("lang" in cur) await saveState(userId, { lang }); // для розсилки за мовою
  await tg("setMyCommands", {
    commands: commandList(lang),
    scope: { type: "chat", chat_id: chatId },
  });
}

async function showSettings(chatId, userId, messageId) {
  const o = parseOpts(await getState(userId));
  const v = settingsView(o);
  return messageId ? edit(chatId, messageId, v.text, v.kb) : send(chatId, v.text, v.kb);
}

async function handleSettings(cq, key) {
  const chatId = cq.message.chat.id;
  const userId = cq.from.id;
  const messageId = cq.message.message_id;
  if (key === "lg") {
    const cur = parseOpts(await getState(userId)).lang === "en" ? "en" : "uk";
    await applyLang(chatId, userId, cur === "en" ? "uk" : "en");
  } else if (key === "lv" || key === "so" || key === "cp") {
    await patchOpts(userId, (o) => {
      if (key === "lv") o.lv = nextIn(LV_ORDER, o.lv || "both");
      else if (key === "so") o.sort = nextIn(SORT_ORDER, o.sort || "new");
      else o.caps = o.caps === "off" ? "on" : "off";
      return o;
    });
  }
  return showSettings(chatId, userId, messageId);
}

function langKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "🇺🇦 Українська", callback_data: "lg:uk" },
        { text: "🇬🇧 English", callback_data: "lg:en" },
      ],
    ],
  };
}

// ---------- Список пакунків ----------
function packKeyboard(id, kind) {
  const rows = [
    [
      { text: L("➕ Додати", "➕ Add"), callback_data: `pa:${id}` },
      { text: L("✏️ Назва", "✏️ Rename"), callback_data: `pr:${id}` },
    ],
    [
      { text: L("🙂 Змінити емоджі", "🙂 Change emoji"), callback_data: `pe:${id}` },
      { text: L("↕️ Порядок", "↕️ Reorder"), callback_data: `po:${id}` },
    ],
    [
      { text: L("🖼 Обкладинка", "🖼 Cover"), callback_data: `pc:${id}` },
      { text: L("🔎 Ключові слова", "🔎 Keywords"), callback_data: `pk:${id}` },
    ],
    [{ text: L("😎 Емоджі для всіх наліпок", "😎 Emoji for all stickers"), callback_data: `pj:${id}` }],
    [
      { text: L("📦 Перемістити елемент", "📦 Move an item"), callback_data: `pv:${id}` },
      { text: L("📑 Зробити копію", "📑 Make a copy"), callback_data: `pb:${id}` },
    ],
    [
      { text: L("➖ Видалити елемент", "➖ Delete an item"), callback_data: `px:${id}` },
      { text: L("🗑 Видалити пакунок", "🗑 Delete pack"), callback_data: `pd:${id}` },
    ],
    [{ text: L("⬅️ До списку", "⬅️ Back to list"), callback_data: "my:list" }],
  ];
  return { inline_keyboard: rows };
}

async function showMyPacks(chatId, userId) {
  const o = parseOpts(await getState(userId));
  let rows = await listPacks(userId, 60);
  if (rows === null) {
    return send(chatId, L("Не вдалося прочитати список 😕 Спробуй трохи пізніше.", "Couldn't load the list 😕 Try again in a bit."));
  }
  // Один пакунок не показуємо двічі
  const seen = new Set();
  rows = rows.filter((r) => (seen.has(r.pack_name) ? false : seen.add(r.pack_name)));

  if ((o.sort || "new") === "used") {
    const used = o.used || {};
    rows.sort(
      (a, b) =>
        (used[b.pack_name] || new Date(b.created_at).getTime()) -
        (used[a.pack_name] || new Date(a.created_at).getTime())
    );
  }
  const total = rows.length;
  rows = rows.slice(0, 25);

  const checked = await Promise.all(
    rows.map(async (row) => {
      const r = await tg("getStickerSet", { name: row.pack_name });
      return { row, set: r.ok ? r.result : null, desc: r.description || "" };
    })
  );

  const alive = [];
  for (const c of checked) {
    if (c.set) {
      alive.push(c);
    } else if (
      /STICKERSET_INVALID|not found/i.test(c.desc) &&
      Date.now() - new Date(c.row.created_at).getTime() > 3600 * 1000
    ) {
      await deletePackRow(c.row.pack_name); // пакунок видалений, прибираємо зі списку
    }
  }

  if (!alive.length) {
    return send(
      chatId,
      L("Тут поки порожньо. Створи перший пакунок 👇", "Nothing here yet. Create your first pack 👇"),
      mainMenu()
    );
  }

  const view = o.lv || "both";
  const lines = alive.map((c, i) => {
    const base = c.row.kind === "emoji" ? "addemoji" : "addstickers";
    const link = `<a href="${setLink(c.row)}">t.me/${base}/${esc(shortName(c.row.pack_name))}</a>`;
    const title = esc(c.set.title || c.row.title || "");
    const head = view === "link" ? link : view === "name" ? `<b>${title}</b>` : `<b>${title}</b>\n    ${link}`;
    return `${i + 1}. ${head} · ${c.set.stickers.length} ${L("шт.", "pcs")}`;
  });
  const kb = {
    inline_keyboard: [
      ...alive.map((c, i) => [
        { text: `${i + 1}. ${(c.set.title || "").slice(0, 32)}`, callback_data: `pm:${packIdOf(c.row.pack_name)}` },
      ]),
      [
        { text: L("📄 Список файлом", "📄 List as a file"), callback_data: "pf:go" },
        { text: L("⚙️ Налаштування", "⚙️ Settings"), callback_data: "st:open" },
      ],
    ],
  };
  const more =
    total > alive.length
      ? "\n\n" + L(`Показано ${alive.length} із ${total}. Усі є у файлі.`, `Showing ${alive.length} of ${total}. All are in the file.`)
      : "";
  return sendHtml(chatId, `📚 ${L("Твої пакунки", "Your packs")}\n\n${lines.join("\n")}${more}\n\n${L("Обери пакунок, щоб керувати ним.", "Pick a pack to manage it.")}`, kb);
}

// Усі пакунки з посиланнями й датами створення одним файлом
async function sendPacksFile(chatId, userId) {
  const rows = await listPacks(userId, 500);
  if (rows === null) {
    return send(chatId, L("Не вдалося прочитати список 😕", "Couldn't load the list 😕"));
  }
  if (!rows.length) return send(chatId, L("Пакунків ще немає.", "No packs yet."));
  const lines = rows.map((r, i) => {
    const d = new Date(r.created_at);
    const date = isNaN(d) ? "-" : d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
    return `${i + 1}. ${r.title || "-"}\n   ${setLink(r)}\n   ${L("Створено", "Created")}: ${date}`;
  });
  const buf = Buffer.from(lines.join("\n\n") + "\n", "utf-8");
  return sendDocument(chatId, buf, "packs.txt", "text/plain", L(`Твої пакунки: ${rows.length}`, `Your packs: ${rows.length}`));
}

async function packAction(action, id, chatId, userId) {
  const name = await resolvePackName(userId, id);
  const row = name ? await getPackRow(userId, name) : null;
  if (!row) return send(chatId, L("Не знайшла такий пакунок 🤷 Відкрий /packs ще раз.", "I can't find that pack 🤷 Open /packs again."));
  const link = setLink({ kind: row.kind, pack_name: name });

  if (["pe", "po", "pk", "pv", "pb", "pdb", "pj", "pjc", "pja", "pjn", "pc", "pcp", "pcu", "pcr"].includes(action)) {
    return packExtra(action, id, row, name, chatId, userId);
  }

  if (action === "pm") {
    const r = await tg("getStickerSet", { name });
    if (!r.ok) return send(chatId, L("Цього пакунку вже немає в Telegram.", "This pack no longer exists in Telegram."));
    await touchPack(userId, name);
    return send(chatId, `«${r.result.title}» · ${r.result.stickers.length} ${L("шт.", "pcs")}\n${link}`, packKeyboard(id, row.kind));
  }

  if (action === "pa") {
    const variant = row.variant || "mixed";
    await saveState(userId, { kind: row.kind, variant, title: row.title, pack_name: name, step: "ready" });
    await touchPack(userId, name);
    const defE = (parseOpts(await getState(userId)).packEmoji || {})[name];
    return send(
      chatId,
      L(`Додаємо в «${row.title}» ✅\n${link}\n`, `Adding to “${row.title}” ✅\n${link}\n`) +
        (defE && defE.length ? L(`Емоджі для всіх: ${defE.join(" ")}\n`, `Emoji for all: ${defE.join(" ")}\n`) : "") +
        "\n" +
        (whatToSend(row.kind, variant) || L("Надсилай файли чи пересилай готові наліпки.", "Send files or forward ready stickers.")) +
        "\n\n" +
        DONE_HINT()
    );
  }

  if (action === "pr") {
    await saveState(userId, { kind: row.kind, title: row.title, pack_name: name, step: "rename" });
    return send(chatId, L(`Напиши нову назву для «${row.title}» (до 64 символів).`, `Send a new title for “${row.title}” (up to 64 characters).`), { inline_keyboard: [btnCancel()] });
  }

  if (action === "px") {
    await saveState(userId, { kind: row.kind, title: row.title, pack_name: name, step: "remove" });
    return send(
      chatId,
      L(
        `Перешли наліпку чи емоджі з «${row.title}», яку треба видалити. Кілька кастомних емоджі в одному повідомленні видаляться всі разом.\n`,
        `Forward the sticker or emoji from “${row.title}” to delete. Several custom emoji in one message are deleted together.\n`
      ) + DONE_HINT()
    );
  }

  if (action === "pd") {
    return send(chatId, L(`Видалити «${row.title}»? Це незворотно.`, `Delete “${row.title}”? This can't be undone.`), {
      inline_keyboard: [
        [
          { text: L("Так, видалити", "Yes, delete"), callback_data: `pdy:${id}` },
          { text: L("Скасувати", "Cancel"), callback_data: `pm:${id}` },
        ],
        [{ text: L("💾 Спершу зробити копію", "💾 Make a copy first"), callback_data: `pdb:${id}` }],
      ],
    });
  }

  if (action === "pdy") {
    const res = await tg("deleteStickerSet", { name });
    if (!res.ok) return failTg(chatId, res);
    await deletePackRow(name);
    await setPackEmoji(userId, name, null);
    await saveState(userId, { step: null, pack_name: null });
    return send(chatId, L("Пакунок видалено 🗑", "Pack deleted 🗑"), mainMenu());
  }
}

async function packExtra(action, id, row, name, chatId, userId) {
  const base = { kind: row.kind, title: row.title, pack_name: name };
  const cancelKb = { inline_keyboard: [btnCancel()] };

  if (action === "pe") {
    await saveState(userId, { ...base, step: "emoji_pick" });
    return send(chatId, L(`Перешли наліпку чи емоджі з «${row.title}», емоджі якої змінюємо.\n`, `Forward the sticker or emoji from “${row.title}” whose emoji you want to change.\n`) + DONE_HINT());
  }
  if (action === "po") {
    await saveState(userId, { ...base, step: "pos_pick" });
    return send(chatId, L(`Перешли наліпку з «${row.title}», яку треба пересунути.\n`, `Forward the sticker from “${row.title}” you want to move.\n`) + DONE_HINT());
  }
  if (action === "pk") {
    await saveState(userId, { ...base, step: "kw_pick" });
    return send(chatId, L(`Перешли наліпку з «${row.title}», для якої додаємо ключові слова пошуку.\n`, `Forward the sticker from “${row.title}” to add search keywords to.\n`) + DONE_HINT());
  }
  if (action === "pv") {
    await saveState(userId, { ...base, step: "move_pick" });
    return send(chatId, L(`Перешли наліпку з «${row.title}», яку переносимо в інший твій пакунок.\n`, `Forward the sticker from “${row.title}” to move into another of your packs.\n`) + DONE_HINT());
  }

  // Обкладинка
  if (action === "pc") {
    const rows = [[{ text: L("🎯 Обрати з пакунку", "🎯 Pick from the pack"), callback_data: `pcp:${id}` }]];
    if (row.kind === "sticker") {
      rows.push([{ text: L("🖼 Завантажити своє", "🖼 Upload my own"), callback_data: `pcu:${id}` }]);
    }
    rows.push([{ text: L("↩️ Стандартна", "↩️ Default"), callback_data: `pcr:${id}` }]);
    rows.push([{ text: L("⬅️ Назад", "⬅️ Back"), callback_data: `pm:${id}` }]);
    return send(chatId, L(`Обкладинка «${row.title}»`, `Cover of “${row.title}”`), { inline_keyboard: rows });
  }
  if (action === "pcp") {
    await saveState(userId, { ...base, step: "cover_pick" });
    return send(chatId, L(`Перешли ${row.kind === "emoji" ? "емоджі" : "наліпку"} з «${row.title}», яка стане обкладинкою.\n`, `Forward the ${row.kind === "emoji" ? "emoji" : "sticker"} from “${row.title}” to use as the cover.\n`) + DONE_HINT());
  }
  if (action === "pcu") {
    await saveState(userId, { ...base, step: "thumb" });
    return send(chatId, L("Надішли картинку, наліпку чи відео/GIF для обкладинки. Краще квадратну.\n", "Send an image, sticker or video/GIF for the cover. Square works best.\n") + DONE_HINT());
  }
  if (action === "pcr") {
    let res;
    if (row.kind === "emoji") {
      res = await tg("setCustomEmojiStickerSetThumbnail", { name });
    } else {
      const info = await tg("getStickerSet", { name });
      if (!info.ok) return failTg(chatId, info);
      res = await tg("setStickerSetThumbnail", {
        name,
        user_id: userId,
        format: stickerFormat(info.result.stickers[0]),
      });
    }
    if (!res.ok) return failTg(chatId, res);
    return send(chatId, L("Повернула стандартну обкладинку ✅", "Default cover restored ✅"));
  }

  if (action === "pj") {
    await saveState(userId, { ...base, step: "setemoji" });
    const cur = packEmojiOf(await getState(userId));
    return send(
      chatId,
      L(
        `Надішли емоджі (до 5), яке прив'язуватиметься до всіх нових наліпок «${row.title}».\nЗараз: ${cur ? cur.join(" ") : "не задано"}.\n`,
        `Send an emoji (up to 5) to attach to all new stickers of “${row.title}”.\nNow: ${cur ? cur.join(" ") : "not set"}.\n`
      ) + DONE_HINT(),
      { inline_keyboard: [[{ text: L("🧹 Прибрати спільне емоджі", "🧹 Remove shared emoji"), callback_data: `pjc:${id}` }]] }
    );
  }
  if (action === "pjc") {
    await setPackEmoji(userId, name, null);
    return send(chatId, L("Спільне емоджі прибрано ✅", "Shared emoji removed ✅"));
  }
  if (action === "pjn") {
    return send(chatId, L("Добре, лише для нових наліпок ✅", "Okay, only for new stickers ✅"));
  }
  if (action === "pja") {
    const list = (parseOpts(await getState(userId)).packEmoji || {})[name];
    if (!list || !list.length) return send(chatId, L("Спільне емоджі не задано.", "No shared emoji is set."));
    const info = await tg("getStickerSet", { name });
    if (!info.ok) return failTg(chatId, info);
    const all = info.result.stickers;
    const pr = await progress(chatId, L("⏳ Змінюю емоджі…", "⏳ Changing emoji…"));
    const deadline = Date.now() + 45000;
    let done = 0;
    let failed = 0;
    for (let i = 0; i < all.length; i++) {
      if (Date.now() > deadline) break;
      const r = await tg("setStickerEmojiList", { sticker: all[i].file_id, emoji_list: list });
      if (r.ok) done++;
      else failed++;
      await pr.set(i + 1, all.length);
    }
    return pr.end(
      L(`Готово ✅ Оновлено ${done} із ${all.length}.`, `Done ✅ Updated ${done} of ${all.length}.`) +
        (done + failed < all.length ? L("\nНе вистачило часу, натисни кнопку ще раз.", "\nRan out of time, tap the button again.") : "") +
        (failed ? L(`\n(${failed} не вдалося)`, `\n(${failed} failed)`) : "")
    );
  }
  if (action === "pb") {
    return startCopy(chatId, userId, { src: name, deleteAfter: null });
  }
  if (action === "pdb") {
    // Одна копія, після неї оригінал видаляється (лише якщо копія повна)
    return startCopy(chatId, userId, { src: name, deleteAfter: name });
  }
}

// ---------- Копіювання пакунку ----------
// Кожне копіювання це один новий пакунок з новим унікальним посиланням.
// Прогрес зберігається (opts.job), тому великий пакунок можна дозавершити кнопкою.
const continueKb = () => ({
  inline_keyboard: [[{ text: L("▶️ Продовжити", "▶️ Continue"), callback_data: "cj:go" }]],
});

async function startClone(chatId, userId) {
  await saveState(userId, { step: "clone" });
  return send(
    chatId,
    L(
      "Надішли посилання на пакунок або будь-яку наліпку чи емоджі з нього.\n\nЗроблю повну копію, яку можна редагувати. Щоразу виходить новий пакунок з новим посиланням.",
      "Send a link to a pack, or any sticker or emoji from it.\n\nI'll make a full copy you can edit. Each time you get a new pack with a new link."
    ),
    { inline_keyboard: [btnCancel()] }
  );
}

// Пакунок можна вказати наліпкою, кастомним емоджі або посиланням (також із t.me)
async function cloneFromInput(msg, text) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  let name = msg.sticker && msg.sticker.set_name;
  if (!name && msg.sticker) {
    return send(
      chatId,
      L("Ця наліпка не з пакунку. Надішли наліпку з пакунку або посилання на нього.", "This sticker isn't from a pack. Send a sticker from a pack, or a link to it.")
    );
  }
  if (!name) {
    const ref = parseSetRef(text);
    if (ref) name = ref.name;
  }
  if (!name) {
    return send(
      chatId,
      L(
        "Надішли посилання на пакунок (наприклад, t.me/addstickers/назва) або наліпку чи емоджі з нього. Скасувати: /cancel.",
        "Send a pack link (like t.me/addstickers/name) or a sticker or emoji from it. Cancel: /cancel."
      ),
      { inline_keyboard: [btnCancel()] }
    );
  }
  const info = await tg("getStickerSet", { name });
  if (!info.ok) {
    return send(
      chatId,
      L(
        "Не знайшла такий пакунок 🤷 Перевір посилання: воно має вести на пакунок стікерів чи емоджі.",
        "I can't find that pack 🤷 Check the link: it should point to a sticker or emoji pack."
      )
    );
  }
  return startCopy(chatId, userId, { src: info.result.name, deleteAfter: null });
}

async function saveJob(userId, job) {
  return patchOpts(userId, (o) => {
    if (job) o.job = job;
    else delete o.job;
    delete o.tmp;
    return o;
  });
}

// Нове копіювання: старе незавершене забувається
async function startCopy(chatId, userId, tmp) {
  if (!tmp.deleteAfter && typeof checkPackLimit === "function" && !(await checkPackLimit(chatId, userId))) return;
  await saveJob(userId, {
    src: tmp.src,
    name: null,
    missing: [],
    deleteAfter: tmp.deleteAfter || null,
  });
  await saveState(userId, { step: null });
  return runCloneJob(chatId, userId);
}

// Додає одну наліпку; при ліміті Telegram чекає й пробує ще, поки є час
async function addOne(userId, name, input, deadline) {
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await tg("addStickerToSet", { user_id: userId, name, sticker: input });
    if (r.ok) return { ok: true };
    last = r;
    const wait = r.parameters && r.parameters.retry_after;
    if (r.error_code === 429 && wait) {
      if (Date.now() + wait * 1000 > deadline) return { ok: false, retryLater: true, err: r.description };
      await sleep(wait * 1000 + 300);
      continue;
    }
    if (r.error_code >= 500 || !r.error_code) {
      await sleep(700);
      continue;
    }
    break; // постійна помилка, повтор не допоможе
  }
  return { ok: false, err: (last && last.description) || "unknown" };
}

async function runCloneJob(chatId, userId) {
  const st = await getState(userId);
  const job = parseOpts(st).job;
  if (!job) return send(chatId, L("Немає незавершеного копіювання.", "There's no unfinished copy."), mainMenu());

  const srcRes = await tg("getStickerSet", { name: job.src });
  if (!srcRes.ok) {
    await saveJob(userId, null);
    return send(chatId, L("Не вдалося відкрити пакунок 😕 Можливо, його видалили.", "Couldn't open the pack 😕 It may have been deleted."));
  }
  const src = srcRes.result;
  if (src.sticker_type === "mask") {
    await saveJob(userId, null);
    return send(chatId, L("Маскові пакунки не підтримую 🙂", "I don't support mask packs 🙂"));
  }

  const isEmoji = src.sticker_type === "custom_emoji";
  const kind = isEmoji ? "emoji" : "sticker";
  const items = src.stickers;
  const toInput = (x) => ({
    sticker: x.file_id,
    format: stickerFormat(x),
    emoji_list: [x.emoji || "😀"],
  });

  const deadline = Date.now() + 58000;
  const errors = [];
  let paused = false;

  const pr = await progress(
    chatId,
    job.name
      ? L("⏳ Продовжую копіювати…", "⏳ Continuing the copy…")
      : L(`⏳ Копіюю «${src.title}»`, `⏳ Copying “${src.title}”`)
  );

  // 1. Пакунок створюється відразу з перших 50 елементів (Telegram дозволяє до 50 за раз)
  let name = job.name;
  if (name) {
    const cur = await tg("getStickerSet", { name });
    if (!cur.ok) name = null; // копію встигли видалити, робимо нову
  }
  if (!name) {
    job.missing = [];
    name = makePackName(newTs(), userId);
    const tail = L(" (копія)", " (copy)");
    const title = src.title.slice(0, 64 - tail.length) + tail;
    const body = {
      user_id: userId,
      name,
      title,
      stickers: items.slice(0, 50).map(toInput),
      sticker_type: isEmoji ? "custom_emoji" : "regular",
    };
    if (isEmoji && items[0].needs_repainting) body.needs_repainting = true;
    let created = await tg("createNewStickerSet", body);
    if (!created.ok) {
      // Якщо пачку не прийнято, пробуємо з одного елемента й додаємо решту по одному
      body.stickers = [toInput(items[0])];
      created = await tg("createNewStickerSet", body);
      if (!created.ok) {
        await saveJob(userId, null);
        return pr.end(L(`Не вийшло створити копію 😕\n${explain(created.description)}`, `Couldn't create the copy 😕\n${explain(created.description)}`));
      }
    }
    await recordPack({ pack_name: name, user_id: userId, title, kind, variant: "mixed", source_set: src.name });
    await touchPack(userId, name);
    job.name = name;
    await saveJob(userId, job);
  }

  // 2. Скільки вже оброблено: те, що є в пакунку, плюс те, що не вдалося
  const have = await tg("getStickerSet", { name });
  const size = have.ok ? have.result.stickers.length : 0;
  let next = Math.min(items.length, size + (job.missing || []).length);
  await pr.set(next, items.length);

  // 3. Додаємо решту по порядку
  let sinceSave = 0;
  for (; next < items.length; next++) {
    if (Date.now() > deadline) {
      paused = true;
      break;
    }
    const r = await addOne(userId, name, toInput(items[next]), deadline);
    if (!r.ok) {
      if (r.retryLater) {
        paused = true;
        break;
      }
      job.missing.push(next);
      errors.push(r.err);
      console.error("clone add failed:", next, r.err);
    }
    if (++sinceSave >= 25) {
      sinceSave = 0;
      await saveJob(userId, job);
    }
    await pr.set(next + 1, items.length);
  }

  // 4. Невдалі пробуємо ще раз, поки є час
  if (!paused && job.missing.length) {
    const still = [];
    for (const idx of job.missing) {
      if (Date.now() > deadline) {
        still.push(idx);
        continue;
      }
      const r = await addOne(userId, name, toInput(items[idx]), deadline);
      if (!r.ok) {
        still.push(idx);
        errors.push(r.err);
      }
    }
    job.missing = still;
  }

  const link = setLink({ kind, pack_name: name });
  const total = await tg("getStickerSet", { name });
  const count = total.ok ? total.result.stickers.length : "?";

  if (paused || job.missing.length) {
    await saveJob(userId, job);
    const reason = errors.length ? "\n" + explain(errors[errors.length - 1]) : "";
    return pr.end(
      L(`Скопійовано ${count} із ${items.length}.\n${link}\n\n`, `Copied ${count} of ${items.length}.\n${link}\n\n`) +
        (paused
          ? L("Не вистачило часу за один раз. Натисни кнопку, і я допишу решту в ту саму копію.", "Ran out of time in one go. Tap the button and I'll finish the rest in the same copy.")
          : L(
              `Не вдалося додати ${job.missing.length} шт.${reason}\nНатисни кнопку, щоб спробувати ще раз (вони потраплять у кінець).`,
              `Couldn't add ${job.missing.length}.${reason}\nTap the button to try again (they'll land at the end).`
            )),
      continueKb()
    );
  }

  await saveJob(userId, null);
  let tail = "";
  if (job.deleteAfter) {
    const del = await tg("deleteStickerSet", { name: job.deleteAfter });
    if (del.ok) {
      await deletePackRow(job.deleteAfter);
      await setPackEmoji(userId, job.deleteAfter, null);
      tail = L("\n\nОригінал видалено 🗑", "\n\nOriginal deleted 🗑");
    } else {
      tail = L(`\n\nКопію створено, але оригінал не видалився: ${explain(del.description)}`, `\n\nThe copy is ready, but the original wasn't deleted: ${explain(del.description)}`);
    }
  }
  return pr.end(
    L(
      `Готово ✅ Скопійовано ${count} із ${items.length}.\n${link}\n\nКопія є в /packs, там її можна редагувати.`,
      `Done ✅ Copied ${count} of ${items.length}.\n${link}\n\nThe copy is in /packs, where you can edit it.`
    ) + tail,
    mainMenu()
  );
}

// ---------- Переміщення, обкладинка, витягнути файл ----------
async function sendMoveTargets(chatId, userId, st) {
  const rows = ((await listPacks(userId)) || []).filter(
    (r) => r.kind === st.kind && r.pack_name !== st.pack_name
  );
  const alive = [];
  for (const row of rows.slice(0, 20)) {
    const r = await tg("getStickerSet", { name: row.pack_name });
    if (r.ok) alive.push({ row, set: r.result });
  }
  if (!alive.length) {
    return send(
      chatId,
      L("Інших твоїх пакунків такого типу немає. Створи новий: /newsticker чи /newemoji.\n", "You have no other packs of this type. Create one: /newsticker or /newemoji.\n") + DONE_HINT()
    );
  }
  return send(chatId, L("Куди перемістити?", "Move it where?"), {
    inline_keyboard: alive.map((a) => [
      { text: `${(a.set.title || "").slice(0, 30)} (${a.set.stickers.length})`, callback_data: `mt:${packIdOf(a.row.pack_name)}` },
    ]),
  });
}

async function moveTo(id, chatId, userId) {
  const st = await getState(userId);
  const tmp = parseOpts(st).tmp;
  const targetName = await resolvePackName(userId, id);
  const row = targetName ? await getPackRow(userId, targetName) : null;
  if (st.step !== "move_target" || !tmp || !row || row.kind !== st.kind) {
    return send(chatId, L("Спершу перешли наліпку, яку переносимо (меню пакунку → Перемістити елемент).", "First forward the sticker to move (pack menu → Move an item)."));
  }
  try {
    const buf = await downloadFile(tmp.file_id);
    const file =
      tmp.format === "video"
        ? { buffer: buf, mime: "video/webm", filename: "sticker.webm" }
        : tmp.format === "animated"
        ? { buffer: buf, mime: "application/x-tgsticker", filename: "sticker.tgs" }
        : { buffer: buf, mime: "image/webp", filename: "sticker.webp" };

    // Спершу видаляємо з початкового (поки діє file_id), потім додаємо в новий
    const del = await tg("deleteStickerFromSet", { sticker: tmp.file_id });
    if (!del.ok) return fail(chatId, explain(del.description));
    const target = { kind: row.kind, variant: row.variant, title: row.title, pack_name: targetName };
    const add = await uploadToSet(userId, target, file, tmp.emoji || "😀", tmp.format);
    if (!add.ok) {
      // Повертаємо наліпку назад
      await uploadToSet(userId, { ...target, pack_name: st.pack_name, title: st.title }, file, tmp.emoji || "😀", tmp.format);
      return fail(chatId, L(`Не вдалося додати в новий пакунок, наліпку повернула назад.\n${explain(add.description)}`, `Couldn't add it to the new pack, so I put it back.\n${explain(add.description)}`));
    }
    await saveState(userId, { step: "move_pick" });
    return send(chatId, L(`Перенесла в «${row.title}» ✅ Перешли ще одну.\n`, `Moved to “${row.title}” ✅ Forward another one.\n`) + DONE_HINT());
  } catch (e) {
    console.error(e);
    return failErr(chatId, e);
  }
}

// Обкладинка зі своєї картинки/відео або з наліпки
async function applyThumb(chatId, userId, st, src) {
  try {
    const form = new FormData();
    form.append("user_id", String(userId));
    form.append("name", st.pack_name);
    if (src.isTgs) {
      form.append("format", "animated");
      form.append("thumbnail", src.fileId);
    } else {
      const buf = await downloadFile(src.fileId);
      if (src.isVideo) {
        const webm = await toWebm(buf, true, false, { maxBytes: 32 * 1024 });
        form.append("format", "video");
        form.append("thumbnail", new Blob([webm], { type: "video/webm" }), "thumb.webm");
      } else {
        const png = await sharp(buf)
          .resize(100, 100, { fit: "contain", background: TRANSPARENT })
          .png()
          .toBuffer();
        form.append("format", "static");
        form.append("thumbnail", new Blob([png], { type: "image/png" }), "thumb.png");
      }
    }
    const res = await tgForm("setStickerSetThumbnail", form);
    if (!res.ok) return failTg(chatId, res);
    await saveState(userId, { step: null });
    return send(chatId, L("Обкладинку змінено ✅ Telegram може показати її не одразу.", "Cover changed ✅ Telegram may take a moment to show it."));
  } catch (e) {
    console.error(e);
    return failErr(chatId, e);
  }
}

async function setThumb(msg, st) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const sk = msg.sticker;
  const mime = msg.document?.mime_type || "";
  const isTgs = !!(sk && sk.is_animated);
  const isVideo = !!(
    msg.video || msg.animation || msg.video_note ||
    (msg.document && (mime.startsWith("video/") || mime === "image/gif")) ||
    (sk && sk.is_video)
  );
  const isImage = !!(
    msg.photo ||
    (msg.document && mime.startsWith("image/") && mime !== "image/gif") ||
    (sk && !sk.is_video && !sk.is_animated)
  );
  if (!isTgs && !isVideo && !isImage) {
    return send(chatId, L("Надішли картинку, наліпку чи відео/GIF.\n", "Send an image, sticker or video/GIF.\n") + DONE_HINT());
  }
  const fileId = msg.photo
    ? msg.photo[msg.photo.length - 1].file_id
    : sk
    ? sk.file_id
    : (msg.video || msg.animation || msg.video_note || msg.document).file_id;
  return applyThumb(chatId, userId, st, { fileId, isTgs, isVideo });
}

async function startExtract(chatId, userId) {
  await saveState(userId, { step: "extract" });
  return send(
    chatId,
    L(
      "Перешли наліпку чи кастомне емоджі, і я надішлю файл: PNG для звичайних, GIF і WEBM для відео, TGS для анімованих.\n",
      "Forward a sticker or custom emoji and I'll send it as a file: PNG for regular, GIF and WEBM for video, TGS for animated.\n"
    ) + DONE_HINT()
  );
}

async function sendDocument(chatId, buf, filename, mime, caption) {
  const f = new FormData();
  f.append("chat_id", String(chatId));
  f.append("document", new Blob([buf], { type: mime }), filename);
  if (caption) f.append("caption", caption);
  return tgForm("sendDocument", f);
}

async function extractSticker(chatId, sk) {
  try {
    const buf = await downloadFile(sk.file_id);
    if (sk.is_animated) {
      await sendDocument(chatId, buf, "sticker.tgs", "application/gzip", L("Анімована наліпка (TGS)", "Animated sticker (TGS)"));
    } else if (sk.is_video) {
      await sendDocument(chatId, buf, "sticker.webm", "video/webm", L("Відео-наліпка (WEBM)", "Video sticker (WEBM)"));
      const gif = await webmToGif(buf);
      await sendDocument(chatId, gif, "sticker.gif", "image/gif", L("GIF-версія", "GIF version"));
    } else {
      const png = await sharp(buf).png().toBuffer();
      await sendDocument(chatId, png, "sticker.png", "image/png", L("Наліпка як PNG", "Sticker as PNG"));
    }
    return send(chatId, L("Готово ✅ Перешли ще одну або натисни /done.", "Done ✅ Forward another or press /done."));
  } catch (e) {
    console.error(e);
    return failErr(chatId, e);
  }
}

// ---------- Кроки діалогів з інструментами ----------
const TOOL_STEPS = [
  "emoji_pick", "emoji_set", "pos_pick", "pos_set", "kw_pick", "kw_set",
  "move_pick", "move_target", "thumb", "cover_pick", "extract", "setemoji",
];
const PICK_NEXT = {
  emoji_pick: "emoji_set",
  pos_pick: "pos_set",
  kw_pick: "kw_set",
  move_pick: "move_target",
};

async function handleToolStep(msg, st, text) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const sk = msg.sticker;
  const wrongSet = () =>
    send(chatId, L("Ця наліпка з іншого пакунку. Перешли наліпку з вибраного.", "This sticker is from another pack. Forward one from the chosen pack."));

  if (st.step === "extract") {
    if (!sk) return send(chatId, L("Перешли саме наліпку чи емоджі.\n", "Forward a sticker or emoji.\n") + DONE_HINT());
    return extractSticker(chatId, sk);
  }
  if (st.step === "thumb") return setThumb(msg, st);

  if (st.step === "cover_pick") {
    if (!sk) return send(chatId, L("Перешли наліпку чи емоджі з пакунку.\n", "Forward a sticker or emoji from the pack.\n") + DONE_HINT());
    if (sk.set_name !== st.pack_name) return wrongSet();
    if (st.kind === "emoji") {
      const res = await tg("setCustomEmojiStickerSetThumbnail", { name: st.pack_name, custom_emoji_id: sk.custom_emoji_id });
      if (!res.ok) return failTg(chatId, res);
      await saveState(userId, { step: null });
      return send(chatId, L("Обкладинку змінено ✅", "Cover changed ✅"));
    }
    return applyThumb(chatId, userId, st, { fileId: sk.file_id, isTgs: !!sk.is_animated, isVideo: !!sk.is_video });
  }

  if (st.step === "setemoji") {
    const list = (text.match(EMOJI_RE) || []).slice(0, 5);
    if (!list.length) return send(chatId, L("Надішли емоджі, наприклад 😎\n", "Send an emoji, like 😎\n") + DONE_HINT());
    await setPackEmoji(userId, st.pack_name, list);
    const id = packIdOf(st.pack_name);
    return send(
      chatId,
      L(
        `Готово ✅ Нові наліпки отримають ${list.join(" ")}. Застосувати й до наявних?`,
        `Done ✅ New stickers will get ${list.join(" ")}. Apply it to existing ones too?`
      ),
      {
        inline_keyboard: [
          [
            { text: L("Так, до всіх", "Yes, to all"), callback_data: `pja:${id}` },
            { text: L("Лише нові", "New only"), callback_data: `pjn:${id}` },
          ],
        ],
      }
    );
  }

  // Вибір наліпки з пакунку
  if (PICK_NEXT[st.step]) {
    if (!sk) return send(chatId, L("Перешли наліпку чи емоджі з вибраного пакунку.\n", "Forward a sticker or emoji from the chosen pack.\n") + DONE_HINT());
    if (sk.set_name !== st.pack_name) return wrongSet();
    await setTmp(userId, { file_id: sk.file_id, format: stickerFormat(sk), emoji: sk.emoji || "😀" });
    await saveState(userId, { step: PICK_NEXT[st.step] });
    if (st.step === "emoji_pick") {
      return send(chatId, L("Надішли нові емоджі для неї (до 20 в одному повідомленні).", "Send the new emoji for it (up to 20 in one message)."));
    }
    if (st.step === "kw_pick") {
      return send(chatId, L("Напиши ключові слова через кому (до 20, разом до 64 символів). За ними наліпку знайдуть у пошуку.", "Write keywords separated by commas (up to 20, 64 characters total). They help people find the sticker."));
    }
    if (st.step === "pos_pick") {
      const info = await tg("getStickerSet", { name: st.pack_name });
      const n = info.ok ? info.result.stickers.length : "?";
      return send(chatId, L(`На яку позицію? Напиши число від 1 до ${n}.`, `To which position? Send a number from 1 to ${n}.`));
    }
    return sendMoveTargets(chatId, userId, st);
  }

  if (st.step === "move_target") {
    return send(chatId, L("Обери пакунок кнопкою вище 👆", "Pick a pack with the buttons above 👆"));
  }

  const tmp = parseOpts(st).tmp;
  if (!tmp) {
    await saveState(userId, { step: null });
    return send(chatId, L("Щось пішло не так. Почни ще раз із меню пакунку (/packs).", "Something went wrong. Start again from the pack menu (/packs)."));
  }

  if (st.step === "emoji_set") {
    const list = (text.match(EMOJI_RE) || []).slice(0, 20);
    if (!list.length) return send(chatId, L("Надішли хоча б одне емоджі 🙂", "Send at least one emoji 🙂"));
    const res = await tg("setStickerEmojiList", { sticker: tmp.file_id, emoji_list: list });
    if (!res.ok) return failTg(chatId, res);
    await saveState(userId, { step: "emoji_pick" });
    return send(chatId, L(`Готово ✅ Тепер: ${list.join(" ")}\nПерешли наступну.\n`, `Done ✅ Now: ${list.join(" ")}\nForward the next one.\n`) + DONE_HINT());
  }

  if (st.step === "pos_set") {
    const info = await tg("getStickerSet", { name: st.pack_name });
    const count = info.ok ? info.result.stickers.length : 0;
    const n = parseInt(text, 10);
    if (!Number.isInteger(n) || n < 1 || n > count) {
      return send(chatId, L(`Напиши число від 1 до ${count}.`, `Send a number from 1 to ${count}.`));
    }
    const res = await tg("setStickerPositionInSet", { sticker: tmp.file_id, position: n - 1 });
    if (!res.ok) return failTg(chatId, res);
    await saveState(userId, { step: "pos_pick" });
    return send(chatId, L(`Готово ✅ Тепер вона на позиції ${n}.\nПерешли наступну.\n`, `Done ✅ It's now at position ${n}.\nForward the next one.\n`) + DONE_HINT());
  }

  if (st.step === "kw_set") {
    const words = text.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean).slice(0, 20);
    const total = words.reduce((sum, w) => sum + w.length, 0);
    if (!words.length || total > 64) {
      return send(chatId, L("Напиши від 1 до 20 слів через кому, разом до 64 символів.", "Write 1 to 20 words separated by commas, 64 characters in total."));
    }
    const res = await tg("setStickerKeywords", { sticker: tmp.file_id, keywords: words });
    if (!res.ok) return failTg(chatId, res);
    await saveState(userId, { step: "kw_pick" });
    return send(chatId, L(`Готово ✅ Слова: ${words.join(", ")}\nПерешли наступну.\n`, `Done ✅ Keywords: ${words.join(", ")}\nForward the next one.\n`) + DONE_HINT());
  }
}

// ---------- Видалення елементів з пакунку ----------
async function removeFromPack(msg, st, customEmoji) {
  const chatId = msg.chat.id;
  const list = customEmoji.length ? customEmoji : msg.sticker ? [msg.sticker] : [];
  if (!list.length) {
    return send(chatId, L("Перешли наліпку чи емоджі з цього пакунку, яку видалити.\n", "Forward the sticker or emoji from this pack to delete.\n") + DONE_HINT());
  }
  const info = await tg("getStickerSet", { name: st.pack_name });
  let left = info.ok ? info.result.stickers.length : null;
  let removed = 0;
  let other = 0;
  let failed = 0;
  let lastErr = "";
  let stoppedAtLast = false;

  for (const sk of list) {
    if (sk.set_name !== st.pack_name) {
      other++;
      continue;
    }
    if (left !== null && left <= 1) {
      stoppedAtLast = true;
      break;
    }
    const res = await tg("deleteStickerFromSet", { sticker: sk.file_id });
    if (res.ok) {
      removed++;
      if (left !== null) left--;
    } else {
      failed++;
      lastErr = explain(res.description);
    }
  }

  const lines = [];
  if (removed) lines.push(L(`Видалено: ${removed} ✅`, `Deleted: ${removed} ✅`) + (left !== null ? L(` Лишилось: ${left}.`, ` Left: ${left}.`) : ""));
  if (other) lines.push(L(`${other} не з цього пакунку, пропустила.`, `${other} not from this pack, skipped.`));
  if (failed) lines.push(L(`Не вдалося видалити ${failed}: ${lastErr}`, `Couldn't delete ${failed}: ${lastErr}`));
  if (stoppedAtLast) {
    lines.push(L("Це останній елемент. Щоб прибрати його, видали весь пакунок: /packs → 🗑.", "That's the last item. To remove it, delete the whole pack: /packs → 🗑."));
  }
  if (!lines.length) lines.push(L("Нічого не видалено.", "Nothing was deleted."));
  lines.push(L("Пересилай ще або натисни /done.", "Forward more or press /done."));
  return send(chatId, lines.join("\n"));
}

// ---------- Скарги ----------
async function startReport(chatId, userId) {
  if (!ADMIN_ID) {
    return send(chatId, L("Скарги тут наразі не приймаються.", "Reports aren't accepted here right now."));
  }
  await saveState(userId, { step: "report" });
  return send(
    chatId,
    L(
      "Надішли посилання на пакунок із порушенням або наліпку чи емоджі з нього.",
      "Send a link to the pack with the problem, or a sticker or emoji from it."
    ),
    { inline_keyboard: [btnCancel()] }
  );
}

async function handleReportStep(msg, st, text) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  if (st.step === "report") {
    let name = msg.sticker && msg.sticker.set_name;
    if (!name) {
      const ref = parseSetRef(text);
      if (ref) name = ref.name;
    }
    if (!name) {
      return send(chatId, L("Надішли посилання на пакунок або наліпку з нього.", "Send a pack link or a sticker from it."), { inline_keyboard: [btnCancel()] });
    }
    const info = await tg("getStickerSet", { name });
    if (!info.ok) return send(chatId, L("Не знайшла такий пакунок 🤷 Перевір посилання.", "I can't find that pack 🤷 Check the link."));
    const kind = info.result.sticker_type === "custom_emoji" ? "emoji" : "sticker";
    await setTmp(userId, { name: info.result.name, kind });
    await saveState(userId, { step: "report_text" });
    return send(chatId, L("Що не так? Напиши коротко (до 500 символів).", "What's wrong? Describe it briefly (up to 500 characters)."), { inline_keyboard: [btnCancel()] });
  }
  // report_text
  const tmp = parseOpts(st).tmp;
  if (!tmp) {
    await saveState(userId, { step: null });
    return send(chatId, L("Щось пішло не так. Почни знову: /report", "Something went wrong. Start again: /report"));
  }
  if (!text) return send(chatId, L("Опиши проблему текстом.", "Describe the problem in text."));
  const who = msg.from.username ? `@${msg.from.username}` : msg.from.first_name || "";
  const actions = typeof reportActions === "function" ? await reportActions(tmp) : undefined;
  await send(
    Number(ADMIN_ID),
    `🚩 Скарга\nВід: ${userId} ${who}\nПакунок: ${setLink({ kind: tmp.kind, pack_name: tmp.name })}\n\n${text.slice(0, 500)}`,
    actions
  );
  await patchOpts(userId, (o) => {
    delete o.tmp;
    return o;
  });
  await saveState(userId, { step: null });
  return send(chatId, L("Дякую, скаргу передано 🙏", "Thanks, your report has been sent 🙏"), mainMenu());
}

// ---------- Створення пакунку ----------
function whatCreating(kind, variant) {
  return kind === "sticker"
    ? L("пакунок стікерів", "a sticker pack")
    : L(`пакунок емоджі (${labelOf(kind, variant)})`, `an emoji pack (${labelOf(kind, variant)})`);
}

async function beginPack(chatId, userId, kind, variant) {
  if (typeof checkPackLimit === "function" && !(await checkPackLimit(chatId, userId))) return;
  const saved = await saveState(userId, { kind, variant, step: "title", title: null, pack_name: null });
  await send(
    chatId,
    L(`Створюємо ${whatCreating(kind, variant)} ✨\n\nНапиши назву (до 64 символів).`, `Creating ${whatCreating(kind, variant)} ✨\n\nSend a title (up to 64 characters).`),
    { inline_keyboard: [btnCancel()] }
  );
  if (!saved) {
    await send(
      chatId,
      L(
        "⚠️ База даних не відповідає, тому я можу «забути» твій вибір. Адміністратору: /debug.",
        "⚠️ The database isn't responding, so I may forget your choice. Admin: /debug."
      )
    );
  }
}

function linkPrompt() {
  return {
    text: L(
      "Тепер посилання пакунку 🔗\n\nЛатиниця, цифри та «_», від 3 символів, починається з літери, наприклад my_cats. Можна надіслати й повне посилання з t.me.\n\nАбо натисни «Авто».",
      "Now the pack link 🔗\n\nLatin letters, digits and “_”, at least 3 characters, starting with a letter, like my_cats. You can also send a full t.me link.\n\nOr tap “Auto”."
    ),
    kb: { inline_keyboard: [[{ text: L("🎲 Авто", "🎲 Auto"), callback_data: "lk:auto" }], btnCancel()] },
  };
}

// Посилання прийнято: питаємо про спільне емоджі
async function acceptLink(chatId, userId, st, name) {
  await saveState(userId, { pack_name: name, step: "defemoji" });
  const link = setLink({ kind: st.kind, pack_name: name });
  return send(
    chatId,
    L(
      `Посилання: ${link} ✅\n\nЯке емоджі прив'язувати до всіх ${st.kind === "emoji" ? "емоджі" : "наліпок"} пакунку? Надішли його (до 5).\nАбо натисни «Пропустити»: тоді буде 😀 чи емоджі з підпису до файлу.`,
      `Link: ${link} ✅\n\nWhich emoji should go with all ${st.kind === "emoji" ? "emoji" : "stickers"} in the pack? Send it (up to 5).\nOr tap “Skip”: then it's 😀 or the emoji from the file's caption.`
    ),
    skipEmojiKb()
  );
}

async function handleLinkStep(chatId, userId, st, text) {
  const p = linkPrompt();
  if (!text) return send(chatId, L("Надішли посилання текстом.", "Send the link as text."), p.kb);
  const c = checkLinkInput(text);
  if (!c.ok) {
    return send(chatId, `${linkProblem(c)} ${L("Надішли інше.", "Send another one.")}`, p.kb);
  }
  // Перевіряємо ще до створення: чи не зайнято
  const ex = await tg("getStickerSet", { name: c.name });
  if (ex.ok) {
    return send(
      chatId,
      L(`Посилання «${c.short}» уже зайняте. Надішли інше.`, `The link “${c.short}” is already taken. Send another one.`),
      p.kb
    );
  }
  return acceptLink(chatId, userId, st, c.name);
}

async function cancelAll(chatId, userId) {
  const st0 = await getState(userId);
  const o = parseOpts(st0);
  delete o.job;
  delete o.tmp;
  delete o.zip;
  delete o.zipjob;
  await saveState(userId, { step: null, opts: JSON.stringify(o) });
  return send(chatId, L("Скасовано. Щоб почати знову, натисни /start", "Canceled. To start again, press /start"), mainMenu());
}

// ---------- Колбеки ----------
async function handleCallback(cq) {
  const chatId = cq.message.chat.id;
  const userId = cq.from.id;
  const parts = (cq.data || "").split(":");
  const [a, kind, variant] = parts;

  if (a === "my") return showMyPacks(chatId, userId);
  if (a === "pf") return sendPacksFile(chatId, userId);
  if (a === "cl") return startClone(chatId, userId);
  if (a === "cj") return runCloneJob(chatId, userId);
  if (a === "cx") return cancelAll(chatId, userId);
  if (a === "de") return skipDefEmoji(chatId, userId);
  if (a === "ex") return startExtract(chatId, userId);
  if (a === "zp") return resumeZip(chatId, userId);
  if (a === "zt") {
    const z = parseOpts(await getState(userId)).zip;
    if (!z) return send(chatId, L("Надішли архів ще раз 📦", "Send the archive again 📦"));
    return beginPack(chatId, userId, kind === "emoji" ? "emoji" : "sticker", "mixed");
  }
  if (a === "mt") return moveTo(kind, chatId, userId);
  if (a === "st") {
    if (kind === "open") return showSettings(chatId, userId, null);
    return handleSettings(cq, kind);
  }
  if (a === "lg") {
    if (kind === "uk" || kind === "en") {
      await applyLang(chatId, userId, kind);
      return send(chatId, L("Мову змінено на українську ✅", "Language changed to English ✅"), mainMenu());
    }
    return;
  }
  if (a === "lk") {
    const st = await getState(userId);
    if (st.step !== "link") return;
    return acceptLink(chatId, userId, st, makePackName(newTs(), userId));
  }
  if (["fx", "fc", "fw", "fs", "fg", "fb"].includes(a)) return handleFx(cq, a, kind, variant);
  if (a === "mn") return handleMenu(cq, kind);
  if (["pm", "pa", "pr", "px", "pd", "pdy", "pe", "po", "pk", "pv", "pb", "pdb", "pj", "pjc", "pja", "pjn", "pc", "pcp", "pcu", "pcr"].includes(a)) {
    return packAction(a, kind, chatId, userId);
  }

  if (a === "new") {
    if (kind === "sticker") return beginPack(chatId, userId, "sticker", "mixed");
    return send(chatId, L("Які емоджі створюємо?", "Which emoji do we create?"), emojiTypes());
  }

  if (a === "t" && VALID_TYPES.includes(`${kind}:${variant}`)) {
    return beginPack(chatId, userId, kind, variant);
  }
}

// ---------- Головний обробник ----------
let commandsReady = false;
async function ensureCommands() {
  if (commandsReady) return;
  commandsReady = true;
  await Promise.all([
    tg("setMyCommands", { commands: commandList("en") }),
    tg("setMyCommands", { commands: commandList("uk"), language_code: "uk" }),
  ]);
}

async function handleUpdate(update) {
  const cq = update.callback_query;
  const msg = update.message;
  const from = cq ? cq.from : msg && msg.from;
  if (!from) return;

  const userId = from.id;
  const chatId = cq ? cq.message.chat.id : msg.chat.id;
  const isAdmin = ADMIN_ID !== "" && String(userId) === ADMIN_ID;
  const text = msg ? (msg.text || "").trim() : "";
  const cmd = text.startsWith("/") ? text.split(/[\s@]/)[0].toLowerCase() : "";

  // Мова: збережена, а якщо ще не обирав(-ла), то за мовою Telegram
  const st0 = await getState(userId);
  const savedLang = parseOpts(st0).lang;
  const store = als.getStore();
  if (store) {
    store.lang = savedLang || (/^en/i.test(from.language_code || "") ? "en" : "uk");
  }

  // /id працює для всіх: так людина дізнається свій ID
  if (cmd === "/id") return send(chatId, L(`Твій Telegram ID: ${userId}`, `Your Telegram ID: ${userId}`));

  // Перевірка доступу
  if (!isAdmin && !(await isAllowed(userId))) {
    return send(
      chatId,
      L(
        `🔒 Цей бот приватний.\n\nТвій ID: ${userId}\nНадішли його адміністратору, щоб отримати доступ.`,
        `🔒 This bot is private.\n\nYour ID: ${userId}\nSend it to the admin to get access.`
      )
    );
  }

  await ensureCommands();

  // Новий користувач потрапляє в базу одразу (це потрібно, зокрема, для розсилки)
  if (!st0 || Object.keys(st0).length === 0) await saveState(userId, {});

  
  

  if (cq) return handleCallback(cq);
  if (!msg) return;

  // Команди
  if (cmd) {
    if (cmd === "/start") {
      await tg("setMyCommands", {
        commands: commandList(curLang()),
        scope: { type: "chat", chat_id: chatId },
      });
      return send(
        chatId,
        L("Привіт! 👋 Роблю наліпки та кастомні емоджі. Що створюємо?", "Hi! 👋 I make stickers and custom emoji. What shall we create?"),
        mainMenu()
      );
    }
    if (cmd === "/help") return send(chatId, helpText(isAdmin), mainMenu());
    if (cmd === "/lang") return send(chatId, "🌐 Мова / Language", langKeyboard());
    if (cmd === "/settings") return showSettings(chatId, userId, null);
    if (cmd === "/report") return startReport(chatId, userId);
    if (cmd === "/newsticker" || cmd === "/sticker") return beginPack(chatId, userId, "sticker", "mixed");
    if (cmd === "/newemoji" || cmd === "/emoji") return send(chatId, L("Які емоджі створюємо?", "Which emoji do we create?"), emojiTypes());
    if (cmd === "/packs" || cmd === "/mypacks" || cmd === "/mysets") return showMyPacks(chatId, userId);
    if (cmd === "/clonepack") return startClone(chatId, userId);
    if (cmd === "/extract") return startExtract(chatId, userId);
    if (cmd === "/setemoji") {
      const st = st0;
      if (!st.pack_name) {
        return send(chatId, L("Спершу створи пакунок або відкрий його в /packs → ➕ Додати, а тоді став емоджі.", "First create a pack or open one in /packs → ➕ Add, then set the emoji."));
      }
      if (/\boff\b/i.test(text)) {
        await setPackEmoji(userId, st.pack_name, null);
        return send(chatId, L("Спільне емоджі прибрано ✅", "Shared emoji removed ✅"));
      }
      const list = (text.match(EMOJI_RE) || []).slice(0, 5);
      if (!list.length) {
        return send(chatId, L("Напиши так: /setemoji 😎 (до 5 емоджі).\nПрибрати: /setemoji off", "Use it like this: /setemoji 😎 (up to 5 emoji).\nRemove: /setemoji off"));
      }
      await setPackEmoji(userId, st.pack_name, list);
      return send(chatId, L(`Готово ✅ Нові наліпки отримають ${list.join(" ")}.`, `Done ✅ New stickers will get ${list.join(" ")}.`));
    }
    if (cmd === "/cancel") return cancelAll(chatId, userId);
    if (cmd === "/done") {
      const st = await getState(userId);
      await saveState(userId, { step: null });
      if (st.pack_name) {
        const exists = (await tg("getStickerSet", { name: st.pack_name })).ok;
        if (exists) {
          return send(chatId, L(`Пакунок готовий 🎉\n${setLink(st)}`, `Your pack is ready 🎉\n${setLink(st)}`), mainMenu());
        }
      }
      return send(chatId, L("Поки що нічого не створено. Почнемо?", "Nothing created yet. Shall we start?"), mainMenu());
    }
    if (cmd === "/debug") {
      if (!isAdmin) return send(chatId, L("Ця команда лише для адміністратора.", "This command is for the admin only."));
      return send(chatId, await debugSupabase(userId));
    }
    if (cmd === "/effects") return showFxEntry(chatId, userId);
    if (cmd === "/stickers") return send(chatId, kindMenu("sticker").text, kindMenu("sticker").kb);
    if (cmd === "/emojis") return send(chatId, kindMenu("emoji").text, kindMenu("emoji").kb);
    if (["/adduser", "/removeuser", "/users"].includes(cmd)) {
      if (!isAdmin) return send(chatId, L("Ця команда лише для адміністратора.", "This command is for the admin only."));
      if (cmd === "/users") {
        const ids = await listAllowed();
        if (!ids) {
          return send(chatId, L("Не вдалося прочитати список. Перевір таблицю allowed_users у Supabase.", "Couldn't read the list. Check the allowed_users table in Supabase."));
        }
        return send(
          chatId,
          ids.length
            ? L(`Люди з доступом (${ids.length}):\n`, `People with access (${ids.length}):\n`) + ids.join("\n")
            : L("Список порожній. Адміністратор має доступ завжди.", "The list is empty. The admin always has access.")
        );
      }
      const id = (text.split(/\s+/)[1] || "").trim();
      if (!/^\d{5,15}$/.test(id)) {
        return send(chatId, L(`Напиши так: ${cmd} 123456789\n(ID людина дізнається, надіславши боту /id)`, `Use it like this: ${cmd} 123456789\n(a person can find their ID by sending /id to the bot)`));
      }
      if (cmd === "/adduser") {
        const res = await addAllowed(id);
        if (!res.ok) return send(chatId, L(`Не вдалося записати в базу 😕\n${res.info}`, `Couldn't save to the database 😕\n${res.info}`));
        await send(Number(id), "✅ Доступ відкрито / Access granted. /start");
        return send(chatId, L(`Додано: ${id} ✅`, `Added: ${id} ✅`));
      }
      const res = await removeAllowed(id);
      return send(chatId, res.ok ? L(`Доступ забрано: ${id} ✅`, `Access removed: ${id} ✅`) : L(`Не вдалося видалити 😕\n${res.info}`, `Couldn't remove 😕\n${res.info}`));
    }
    return send(chatId, L("Не знаю такої команди. Спробуй /help", "I don't know that command. Try /help"));
  }

  // Кастомні емоджі, надіслані текстом, перетворюємо на наліпки (щоб знати їхній набір)
  const customEmoji = await resolveCustomEmoji(msg);
  if (customEmoji.length) msg.sticker = customEmoji[0];

  const st = st0.step === undefined ? await getState(userId) : await getState(userId);

  // Назва пакунку
  if (st.step === "title") {
    if (!text) return send(chatId, L("Спершу напиши назву текстом ✍️", "First send the title as text ✍️"), { inline_keyboard: [btnCancel()] });
    if (text.length > 64) {
      return send(chatId, L(`Назва задовга (${text.length}), максимум 64. Спробуй коротше.`, `That title is too long (${text.length}), max 64. Try a shorter one.`), { inline_keyboard: [btnCancel()] });
    }
    await saveState(userId, { title: text, step: "link" });
    const p = linkPrompt();
    return send(chatId, L(`Назва: «${text}» ✅\n\n`, `Title: “${text}” ✅\n\n`) + p.text, p.kb);
  }

  // Посилання пакунку
  if (st.step === "link") return handleLinkStep(chatId, userId, st, text);

  // Спільне емоджі для нового пакунку
  if (st.step === "defemoji") {
    const list = (text.match(EMOJI_RE) || []).slice(0, 5);
    if (!list.length) {
      return send(chatId, L("Надішли емоджі (наприклад 😎) або натисни «Пропустити».", "Send an emoji (like 😎) or tap “Skip”."), skipEmojiKb());
    }
    await setPackEmoji(userId, st.pack_name, list);
    await saveState(userId, { step: "ready" });
    if (await afterReady(chatId, userId, st)) return;
    return send(chatId, L(`Емоджі для всіх: ${list.join(" ")} ✅\n\n`, `Emoji for all: ${list.join(" ")} ✅\n\n`) + readyText(st));
  }

  // Перейменування
  if (st.step === "rename") {
    if (!text) return send(chatId, L("Напиши нову назву текстом ✍️", "Send the new title as text ✍️"), { inline_keyboard: [btnCancel()] });
    if (text.length > 64) {
      return send(chatId, L("Назва задовга, максимум 64. Спробуй коротше.", "That title is too long, max 64. Try a shorter one."), { inline_keyboard: [btnCancel()] });
    }
    const res = await tg("setStickerSetTitle", { name: st.pack_name, title: text });
    if (!res.ok) return failTg(chatId, res);
    await updatePackRow(st.pack_name, { title: text });
    await saveState(userId, { step: null, title: text });
    return send(chatId, L(`Готово ✅ Нова назва: «${text}»`, `Done ✅ New title: “${text}”`), mainMenu());
  }

  // Видалення елементів
  if (st.step === "remove") return removeFromPack(msg, st, customEmoji);

  

  // Скарги
  if (st.step === "report" || st.step === "report_text") return handleReportStep(msg, st, text);

  // Копіювання: посилання, наліпка чи емоджі
  if (st.step === "clone") return cloneFromInput(msg, text);

  // Інструменти для пакунків
  if (TOOL_STEPS.includes(st.step)) return handleToolStep(msg, st, text);

  // Архів із картинками: додаємо все з нього
  if (st.step === "ready" && isZipDoc(msg) && st.kind && st.pack_name) {
    return processZip(chatId, userId, st, msg.document.file_id, null);
  }

  // Кілька кастомних емоджі в одному повідомленні додаємо всі
  if (st.step === "ready" && customEmoji.length > 1 && st.kind && st.variant && st.pack_name) {
    return importMany(msg, st, customEmoji);
  }

  // Готові приймати файли
  if (st.step === "ready" && st.kind && st.variant && st.pack_name) {
    return handleMedia(msg, st);
  }

  // Архів, коли пакунок ще не створено: пропонуємо створити з нього
  if (!st.step && isZipDoc(msg)) return offerZip(msg);

  // Посилання на пакунок або наліпка просто так: пропонуємо скопіювати
  if (!st.step && (parseSetRef(text) && /t\.me|telegram\.me/i.test(text))) {
    return cloneFromInput(msg, text);
  }

  await send(chatId, L("Спершу створи пакунок 👇", "Create a pack first 👇"), mainMenu());
  if (isAdmin) {
    // Автоматична діагностика для адміністратора
    await send(
      chatId,
      "🔧 Діагностика (бачиш лише ти).\nЩо бот пам'ятає про тебе: " +
        JSON.stringify({ ...st, opts: undefined }) +
        "\n\n" +
        (await debugSupabase(userId))
    );
  }
}

// ---------- Точка входу для Vercel ----------
module.exports = async (req, res) => {
  // Запуск за розкладом (відкладена розсилка): GET із секретним ключем
  if (req.method === "GET") {
    const key = (req.query && req.query.key) || "";
    const auth = req.headers.authorization || "";
    if (CRON_SECRET && (key === CRON_SECRET || auth === `Bearer ${CRON_SECRET}`)) {
      try {
        if (typeof runCron === "function") await runCron();
      } catch (e) {
        console.error(e);
        await alertAdmin("Збій запуску за розкладом", e, { what: "cron" });
      }
      return res.status(200).send("cron ok");
    }
    return res.status(200).send("OK");
  }
  if (req.method !== "POST") return res.status(200).send("OK");

  // Перевірка, що запит справді від Telegram
  if (SECRET && req.headers["x-telegram-bot-api-secret-token"] !== SECRET) {
    return res.status(401).send("Unauthorized");
  }

  const update = req.body || {};
  const cq = update.callback_query;
  const m = update.message;
  const from = (cq && cq.from) || (m && m.from);
  const store = {
    lang: "uk",
    uid: from ? from.id : undefined,
    what: cq
      ? `кнопка ${cq.data}`
      : m
      ? m.text
        ? `текст ${m.text.slice(0, 40)}`
        : `повідомлення (${Object.keys(m).filter((k) => ["photo", "video", "document", "sticker", "animation", "video_note"].includes(k)).join(", ") || "інше"})`
      : "оновлення",
  };
  try {
    // Дублі (Telegram іноді присилає те саме вдруге) пропускаємо
    if (isDuplicate(update.update_id)) return res.status(200).send("OK");
    cleanTmp();

    // Одразу гасимо «годинник» на кнопці, не чекаючи завершення роботи
    if (cq) await tg("answerCallbackQuery", { callback_query_id: cq.id });

    // Дії однієї людини йдуть по черзі; відповідь Telegram віддаємо, коли все зроблено
    await als.run(store, () => runSerial(from ? from.id : "anon", () => handleUpdate(update)));
  } catch (e) {
    console.error(e);
    await alertAdmin("Збій у боті", e, store);
    try {
      const chat = (cq && cq.message && cq.message.chat.id) || (m && m.chat.id);
      if (chat) {
        await send(
          chat,
          store.lang === "en"
            ? "Something went wrong 😕 Try again. The admin has been notified."
            : "Щось пішло не так 😕 Спробуй ще раз. Адміністратор уже знає."
        );
      }
    } catch (e2) {}
  }
  res.status(200).send("OK");
};
