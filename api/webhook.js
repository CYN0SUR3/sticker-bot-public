// =====================================================================
// ПУБЛІЧНИЙ БОТ
// Доступ відкритий для всіх, без списку дозволених і без оплати.
// Таблиці в Supabase: pub_users (з колонкою opts), pub_packs.
// Створення наборів, керування ними (додати, видалити елемент, перейменувати, емоджі,
// порядок, мініатюра, ключові слова, переміщення), кілька копій набору, /extract. Без ефектів.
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
    await new Promise((ok) => setTimeout(ok, wait * 1000 + 200));
    return tg(method, body, attempt + 1);
  }
  return res;
}

async function tgForm(method, form) {
  const r = await fetch(`${API}/${method}`, { method: "POST", body: form });
  return r.json();
}

const send = (chatId, text, markup) =>
  tg("sendMessage", {
    chat_id: chatId,
    text,
    ...(markup ? { reply_markup: markup } : {}),
  });

async function downloadFile(fileId) {
  const info = await tg("getFile", { file_id: fileId });
  if (!info.ok) {
    throw new Error("Не вдалося отримати файл (можливо, він більший за 20 МБ).");
  }
  const res = await fetch(
    `https://api.telegram.org/file/bot${TOKEN}/${info.result.file_path}`
  );
  return Buffer.from(await res.arrayBuffer());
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

// ---------- Наявні набори (таблиця packs) ----------
const makePackName = (ts, userId) => `p${ts}u${userId}_by_${BOT_USERNAME}`;
// Кожна нова назва набору унікальна, навіть якщо їх створюють у ту саму мілісекунду
let lastTs = 0;
const newTs = () => {
  lastTs = Math.max(Date.now(), lastTs + 1);
  return lastTs.toString(36);
};
const tsOf = (name) => ((name || "").match(/^p([0-9a-z]+)u\d+_by_/i) || [])[1];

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

const listPacks = (userId) =>
  sbJson(`pub_packs?user_id=eq.${userId}&select=*&order=created_at.desc&limit=25`);

async function getPackRow(userId, name) {
  const rows = await sbJson(
    `pub_packs?user_id=eq.${userId}&pack_name=eq.${encodeURIComponent(name)}&select=*`
  );
  return (rows && rows[0]) || null;
}

const deletePackRow = (name) =>
  sbJson(`pub_packs?pack_name=eq.${encodeURIComponent(name)}`, { method: "DELETE" });

const updatePackRow = (name, fields) =>
  sbJson(`pub_packs?pack_name=eq.${encodeURIComponent(name)}`, {
    method: "PATCH",
    body: JSON.stringify(fields),
  });

// ---------- Запис створеного набору (для списку «Мої набори») ----------
// Набір записується в список лише після того, як він справді створений
async function recordCreated(result, st, userId) {
  if (!result.__created) return;
  await recordPack({
    pack_name: st.pack_name,
    user_id: userId,
    title: st.title,
    kind: st.kind,
    variant: st.variant,
  });
}

// ---------- Кнопки і тексти ----------
const MAIN_MENU = {
  inline_keyboard: [
    [{ text: "🖼 Створити стікер-пак", callback_data: "new:sticker" }],
    [{ text: "😀 Створити емоджі", callback_data: "new:emoji" }],
    [{ text: "📚 Мої набори", callback_data: "my:list" }],
    [{ text: "📥 Скопіювати старий набір", callback_data: "cl:start" }],
    [{ text: "📤 Витягнути файл", callback_data: "ex:start" }],
  ],
};

const STICKER_TYPES = {
  inline_keyboard: [
    [
      { text: "🎞 Анімовані", callback_data: "t:sticker:video" },
      { text: "🖼 Звичайні", callback_data: "t:sticker:static" },
    ],
    [{ text: "🔀 Змішаний (анімовані + звичайні)", callback_data: "t:sticker:mixed" }],
  ],
};

const EMOJI_TYPES = {
  inline_keyboard: [
    [{ text: "🎨 Адаптивні (міняють колір)", callback_data: "t:emoji:adaptive" }],
    [{ text: "😀 Звичайні", callback_data: "t:emoji:mixed" }],
  ],
};

const LABELS = {
  "sticker:static": "звичайні наліпки",
  "sticker:video": "анімовані наліпки",
  "sticker:mixed": "змішані наліпки (і анімовані, і звичайні)",
  "emoji:static": "звичайні емоджі",
  "emoji:adaptive": "адаптивні емоджі",
  "emoji:video": "анімовані емоджі",
  "emoji:mixed": "звичайні емоджі (будь-які)",
};

const WHAT_TO_SEND = {
  "sticker:static":
    "Надсилай картинки. Щоб фон був прозорим, надсилай їх як ФАЙЛ (скріпка → Файл).",
  "sticker:video":
    "Надсилай відео або GIF. Береться перші 3 секунди, без звуку.",
  "sticker:mixed":
    "Надсилай що завгодно: картинки стануть звичайними наліпками, а відео чи GIF анімованими (перші 3 секунди). Усе потрапить в один набір.",
  "emoji:static":
    "Надсилай картинки. Вони стануть квадратними 100×100. Для прозорого фону надсилай як ФАЙЛ.",
  "emoji:adaptive":
    "Надсилай що завгодно: фото, картинки, відео, GIF, готові наліпки чи емоджі. Усе стане однотонним силуетом, а колір підлаштується під текст. Найкраще виходять прості іконки на прозорому фоні (як ФАЙЛ). Якщо фон непрозорий, темні елементи залишаться, а світлі зникнуть.",
  "emoji:video":
    "Надсилай відео або GIF. Береться перші 3 секунди, без звуку, розмір 100×100.",
  "emoji:mixed":
    "Надсилай що завгодно: картинки, відео, GIF, готові кастомні емоджі або звичайні наліпки (крім анімованих TGS). Усе стане емоджі 100×100.",
};

const HELP_TEXT =
  "Я роблю наліпки та кастомні емоджі 🙂\n\n" +
  "/newsticker — створити стікер-пак (можна додавати картинки, відео, GIF і готові наліпки)\n" +
  "/newemoji — створити набір емоджі (адаптивні або звичайні)\n" +
  "/mypacks — мої набори (додати, видалити елемент, перейменувати, змінити емоджі й порядок, мініатюра, ключові слова, перемістити, копії, видалити)\n" +
  "/clonepack — скопіювати старий набір (можна зробити кілька копій)\n" +
  "/extract — перетворити наліпку на файл (PNG, GIF, WEBM, TGS)\n" +
  "/setemoji 😎 — емоджі для всіх нових наліпок поточного набору\n" +
  "/done — завершити набір\n" +
  "/cancel — скасувати\n" +
  "/id — дізнатись свій Telegram ID\n\n" +
  "Як це працює: обираєш тип, пишеш назву набору, а потім надсилаєш картинки чи відео. Кожен файл додається в набір.\n\n" +
  "Щоб прив'язати до наліпки своє емоджі, напиши його в підписі до файлу (за замовчуванням 😀).";

function setLink(st) {
  const base = st.kind === "emoji" ? "addemoji" : "addstickers";
  return `https://t.me/${base}/${st.pack_name}`;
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
  if (!ffmpegPath) throw new Error("ffmpeg недоступний на сервері.");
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
    "-cpu-used", "4",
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
      `Не вдалося стиснути відео до ${Math.round(maxBytes / 1024)} КБ. Спробуй простіше або коротше.`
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
// source: { buffer, mime, filename } для нового файлу або { fileId } для готової наліпки
async function uploadToSet(userId, st, source, emoji, format) {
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
    f.append("title", st.title || "Мій набір");
    f.append("stickers", JSON.stringify([inputSticker]));
    if (isEmoji) f.append("sticker_type", "custom_emoji");
    if (st.variant === "adaptive") f.append("needs_repainting", "true");
    return tgForm("createNewStickerSet", f);
  };

  const exists = (await tg("getStickerSet", { name: st.pack_name })).ok;
  if (exists) return add();

  const res = await create();
  // Якщо файли прийшли одночасно і набір уже хтось створив, просто додаємо
  if (!res.ok && /already occupied|already exists/i.test(res.description || "")) {
    return add();
  }
  if (res.ok) res.__created = true;
  return res;
}

// Додавання готової наліпки (яку користувач переслав боту)
async function importSticker(msg, st, quiet = false) {
  // У тихому режимі помилки не втрачаються, але успіх не дублюється окремим повідомленням
  const say = (c, t) => {
    const p = send(c, t);
    return quiet ? p.then(() => ({ ok: false })) : p;
  };
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const sk = msg.sticker;
  const isEmojiPack = st.kind === "emoji";

  if (sk.type === "mask") {
    return say(chatId, "Маскові наліпки бот не підтримує 🙂");
  }
  const isCustomEmoji = sk.type === "custom_emoji";
  if (!isEmojiPack && isCustomEmoji) {
    return say(
      chatId,
      "Це кастомне емоджі, а зараз створюється набір наліпок. Для емоджі створи окремий набір: /newemoji"
    );
  }

  const format = sk.is_video ? "video" : sk.is_animated ? "animated" : "static";
  const v = st.variant;
  const ok =
    v === "mixed" ||
    v === "adaptive" ||
    (v === "static" && format === "static") ||
    (v === "video" && format !== "static");
  if (!ok) {
    const hint = isEmojiPack
      ? "Для будь-яких емоджі створи набір «Звичайні» (/newemoji)."
      : "Створи змішаний набір (/newsticker → Змішаний), щоб додавати будь-які.";
    const why =
      v === "adaptive"
        ? "В адаптивний набір можна додавати лише нерухомі зображення й емоджі."
        : format === "static"
        ? "Це нерухоме, а набір анімований."
        : "Це анімоване, а набір для нерухомих.";
    return say(chatId, `${why}\n${hint}`);
  }

  try {
    // Наліпки й готові кастомні емоджі додаємо напряму за file_id.
    // Звичайну наліпку для емоджі та неадаптивне емоджі для адаптивного набору перетворюємо.
    const direct =
      !isEmojiPack || (isCustomEmoji && (v !== "adaptive" || sk.needs_repainting));
    let source = { fileId: sk.file_id };
    let fmt = format;

    if (!direct) {
      if (format === "animated") {
        return say(
          chatId,
          "Анімовані (TGS) наліпки не можна перетворити на емоджі. Надішли відео чи GIF або готове кастомне емоджі."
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
          : "static"
      );
      fmt = format === "video" ? "video" : "static";
    }

    const result = await uploadToSet(userId, st, source, packEmojiOf(st) || sk.emoji || "😀", fmt);
    if (!result.ok) {
      return say(chatId, `Не вийшло 😕\nПомилка Telegram: ${result.description}`);
    }
    await recordCreated(result, st, userId);
    if (quiet) return { ok: true, added: true };
    return say(
      chatId,
      `${isEmojiPack ? "Емоджі" : "Наліпку"} додано ✅\n${setLink(st)}\n\nНадсилай ще або натисни /done, щоб завершити.`
    );
  } catch (e) {
    console.error(e);
    return say(chatId, `Не вийшло 😕\n${e.message}`);
  }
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
        ? "Для анімованих потрібне відео або GIF 🎞"
        : st.variant === "mixed" || st.variant === "adaptive"
        ? "Надішли картинку, відео або GIF 🖼🎞"
        : "Надішли картинку 🖼 (краще як файл, щоб зберегти прозорість)."
    );
  }
  const f = picked.file;
  const variant = picked.variant;

  if (f.file_size && f.file_size > 20 * 1024 * 1024) {
    return send(chatId, "Файл завеликий: Telegram дозволяє боту брати до 20 МБ 😕");
  }

  const found = (msg.caption || "").match(/\p{Extended_Pictographic}/u);
  const emoji = found ? found[0] : packEmojiOf(st) || "😀";

  const isVid = variant === "video" || variant === "adaptive_video";
  if (isVid) await send(chatId, "⏳ Обробляю відео...");

  try {
    const buf = await downloadFile(f.file_id);
    const file = await prepare(buf, st.kind, variant);
    const result = await uploadToSet(
      userId,
      st,
      file,
      emoji,
      isVid ? "video" : "static"
    );

    if (!result.ok) {
      return send(chatId, `Не вийшло 😕\nПомилка Telegram: ${result.description}`);
    }
    await recordCreated(result, st, userId);
    return send(
      chatId,
      `Готово! ✅\n${setLink(st)}\n\nНадсилай ще або натисни /done, щоб завершити.`
    );
  } catch (e) {
    console.error(e);
    return send(chatId, `Не вийшло 😕\n${e.message}`);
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
  let added = 0;
  for (const sk of list) {
    const r = await importSticker({ ...msg, sticker: sk }, st, true);
    if (r && r.ok === true && r.added) added++;
  }
  return send(
    chatId,
    `Додано ${added} із ${list.length} ✅\n${setLink(st)}\n\nНадсилай ще або натисни /done, щоб завершити.`
  );
}

// ---------- Головна логіка ----------
const DONE_HINT = "Щоб закінчити, натисни /done.";
const MAX_COPIES = 10;

// ---------- Емоджі для всіх наліпок набору ----------
// Зберігається в налаштуваннях користувача: opts.packEmoji[назва_набору] = ["😎", ...]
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

const SKIP_EMOJI_KB = {
  inline_keyboard: [[{ text: "⏭ Пропустити", callback_data: "de:skip" }]],
};

function readyText(st) {
  return (
    `${WHAT_TO_SEND[`${st.kind}:${st.variant}`]}\n\n` +
    "Щоб прив'язати своє емоджі до окремого файлу, напиши його в підписі. Краще надсилай файли по одному." +
    (st.kind === "sticker"
      ? "\n\nМожна також переслати мені готові наліпки з інших наборів, і я додам їх сюди."
      : "\n\nМожна також переслати готові кастомні емоджі, і я додам їх сюди.")
  );
}

async function skipDefEmoji(chatId, userId) {
  const st = await getState(userId);
  if (st.step !== "defemoji") return;
  await saveState(userId, { step: "ready" });
  return send(chatId, "Добре, без спільного емоджі.\n\n" + readyText(st));
}

// ---------- Мої набори та меню набору ----------
function packKeyboard(ts) {
  return {
    inline_keyboard: [
      [
        { text: "➕ Додати", callback_data: `pa:${ts}` },
        { text: "✏️ Перейменувати", callback_data: `pr:${ts}` },
      ],
      [
        { text: "🙂 Змінити емоджі", callback_data: `pe:${ts}` },
        { text: "↕️ Змінити порядок", callback_data: `po:${ts}` },
      ],
      [
        { text: "🖼 Мініатюра", callback_data: `pt:${ts}` },
        { text: "🔎 Ключові слова", callback_data: `pk:${ts}` },
      ],
      [{ text: "😎 Емоджі для всіх наліпок", callback_data: `pj:${ts}` }],
      [
        { text: "📦 Перемістити елемент", callback_data: `pv:${ts}` },
        { text: "📑 Зробити копії", callback_data: `pb:${ts}` },
      ],
      [
        { text: "➖ Видалити елемент", callback_data: `px:${ts}` },
        { text: "🗑 Видалити набір", callback_data: `pd:${ts}` },
      ],
      [{ text: "⬅️ До списку", callback_data: "my:list" }],
    ],
  };
}

async function showMyPacks(chatId, userId) {
  const rows = await listPacks(userId);
  if (rows === null) {
    return send(chatId, "Не вдалося прочитати список 😕 Спробуй трохи пізніше.");
  }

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
      await deletePackRow(c.row.pack_name); // набір видалений, прибираємо зі списку
    }
  }

  if (!alive.length) {
    return send(chatId, "У тебе ще немає наборів, створених через цього бота.", MAIN_MENU);
  }

  const lines = alive.map((c, i) => {
    const label = LABELS[`${c.row.kind}:${c.row.variant}`] || "";
    return `${i + 1}. ${c.set.title} — ${c.set.stickers.length} шт.${label ? " · " + label : ""}`;
  });
  const keyboard = {
    inline_keyboard: alive.map((c, i) => [
      {
        text: `${i + 1}. ${(c.set.title || "").slice(0, 30)}`,
        callback_data: `pm:${tsOf(c.row.pack_name)}`,
      },
    ]),
  };
  return send(chatId, "📚 Твої набори:\n\n" + lines.join("\n") + "\n\nОбери набір, щоб ним керувати.", keyboard);
}

async function packAction(action, ts, chatId, userId) {
  const name = makePackName(ts, userId);
  const row = await getPackRow(userId, name);
  if (!row) return send(chatId, "Набір не знайдено 🤷 Відкрий /mypacks ще раз.");
  const link = setLink({ kind: row.kind, pack_name: name });

  if (["pe", "po", "pt", "pk", "pv", "pb", "pdb", "pj", "pjc", "pja", "pjn"].includes(action)) {
    return packExtra(action, ts, row, name, chatId, userId);
  }

  if (action === "pm") {
    const r = await tg("getStickerSet", { name });
    if (!r.ok) return send(chatId, "Цього набору вже немає в Telegram.");
    return send(
      chatId,
      `«${r.result.title}» — ${r.result.stickers.length} шт.\n${link}`,
      packKeyboard(ts)
    );
  }

  if (action === "pa") {
    const variant = row.variant || "mixed";
    await saveState(userId, {
      kind: row.kind,
      variant,
      title: row.title,
      pack_name: name,
      step: "ready",
    });
    const defE = (parseOpts(await getState(userId)).packEmoji || {})[name];
    const defLine = defE && defE.length ? `Емоджі для всіх: ${defE.join(" ")}\n` : "";
    return send(
      chatId,
      `Додаємо в «${row.title}» ✅\n${defLine}${link}\n\n` +
        (WHAT_TO_SEND[`${row.kind}:${variant}`] ||
          "Надсилай файли або пересилай готові наліпки.") +
        "\n\nЩоб закінчити, натисни /done."
    );
  }

  if (action === "pr") {
    await saveState(userId, { kind: row.kind, title: row.title, pack_name: name, step: "rename" });
    return send(chatId, `Напиши нову назву для «${row.title}» (до 64 символів).`);
  }

  if (action === "px") {
    await saveState(userId, { kind: row.kind, title: row.title, pack_name: name, step: "remove" });
    return send(
      chatId,
      `Перешли мені наліпку (або емоджі) з набору «${row.title}», яку треба видалити.\n` +
        "Можна надіслати кілька кастомних емоджі в одному повідомленні, видалю всі.\n" +
        DONE_HINT
    );
  }

  if (action === "pd") {
    return send(chatId, `Точно видалити набір «${row.title}»? Це незворотно.`, {
      inline_keyboard: [
        [
          { text: "Так, видалити", callback_data: `pdy:${ts}` },
          { text: "Скасувати", callback_data: `pm:${ts}` },
        ],
        [{ text: "💾 Зробити копію й видалити", callback_data: `pdb:${ts}` }],
      ],
    });
  }

  if (action === "pdy") {
    const res = await tg("deleteStickerSet", { name });
    if (!res.ok) {
      return send(chatId, `Не вийшло 😕\nПомилка Telegram: ${res.description}`);
    }
    await deletePackRow(name);
    await setPackEmoji(userId, name, null);
    await saveState(userId, { step: null, pack_name: null });
    return send(chatId, "Набір видалено 🗑", MAIN_MENU);
  }
}

async function packExtra(action, ts, row, name, chatId, userId) {
  const base = { kind: row.kind, title: row.title, pack_name: name };

  if (action === "pe") {
    await saveState(userId, { ...base, step: "emoji_pick" });
    return send(chatId, `Перешли мені наліпку (або емоджі) з набору «${row.title}», емоджі якої треба змінити.\n${DONE_HINT}`);
  }
  if (action === "po") {
    await saveState(userId, { ...base, step: "pos_pick" });
    return send(chatId, `Перешли мені наліпку з набору «${row.title}», яку треба перемістити на іншу позицію.\n${DONE_HINT}`);
  }
  if (action === "pk") {
    await saveState(userId, { ...base, step: "kw_pick" });
    return send(chatId, `Перешли мені наліпку з набору «${row.title}», до якої треба додати ключові слова для пошуку.\n${DONE_HINT}`);
  }
  if (action === "pv") {
    await saveState(userId, { ...base, step: "move_pick" });
    return send(chatId, `Перешли мені наліпку з набору «${row.title}», яку треба перемістити в інший твій набір.\n${DONE_HINT}`);
  }
  if (action === "pt") {
    await saveState(userId, { ...base, step: "thumb" });
    return send(
      chatId,
      `Надішли картинку, наліпку чи відео/GIF для мініатюри набору «${row.title}».\n` +
        "Краще квадратну картинку (мініатюра стане 100×100).\n" + DONE_HINT
    );
  }
  if (action === "pj") {
    await saveState(userId, { ...base, step: "setemoji" });
    const cur = packEmojiOf(await getState(userId));
    return send(
      chatId,
      `Надішли емоджі (до 5), яке автоматично прив'язуватиметься до всіх нових наліпок набору «${row.title}».\n` +
        `Зараз: ${cur ? cur.join(" ") : "не задано"}.\n${DONE_HINT}`,
      { inline_keyboard: [[{ text: "🧹 Прибрати спільне емоджі", callback_data: `pjc:${ts}` }]] }
    );
  }
  if (action === "pjc") {
    await setPackEmoji(userId, name, null);
    return send(chatId, "Спільне емоджі прибрано ✅ Нові наліпки матимуть 😀 або емоджі з підпису.");
  }
  if (action === "pjn") {
    return send(chatId, "Добре, емоджі застосується лише до нових наліпок ✅");
  }
  if (action === "pja") {
    const list = (parseOpts(await getState(userId)).packEmoji || {})[name];
    if (!list || !list.length) return send(chatId, "Спільне емоджі не задано.");
    const info = await tg("getStickerSet", { name });
    if (!info.ok) return send(chatId, `Не вдалося відкрити набір 😕\n${info.description}`);
    const all = info.result.stickers;
    await send(chatId, `⏳ Змінюю емоджі в ${all.length} шт...`);
    const deadline = Date.now() + 45000;
    let done = 0;
    let failed = 0;
    for (const sk of all) {
      if (Date.now() > deadline) break;
      const r = await tg("setStickerEmojiList", { sticker: sk.file_id, emoji_list: list });
      if (r.ok) done++;
      else failed++;
    }
    return send(
      chatId,
      `Готово ✅ Оновлено ${done} із ${all.length}.` +
        (done + failed < all.length ? "\nНе вистачило часу, натисни кнопку ще раз." : "") +
        (failed ? `\n(${failed} не вдалося)` : "")
    );
  }
  if (action === "pb") {
    return askCopies(chatId, userId, name, null);
  }
  if (action === "pdb") {
    // Одна копія, після неї оригінал видаляється (лише якщо копія повна)
    return startCopies(chatId, userId, 1, { src: name, deleteAfter: name });
  }
}

// ---------- Кілька копій набору ----------
// Копіювання може тривати довше, ніж дозволяє один запит, тому прогрес
// зберігається (opts.job) і його можна продовжити кнопкою.
const COPIES_KB = {
  inline_keyboard: [
    [
      { text: "1", callback_data: "cn:1" },
      { text: "2", callback_data: "cn:2" },
      { text: "3", callback_data: "cn:3" },
    ],
    [
      { text: "5", callback_data: "cn:5" },
      { text: "10", callback_data: "cn:10" },
    ],
  ],
};

async function startClone(chatId, userId) {
  await saveState(userId, { step: "clone" });
  return send(
    chatId,
    "Надішли мені будь-яку наліпку (або кастомне емоджі) з набору, який хочеш скопіювати.\n\n" +
      "Я зроблю його копію, яку зможу редагувати: додавати, видаляти, перейменовувати. " +
      "Telegram не дозволяє ботам змінювати набори, створені не ними, тому потрібна копія. " +
      "Користуйся цим для своїх наборів."
  );
}

async function cloneSet(msg, st) {
  const sk = msg.sticker;
  if (!sk.set_name) {
    return send(
      msg.chat.id,
      "Ця наліпка не належить жодному набору. Надішли наліпку з набору, який хочеш скопіювати."
    );
  }
  return askCopies(msg.chat.id, msg.from.id, sk.set_name, null);
}

async function askCopies(chatId, userId, src, deleteAfter) {
  const info = await tg("getStickerSet", { name: src });
  if (!info.ok) {
    return send(chatId, `Не вдалося відкрити набір 😕\n${info.description}`);
  }
  if (info.result.sticker_type === "mask") {
    return send(chatId, "Маскові набори бот не підтримує 🙂");
  }
  const st = await getState(userId);
  const o = parseOpts(st);
  o.tmp = { src, deleteAfter: deleteAfter || null };
  await saveState(userId, { step: "clone_count", opts: JSON.stringify(o) });
  return send(
    chatId,
    `Набір «${info.result.title}» (${info.result.stickers.length} шт.).\n\n` +
      `Скільки копій зробити? Натисни кнопку або напиши число від 1 до ${MAX_COPIES}.\n` +
      "Кожна копія це окремий набір з власним посиланням.",
    COPIES_KB
  );
}

async function saveJob(userId, job) {
  return patchOpts(userId, (o) => {
    if (job) o.job = job;
    else delete o.job;
    delete o.tmp;
    return o;
  });
}

// Створює job із заданою кількістю копій і запускає його.
// forced: { src, deleteAfter }, якщо набір уже відомий (резервна копія перед видаленням).
async function startCopies(chatId, userId, total, forced) {
  const st = await getState(userId);
  const tmp = forced || (st.step === "clone_count" ? parseOpts(st).tmp : null);
  if (!tmp || !tmp.src) {
    return send(chatId, "Спершу обери набір для копіювання: /clonepack", MAIN_MENU);
  }
  const n = Math.max(1, Math.min(MAX_COPIES, total));
  await saveJob(userId, {
    src: tmp.src,
    total: n,
    made: [],
    cur: null,
    curFailed: 0,
    failed: 0,
    deleteAfter: tmp.deleteAfter || null,
  });
  await saveState(userId, { step: null });
  return runCloneJob(chatId, userId);
}

async function runCloneJob(chatId, userId) {
  const st = await getState(userId);
  const job = parseOpts(st).job;
  if (!job) return send(chatId, "Немає незавершеного копіювання.", MAIN_MENU);

  const srcRes = await tg("getStickerSet", { name: job.src });
  if (!srcRes.ok) {
    await saveJob(userId, null);
    return send(chatId, `Не вдалося відкрити набір 😕\n${srcRes.description}`);
  }
  const src = srcRes.result;
  if (src.sticker_type === "mask") {
    await saveJob(userId, null);
    return send(chatId, "Маскові набори бот не підтримує 🙂");
  }

  const isEmoji = src.sticker_type === "custom_emoji";
  const kind = isEmoji ? "emoji" : "sticker";
  const items = src.stickers;
  const toInput = (x) => ({
    sticker: x.file_id,
    format: x.is_video ? "video" : x.is_animated ? "animated" : "static",
    emoji_list: [x.emoji || "😀"],
  });

  await send(
    chatId,
    job.made.length || job.cur
      ? "⏳ Продовжую копіювання..."
      : `⏳ Копіюю «${src.title}» (${items.length} шт.), копій: ${job.total}...`
  );

  const deadline = Date.now() + 55000;
  let failedTotal = job.failed || 0;
  let paused = false;

  while (job.made.length < job.total) {
    if (Date.now() > deadline) {
      paused = true;
      break;
    }
    const n = job.made.length + 1;
    let name = job.cur;
    let i = 0;

    if (name) {
      // Копія вже почата: дивимось, скільки в ній є насправді
      const cur = await tg("getStickerSet", { name });
      if (cur.ok) {
        i = Math.min(items.length, cur.result.stickers.length + (job.curFailed || 0));
      } else {
        name = null; // її встигли видалити посеред копіювання, робимо нову
        job.cur = null;
        job.curFailed = 0;
      }
    }

    if (!name) {
      // Завжди новий набір з новою унікальною назвою, тож старе посилання ніколи не повторюється
      name = makePackName(newTs(), userId);
      const tail = job.total > 1 ? ` (копія ${n})` : " (копія)";
      const title = src.title.slice(0, 64 - tail.length) + tail;
      const body = {
        user_id: userId,
        name,
        title,
        stickers: [toInput(items[0])],
        sticker_type: isEmoji ? "custom_emoji" : "regular",
      };
      if (isEmoji && items[0].needs_repainting) body.needs_repainting = true;
      const created = await tg("createNewStickerSet", body);
      if (!created.ok) {
        await saveJob(userId, null);
        return send(
          chatId,
          `Не вийшло створити копію 😕\nПомилка Telegram: ${created.description}` +
            (job.made.length ? `\n\nВже створено ${job.made.length}:\n` + job.made.map((x) => setLink({ kind, pack_name: x })).join("\n") : "")
        );
      }
      await recordPack({
        pack_name: name,
        user_id: userId,
        title,
        kind,
        variant: "mixed",
        source_set: src.name,
      });
      job.cur = name;
      job.curFailed = 0;
      i = 1;
      await saveJob(userId, job);
    }

    for (; i < items.length; i++) {
      if (Date.now() > deadline) {
        paused = true;
        break;
      }
      const r = await tg("addStickerToSet", { user_id: userId, name, sticker: toInput(items[i]) });
      if (!r.ok) {
        job.curFailed = (job.curFailed || 0) + 1;
        failedTotal++;
        console.error("clone add failed:", r.description);
      }
    }
    if (paused) break;

    job.made.push(name);
    job.cur = null;
    job.curFailed = 0;
    job.failed = failedTotal;
    await saveJob(userId, job);
  }

  job.failed = failedTotal;
  if (paused) {
    await saveJob(userId, job);
    return send(
      chatId,
      `Зроблено ${job.made.length} із ${job.total} копій` +
        (job.cur ? " (ще одна почата, але неповна)" : "") +
        ".\nНе вистачило часу за один раз, натисни «Продовжити».",
      { inline_keyboard: [[{ text: "▶️ Продовжити", callback_data: "cj:go" }]] }
    );
  }

  await saveJob(userId, null);
  const links = job.made.map((nm, k) => `${k + 1}. ${setLink({ kind, pack_name: nm })}`).join("\n");
  let tail = "";
  if (job.deleteAfter) {
    if (failedTotal === 0) {
      const del = await tg("deleteStickerSet", { name: job.deleteAfter });
      if (del.ok) {
        await deletePackRow(job.deleteAfter);
        await setPackEmoji(userId, job.deleteAfter, null);
        tail = "\n\nОригінал видалено 🗑";
      } else {
        tail = `\n\nКопію створено, але видалити оригінал не вдалося: ${del.description}`;
      }
    } else {
      tail = "\n\nКопія неповна, тому оригінал НЕ видалено.";
    }
  }
  return send(
    chatId,
    `Готово! ✅ Створено копій: ${job.made.length}\n${links}\n\n` +
      "Усі вони є в /mypacks, їх можна редагувати." +
      (failedTotal ? `\n(${failedTotal} елементів не вдалося скопіювати)` : "") +
      tail,
    MAIN_MENU
  );
}

// ---------- Переміщення, мініатюра, витягнути файл ----------
async function sendMoveTargets(chatId, userId, st) {
  const rows = ((await listPacks(userId)) || []).filter(
    (r) => r.kind === st.kind && r.pack_name !== st.pack_name
  );
  const alive = [];
  for (const row of rows) {
    const r = await tg("getStickerSet", { name: row.pack_name });
    if (r.ok) alive.push({ row, set: r.result });
  }
  if (!alive.length) {
    return send(
      chatId,
      "У тебе немає інших наборів такого ж типу. Створи новий: /newsticker або /newemoji.\n" + DONE_HINT
    );
  }
  return send(chatId, "Обери набір, куди перемістити:", {
    inline_keyboard: alive.map((a) => [
      {
        text: `${(a.set.title || "").slice(0, 30)} (${a.set.stickers.length})`,
        callback_data: `mt:${tsOf(a.row.pack_name)}`,
      },
    ]),
  });
}

async function moveTo(ts, chatId, userId) {
  const st = await getState(userId);
  const tmp = parseOpts(st).tmp;
  const targetName = makePackName(ts, userId);
  const row = await getPackRow(userId, targetName);
  if (st.step !== "move_target" || !tmp || !row || row.kind !== st.kind) {
    return send(chatId, "Спершу перешли наліпку, яку треба перемістити (меню набору → Перемістити елемент).");
  }
  try {
    const buf = await downloadFile(tmp.file_id);
    const file =
      tmp.format === "video"
        ? { buffer: buf, mime: "video/webm", filename: "sticker.webm" }
        : tmp.format === "animated"
        ? { buffer: buf, mime: "application/x-tgsticker", filename: "sticker.tgs" }
        : { buffer: buf, mime: "image/webp", filename: "sticker.webp" };

    // Спершу видаляємо з початкового набору (поки діє file_id), потім додаємо в новий
    const del = await tg("deleteStickerFromSet", { sticker: tmp.file_id });
    if (!del.ok) {
      return send(chatId, `Не вдалося видалити з початкового набору, нічого не змінено.\n${del.description}`);
    }
    const target = { kind: row.kind, variant: row.variant, title: row.title, pack_name: targetName };
    const add = await uploadToSet(userId, target, file, tmp.emoji || "😀", tmp.format);
    if (!add.ok) {
      // Повертаємо наліпку назад
      await uploadToSet(userId, { ...target, pack_name: st.pack_name, title: st.title }, file, tmp.emoji || "😀", tmp.format);
      return send(chatId, `Не вийшло додати в новий набір, наліпку повернуто назад.\n${add.description}`);
    }
    await saveState(userId, { step: "move_pick" });
    return send(chatId, `Переміщено в «${row.title}» ✅ Перешли ще одну наліпку.\n${DONE_HINT}`);
  } catch (e) {
    console.error(e);
    return send(chatId, `Не вийшло 😕\n${e.message}`);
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
    return send(chatId, `Надішли картинку, наліпку чи відео/GIF для мініатюри.\n${DONE_HINT}`);
  }
  const fileId = msg.photo
    ? msg.photo[msg.photo.length - 1].file_id
    : sk
    ? sk.file_id
    : (msg.video || msg.animation || msg.video_note || msg.document).file_id;

  try {
    const form = new FormData();
    form.append("user_id", String(userId));
    form.append("name", st.pack_name);
    if (isTgs) {
      form.append("format", "animated");
      form.append("thumbnail", fileId);
    } else {
      const buf = await downloadFile(fileId);
      if (isVideo) {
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
    if (!res.ok) return send(chatId, `Не вийшло 😕\nПомилка Telegram: ${res.description}`);
    await saveState(userId, { step: null });
    return send(chatId, "✅ Мініатюру встановлено. Telegram може показати її не одразу.");
  } catch (e) {
    console.error(e);
    return send(chatId, `Не вийшло 😕\n${e.message}`);
  }
}

async function startExtract(chatId, userId) {
  await saveState(userId, { step: "extract" });
  return send(
    chatId,
    "Перешли мені будь-яку наліпку чи кастомне емоджі, і я надішлю її як файл: PNG для звичайних, GIF і WEBM для відео, TGS для анімованих.\n" + DONE_HINT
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
      await sendDocument(chatId, buf, "sticker.tgs", "application/gzip", "Анімована наліпка (TGS)");
    } else if (sk.is_video) {
      await sendDocument(chatId, buf, "sticker.webm", "video/webm", "Відео-наліпка (WEBM)");
      const gif = await webmToGif(buf);
      await sendDocument(chatId, gif, "sticker.gif", "image/gif", "GIF-версія");
    } else {
      const png = await sharp(buf).png().toBuffer();
      await sendDocument(chatId, png, "sticker.png", "image/png", "Наліпка як PNG");
    }
    return send(chatId, `Готово ✅ Перешли ще одну або натисни /done.`);
  } catch (e) {
    console.error(e);
    return send(chatId, `Не вийшло 😕\n${e.message}`);
  }
}

// ---------- Кроки діалогів з інструментами ----------
const TOOL_STEPS = [
  "emoji_pick", "emoji_set", "pos_pick", "pos_set", "kw_pick", "kw_set",
  "move_pick", "move_target", "thumb", "extract", "setemoji",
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

  if (st.step === "extract") {
    if (!sk) return send(chatId, `Перешли мені саме наліпку чи емоджі.\n${DONE_HINT}`);
    return extractSticker(chatId, sk);
  }
  if (st.step === "thumb") return setThumb(msg, st);

  if (st.step === "setemoji") {
    const list = (text.match(EMOJI_RE) || []).slice(0, 5);
    if (!list.length) return send(chatId, `Надішли емоджі, наприклад 😎.\n${DONE_HINT}`);
    await setPackEmoji(userId, st.pack_name, list);
    const ts = tsOf(st.pack_name);
    return send(
      chatId,
      `Готово ✅ Тепер усі нові наліпки цього набору матимуть емоджі ${list.join(" ")}.\nЗастосувати його й до наявних наліпок?`,
      {
        inline_keyboard: [
          [
            { text: "Так, до всіх", callback_data: `pja:${ts}` },
            { text: "Ні, лише нові", callback_data: `pjn:${ts}` },
          ],
        ],
      }
    );
  }

  // Вибір наліпки з набору
  if (PICK_NEXT[st.step]) {
    if (!sk) return send(chatId, `Перешли мені наліпку (або емоджі) з вибраного набору.\n${DONE_HINT}`);
    if (sk.set_name !== st.pack_name) {
      return send(chatId, "Ця наліпка з іншого набору. Перешли наліпку з вибраного набору.");
    }
    await setTmp(userId, { file_id: sk.file_id, format: stickerFormat(sk), emoji: sk.emoji || "😀" });
    await saveState(userId, { step: PICK_NEXT[st.step] });
    if (st.step === "emoji_pick") {
      return send(chatId, "Надішли нові емоджі для цієї наліпки (до 20 штук в одному повідомленні).");
    }
    if (st.step === "kw_pick") {
      return send(chatId, "Напиши ключові слова через кому (до 20 слів, разом не більше 64 символів). За ними наліпку знаходитимуть у пошуку.");
    }
    if (st.step === "pos_pick") {
      const info = await tg("getStickerSet", { name: st.pack_name });
      const n = info.ok ? info.result.stickers.length : "?";
      return send(chatId, `На яку позицію перемістити? Напиши число від 1 до ${n}.`);
    }
    return sendMoveTargets(chatId, userId, st);
  }

  if (st.step === "move_target") {
    return send(chatId, "Обери набір кнопкою вище 👆");
  }

  const tmp = parseOpts(st).tmp;
  if (!tmp) {
    await saveState(userId, { step: null });
    return send(chatId, "Щось пішло не так, спробуй ще раз з меню набору (/mypacks).");
  }

  if (st.step === "emoji_set") {
    const list = (text.match(EMOJI_RE) || []).slice(0, 20);
    if (!list.length) return send(chatId, "Надішли хоча б одне емоджі 🙂");
    const res = await tg("setStickerEmojiList", { sticker: tmp.file_id, emoji_list: list });
    if (!res.ok) return send(chatId, `Не вийшло 😕\nПомилка Telegram: ${res.description}`);
    await saveState(userId, { step: "emoji_pick" });
    return send(chatId, `Готово ✅ Тепер до наліпки прив'язано: ${list.join(" ")}\nПерешли ще одну наліпку.\n${DONE_HINT}`);
  }

  if (st.step === "pos_set") {
    const info = await tg("getStickerSet", { name: st.pack_name });
    const count = info.ok ? info.result.stickers.length : 0;
    const n = parseInt(text, 10);
    if (!Number.isInteger(n) || n < 1 || n > count) {
      return send(chatId, `Напиши число від 1 до ${count}.`);
    }
    const res = await tg("setStickerPositionInSet", { sticker: tmp.file_id, position: n - 1 });
    if (!res.ok) return send(chatId, `Не вийшло 😕\nПомилка Telegram: ${res.description}`);
    await saveState(userId, { step: "pos_pick" });
    return send(chatId, `Готово ✅ Наліпку переміщено на позицію ${n}.\nПерешли ще одну.\n${DONE_HINT}`);
  }

  if (st.step === "kw_set") {
    const words = text.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean).slice(0, 20);
    const total = words.reduce((sum, w) => sum + w.length, 0);
    if (!words.length || total > 64) {
      return send(chatId, "Напиши від 1 до 20 слів через кому, разом не більше 64 символів.");
    }
    const res = await tg("setStickerKeywords", { sticker: tmp.file_id, keywords: words });
    if (!res.ok) return send(chatId, `Не вийшло 😕\nПомилка Telegram: ${res.description}`);
    await saveState(userId, { step: "kw_pick" });
    return send(chatId, `Готово ✅ Ключові слова: ${words.join(", ")}\nПерешли ще одну наліпку.\n${DONE_HINT}`);
  }
}

// ---------- Видалення елементів з набору ----------
async function removeFromPack(msg, st, customEmoji) {
  const chatId = msg.chat.id;
  const list = customEmoji.length ? customEmoji : msg.sticker ? [msg.sticker] : [];
  if (!list.length) {
    return send(
      chatId,
      "Перешли мені наліпку (або емоджі) з цього набору, яку треба видалити. Щоб закінчити, натисни /done."
    );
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
      lastErr = res.description;
    }
  }

  const lines = [];
  if (removed) lines.push(`Видалено: ${removed} ✅` + (left !== null ? ` Лишилось: ${left} шт.` : ""));
  if (other) lines.push(`${other} не з цього набору, пропущено.`);
  if (failed) lines.push(`Не вдалося видалити ${failed}: ${lastErr}`);
  if (stoppedAtLast) {
    lines.push("Це останній елемент у наборі. Щоб прибрати його, видали весь набір: /mypacks → 🗑 Видалити набір.");
  }
  if (!lines.length) lines.push("Нічого не видалено.");
  lines.push("Пересилай ще або натисни /done.");
  return send(chatId, lines.join("\n"));
}

// ---------- Колбеки та старт набору ----------
async function handleCallback(cq) {
  await tg("answerCallbackQuery", { callback_query_id: cq.id });
  const chatId = cq.message.chat.id;
  const userId = cq.from.id;
  const [a, kind, variant] = (cq.data || "").split(":");

  if (a === "my") return showMyPacks(chatId, userId);
  if (a === "cl") return startClone(chatId, userId);
  if (a === "ex") return startExtract(chatId, userId);
  if (a === "de") return skipDefEmoji(chatId, userId);
  if (a === "mt") return moveTo(kind, chatId, userId);
  if (a === "cn") return startCopies(chatId, userId, parseInt(kind, 10) || 1, null);
  if (a === "cj") return runCloneJob(chatId, userId);
  if (["pm", "pa", "pr", "px", "pd", "pdy", "pe", "po", "pt", "pk", "pv", "pb", "pdb", "pj", "pjc", "pja", "pjn"].includes(a)) {
    return packAction(a, kind, chatId, userId);
  }

  if (a === "new") {
    if (kind === "sticker") return beginPack(chatId, userId, "sticker", "mixed");
    return send(chatId, "Які емоджі створюємо?", EMOJI_TYPES);
  }

  if (a === "t" && LABELS[`${kind}:${variant}`]) {
    return beginPack(chatId, userId, kind, variant);
  }
}

async function beginPack(chatId, userId, kind, variant) {
  const saved = await saveState(userId, {
    kind,
    variant,
    step: "title",
    title: null,
    pack_name: null,
  });
  await send(
    chatId,
    (kind === "sticker"
      ? "Створюємо стікер-пак ✅"
      : `Обрано: ${LABELS[`${kind}:${variant}`]} ✅`) +
      "\n\nТепер напиши назву набору (до 64 символів)."
  );
  if (!saved) {
    await send(
      chatId,
      "⚠️ База даних не відповідає, тому бот може «забути» твій вибір. Адміністратору: напиши /debug."
    );
  }
}

const ADMIN_HELP = "\n\nКоманда адміністратора:\n/debug — перевірка бази даних";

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

  // /id: показує Telegram ID людини
  if (cmd === "/id") return send(chatId, `Твій Telegram ID: ${userId}`);

  if (cq) return handleCallback(cq);
  if (!msg) return;

  // Команди
  if (cmd) {
    if (cmd === "/start") {
      return send(
        chatId,
        "Привіт! 👋 Я роблю наліпки та кастомні емоджі.\nЩо створюємо?",
        MAIN_MENU
      );
    }
    if (cmd === "/help") {
      return send(chatId, HELP_TEXT + (isAdmin ? ADMIN_HELP : ""), MAIN_MENU);
    }
    if (cmd === "/newsticker" || cmd === "/sticker") {
      return beginPack(chatId, userId, "sticker", "mixed");
    }
    if (cmd === "/newemoji" || cmd === "/emoji") {
      return send(chatId, "Які емоджі створюємо?", EMOJI_TYPES);
    }
    if (cmd === "/mypacks" || cmd === "/mysets") return showMyPacks(chatId, userId);
    if (cmd === "/clonepack") return startClone(chatId, userId);
    if (cmd === "/extract") return startExtract(chatId, userId);
    if (cmd === "/setemoji") {
      const st0 = await getState(userId);
      if (!st0.pack_name) {
        return send(chatId, "Спершу створи набір або відкрий його в /mypacks → ➕ Додати, а тоді постав емоджі.");
      }
      if (/\boff\b/i.test(text)) {
        await setPackEmoji(userId, st0.pack_name, null);
        return send(chatId, "Спільне емоджі прибрано ✅");
      }
      const list = (text.match(EMOJI_RE) || []).slice(0, 5);
      if (!list.length) {
        return send(chatId, "Напиши так: /setemoji 😎 (до 5 емоджі).\nПрибрати: /setemoji off");
      }
      await setPackEmoji(userId, st0.pack_name, list);
      return send(chatId, `Готово ✅ Усі нові наліпки в цьому наборі матимуть емоджі ${list.join(" ")}.`);
    }
    if (cmd === "/cancel") {
      const st0 = await getState(userId);
      const o = parseOpts(st0);
      delete o.job;
      delete o.tmp;
      await saveState(userId, { step: null, opts: JSON.stringify(o) });
      return send(chatId, "Скасовано. Щоб почати знову, натисни /start", MAIN_MENU);
    }
    if (cmd === "/done") {
      const st = await getState(userId);
      await saveState(userId, { step: null });
      if (st.pack_name) {
        const exists = (await tg("getStickerSet", { name: st.pack_name })).ok;
        if (exists) {
          return send(chatId, `Набір завершено 🎉\n${setLink(st)}`, MAIN_MENU);
        }
      }
      return send(chatId, "Поки що нічого не створено. Почнемо?", MAIN_MENU);
    }

    // Команда адміністратора
    if (cmd === "/debug") {
      if (!isAdmin) return send(chatId, "Ця команда лише для адміністратора.");
      return send(chatId, await debugSupabase(userId));
    }

    return send(chatId, "Не знаю такої команди. Спробуй /help");
  }

  // Кастомні емоджі, надіслані текстом, перетворюємо на наліпки (щоб знати їхній набір)
  const customEmoji = await resolveCustomEmoji(msg);
  if (customEmoji.length) msg.sticker = customEmoji[0];

  const st = await getState(userId);

  // Очікуємо назву набору
  if (st.step === "title") {
    if (!text) {
      return send(chatId, "Спершу напиши назву набору текстом ✍️");
    }
    if (text.length > 64) {
      return send(chatId, "Назва задовга, максимум 64 символи. Спробуй коротше.");
    }
    const packName = makePackName(newTs(), userId);
    await saveState(userId, { title: text, pack_name: packName, step: "defemoji" });
    return send(
      chatId,
      `Назва: «${text}» ✅\n\n` +
        `Яке емоджі прив'язувати до всіх ${st.kind === "emoji" ? "емоджі" : "наліпок"} цього набору? Надішли його (можна до 5 штук).\n` +
        "Або натисни «Пропустити»: тоді буде 😀 або те, що напишеш у підписі до файлу.",
      SKIP_EMOJI_KB
    );
  }

  // Спільне емоджі для нового набору
  if (st.step === "defemoji") {
    const list = (text.match(EMOJI_RE) || []).slice(0, 5);
    if (!list.length) {
      return send(chatId, "Надішли емоджі (наприклад 😎) або натисни «Пропустити».", SKIP_EMOJI_KB);
    }
    await setPackEmoji(userId, st.pack_name, list);
    await saveState(userId, { step: "ready" });
    return send(chatId, `Емоджі для всіх: ${list.join(" ")} ✅\n\n` + readyText(st));
  }

  // Перейменування набору
  if (st.step === "rename") {
    if (!text) return send(chatId, "Напиши нову назву текстом ✍️");
    if (text.length > 64) {
      return send(chatId, "Назва задовга, максимум 64 символи. Спробуй коротше.");
    }
    const res = await tg("setStickerSetTitle", { name: st.pack_name, title: text });
    if (!res.ok) {
      return send(chatId, `Не вийшло 😕\nПомилка Telegram: ${res.description}`);
    }
    await updatePackRow(st.pack_name, { title: text });
    await saveState(userId, { step: null, title: text });
    return send(chatId, `Готово ✅ Нова назва: «${text}»`, MAIN_MENU);
  }

  // Видалення елементів з набору
  if (st.step === "remove") return removeFromPack(msg, st, customEmoji);

  // Кількість копій (текстом)
  if (st.step === "clone_count") {
    const n = parseInt(text, 10);
    if (!Number.isInteger(n) || n < 1 || n > MAX_COPIES) {
      return send(chatId, `Напиши число від 1 до ${MAX_COPIES} або натисни кнопку.`, COPIES_KB);
    }
    return startCopies(chatId, userId, n, null);
  }

  // Копіювання старого набору
  if (st.step === "clone") {
    if (!msg.sticker) {
      return send(
        chatId,
        "Надішли саме наліпку (або кастомне емоджі) з набору, який треба скопіювати. Щоб скасувати, натисни /cancel."
      );
    }
    return cloneSet(msg, st);
  }

  // Інструменти для наборів (змінити емоджі, порядок, мініатюра, переміщення, витягнути файл)
  if (TOOL_STEPS.includes(st.step)) return handleToolStep(msg, st, text);

  // Кілька кастомних емоджі в одному повідомленні додаємо всі
  if (st.step === "ready" && customEmoji.length > 1 && st.kind && st.variant && st.pack_name) {
    return importMany(msg, st, customEmoji);
  }

  // Готові приймати файли
  if (st.step === "ready" && st.kind && st.variant && st.pack_name) {
    return handleMedia(msg, st);
  }

  await send(chatId, "Спершу створи набір 👇", MAIN_MENU);
  if (isAdmin) {
    // Автоматична діагностика для адміністратора
    await send(
      chatId,
      "🔧 Діагностика (бачиш лише ти).\nЩо бот пам'ятає про тебе: " +
        JSON.stringify(st) +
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

  try {
    await handleUpdate(req.body);
  } catch (e) {
    console.error(e);
  }
  res.status(200).send("OK");
};
