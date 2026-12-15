// =====================================================================
// ПУБЛІЧНИЙ БОТ
// Доступ відкритий для всіх, без списку дозволених і без оплати.
// Таблиці в Supabase: pub_users (з колонкою opts), pub_packs.
// Українська й англійська (/lang), пакунки з власними посиланнями, обкладинка,
// продовження пакунку, налаштування списку, скарги, копіювання за посиланням, /extract.
// =====================================================================


const sharp = require("sharp");
const ffmpegPath = require("ffmpeg-static");
const { execFile } = require("child_process");
const { promisify } = require("util");
const fs = require("fs");
const path = require("path");

const execFileP = promisify(execFile);

const TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = process.env.BOT_USERNAME;
const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_KEY;
const SECRET = process.env.WEBHOOK_SECRET;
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
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const coded = (code, message) => Object.assign(new Error(message), { code });

// ---------- Telegram ----------
async function tg(method, body, attempt = 0) {
  const r = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await r.json();
  // Telegram просить трохи зачекати: чекаємо й пробуємо ще раз
  const wait = res && res.parameters && res.parameters.retry_after;
  if (!res.ok && res.error_code === 429 && wait && wait <= 5 && attempt < 2) {
    await sleep(wait * 1000 + 200);
    return tg(method, body, attempt + 1);
  }
  return res;
}

async function tgForm(method, form) {
  const r = await fetch(`${API}/${method}`, { method: "POST", body: form });
  return r.json();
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
  if (!info.ok) {
    throw coded(
      "TOO_BIG",
      L(
        "Не вдалося взяти файл: Telegram дозволяє боту брати до 20 МБ. Стисни або обріж його.",
        "Couldn't get the file: Telegram lets bots download up to 20 MB. Compress or trim it."
      )
    );
  }
  const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${info.result.file_path}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---------- Зрозумілі помилки ----------
function explain(desc) {
  const d = String(desc || "");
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
const failTg = (chatId, res) => fail(chatId, explain(res && res.description));
const failErr = (chatId, e) => fail(chatId, explainErr(e));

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
    const r = await fetch(
      `${SB_URL}/rest/v1/pub_users?user_id=eq.${userId}&select=*`,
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
    const r = await fetch(`${SB_URL}/rest/v1/pub_users?on_conflict=user_id`, {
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
    const g = await fetch(
      `${SB_URL}/rest/v1/pub_users?user_id=eq.${userId}&select=*`,
      { headers: sbHeaders }
    );
    lines.push(`Читання: ${g.status} ${(await g.text()).slice(0, 250)}`);
  } catch (e) {
    lines.push(`Читання: помилка з'єднання ${e.message}`);
  }

  try {
    const w = await fetch(`${SB_URL}/rest/v1/pub_users?on_conflict=user_id`, {
      method: "POST",
      headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({ user_id: userId }),
    });
    lines.push(`Запис: ${w.status} ${(await w.text()).slice(0, 250)}`);
  } catch (e) {
    lines.push(`Запис: помилка з'єднання ${e.message}`);
  }

  for (const t of ["pub_users", "pub_packs"]) {
    try {
      const a = await fetch(`${SB_URL}/rest/v1/${t}?select=*&limit=1`, { headers: sbHeaders });
      lines.push(`${t}: ${a.status} ${a.ok ? "ок" : (await a.text()).slice(0, 200)}`);
    } catch (e) {
      lines.push(`${t}: помилка з'єднання ${e.message}`);
    }
  }

  return lines.join("\n");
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
    const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: sbHeaders, ...opts });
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
  const res = await sbJson("pub_packs?on_conflict=pack_name", {
    method: "POST",
    headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify(row),
  });
  return res !== null;
}

const listPacks = (userId, limit = 50) =>
  sbJson(`pub_packs?user_id=eq.${userId}&select=*&order=created_at.desc&limit=${limit}`);

async function getPackRow(userId, name) {
  const rows = await sbJson(
    `pub_packs?user_id=eq.${userId}&pack_name=eq.${encodeURIComponent(name)}&select=*`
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
  sbJson(`pub_packs?pack_name=eq.${encodeURIComponent(name)}`, { method: "DELETE" });

const updatePackRow = (name, fields) =>
  sbJson(`pub_packs?pack_name=eq.${encodeURIComponent(name)}`, {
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
      [{ text: L("🖼 Створити пакунок стікерів", "🖼 Create a sticker pack"), callback_data: "new:sticker" }],
      [{ text: L("😀 Створити пакунок емоджі", "😀 Create an emoji pack"), callback_data: "new:emoji" }],
      [{ text: L("📚 Мої пакунки", "📚 My packs"), callback_data: "my:list" }],
      [{ text: L("📥 Скопіювати пакунок", "📥 Copy a pack"), callback_data: "cl:start" }],
      [{ text: L("📤 Наліпка у файл", "📤 Sticker to file"), callback_data: "ex:start" }],
    ],
  };
}
const EXTRA_COMMANDS = [];
const EXTRA_HELP_UK = "";
const EXTRA_HELP_EN = "";
const ADMIN_HELP = () =>
  L("\n\nКоманди адміністратора:\n/broadcast — написати всім користувачам\n/debug — перевірка бази", "\n\nAdmin commands:\n/broadcast — message all users\n/debug — database check");
const getFx = () => null;
async function handleGrid() {}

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
async function toAdaptive(buf) {
  // Робимо з картинки білий силует: колір потім підставить сам Telegram
  const { data, info } = await sharp(buf)
    .resize(100, 100, { fit: "inside" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let hasAlpha = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 250) {
      hasAlpha = true;
      break;
    }
  }

  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 4) {
    let alpha = data[i + 3];
    if (!hasAlpha) {
      // Немає прозорості: темні пікселі стають непрозорими
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      alpha = Math.max(0, Math.min(255, Math.round(255 - lum)));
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
async function toWebm(buf, isEmoji, adaptive = false, extra = {}) {
  const ff = getFfmpeg();
  const id = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const input = path.join("/tmp", `in_${id}`);
  const output = path.join("/tmp", `out_${id}.webm`);
  fs.writeFileSync(input, buf);
  const maxBytes = extra.maxBytes || 256 * 1024;

  // WEBM з прозорістю треба читати декодером libvpx
  let decoderArgs = buf.subarray(0, 4).equals(WEBM_MAGIC) ? ["-c:v", "libvpx-vp9"] : [];

  let silhouette = "";
  if (adaptive) {
    let hasAlpha = await videoHasAlpha(ff, input, decoderArgs);
    if (hasAlpha === null && decoderArgs.length) {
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

  // Пробуємо від кращої якості до більш стиснутої, поки не влізе в 256 КБ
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

  const buildArgs = (a, dec) => [
    "-y",
    ...dec,
    "-i", input,
    "-t", "3",
    "-an",
    "-vf", `fps=${a.fps},format=rgba,${silhouette}${size}`,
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
  const opts = { timeout: 40000, maxBuffer: 20 * 1024 * 1024 };

  try {
    for (const a of attempts) {
      try {
        await execFileP(ff, buildArgs(a, decoderArgs), opts);
      } catch (e) {
        if (!decoderArgs.length) throw e;
        decoderArgs = []; // можливо, це не VP9, пробуємо звичайний декодер
        await execFileP(ff, buildArgs(a, decoderArgs), opts);
      }
      const out = fs.readFileSync(output);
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
  const dec = buf.subarray(0, 4).equals(WEBM_MAGIC) ? ["-c:v", "libvpx-vp9"] : [];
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

async function prepare(buf, kind, variant) {
  if (variant === "video" || variant === "adaptive_video") {
    return {
      buffer: await toWebm(buf, kind === "emoji", variant === "adaptive_video"),
      mime: "video/webm",
      filename: "sticker.webm",
    };
  }

  if (kind === "emoji") {
    const out =
      variant === "adaptive"
        ? await toAdaptive(buf)
        : await sharp(buf)
            .resize(100, 100, { fit: "contain", background: TRANSPARENT })
            .png()
            .toBuffer();
    // Емоджі завжди рівно 100×100 (неквадратні картинки вирівнюємо)
    const meta = await sharp(out).metadata();
    if (meta.width !== 100 || meta.height !== 100) {
      out = await sharp(out).resize(100, 100, { fit: "contain", background: TRANSPARENT }).png().toBuffer();
    }
    return { buffer: out, mime: "image/png", filename: "emoji.png" };
  }

  // Звичайна наліпка: WEBP, більша сторона 512, до 512 КБ
  let out;
  for (const q of [90, 75, 60, 40]) {
    out = await sharp(buf)
      .resize(512, 512, { fit: "inside" })
      .webp({ quality: q })
      .toBuffer();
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

// Емоджі для файлу: з підпису, а в альбомі підпис діє на всі файли альбому
const ALBUM = new Map();
async function emojiFor(msg, st) {
  const userId = msg.from.id;
  const gid = msg.media_group_id;
  const list = ((msg.caption || "").match(EMOJI_RE) || []).slice(0, 5);
  if (list.length) {
    if (gid) {
      ALBUM.set(gid, { list, t: Date.now() });
      await patchOpts(userId, (o) => {
        o.album = { id: gid, list };
        return o;
      });
    }
    return list;
  }
  if (gid) {
    for (const [k, v] of ALBUM) if (Date.now() - v.t > 10 * 60 * 1000) ALBUM.delete(k);
    let a = ALBUM.get(gid);
    if (!a) {
      const saved = parseOpts(await getState(userId)).album;
      if (saved && saved.id === gid) a = saved;
    }
    if (a) return a.list;
  }
  return packEmojiOf(st) || ["😀"];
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

  const emoji = await emojiFor(msg, st);
  const isVid = variant === "video" || variant === "adaptive_video";
  const inAlbum = !!msg.media_group_id;
  const fx = getFx(st);

  if (fx && fx.grid !== "off") {
    return handleGrid(chatId, userId, st, f, variant, emoji, fx, isVid);
  }
  if (isVid && !inAlbum) await send(chatId, L("⏳ Обробляю відео…", "⏳ Processing the video…"));

  try {
    const buf = await downloadFile(f.file_id);
    let file = await prepare(buf, st.kind, variant, fx);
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


// ---------- Розсилка всім користувачам (лише адміністратор) ----------
const isAdminId = (id) => ADMIN_ID !== "" && String(id) === ADMIN_ID;

// Скільки людей у базі (для попереднього перегляду)
async function countUsers() {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/pub_users?select=user_id&limit=1`, {
      headers: { ...sbHeaders, Prefer: "count=exact" },
    });
    const n = Number((r.headers.get("content-range") || "").split("/")[1]);
    return Number.isFinite(n) ? n : null;
  } catch (e) {
    return null;
  }
}

async function listUserIds(after, limit) {
  const rows = await sbJson(
    `pub_users?select=user_id&user_id=gt.${after}&order=user_id.asc&limit=${limit}`
  );
  return rows ? rows.map((r) => Number(r.user_id)) : null;
}

async function startBroadcast(chatId, userId) {
  await saveState(userId, { step: "bc_wait" });
  return send(
    chatId,
    L(
      "📣 Розсилка\n\nНадішли повідомлення, яке отримають усі користувачі бота: текст, фото, відео чи що завгодно. Спершу я покажу, як воно виглядатиме.",
      "📣 Broadcast\n\nSend the message every user of the bot will get: text, a photo, a video, anything. I'll show a preview first."
    ),
    { inline_keyboard: [btnCancel()] }
  );
}

// Адміністратор надіслав повідомлення: показуємо перегляд і просимо підтвердити
async function handleBroadcastMsg(msg, st) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  await setTmp(userId, { chat: chatId, msg: msg.message_id });
  await saveState(userId, { step: "bc_confirm" });
  const total = await countUsers();
  await send(chatId, L("👇 Ось так це побачать люди:", "👇 This is what people will see:"));
  await tg("copyMessage", { chat_id: chatId, from_chat_id: chatId, message_id: msg.message_id });
  return send(
    chatId,
    L(
      `Надіслати${total !== null ? ` ${total} користувачам` : " усім користувачам"}? Це не можна скасувати.`,
      `Send it${total !== null ? ` to ${total} users` : " to all users"}? This can't be undone.`
    ),
    {
      inline_keyboard: [
        [{ text: L("✅ Надіслати всім", "✅ Send to everyone"), callback_data: "bc:go" }],
        btnCancel(),
      ],
    }
  );
}

async function handleBroadcastCb(cq, key) {
  const chatId = cq.message.chat.id;
  const userId = cq.from.id;
  if (!isAdminId(userId)) return;
  const st = await getState(userId);

  if (key === "go") {
    const tmp = parseOpts(st).tmp;
    if (st.step !== "bc_confirm" || !tmp) {
      return send(chatId, L("Спершу підготуй повідомлення: /broadcast", "Prepare a message first: /broadcast"));
    }
    const total = await countUsers();
    await patchOpts(userId, (o) => {
      o.bc = { chat: tmp.chat, msg: tmp.msg, after: 0, sent: 0, blocked: 0, failed: 0, total: total || 0 };
      delete o.tmp;
      return o;
    });
    await saveState(userId, { step: null });
  }
  return runBroadcast(chatId, userId);
}

async function runBroadcast(chatId, userId) {
  const st = await getState(userId);
  const job = parseOpts(st).bc;
  if (!job) return send(chatId, L("Немає незавершеної розсилки.", "There's no unfinished broadcast."));

  const deadline = Date.now() + 55000;
  const pr = await progress(chatId, L("📣 Розсилаю…", "📣 Sending…"));
  const doneCount = () => job.sent + job.blocked + job.failed;
  let paused = false;
  let saved = 0;

  const save = () =>
    patchOpts(userId, (o) => {
      o.bc = job;
      return o;
    });

  while (!paused) {
    const ids = await listUserIds(job.after, 500);
    if (ids === null) {
      await save();
      return pr.end(
        L("Не вдалося прочитати список користувачів 😕 Натисни «Продовжити» трохи пізніше.", "Couldn't read the user list 😕 Tap “Continue” a bit later."),
        { inline_keyboard: [[{ text: L("▶️ Продовжити", "▶️ Continue"), callback_data: "bc:resume" }]] }
      );
    }
    if (!ids.length) break;
    for (const id of ids) {
      if (Date.now() > deadline) {
        paused = true;
        break;
      }
      const r = await tg("copyMessage", { chat_id: id, from_chat_id: job.chat, message_id: job.msg });
      if (r.ok) {
        job.sent++;
      } else if (r.error_code === 429 && r.parameters && r.parameters.retry_after > 5) {
        paused = true; // Telegram просить довго чекати: продовжимо пізніше
        break;
      } else if (/blocked|deactivated|chat not found|forbidden/i.test(r.description || "")) {
        job.blocked++;
      } else {
        job.failed++;
      }
      job.after = id;
      if (++saved % 50 === 0) await save();
      await pr.set(doneCount(), Math.max(job.total, doneCount()));
      await sleep(45); // близько 20 повідомлень за секунду, у межах лімітів Telegram
    }
  }

  if (paused) {
    await save();
    return pr.end(
      L(
        `Надіслано ${job.sent}${job.total ? ` із ${job.total}` : ""}. Не вистачило часу за один раз, натисни «Продовжити».`,
        `Sent ${job.sent}${job.total ? ` of ${job.total}` : ""}. Ran out of time in one go, tap “Continue”.`
      ),
      { inline_keyboard: [[{ text: L("▶️ Продовжити", "▶️ Continue"), callback_data: "bc:resume" }]] }
    );
  }

  await patchOpts(userId, (o) => {
    delete o.bc;
    return o;
  });
  return pr.end(
    L(
      `Розсилку завершено ✅\nОтримали: ${job.sent}\nЗаблокували бота чи видалили акаунт: ${job.blocked}` + (job.failed ? `\nІнші помилки: ${job.failed}` : ""),
      `Broadcast finished ✅\nDelivered: ${job.sent}\nBlocked the bot or deleted the account: ${job.blocked}` + (job.failed ? `\nOther errors: ${job.failed}` : "")
    ),
    mainMenu()
  );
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
  const soName = { new: L("спершу нові", "newest first"), used: L("спершу ті, що нещодавно використовував(-ла)", "recently used first") }[so];
  return {
    text:
      L("⚙️ Налаштування", "⚙️ Settings") +
      "\n\n" +
      `🌐 ${L("Мова", "Language")}: ${lang === "en" ? "English" : "Українська"}\n` +
      `👁 ${L("Список пакунків", "Pack list")}: ${lvName}\n` +
      `↕️ ${L("Порядок", "Order")}: ${soName}\n\n` +
      L("Натисни кнопку, щоб змінити.", "Tap a button to change it."),
    kb: {
      inline_keyboard: [
        [{ text: `🌐 ${lang === "en" ? "English" : "Українська"}`, callback_data: "st:lg" }],
        [{ text: `👁 ${lvName}`, callback_data: "st:lv" }],
        [{ text: `↕️ ${so === "new" ? L("Нові першими", "Newest first") : L("Нещодавні першими", "Recent first")}`, callback_data: "st:so" }],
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
  } else if (key === "lv" || key === "so") {
    await patchOpts(userId, (o) => {
      if (key === "lv") o.lv = nextIn(LV_ORDER, o.lv || "both");
      else o.sort = nextIn(SORT_ORDER, o.sort || "new");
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
  await send(
    Number(ADMIN_ID),
    `🚩 Скарга\nВід: ${userId} ${who}\nПакунок: ${setLink({ kind: tmp.kind, pack_name: tmp.name })}\n\n${text.slice(0, 500)}`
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
  await saveState(userId, { step: null, opts: JSON.stringify(o) });
  return send(chatId, L("Скасовано. Щоб почати знову, натисни /start", "Canceled. To start again, press /start"), mainMenu());
}

// ---------- Колбеки ----------
async function handleCallback(cq) {
  const chatId = cq.message.chat.id;
  const userId = cq.from.id;
  const [a, kind, variant] = (cq.data || "").split(":");

  if (a === "my") return showMyPacks(chatId, userId);
  if (a === "pf") return sendPacksFile(chatId, userId);
  if (a === "cl") return startClone(chatId, userId);
  if (a === "cj") return runCloneJob(chatId, userId);
  if (a === "cx") return cancelAll(chatId, userId);
  if (a === "de") return skipDefEmoji(chatId, userId);
  if (a === "ex") return startExtract(chatId, userId);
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
  if (a === "bc") return handleBroadcastCb(cq, kind);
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
    if (cmd === "/broadcast") {
      if (!isAdmin) return send(chatId, L("Ця команда лише для адміністратора.", "This command is for the admin only."));
      return startBroadcast(chatId, userId);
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

  if (st.step === "bc_wait") return handleBroadcastMsg(msg, st);
  if (st.step === "bc_confirm") {
    return send(chatId, L("Натисни кнопку під переглядом або /cancel.", "Use the button under the preview or press /cancel."));
  }

  // Скарги
  if (st.step === "report" || st.step === "report_text") return handleReportStep(msg, st, text);

  // Копіювання: посилання, наліпка чи емоджі
  if (st.step === "clone") return cloneFromInput(msg, text);

  // Інструменти для пакунків
  if (TOOL_STEPS.includes(st.step)) return handleToolStep(msg, st, text);

  // Кілька кастомних емоджі в одному повідомленні додаємо всі
  if (st.step === "ready" && customEmoji.length > 1 && st.kind && st.variant && st.pack_name) {
    return importMany(msg, st, customEmoji);
  }

  // Готові приймати файли
  if (st.step === "ready" && st.kind && st.variant && st.pack_name) {
    return handleMedia(msg, st);
  }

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
  if (req.method !== "POST") return res.status(200).send("OK");

  // Перевірка, що запит справді від Telegram
  if (SECRET && req.headers["x-telegram-bot-api-secret-token"] !== SECRET) {
    return res.status(401).send("Unauthorized");
  }

  const update = req.body || {};
  try {
    // Дублі (Telegram іноді присилає те саме вдруге) пропускаємо
    if (isDuplicate(update.update_id)) return res.status(200).send("OK");
    cleanTmp();

    // Одразу гасимо «годинник» на кнопці, не чекаючи завершення роботи
    const cq = update.callback_query;
    if (cq) await tg("answerCallbackQuery", { callback_query_id: cq.id });

    const from = (cq && cq.from) || (update.message && update.message.from);
    const key = from ? from.id : "anon";
    // Дії однієї людини йдуть по черзі; відповідь Telegram віддаємо, коли все зроблено
    await als.run({ lang: "uk" }, () => runSerial(key, () => handleUpdate(update)));
  } catch (e) {
    console.error(e);
  }
  res.status(200).send("OK");
};
