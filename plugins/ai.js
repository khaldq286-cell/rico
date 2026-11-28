
// plugins/ai.js — قسم الذكاء الاصطناعي في RICO BOT
//
// الأوامر:
//   .ai سؤالك                → رد ذكي على أي سؤال
//   .ai بحث الموضوع          → بحث وشرح مفصل
//   .ai شخصية ميسي           → نبذة عن شخصية (قديمة أو مشهورة)
//   .ai تلخيص [نص]           → تلخيص (أو رد على رسالة واكتب .ai تلخيص)
//   .ai صياغة [نص]           → إعادة كتابة وتحسين الصياغة
//   .ai تشغيل / .ai ايقاف    → المحادثة الطبيعية بدون أوامر (لصاحب البوت بس)
//
// لازم متغير البيئة ANTHROPIC_API_KEY (نفس اللي في المنصة).
// الموديل من AI_MODEL (الافتراضي claude-haiku-5-5).
//
// المحادثة الطبيعية: في الخاص بيرد على أي رسالة، وفي القروبات بيرد بس لو
// منشنوه أو ردوا على رسالتو. وبتقف لو في لعبة شغالة في المحادثة
// (global.ricoGames = Set من jids بتحدّثو games.js).

const MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
const CMD_RE = /^[.!\/#](?:ai|ذكاء)(?=\s|$)/i;
const COOLDOWN_MS = 3000;
const MAX_INPUT = 2000;
const MAX_OUTPUT_CHARS = 3500;
const HISTORY_TURNS = 6;      // عدد الأدوار المحفوظة
const HISTORY_TTL = 30 * 60 * 1000;
const LINE = "── ⋅ ⋅ ── 🪻 ── ⋅ ⋅ ──";

const SYSTEM =
  "أنت RICO AI، مساعد ذكي داخل واتساب في بوت RICO BOT. " +
  "اتكلم بالدارجة السودانية البسيطة والواضحة مع احترام، ولو المستخدم كتب بالفصحى رد بالفصحى، ولو كتب بالإنجليزية رد بالإنجليزية. " +
  "جاوب برسالة واحدة متصلة وقصيرة قدر الإمكان، من غير عناوين ماركداون ومن غير مقدمات طويلة، وما تستخدم قوائم إلا لو الموضوع محتاجها. " +
  "كن دقيق في المعلومات، ولو ما متأكد من حاجة قول كدا بصراحة ما تخترع.";

/* ================= أدوات ================= */

const cleanNum = v => String(v || "").split("@")[0].split(":")[0].replace(/\D/g, "");
const normAr = s => String(s || "").replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي");
const botNumber = sock => cleanNum(sock?.user?.id);
const save = () => { if (global.saveDB) global.saveDB(); };

function settingsOf(sock) {
  return (global.db && global.db.settings && global.db.settings[botNumber(sock)]) || {};
}

function writeSetting(sock, key, value) {
  const all = (global.db.settings ||= {});
  const mine = (all[botNumber(sock)] ||= {});
  mine[key] = value;
  save();
}

function panel(title, body) {
  return `*⪩ ${title} ↯ •*\n${LINE}\n\n${body}\n\n${LINE}\n> ⦂ RICO BOT ╷`;
}

function quotedText(msg) {
  const q = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  if (!q) return "";
  return (
    q.conversation ||
    q.extendedTextMessage?.text ||
    q.imageMessage?.caption ||
    q.videoMessage?.caption ||
    ""
  ).trim();
}

function addressedToBot(ctx) {
  const ci = ctx.msg.message?.extendedTextMessage?.contextInfo || {};
  const mine = [botNumber(ctx.sock), cleanNum(ctx.sock.user?.lid)].filter(Boolean);
  if ((ci.mentionedJid || []).some(j => mine.includes(cleanNum(j)))) return true;
  if (ci.participant && mine.includes(cleanNum(ci.participant))) return true;
  return false;
}

function gameRunning(jid) {
  return global.ricoGames instanceof Set && global.ricoGames.has(jid);
}

/* ================= الاتصال بالموديل ================= */

async function askClaude(messages, maxTokens = 800) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("NO_KEY");

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system: SYSTEM, messages }),
    signal: AbortSignal.timeout(45000)
  });

  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || "api error");

  const out = (d.content || [])
    .filter(b => b.type === "text")
    .map(b => b.text)
    .join("\n")
    .trim();

  return (out || "ما قدرت أرد، جرب تاني.").slice(0, MAX_OUTPUT_CHARS);
}

/* ================= الذاكرة القصيرة للمحادثة ================= */

const history = new Map(); // key -> { t, msgs: [{role, content}] }

function getHistory(key) {
  const h = history.get(key);
  if (!h || Date.now() - h.t > HISTORY_TTL) return [];
  return h.msgs;
}

function pushHistory(key, user, assistant) {
  const msgs = [...getHistory(key), { role: "user", content: user }, { role: "assistant", content: assistant }];
  const trimmed = msgs.slice(-HISTORY_TURNS * 2);
  history.set(key, { t: Date.now(), msgs: trimmed });
  if (history.size > 1000) history.clear();
}

/* ================= المهام ================= */

const TASKS = [
  {
    re: /^(?:تلخيص|ملخص|لخص)(?=\s|$)/,
    needsText: true,
    build: t => `لخّص النص دا في نقاط قليلة أو فقرة قصيرة وواضحة، وحافظ على المعنى:\n\n${t}`
  },
  {
    re: /^(?:صياغه|اعاده صياغه|اعد صياغه|اعد الكتابه|اعاده كتابه|حسن)(?=\s|$)/,
    needsText: true,
    build: t => `أعد صياغة النص دا بشكل أوضح وأجمل مع الحفاظ على المعنى، وأعطني النسخة المعدلة بس:\n\n${t}`
  },
  {
    re: /^(?:شخصيه|نبذه)(?=\s|$)/,
    needsText: true,
    build: t => `اكتب نبذة مختصرة وموثوقة عن الشخصية دي: ${t}. اذكر مين هي، وأهم إنجازاتها أو شهرتها، وتواريخ مهمة لو متأكد منها.`
  },
  {
    re: /^(?:بحث|ابحث)(?=\s|$)/,
    needsText: true,
    build: t => `اشرح ليا الموضوع دا بشكل منظم ومفيد وبمعلومات دقيقة: ${t}`
  }
];

function help() {
  return panel("RICO AI",
    "اسألني أي حاجة يا زول 🤖\n\n" +
    "⦂ .ai سؤالك\n" +
    "⦂ .ai بحث الموضوع\n" +
    "⦂ .ai شخصية ميسي\n" +
    "⦂ .ai تلخيص (اكتب النص أو رد على رسالة)\n" +
    "⦂ .ai صياغة (اكتب النص أو رد على رسالة)\n\n" +
    "للمحادثة بدون أوامر: .ai تشغيل / .ai ايقاف"
  );
}

/* ================= ويكيبيديا (بدون مفتاح) ================= */

async function wikiSummary(topic) {
  const fetchLang = async lang => {
    const url = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topic)}`;
    const r = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "RICO-BOT/1.0" },
      signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) return null;
    const d = await r.json();
    return d.extract ? { title: d.title, text: d.extract } : null;
  };
  try {
    const hit = (await fetchLang("ar")) || (await fetchLang("en"));
    if (!hit) return "ما لقيت نتايج عن الموضوع دا. جرب تكتب الاسم بطريقة تانية.";
    return panel("نبذة", `*${hit.title}*\n\n${hit.text.slice(0, 1500)}`);
  } catch (e) {
    console.error("WIKI ERROR", e.message);
    return "تعذر جلب المعلومات الآن، جرب بعد شوية.";
  }
}

/* ================= الإضافة ================= */

const cooldown = new Map();

function naturalChatOn(ctx) {
  const s = settingsOf(ctx.sock);
  if (s.aiChat !== true) return false;
  if (s.mode === "private" && !ctx.isAdmin) return false;
  if (!process.env.ANTHROPIC_API_KEY) return false;
  if (gameRunning(ctx.jid)) return false;
  if (ctx.jid.endsWith("@g.us") && !addressedToBot(ctx)) return false;
  return true;
}

module.exports = {
  name: "ai",
  category: "ai",
  commands: ["ai"], // للعرض في القائمة

  match(text, ctx) {
    const t = String(text || "").trim();
    if (CMD_RE.test(t)) return true;
    if (/^[.!\/#]/.test(t)) return false;
    if (t.length < 2) return false;
    return naturalChatOn(ctx);
  },

  async run(ctx) {
    const raw = String(ctx.text || "").trim();
    const isCmd = CMD_RE.test(raw);
    const settings = settingsOf(ctx.sock);

    if (isCmd && settings.mode === "private" && !ctx.isAdmin) return;

    // فاصل بين الطلبات
    const now = Date.now();
    if (now - (cooldown.get(ctx.sender) || 0) < COOLDOWN_MS) return;
    cooldown.set(ctx.sender, now);
    if (cooldown.size > 2000) cooldown.clear();

    let arg = isCmd ? raw.replace(CMD_RE, "").trim() : raw;

    // تشغيل وإيقاف المحادثة الطبيعية
    if (isCmd && /^(?:تشغيل|on)$/i.test(arg)) {
      if (!ctx.isAdmin) return ctx.reply("التشغيل والإيقاف لصاحب البوت بس 🔒");
      writeSetting(ctx.sock, "aiChat", true);
      return ctx.reply("✅ تم تشغيل الذكاء الاصطناعي، بقدر أرد على أي رسالة من غير أوامر.");
    }
    if (isCmd && /^(?:ايقاف|إيقاف|off)$/i.test(arg)) {
      if (!ctx.isAdmin) return ctx.reply("التشغيل والإيقاف لصاحب البوت بس 🔒");
      writeSetting(ctx.sock, "aiChat", false);
      return ctx.reply("⛔ تم إيقاف المحادثة الطبيعية. لسه بتقدر تستخدم .ai سؤالك");
    }

    if (!process.env.ANTHROPIC_API_KEY) {
      // من غير مفتاح: الشخصيات والبحث يجيبوا نبذة من ويكيبيديا (مجانية، بدون مفتاح)
      if (isCmd) {
        const m = /^(?:شخصيه|نبذه|بحث|ابحث)(?=\s|$)/.exec(normAr(arg));
        if (m) {
          const topic = arg.slice(m[0].length).trim();
          if (!topic) return ctx.reply("اكتب اسم الشخصية أو الموضوع بعد الأمر، مثال:\n.ai شخصية ميسي");
          return ctx.reply(await wikiSummary(topic));
        }
      }
      return ctx.reply("الذكاء الاصطناعي غير مفعل حالياً. أوامر الشخصيات والبحث شغالة بدون مفتاح، جرب: .ai شخصية اسم");
    }

    let prompt = arg.slice(0, MAX_INPUT);
    let useHistory = true;

    // مهام خاصة: تلخيص، صياغة، شخصية، بحث
    if (isCmd) {
      const body = normAr(arg);
      for (const task of TASKS) {
        const m = task.re.exec(body);
        if (!m) continue;

        let text = arg.slice(m[0].length).trim() || quotedText(ctx.msg);
        if (task.needsText && !text) {
          return ctx.reply("اكتب النص بعد الأمر، أو رد على الرسالة المطلوبة.\n\n" + help());
        }
        prompt = task.build(text.slice(0, MAX_INPUT));
        useHistory = false;
        break;
      }

      // .ai بدون أي كلام: لو رد على رسالة نجاوب عليها، وإلا نعرض المساعدة
      if (!prompt) {
        const q = quotedText(ctx.msg);
        if (!q) return ctx.reply(help());
        prompt = q.slice(0, MAX_INPUT);
      }
    }

    const hKey = `${ctx.jid}|${ctx.sender}`;
    const messages = useHistory
      ? [...getHistory(hKey), { role: "user", content: prompt }]
      : [{ role: "user", content: prompt }];

    try { await ctx.sock.sendPresenceUpdate("composing", ctx.jid); } catch {}

    try {
      const answer = await askClaude(messages, useHistory ? 700 : 1000);
      if (useHistory) pushHistory(hKey, prompt, answer);
      await ctx.reply(answer);
    } catch (e) {
      console.error("AI PLUGIN ERROR", e.message);
      await ctx.reply("تعذر الرد الآن، حاول بعد شوية 🙏");
    }
  }
};
