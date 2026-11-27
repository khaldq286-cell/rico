  }
};
// plugins/edit.js — قسم الإيديت في RICO BOT
// .ايديت كيلوا  → البوت يجيب 4 ايديتات (فيديوهات قصيرة) للاسم.
//
// المصدر: خدمة بحث تيك توك (tikwm). لو الخدمة وقفت أو اتغيرت أو حظرت السيرفر،
// غيّر الرابط من متغير البيئة EDIT_API_URL من غير ما تلمس الكود.
// لو البحث فشل، اللوغ بيطلع سطر "EDIT SEARCH ERROR" فيهو السبب الحقيقي.

const API_URL = process.env.EDIT_API_URL || "https://www.tikwm.com/api/feed/search";
const API_ORIGIN = new URL(API_URL).origin;
const WANTED = 4;
const MAX_ATTEMPTS = 8;
const MAX_DURATION = 90;       // ثواني
const COOLDOWN_MS = 20 * 1000; // لكل زول
const TIMEOUT_MS = 20 * 1000;

const CMD_RE = /^[.!\/#](?:[اإأ]يديت|[اإأ]ديت|edit)(?=\s|$)/i;
const cooldown = new Map();

// بعض الخدمات بتحظر الطلبات اللي ما فيها هيدرز متصفح
const HEADERS = {
  "user-agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36",
  accept: "application/json, text/plain, */*",
  origin: API_ORIGIN,
  referer: API_ORIGIN + "/"
};

const absUrl = u => (/^https?:\/\//i.test(u) ? u : API_ORIGIN + (u.startsWith("/") ? "" : "/") + u);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const toList = videos =>
  videos
    .filter(v => v && v.play && (!v.duration || v.duration <= MAX_DURATION))
    .map(v => ({ url: absUrl(v.play), title: String(v.title || "").trim() }));

// طلب واحد للخدمة (POST أو GET). لو الرد مش JSON أو الحالة غلط بنرمي خطأ فيهو السبب
async function callApi(name, method) {
  const params = new URLSearchParams({
    keywords: `${name} edit`,
    count: "20",
    cursor: "0",
    hd: "1"
  });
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
async function searchVideos(name) {
  let lastErr = new Error("no response");

  for (const method of ["POST", "GET"]) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const data = await callApi(name, method);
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

module.exports = {
  name: "edit",
  category: "edit",
  commands: ["ايديت"], // للعرض في القائمة

  match: text => CMD_RE.test(String(text || "").trim()),

  async run(ctx) {
    const name = ctx.args.join(" ").trim().slice(0, 60);
    if (!name) {
      return ctx.reply("اكتب الاسم بعد الأمر، مثال:\n.ايديت كيلوا");
    }

    const now = Date.now();
    const last = cooldown.get(ctx.sender) || 0;
    if (now - last < COOLDOWN_MS) {
      const wait = Math.ceil((COOLDOWN_MS - (now - last)) / 1000);
      return ctx.reply(`استنى ${wait} ثانية وجرب تاني ⏳`);
    }
    cooldown.set(ctx.sender, now);
    if (cooldown.size > 2000) cooldown.clear();

    await ctx.reply(`⏳ ثواني بجيب ليك ايديتات *${name}* ...`);

    let candidates;
    try {
      candidates = shuffle(await searchVideos(name)).slice(0, MAX_ATTEMPTS);
    } catch (e) {
      console.error("EDIT SEARCH ERROR", e.message);
      return ctx.reply("تعذر البحث الآن، جرب بعد شوية 🙏");
    }

    if (!candidates.length) {
      return ctx.reply(`ما لقيت ايديتات لـ *${name}*، جرب اسم تاني.`);
    }

    let sent = 0;
    for (const v of candidates) {
      if (sent >= WANTED) break;
      try {
        await ctx.sock.sendMessage(
          ctx.jid,
          {
            video: { url: v.url },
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

    if (!sent) await ctx.reply("ما قدرت أرسل الفيديوهات، جرب تاني بعد شوية 🙏");
  }
};
