// plugins/edit.js — قسم الإيديت في RICO BOT
// .ايديت كيلوا   → البوت يجيب 4 ايديتات (فيديوهات قصيرة) للاسم.
// بيشتغل مع الأنمي واللاعبين: .ايديت كرستيانو / .ايديت ميسي ...
//
// المصادر (بالترتيب):
//  1) تيك توك عن طريق خدمة tikwm. لو وقفت أو حظرت السيرفر: غيّر EDIT_API_URL.
//  2) يوتيوب (اختياري): بيشتغل بس لو نصبت المكتبتين:
//        npm i yt-search @distube/ytdl-core
//     يوتيوب بيحظر سيرفرات الاستضافة كتير، فممكن ما يشتغل حتى مع المكتبات.
//  إنستغرام: ما في طريقة بحث بدون تسجيل دخول، فما اتضاف.
// لو البحث فشل، اللوغ بيطلع سطر "EDIT SEARCH ERROR" فيهو السبب الحقيقي.

const API_URL = process.env.EDIT_API_URL || "https://www.tikwm.com/api/feed/search";
const API_ORIGIN = new URL(API_URL).origin;
const WANTED = 4;
const MAX_ATTEMPTS = 10;
const MAX_DURATION = 90;               // ثواني
const COOLDOWN_MS = 20 * 1000;         // لكل زول
const TIMEOUT_MS = 20 * 1000;
const MAX_YT_BYTES = 16 * 1024 * 1024; // أقصى حجم فيديو يوتيوب
const YT_TIMEOUT_MS = 45 * 1000;

let yts = null;
let ytdl = null;
try {
  yts = require("yt-search");
  ytdl = require("@distube/ytdl-core");
} catch {
  // اختياري: من غير المكتبات نكتفي بتيك توك
}

const CMD_RE = /^[.!\/#](?:[اإأ]يديت|[اإأ]ديت|edit)(?=\s|$)/i;
const cooldown = new Map();

const sleep = ms => new Promise(r => setTimeout(r, ms));
const absUrl = u => (/^https?:\/\//i.test(u) ? u : API_ORIGIN + (u.startsWith("/") ? "" : "/") + u);

// بعض الخدمات بتحظر الطلبات اللي ما فيها هيدرز متصفح
const HEADERS = {
  "user-agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36",
  accept: "application/json, text/plain, */*",
  origin: API_ORIGIN,
  referer: API_ORIGIN + "/"
};

/* ---------- أسماء عربية → إنجليزية (عشان نتائج أحسن) ---------- */

const norm = s =>
  String(s)
    .toLowerCase()
    .replace(/[ً-ْـ]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/\s+/g, " ")
    .trim();

const ALIASES = {
  "كرستيانو": "cristiano ronaldo",
  "كريستيانو": "cristiano ronaldo",
  "رونالدو": "cristiano ronaldo",
  "ميسي": "messi",
  "نيمار": "neymar",
  "مبابي": "mbappe",
  "هالاند": "haaland",
  "فينيسيوس": "vinicius jr",
  "بنزيما": "benzema",
  "صلاح": "mohamed salah",
  "مودريتش": "modric",
  "يامال": "lamine yamal",
  "كيلوا": "killua",
  "جوكو": "goku",
  "غوكو": "goku",
  "ناروتو": "naruto",
  "لوفي": "luffy",
  "ساسكي": "sasuke",
  "ايتاتشي": "itachi",
  "زورو": "zoro"
};

function queriesFor(name) {
  const alias = ALIASES[norm(name)];
  return alias ? [`${alias} edit`, `${name} edit`] : [`${name} edit`];
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ---------- تيك توك (tikwm) ---------- */

const toList = videos =>
  videos
    .filter(v => v && v.play && (!v.duration || v.duration <= MAX_DURATION))
    .map(v => ({ url: absUrl(v.play), title: String(v.title || "").trim() }));

async function callApi(query, method) {
  const params = new URLSearchParams({ keywords: query, count: "20", cursor: "0", hd: "1" });
  const isPost = method === "POST";

  const res = await fetch(isPost ? API_URL : `${API_URL}?${params}`, {
    method,
    headers: isPost
      ? { ...HEADERS, "content-type": "application/x-www-form-urlencoded; charset=UTF-8" }
      : HEADERS,
    body: isPost ? params : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });

  const raw = await res.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${method} HTTP ${res.status} not JSON: ${raw.slice(0, 120).replace(/\s+/g, " ")}`);
  }
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}: ${data?.msg || raw.slice(0, 120)}`);
  return data;
}

// بنجرب POST وبعدين GET، وبنعيد المحاولة لو الخدمة قالت "حد الطلبات"
async function searchTikTok(query) {
  let lastErr = new Error("no response");

  for (const method of ["POST", "GET"]) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const data = await callApi(query, method);
        const videos = data?.data?.videos;
        if (Array.isArray(videos)) return toList(videos);

        const msg = String(data?.msg || "");
        lastErr = new Error(`${method} API code ${data?.code}: ${msg || "no videos field"}`);
        if (/limit/i.test(msg)) {
          await sleep(1500);
          continue;
        }
        break; // رد غير متوقع: نجرب الطريقة التانية
      } catch (e) {
        lastErr = e;
        break;
      }
    }
  }
  throw lastErr;
}

/* ---------- يوتيوب (اختياري) ---------- */

async function searchYouTube(query) {
  if (!yts) return [];
  const r = await yts(`${query} shorts`);
  return (r.videos || [])
    .filter(v => v.seconds && v.seconds <= MAX_DURATION)
    .slice(0, 8)
    .map(v => ({ yt: v.url, title: String(v.title || "").trim() }));
}

async function downloadYouTube(url) {
  const stream = ytdl(url, { filter: "audioandvideo", quality: "lowest" });
  const chunks = [];
  let size = 0;
  const timer = setTimeout(() => stream.destroy(new Error("yt timeout")), YT_TIMEOUT_MS);
  try {
    for await (const c of stream) {
      size += c.length;
      if (size > MAX_YT_BYTES) {
        stream.destroy();
        throw new Error("video too big");
      }
      chunks.push(c);
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks);
}

/* ---------- تجميع النتائج ---------- */

async function gather(name) {
  const queries = queriesFor(name);
  const tiktok = [];
  let failed = false;

  for (const q of queries) {
    try {
      tiktok.push(...(await searchTikTok(q)));
    } catch (e) {
      failed = true;
      console.error("EDIT SEARCH ERROR (tiktok)", e.message);
    }
    if (tiktok.length >= MAX_ATTEMPTS) break;
    await sleep(1100); // الخدمة بتسمح بطلب في الثانية
  }

  const seen = new Set();
  const unique = tiktok.filter(v => (seen.has(v.url) ? false : seen.add(v.url)));
  const list = shuffle(unique);

  if (list.length < WANTED && yts) {
    try {
      list.push(...(await searchYouTube(queries[0])));
    } catch (e) {
      failed = true;
      console.error("EDIT SEARCH ERROR (youtube)", e.message);
    }
  }

  return { list: list.slice(0, MAX_ATTEMPTS), failed: failed && !list.length };
}

/* ---------- الرسائل ---------- */

const searchingText = name =>
  `╭━━━━━━━━━━━━━━╮\n` +
  `  جــــاري الـبحث عـــن ايـديت ${name}...\n` +
  `  ايديات ${WANTED} 🎬\n` +
  `╰━━━━━━━━━━━━━━╯`;

const doneText = (name, seconds, sent) =>
  `╭━━━ تـم البحث ✅ ━━━╮\n\n` +
  `➤ السـرعة الـتي اخـذها البـوت: ${seconds} ثانية\n\n` +
  `➤ اسـم الشخصـية: ${name}\n\n` +
  `➤ ${sent}/${WANTED}\n\n` +
  `╰─⟡ 𝐑𝐈𝐂𝐎 𝐁𝐎𝐓 ⟡─╯`;

module.exports = {
  name: "edit",
  category: "edit",
  commands: ["ايديت"], // للعرض في القائمة

  match: text => CMD_RE.test(String(text || "").trim()),

  async run(ctx) {
    const name = ctx.args.join(" ").trim().slice(0, 60);
    if (!name) {
      return ctx.reply("اكتب الاسم بعد الأمر، مثال:\n.ايديت كيلوا\n.ايديت كرستيانو");
    }

    const now = Date.now();
    const last = cooldown.get(ctx.sender) || 0;
    if (now - last < COOLDOWN_MS) {
      const wait = Math.ceil((COOLDOWN_MS - (now - last)) / 1000);
      return ctx.reply(`استنى ${wait} ثانية وجرب تاني ⏳`);
    }
    cooldown.set(ctx.sender, now);
    if (cooldown.size > 2000) cooldown.clear();

    const t0 = Date.now();
    await ctx.reply(searchingText(name));

    const { list, failed } = await gather(name);
    if (!list.length) {
      return ctx.reply(failed ? "تعذر البحث الآن، جرب بعد شوية 🙏" : `ما لقيت ايديتات لـ *${name}*، جرب اسم تاني.`);
    }

    let sent = 0;
    for (const v of list) {
      if (sent >= WANTED) break;
      try {
        const video = v.yt ? await downloadYouTube(v.yt) : { url: v.url };
        await ctx.sock.sendMessage(
          ctx.jid,
          {
            video,
            caption: `🎬 ${sent + 1}/${WANTED} ⦂ ${name}\n> ⦂ RICO BOT ╷`
          },
          { quoted: ctx.msg }
        );
        sent++;
        await sleep(1200);
      } catch (e) {
        console.error("EDIT SEND ERROR", e.message);
      }
    }

    if (!sent) return ctx.reply("ما قدرت أرسل الفيديوهات، جرب تاني بعد شوية 🙏");

    const seconds = ((Date.now() - t0) / 1000).toFixed(1);
    await ctx.reply(doneText(name, seconds, sent));
  }
};
