// plugins/edit.js — قسم الإيديت في RICO BOT
// .ايديت كيلوا  → البوت يجيب 4 ايديتات (فيديوهات قصيرة) للاسم.
//
// المصدر: خدمة بحث تيك توك (tikwm). لو الخدمة وقفت أو اتغيرت،
// غيّر الرابط من متغير البيئة EDIT_API_URL من غير ما تلمس الكود.

const API_URL = process.env.EDIT_API_URL || "https://www.tikwm.com/api/feed/search";
const API_ORIGIN = new URL(API_URL).origin;
const WANTED = 4;
const MAX_ATTEMPTS = 8;
const MAX_DURATION = 90;       // ثواني
const COOLDOWN_MS = 20 * 1000; // لكل زول
const TIMEOUT_MS = 20 * 1000;

const CMD_RE = /^[.!\/#](?:[اإأ]يديت|[اإأ]ديت|edit)(?=\s|$)/i;
const cooldown = new Map();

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

async function searchVideos(name) {
  const body = new URLSearchParams({
    keywords: `${name} edit`,
    count: "20",
    cursor: "0",
    hd: "1"
  });

  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });

  const data = await res.json();
  const videos = data?.data?.videos || [];

  return videos
    .filter(v => v && v.play && (!v.duration || v.duration <= MAX_DURATION))
    .map(v => ({ url: absUrl(v.play), title: String(v.title || "").trim() }));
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
