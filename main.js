require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const pino = require("pino");
const baileys = require("@whiskeysockets/baileys");
const database = require("./database/database");

const makeWASocket = baileys.default;
const { useMultiFileAuthState, DisconnectReason, makeCacheableSignalKeyStore } = baileys;

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const SESSION_DIR = path.join(DATA_DIR, "sessions");
const PLUGINS_DIR = path.join(__dirname, "plugins");
const PAIRING_TIMEOUT_MS = 120000;
const MAX_RECONNECTS = 5;
const RESTORE_GAP_MS = 1500; // فاصل بين رجوع كل رقم بعد تشغيل السيرفر
const AI_MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
const ADMIN_CODE = process.env.RICO_ADMIN_ACTIVATION_CODE;
const ADMIN_HASH = ADMIN_CODE ? crypto.createHash("sha256").update(ADMIN_CODE).digest() : null;
const PERIODS = { d: 864e5, w: 7 * 864e5, y: 365 * 864e5 };
const AI_SYSTEM = "أنت RICO AI، مساعد لمنصة RICO BOT. اتكلم عربي عادي زي الكلام اليومي بين الناس، بجمل قصيرة وواضحة. رد دايماً برسالة واحدة متصلة، من غير تقسيم لرسايل أو مقدمات طويلة، ومن غير قوائم إلا لو المستخدم طلبها. ساعد في تنصيب البوت وحل مشاكل الربط، ولو السؤال خارج الموضوع ساعد بقدر المستطاع.";

// قناة RICO BOT: رسائل البوت بتظهر كأنها معاد توجيهها من القناة
const CHANNEL_LINK = "https://whatsapp.com/channel/0029VbEATWdHgZWfwMtoip0V";
const CHANNEL_CODE = "0029VbEATWdHgZWfwMtoip0V";
const BUILD = "r9-menu"; // علامة النسخة: بتظهر في اللوغ
const CHANNEL_NAME = "RICO BOT";
const DEBUG = process.env.RICO_DEBUG === "1"; // RICO_DEBUG=1 في Render بيطبع كل رسالة وكيف اتعاملنا معاها

// أرقام المطورين (على مستوى المنصة كلها)
const ADMIN_NUMBERS = String(process.env.RICO_ADMIN_NUMBERS || "")
  .split(",")
  .map(v => String(v).replace(/\D/g, "").replace(/^0+/, ""))
  .filter(Boolean);

if (!ADMIN_CODE) {
  console.error("RICO_ADMIN_ACTIVATION_CODE is missing");
  process.exit(1);
}

fs.mkdirSync(SESSION_DIR, { recursive: true });

// ملف numbers.json: قائمة الأرقام المربوطة. بعد أي تشغيل للسيرفر بنرجع كل رقم فيهو تلقائي.
// (الرجوع التلقائي محتاج كمان فولدر sessions، عشان كده DATA_DIR لازم يكون على Disk دائم)
const NUMBERS_FILE = path.join(DATA_DIR, "numbers.json");
function loadRegistry() {
  try {
    const a = JSON.parse(fs.readFileSync(NUMBERS_FILE, "utf8"));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}
function saveRegistry(list) {
  try {
    fs.writeFileSync(NUMBERS_FILE, JSON.stringify([...new Set(list)], null, 2));
  } catch (e) {
    console.error("REGISTRY SAVE ERROR", e.message);
  }
}
function registryAdd(phone) {
  const list = loadRegistry();
  if (!list.includes(phone)) saveRegistry([...list, phone]);
}
function registryRemove(phone) {
  saveRegistry(loadRegistry().filter(p => p !== phone));
}

const logger = pino({ level: "silent" });
const db = database.load();
db.commands ||= {};
db.bannedUsers ||= [];
db.announcements ||= [];
db.support ||= [];
db.groups ||= {};
db.users ||= {};
db.welcomed ||= [];
db.muted ||= {};
db.installAdjust ||= 0;
db.totalConnections ||= 0;
db.failedConnections ||= 0;
db.channelJid ||= process.env.CHANNEL_JID || null;

// الـ plugins القديمة بتتوقع global.db و global.saveDB
global.db = db;

const sessions = new Map();    // phone -> { sock, status, reconnects, persistent, pairTimer }
const adminTokens = new Map(); // token -> expiresAt
const seenMsgs = new Set();    // عشان نفس الرسالة ما تتنفذ مرتين (notify + append)

/* ================= helpers ================= */

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stripDevice = j => String(j || "").replace(/:\d+@/, "@");
const cleanPhone = v => String(v || "").replace(/\D/g, "").replace(/^0+/, "");
const isValidPhone = p => /^\d{7,15}$/.test(p);
const sessionPath = phone => path.join(SESSION_DIR, phone);
const isLinked = phone => sessions.get(phone)?.status === "linked";
const connectedCount = () => [...sessions.values()].filter(s => s.status === "linked").length;
const effectiveLimit = () => Math.max(0, db.installLimit + db.installAdjust);

let saveTimer = null;
function saveDatabase() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushDatabase, 500);
}
function flushDatabase() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try { database.save(db); } catch (e) { console.error("DB SAVE ERROR", e.message); }
}
global.saveDB = saveDatabase;

function recordCommand(cmd) {
  if (!cmd) return;
  const list = (db.commands[cmd] ||= []);
  list.push(Date.now());
  if (list.length > 1000) list.splice(0, list.length - 1000);
  saveDatabase();
}

function getCookie(req, name) {
  const m = (req.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}

function isSecure(req) {
  return req.secure || req.headers["x-forwarded-proto"] === "https";
}

/* ================= القناة (إعادة التوجيه) ================= */

// نجيب الـ JID بتاع القناة من رابط الدعوة مرة واحدة ونخزنه
async function resolveChannel(sock) {
  if (db.channelJid) return;
  try {
    const meta = await sock.newsletterMetadata("invite", CHANNEL_CODE);
    if (meta?.id) {
      db.channelJid = meta.id;
      saveDatabase();
      console.log("CHANNEL JID", meta.id);
    }
  } catch (e) {
    console.error("CHANNEL RESOLVE ERROR", e.message);
  }
}

// يضيف علامة "معاد توجيهها من القناة" على أي رسالة بيبعتها البوت
function withChannel(content) {
  if (!db.channelJid || !content || typeof content !== "object") return content;
  if (content.react || content.delete || content.edit || content.forward) return content;
  const sendable = ["text", "image", "video", "audio", "document", "sticker", "caption"];
  if (!sendable.some(k => k in content)) return content;

  return {
    ...content,
    contextInfo: {
      ...(content.contextInfo || {}),
      isForwarded: true,
      forwardingScore: 1,
      forwardedNewsletterMessageInfo: {
        newsletterJid: db.channelJid,
        newsletterName: CHANNEL_NAME,
        serverMessageId: 100
      }
    }
  };
}

/* ================= الإضافات (plugins) ================= */

const CATEGORY_NAMES = {
  admins: "الإدارة",
  games: "الألعاب",
  group: "الجروبات",
  download: "التحميل",
  tools: "الأدوات",
  ai: "الذكاء الاصطناعي",
  fun: "المرح",
  islam: "الإسلام",
  logo: "اللوغو",
  edit: "الايديت",
  owner: "المطور",
  other: "أخرى"
};

// الأقسام المتفق عليها: الأمر بيدخل القسم بالاسم، بغض النظر عن فولدر الملف
const SECTION_ORDER = ["admins", "games", "ai", "logo", "islam", "edit", "owner", "other"];
const COMMAND_SECTIONS = {};
const addSection = (key, names) => names.forEach(n => (COMMAND_SECTIONS[n] = key));

addSection("admins", [
  "ترقية", "انزال", "ترحيب", "وداع", "كتم", "فك الكتم", "مانع",
  "قبول طلبات الانضمام", "رفض الطلبات الانضمام", "اضافة حد", "زيادة الحد",
  "قفل", "فتح", "طرد", "رابط", "منشن", "تحذيرات"
]);
addSection("games", [
  "العاب", "علم", "تفكيك", "تركيب", "سؤال", "لغز", "تخمين", "تقييم",
  "زواج", "نقاط", "متصدرين", "متجر", "شراء"
]);
addSection("ai", ["ai"]);
addSection("logo", ["لوجو", "لوغو", "logo"]);
addSection("edit", ["ايديت", "edit"]);

// القائمة الرئيسية: العنوان فوق والأقسام كل واحد في سطر
const MENU_SECTIONS = [".اسلام", ".ادمن", ".لوجو", ".ai", ".ايديت", ".سرعة", ".المطور"];

function menuHeader() {
  return (
    `╭━━━━━━━━━━━━━━╮\n` +
    `   👑 ⟦ 𝐑𝐈𝐂𝐎 𝐁𝐎𝐓 ⟧ 👑\n` +
    `╰━━━━━━━━━━━━━━╯\n\n` +
    `✦ اخـــــــــــتار قـــسم ✦\n\n` +
    MENU_SECTIONS.map(s => `➤ ${s}`).join("\n") +
    `\n\n╰─⟡ 𝐑𝐈𝐂𝐎 𝐁𝐎𝐓 ⟡─╯`
  );
}

const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

// يجيب رابط صورة البروفايل (أول jid ينجح). null لو الشخص مخفي صورتو
async function getProfilePic(sock, jids) {
  for (const j of jids.filter(Boolean)) {
    try {
      const url = await withTimeout(sock.profilePictureUrl(j, "image"), 4000);
      if (url) return url;
    } catch {}
  }
  return null;
}

// رسالة الترحيب بعد ما الرقم يتنصب
const welcomeText = ({ name, ping }) =>
  `╭━━━━━━━━━━━━━━╮\n` +
  `  👑 مـــــرحبا بك فـــي RICO BOT 👑\n` +
  `╰━━━━━━━━━━━━━━╯\n\n` +
  `➤ اسـم المسـتخدم: ${name}\n\n` +
  `➤ حـالة البـوت: مسـتقرة ✅\n\n` +
  `➤ سـرعة: ${ping}ms ⚡\n\n` +
  `➤ جـرب كـتابة (.اوامر)\n\n` +
  `لاتحـــــــاول فــهمRICO BOT لانـه هــو الـذي يفـهمك❤`;

// يجمع بيانات المستخدم اللي ربط رقمو: الاسم، سرعة الاستجابة، وصورة البروفايل
async function buildWelcome(phone, sock) {
  const own = stripDevice(sock.user?.id) || `${phone}@s.whatsapp.net`;
  const name = String(sock.user?.name || "").trim() || phone;
  const t0 = Date.now();
  try { await withTimeout(sock.onWhatsApp(own), 8000); } catch {}
  const ping = Date.now() - t0;
  const pic = await getProfilePic(sock, [own]);
  return { text: welcomeText({ name, ping }), pic, own };
}

const menuPlugin = {
  name: "menu",
  category: "other",
  commands: ["اوامر", "menu", "قائمة"],
  run: async ctx => {
    // صورة صاحب الرسالة (في الخاص والقروب). في القروب ما نجرب remoteJid عشان ما نجيب صورة القروب
    const key = ctx.msg.key;
    const targets = key.fromMe
      ? [stripDevice(ctx.sock.user?.id)]
      : ctx.isGroup
        ? [key.participantPn, key.participantAlt, key.participant, `${ctx.sender}@s.whatsapp.net`]
        : [key.remoteJidAlt, key.remoteJid, `${ctx.sender}@s.whatsapp.net`];

    const pic = await getProfilePic(ctx.sock, targets);
    if (pic) {
      try {
        return await ctx.sock.sendMessage(ctx.jid, { image: { url: pic }, caption: menuHeader() }, { quoted: ctx.msg });
      } catch (e) {
        console.error("MENU PIC ERROR", e.message);
      }
    }
    return ctx.reply(menuHeader());
  }
};

const SECTION_ALIASES = {
  "ادمن": "admins", "الادمن": "admins", "admin": "admins",
  "اسلام": "islam", "الاسلام": "islam",
  "العاب": "games", "الالعاب": "games",
  "لوجو": "logo", "لوغو": "logo", "logo": "logo"
};

// بديل للأقسام: لو ما في plugin رد على (.ادمن مثلاً) نعرض أوامر القسم من الملفات المحملة
const sectionFallback = {
  name: "section-fallback",
  fallback: true,
  run: async ctx => {
    if (!ctx.hasPrefix) return false;
    const key = SECTION_ALIASES[ctx.cmdName];
    if (!key) return false;

    const title = CATEGORY_NAMES[key] || key;
    const sec = buildSections(true, ctx.isDev).find(x => x.key === key);
    if (!sec || !sec.cmds.length) {
      await ctx.reply(`قسم ${title}: ما في أوامر محملة فيهو حالياً.`);
      return true;
    }
    const list = sec.cmds.map(c => `.${c.name}${c.admin ? " 🔒" : ""}`).join("\n");
    await ctx.reply(`*👑 ${title} 👑*\n${list}`);
    return true;
  }
};

const installCooldown = new Map(); // sender -> وقت آخر طلب تنصيب
const toLatinDigits = v => String(v).replace(/[٠-٩]/g, d => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
const aiCooldown = new Map();

/* ===== الذكاء الاصطناعي: لو ما في ANTHROPIC_API_KEY بيستخدم خدمة مجانية (من غير مفتاح) ===== */
async function askAI(text) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (key) {
    try {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: AI_MODEL, max_tokens: 700, system: AI_SYSTEM, messages: [{ role: "user", content: text }] })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error?.message || "anthropic error");
      const out = (d.content || []).filter(b => b.type === "text").map(b => b.text).join(" ").trim();
      if (out) return out;
    } catch (e) {
      console.error("AI ERROR", e.message);
    }
  }

  // خدمة مجانية خارجية (pollinations). ممكن تتغير أو تقف، وتقدر تغيرها بـ AI_FREE_URL
  try {
    const base = process.env.AI_FREE_URL || "https://text.pollinations.ai/";
    const r = await fetch(`${base}${encodeURIComponent(text)}?system=${encodeURIComponent(AI_SYSTEM)}`, {
      signal: AbortSignal.timeout(25000)
    });
    const t = (await r.text()).trim();
    if (r.ok && t && !/^<(!doctype|html)/i.test(t)) return t.slice(0, 1800);
    console.error("AI FREE BAD RESPONSE", r.status, t.slice(0, 100));
  } catch (e) {
    console.error("AI FREE ERROR", e.message);
  }
  return null;
}

/* ===== قسم الإسلام ===== */
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

const ADHKAR = [
  "سبحان الله وبحمده، سبحان الله العظيم",
  "لا إله إلا الله وحده لا شريك له، له الملك وله الحمد وهو على كل شيء قدير",
  "أستغفر الله العظيم الذي لا إله إلا هو الحي القيوم وأتوب إليه",
  "لا حول ولا قوة إلا بالله",
  "حسبنا الله ونعم الوكيل",
  "سبحان الله، والحمد لله، ولا إله إلا الله، والله أكبر",
  "اللهم صلِّ وسلِّم على نبينا محمد"
];
const ADIYA = [
  "رَبَّنَا آتِنَا فِي الدُّنْيَا حَسَنَةً وَفِي الْآخِرَةِ حَسَنَةً وَقِنَا عَذَابَ النَّارِ",
  "رَبِّ اشْرَحْ لِي صَدْرِي وَيَسِّرْ لِي أَمْرِي",
  "اللهم إني أسألك العفو والعافية في الدنيا والآخرة",
  "يا مقلِّب القلوب ثبِّت قلبي على دينك",
  "رَبَّنَا لَا تُؤَاخِذْنَا إِن نَّسِينَا أَوْ أَخْطَأْنَا"
];
const AHADITH = [
  ["إنما الأعمال بالنيات، وإنما لكل امرئ ما نوى", "متفق عليه"],
  ["الدين النصيحة", "رواه مسلم"],
  ["لا يؤمن أحدكم حتى يحب لأخيه ما يحب لنفسه", "متفق عليه"],
  ["من كان يؤمن بالله واليوم الآخر فليقل خيرًا أو ليصمت", "متفق عليه"],
  ["المسلم من سلم المسلمون من لسانه ويده", "متفق عليه"],
  ["خيركم من تعلم القرآن وعلمه", "رواه البخاري"],
  ["تبسمك في وجه أخيك صدقة", "رواه الترمذي"]
];
const AYAT_FALLBACK = [
  ["إِنَّ مَعَ الْعُسْرِ يُسْرًا", "سورة الشرح • آية 6"],
  ["أَلَا بِذِكْرِ اللَّهِ تَطْمَئِنُّ الْقُلُوبُ", "سورة الرعد • آية 28"],
  ["وَمَن يَتَوَكَّلْ عَلَى اللَّهِ فَهُوَ حَسْبُهُ", "سورة الطلاق • آية 3"]
];

async function randomAyah() {
  try {
    const n = 1 + Math.floor(Math.random() * 6236);
    const r = await fetch(`https://api.alquran.cloud/v1/ayah/${n}/quran-uthmani`, { signal: AbortSignal.timeout(10000) });
    const a = (await r.json())?.data;
    if (r.ok && a?.text) return `﴿ ${a.text} ﴾\n\n📖 ${a.surah?.name || ""} • آية ${a.numberInSurah}`;
  } catch (e) {
    console.error("AYAH ERROR", e.message);
  }
  const [t, ref] = pick(AYAT_FALLBACK);
  return `﴿ ${t} ﴾\n\n📖 ${ref}`;
}

const boxed = (title, body) => `╭━━ ${title} ━━╮\n\n${body}\n\n╰─⟡ 𝐑𝐈𝐂𝐎 𝐁𝐎𝐓 ⟡─╯`;

/* ===== الكتم ===== */
const idDigits = v => cleanPhone(stripDevice(v));
const selfIdSet = sock => new Set([idDigits(sock.user?.id), idDigits(sock.user?.lid)].filter(Boolean));
const groupPeople = x => [x.id, x.lid, x.phoneNumber, x.jid];

// كل أشكال هوية الشخص (رقم + LID) عشان الكتم يشتغل في أي قروب
async function expandIds(sock, groupJid, targetJid) {
  const base = idDigits(targetJid);
  const out = new Set([base]);
  try {
    const meta = await sock.groupMetadata(groupJid);
    const p = meta.participants.find(x => groupPeople(x).some(v => v && idDigits(v) === base));
    if (p) groupPeople(p).forEach(v => v && out.add(idDigits(v)));
  } catch {}
  return [...out].filter(Boolean);
}

async function botIsAdmin(sock, groupJid) {
  try {
    const meta = await sock.groupMetadata(groupJid);
    const mine = selfIdSet(sock);
    const p = meta.participants.find(x => groupPeople(x).some(v => v && mine.has(idDigits(v))));
    return !!p && (p.admin === "admin" || p.admin === "superadmin");
  } catch {
    return false;
  }
}

const pickTarget = ctx => (ctx.ctxInfo?.mentionedJid && ctx.ctxInfo.mentionedJid[0]) || ctx.ctxInfo?.participant || null;

async function muteGuard(ctx) {
  if (!ctx.isGroup) { await ctx.reply("الأمر دا للقروبات بس."); return null; }
  if (!(ctx.isAdmin || (await isGroupAdmin(ctx.sock, ctx.jid, ctx.senderIds)))) {
    await ctx.reply("الأمر دا للأدمن بس 🔒");
    return null;
  }
  const target = pickTarget(ctx);
  if (!target) {
    await ctx.reply("منشن الزول أو رد على رسالتو.\nمثال: .كتم @فلان");
    return null;
  }
  return target;
}

const devOnly = fn => async ctx => {
  if (ctx.isGroup) return ctx.reply("لوحة المطور في الخاص بس 🔐");
  return fn(ctx);
};
const rawArgs = ctx => ctx.text.replace(/^[.!\/#]\S+\s*/, "").trim();

// إضافات مدمجة: القائمة وأوامر المطور
// dev: true  = للمطورين بس (RICO_ADMIN_NUMBERS)، لأنها بتأثر على المنصة كلها
const builtinPlugins = [
  {
    name: "greeting",
    // سلام وسلام عليكم ورحمة الله وبركاته (خاص وقروب). ما بنرد على "وعليكم السلام" عشان ما يحصل تكرار بين بوتين
    match: (text, ctx) =>
      (!ctx.msg.key.fromMe || ctx.isSelfChat) &&
      /^(?:ال)?سلام(?:\s+عليكم)?(?:\s+ورحمة\s+الله)?(?:\s+وبركاته)?[\s!.]*$/.test(text.trim()),
    run: async ctx => {
      await ctx.reply("وعليكم السلام ورحمة الله وبركاته 🌹");
    }
  },
  menuPlugin,
  {
    name: "speed",
    category: "other",
    commands: ["سرعة"],
    run: async ctx => {
      const t0 = Date.now();
      const probe = await ctx.sock.sendMessage(ctx.jid, { text: "⚡ ..." }, { quoted: ctx.msg });
      const text = `⚡ سرعة الاستجابة: ${Date.now() - t0}ms`;
      try {
        await ctx.sock.sendMessage(ctx.jid, { text, edit: probe.key });
      } catch {
        await ctx.reply(text);
      }
    }
  },
  {
    name: "install",
    category: "other",
    match: text => /^[.!\/#]تنصيب(\s|$)/.test(text),
    run: async ctx => {
      if (ctx.isGroup) {
        return ctx.reply("ابعت الأمر في الخاص عشان الكود ما يظهر للناس.");
      }

      const digits = toLatinDigits(ctx.args.join("")).replace(/\D/g, "");
      if (!digits) return ctx.reply("اكتب رقمك\nمثال\n.تنصيب 249×××××××××");
      if (digits.startsWith("0") || digits.length < 10 || digits.length > 15) {
        return ctx.reply("الرقم غير صحيح، اكتبو بمفتاح الدولة من غير صفر ومن غير +\nمثال\n.تنصيب 249×××××××××");
      }

      // حماية من الإزعاج: طلب واحد كل دقيقة لكل شخص (صاحب البوت مستثنى)
      const wait = Math.ceil(((installCooldown.get(ctx.sender) || 0) + 60000 - Date.now()) / 1000);
      if (!ctx.isAdmin && wait > 0) return ctx.reply(`استنى ${wait} ثانية وجرب تاني.`);
      installCooldown.set(ctx.sender, Date.now());
      if (installCooldown.size > 1000) installCooldown.clear();

      await ctx.reply("⏳ جاري توليد الكود...");
      try {
        const code = await pairNumber(digits);
        const shown = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
        await ctx.reply("واتساب ← الأجهزة المرتبطة ← ربط برقم الهاتف، وأدخل الكود دا خلال دقيقتين 👇");
        await ctx.sock.sendMessage(ctx.jid, { text: shown });
      } catch (e) {
        if (e instanceof PairError) return ctx.reply(e.message);
        console.error("PAIR ERROR", e.message);
        db.failedConnections++;
        saveDatabase();
        await ctx.reply("تعذر توليد الكود، حاول مرة تانية");
      }
    }
  },
  sectionFallback,
  {
    name: "developer",
    category: "other",
    commands: ["المطور", "مطور", "owner"],
    // البوت دا بوت صاحب الرقم اللي ربطو، فالمطور هو هو
    run: async ctx => {
      const num = idDigits(ctx.sock.user?.id);
      const name = String(ctx.sock.user?.name || "").trim() || "المطور";
      await ctx.reply(boxed("👑 المطور 👑", `➤ اسم المطور: ${name}\n\n➤ رقم المطور: +${num}\nwa.me/${num}`));
    }
  },
  {
    name: "islam",
    category: "islam",
    commands: ["اسلام", "إسلام"],
    run: async ctx =>
      ctx.reply(boxed("☪️ قسم الإسلام ☪️", "➤ .اية  ⟵ آية عشوائية\n➤ .ذكر  ⟵ ذكر\n➤ .دعاء  ⟵ دعاء\n➤ .حديث  ⟵ حديث"))
  },
  {
    name: "islam-ayah",
    category: "islam",
    commands: ["اية", "آية", "ايه"],
    run: async ctx => ctx.reply(boxed("📖 آية 📖", await randomAyah()))
  },
  {
    name: "islam-dhikr",
    category: "islam",
    commands: ["ذكر", "اذكار", "أذكار"],
    run: async ctx => ctx.reply(boxed("📿 ذكر 📿", pick(ADHKAR)))
  },
  {
    name: "islam-dua",
    category: "islam",
    commands: ["دعاء", "دعا"],
    run: async ctx => ctx.reply(boxed("🤲 دعاء 🤲", pick(ADIYA)))
  },
  {
    name: "islam-hadith",
    category: "islam",
    commands: ["حديث"],
    run: async ctx => {
      const [t, src] = pick(AHADITH);
      await ctx.reply(boxed("🌿 حديث 🌿", `قال رسول الله ﷺ:\n«${t}»\n\n📚 ${src}`));
    }
  },
  {
    name: "ai",
    category: "ai",
    commands: ["ai", "ذكاء"],
    run: async ctx => {
      const q = rawArgs(ctx).slice(0, 1500);
      if (!q) return ctx.reply("اكتب سؤالك بعد الأمر، مثال:\n.ai ما هي عاصمة السودان؟");

      const wait = Math.ceil(((aiCooldown.get(ctx.sender) || 0) + 5000 - Date.now()) / 1000);
      if (!ctx.isAdmin && wait > 0) return ctx.reply(`استنى ${wait} ثواني وجرب تاني ⏳`);
      aiCooldown.set(ctx.sender, Date.now());
      if (aiCooldown.size > 1000) aiCooldown.clear();

      const out = await askAI(q);
      await ctx.reply(out || "الذكاء الاصطناعي غير متاح الآن، جرب بعد شوية 🙏");
    }
  },
  {
    name: "mute",
    category: "admins",
    commands: ["كتم"],
    run: async ctx => {
      const target = await muteGuard(ctx);
      if (!target) return;

      const ids = await expandIds(ctx.sock, ctx.jid, target);
      const mine = selfIdSet(ctx.sock);
      if (ids.some(i => mine.has(i))) return ctx.reply("م بقدر اكتم نفسي 😅");

      const list = (db.muted[ctx.jid] ||= []);
      list.push(...ids.filter(i => !list.includes(i)));
      saveDatabase();

      const note = (await botIsAdmin(ctx.sock, ctx.jid)) ? "" : "\n⚠️ لازم أكون أدمن في القروب عشان أمسح رسايلو.";
      await ctx.sock.sendMessage(
        ctx.jid,
        { text: `🔇 تم كتم @${idDigits(target)}\nأي رسالة منو بتتمسح تلقائي.${note}`, mentions: [target] },
        { quoted: ctx.msg }
      );
    }
  },
  {
    name: "unmute",
    category: "admins",
    match: text => /^[.!\/#](?:فك[\s_]*الكتم|الغاء[\s_]*الكتم|الغاء[\s_]*كتم)(?=\s|$)/.test(text.trim()),
    run: async ctx => {
      const target = await muteGuard(ctx);
      if (!target) return;

      const ids = await expandIds(ctx.sock, ctx.jid, target);
      db.muted[ctx.jid] = (db.muted[ctx.jid] || []).filter(i => !ids.includes(i));
      if (!db.muted[ctx.jid].length) delete db.muted[ctx.jid];
      saveDatabase();
      await ctx.sock.sendMessage(
        ctx.jid,
        { text: `🔊 تم فك الكتم عن @${idDigits(target)}`, mentions: [target] },
        { quoted: ctx.msg }
      );
    }
  },
  {
    name: "dev-panel",
    dev: true,
    category: "owner",
    commands: ["لوحة", "panel"],
    run: devOnly(async ctx => {
      await ctx.reply(boxed("🔐 لوحة المطور 🔐",
        "➤ .احصائيات\n➤ .الارقام\n➤ .شكاوى   (.شكاوى مسح)\n➤ .اعلان نص الإعلان\n" +
        "➤ .حظر رقم\n➤ .رفع_حظر رقم\n➤ .حد عدد\n➤ .صيانة"));
    })
  },
  {
    name: "dev-complaints",
    dev: true,
    category: "owner",
    commands: ["شكاوى", "شكاوي"],
    run: devOnly(async ctx => {
      if (ctx.args[0] === "مسح") {
        db.support = [];
        saveDatabase();
        return ctx.reply("تم مسح الشكاوى ✅");
      }
      if (!db.support.length) return ctx.reply("ما في شكاوى 🎉");
      const rows = db.support.slice(-10).map((x, i) =>
        `${i + 1}) ${String(x.at || "").slice(0, 16).replace("T", " ")}${x.contact ? " | " + x.contact : ""}\n${String(x.msg).slice(0, 300)}`);
      await ctx.reply(`📨 الشكاوى (${db.support.length}) — آخر ${rows.length}:\n\n${rows.join("\n\n")}`);
    })
  },
  {
    name: "dev-announce",
    dev: true,
    category: "owner",
    commands: ["اعلان", "إعلان"],
    run: devOnly(async ctx => {
      const text = rawArgs(ctx).slice(0, 2000);
      if (!text) return ctx.reply("اكتب الإعلان بعد الأمر:\n.اعلان نص الإعلان");

      let sent = 0;
      for (const [phone, entry] of sessions) {
        if (entry.status !== "linked") continue;
        try {
          await entry.sock.sendMessage(`${phone}@s.whatsapp.net`, { text });
          sent++;
        } catch (e) {
          console.error("ANNOUNCE ERROR", phone, e.message);
        }
        await sleepMs(700);
      }
      db.announcements.push({ text, sent, at: new Date().toISOString() });
      saveDatabase();
      await ctx.reply(`📢 اتبعت الإعلان لـ ${sent} رقم`);
    })
  },
  {
    name: "dev-numbers",
    dev: true,
    category: "owner",
    commands: ["الارقام", "الأرقام"],
    run: devOnly(async ctx => {
      const rows = [...sessions].map(([p, e]) => `${p} — ${e.status === "linked" ? "متصل ✅" : "قيد الربط ⏳"}${db.bannedUsers.includes(p) ? " (محظور)" : ""}`);
      const shown = rows.slice(0, 40).join("\n") || "ما في أرقام";
      await ctx.reply(`📱 الأرقام (${rows.length}):\n\n${shown}${rows.length > 40 ? `\n... و${rows.length - 40} كمان` : ""}\n\n🚫 المحظورين: ${db.bannedUsers.length}`);
    })
  },
  {
    name: "dev-ban",
    dev: true,
    category: "owner",
    commands: ["حظر"],
    run: devOnly(async ctx => {
      const phone = cleanPhone(toLatinDigits(ctx.args[0] || ""));
      if (!isValidPhone(phone)) return ctx.reply("اكتب: .حظر 249xxxxxxxxx");
      if (!db.bannedUsers.includes(phone)) db.bannedUsers.push(phone);
      destroySession(phone, true);
      saveDatabase();
      await ctx.reply(`🚫 تم حظر ${phone}`);
    })
  },
  {
    name: "dev-unban",
    dev: true,
    category: "owner",
    commands: ["رفع_حظر", "فك_حظر"],
    run: devOnly(async ctx => {
      const phone = cleanPhone(toLatinDigits(ctx.args[0] || ""));
      if (!isValidPhone(phone)) return ctx.reply("اكتب: .رفع_حظر 249xxxxxxxxx");
      db.bannedUsers = db.bannedUsers.filter(p => p !== phone);
      saveDatabase();
      await ctx.reply(`✅ تم رفع الحظر عن ${phone}`);
    })
  },
  {
    name: "dev-limit",
    dev: true,
    category: "owner",
    commands: ["حد"],
    run: devOnly(async ctx => {
      const n = Number(toLatinDigits(ctx.args[0] || ""));
      if (!Number.isInteger(n) || n < 1) return ctx.reply("اكتب: .حد 100");
      db.installLimit = n;
      saveDatabase();
      await ctx.reply(`✅ الحد الجديد: ${n}`);
    })
  },
  {
    name: "admin-stats",
    admin: true,
    dev: true,
    category: "owner",
    commands: ["stats", "احصائيات", "إحصائيات"],
    run: async ctx => {
      await ctx.reply(`📊 الإحصائيات\n\nالمتصلين: ${connectedCount()}\nكل الأرقام: ${sessions.size}\nالحد الأقصى: ${effectiveLimit()}\nمحاولات فاشلة: ${db.failedConnections}\nالمحظورين: ${db.bannedUsers.length}\nالشكاوى: ${db.support.length}\nالصيانة: ${db.maintenance ? "شغالة" : "مقفولة"}`);
    }
  },
  {
    name: "admin-maintenance",
    admin: true,
    dev: true,
    category: "owner",
    commands: ["maintenance", "صيانة"],
    run: async ctx => {
      db.maintenance = !db.maintenance;
      saveDatabase();
      await ctx.reply(db.maintenance ? "تم تفعيل وضع الصيانة" : "تم إيقاف وضع الصيانة");
    }
  },
  {
    name: "set-channel",
    admin: true,
    dev: true,
    category: "owner",
    commands: ["setchannel"],
    run: async ctx => {
      const jid = ctx.args[0];
      if (!jid || !jid.endsWith("@newsletter")) {
        return ctx.reply("اكتب: .setchannel 120363xxxxxxxx@newsletter");
      }
      db.channelJid = jid;
      saveDatabase();
      await ctx.reply("تم حفظ القناة ✅");
    }
  }
];

const plugins = [];

// يمشي على كل الفولدرات الفرعية جوه plugins
function walk(dir) {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walk(full));
    else if (e.name.endsWith(".js")) out.push(full);
  }
  return out;
}

// القسم من اسم الفولدر: plugins/games/xo.js => games (لو الملف ما حدد category)
function folderCategory(full) {
  const parts = path.relative(PLUGINS_DIR, full).split(path.sep);
  return parts.length > 1 ? parts[0].toLowerCase() : "other";
}

// يدعم شكلين:
// 1) الفريمورك القديم: export default handler مع handler.command
// 2) الشكل الجديد: { name, commands?, match?, run }  أو مصفوفة منهم
//    وإضافة { auto: true, run } = رد تلقائي بيشتغل لو ما في أمر مطابق
async function loadPlugins() {
  plugins.length = 0;
  plugins.push(...builtinPlugins);

  if (!fs.existsSync(PLUGINS_DIR)) {
    console.log("PLUGINS DIR NOT FOUND:", PLUGINS_DIR);
    return;
  }

  for (const full of walk(PLUGINS_DIR)) {
    try {
      // ?t= بيخلي إعادة التحميل تجيب النسخة الجديدة من الملف
      const mod = await import(pathToFileURL(full).href + `?t=${Date.now()}`);
      const exp = mod.default ?? mod;
      const list = Array.isArray(exp) ? exp : [exp];

      // welcome.js = ملف الردود التلقائية: أي حاجة فيهو بدون أمر بتشتغل كرد تلقائي
      const isWelcomeFile = path.basename(full).toLowerCase() === "welcome.js";

      for (const p of list) {
        if (typeof p === "function") {
          const hook = typeof p.before === "function" ? p.before : typeof p.all === "function" ? p.all : null;
          const hasCmd = [].concat(p.command || []).length > 0;

          if (!hasCmd && (hook || p.auto || isWelcomeFile)) {
            const fn = hook || p;
            plugins.push({
              file: full,
              name: path.basename(full),
              auto: true,
              category: "other",
              run: async ctx => fn.call(p, ctx.legacyM, {
                conn: ctx.sock, sock: ctx.sock, args: ctx.args, text: ctx.text,
                isAdmin: ctx.isAdmin, isOwner: ctx.isOwner, isGroup: ctx.isGroup
              })
            });
            continue;
          }

          plugins.push({
            file: full,
            legacy: true,
            handler: p,
            command: [].concat(p.command || []).map(c => String(c).toLowerCase()),
            usage: [].concat(p.usage || p.command || []).map(String),
            category: p.category || folderCategory(full),
            admin: p.admin,
            group: p.group
          });
        } else if (p && typeof p.run === "function") {
          const forceAuto = isWelcomeFile && !p.commands && !p.match && !p.auto;
          plugins.push({ file: full, ...p, ...(forceAuto ? { auto: true } : {}), category: p.category || folderCategory(full) });
        }
      }
    } catch (e) {
      console.error("PLUGIN LOAD ERROR", path.basename(full), e.message);
    }
  }

  const names = plugins.filter(p => p.legacy).flatMap(p => p.command);
  const modern = plugins.filter(p => !p.legacy && p.file).flatMap(p => p.commands || []);
  console.log("PLUGINS LOADED", plugins.length, "| LEGACY COMMANDS:", names.length, "| NEW COMMANDS:", modern.length);
  console.log("AUTO-REPLY PLUGINS:", plugins.filter(p => p.auto).length, "|", plugins.filter(p => p.auto).map(p => p.name).join(", ") || "none");
  console.log("PLUGIN FILES:", [...new Set(plugins.filter(p => p.file).map(p => path.relative(PLUGINS_DIR, p.file)))].join(", "));
  console.log("COMMANDS:", [...names, ...modern].join(", "));
}

// يبني الأقسام من الملفات نفسها، ويخفي أقسام الأدمن عن غيره (متاح للاستخدام من الـ plugins)
function buildSections(isAdmin, isDev) {
  const map = new Map();
  for (const p of plugins) {
    if (p.auto) continue;
    if (p.admin && !isAdmin) continue;
    if (p.dev && !isDev) continue;
    const names = p.legacy ? p.usage : (p.commands || []);
    if (!names || !names.length) continue;
    for (const name of names) {
      const key = COMMAND_SECTIONS[name] || (p.category && p.category !== "other" ? p.category : "other");
      if (!map.has(key)) map.set(key, []);
      const list = map.get(key);
      if (!list.some(c => c.name === name)) list.push({ name, admin: !!p.admin });
    }
  }
  const rank = k => (SECTION_ORDER.includes(k) ? SECTION_ORDER.indexOf(k) : SECTION_ORDER.length);
  return [...map.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]))
    .map(([key, cmds]) => ({
      key,
      title: CATEGORY_NAMES[key] || key,
      cmds
    }));
}

// هل الرقم أدمن في الجروب؟
async function isGroupAdmin(sock, jid, ids) {
  try {
    const meta = await sock.groupMetadata(jid);
    const want = new Set([].concat(ids).map(v => cleanPhone(stripDevice(v))).filter(Boolean));
    const p = meta.participants.find(x => [x.id, x.lid, x.phoneNumber, x.jid].some(v => v && want.has(cleanPhone(stripDevice(v)))));
    return !!p && (p.admin === "admin" || p.admin === "superadmin");
  } catch {
    return false;
  }
}

// الحظر من مكانين: bannedUsers (من الواجهة) و users (من أمر .بان القديم)
function isBanned(sender) {
  return db.bannedUsers.includes(sender) || !!db.users[`${sender}@s.whatsapp.net`]?.banned;
}

// الرسائل في القروبات اللي فيها "رسائل مؤقتة" بتجي مغلفة، فنفتحها عشان النص والمنشن يتقروا صاح
function unwrapMessage(msg) {
  let cur = msg || {};
  for (let i = 0; i < 5; i++) {
    const inner =
      cur.ephemeralMessage?.message ||
      cur.viewOnceMessage?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.documentWithCaptionMessage?.message ||
      null;
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

function getMessageText(m) {
  const msg = unwrapMessage(m.message);
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    ""
  ).trim();
}

async function handleIncoming(sock, { messages, type }) {
  if (type !== "notify" && type !== "append") return;

  const myNumber = cleanPhone(sock.user?.id?.split(":")[0]?.split("@")[0]);
  const myLid = stripDevice(sock.user?.lid);

  for (const m of messages) {
    // رسائل append (من تلفون صاحب الرقم) نقبلها بس لو منو هو
    if (type === "append" && !m.key.fromMe) continue;

    const jid = m.key.remoteJid;
    if (!jid || jid === "status@broadcast") continue;

    // رسائل قديمة (أوامر قديمة بترجع بعد إعادة الاتصال) ما بننفذها
    const tsRaw = m.messageTimestamp;
    const ts = tsRaw && typeof tsRaw === "object" ? (tsRaw.toNumber ? tsRaw.toNumber() : tsRaw.low) : Number(tsRaw || 0);
    if (ts && Date.now() / 1000 - ts > 120) continue;

    // نفس الرسالة ما تتنفذ مرتين
    if (m.key.id) {
      const seenKey = `${jid}:${m.key.id}`;
      if (seenMsgs.has(seenKey)) continue;
      seenMsgs.add(seenKey);
      if (seenMsgs.size > 3000) seenMsgs.delete(seenMsgs.values().next().value);
    }

    const isGroup = jid.endsWith("@g.us");
    const isSelfChat = !isGroup && (cleanPhone(jid) === myNumber || (!!myLid && stripDevice(jid) === myLid));

    // ردود البوت نفسه ما نعالجها أبداً
    if (m.key.fromMe && sock.sentIds.has(m.key.id)) continue;

    // isOwner: صاحب الرقم المنصّب (يستخدم كل الأوامر في الخاص والقروب)
    // isDev:   مطور المنصة (RICO_ADMIN_NUMBERS) للأوامر اللي بتأثر على السيرفر كله
    const rawSender = stripDevice(m.key.participant || jid);
    const isOwner = !!m.key.fromMe || cleanPhone(rawSender) === myNumber || (!!myLid && rawSender === myLid);
    const sender = isOwner ? myNumber : cleanPhone(rawSender);
    const senderIds = [sender, cleanPhone(rawSender), idDigits(m.key.participantAlt), idDigits(m.key.participantPn)].filter(Boolean);

    // المكتومين: أي رسالة منهم في القروب بتتمسح (البوت لازم يكون أدمن)
    if (isGroup && !isOwner && db.muted[jid]?.length) {
      const ids = [rawSender, m.key.participantAlt, m.key.participantPn].map(idDigits).filter(Boolean);
      if (ids.some(i => db.muted[jid].includes(i))) {
        sock.sendMessage(jid, { delete: m.key }).catch(e => console.error("MUTE DELETE ERROR", e.message));
        continue;
      }
    }

    if (isBanned(sender)) continue;

    const text = getMessageText(m);
    if (DEBUG) console.log("MSG", JSON.stringify({ type, jid, fromMe: !!m.key.fromMe, isOwner, sender, text: text.slice(0, 30) }));
    if (!text) continue;

    const content = unwrapMessage(m.message);
    const ctxInfo = content.extendedTextMessage?.contextInfo || content.imageMessage?.contextInfo || content.videoMessage?.contextInfo || null;

    const isDev = ADMIN_NUMBERS.includes(sender);
    const isAdmin = isOwner || isDev;

    const firstWord = text.split(/\s+/)[0];
    const hasPrefix = /^[.!\/#]/.test(firstWord);
    const cmdName = firstWord.replace(/^[.!\/#]/, "").toLowerCase();
    const args = text.split(/\s+/).slice(1);
    const body = text.replace(/^[.!\/#]/, "").trim().toLowerCase();

    // كلام صاحب الرقم العادي مع الناس ما نتدخل فيه، بس أوامره (أو الرسائل المحفوظة)
    if (m.key.fromMe && !isSelfChat && !hasPrefix) continue;

    if (hasPrefix) recordCommand(cmdName);

    const reply = t => sock.sendMessage(jid, { text: t }, { quoted: m });
    const ctx = { sock, jid, msg: m, text, sender, senderIds, ctxInfo, args, cmdName, hasPrefix, isAdmin, isOwner, isDev, isGroup, isSelfChat, reply };

    // شكل الفريمورك القديم: m.chat و m.reply و m.mentionedJid
    const legacyM = {
      ...m,
      chat: jid,
      isGroup,
      sender,
      text,
      message: content,
      mentionedJid: ctxInfo?.mentionedJid || [],
      quoted: ctxInfo?.quotedMessage
        ? {
            sender: ctxInfo.participant,
            key: { remoteJid: jid, id: ctxInfo.stanzaId, participant: ctxInfo.participant },
            message: ctxInfo.quotedMessage
          }
        : null,
      reply
    };

    ctx.legacyM = legacyM;
    let handled = false;

    for (const plugin of plugins) {
      if (plugin.auto || plugin.fallback) continue; // الردود التلقائية والبدائل بعد الأوامر

      if (plugin.legacy) {
        // نطابق الأمر كامل (حتى لو أكتر من كلمة) مش بس أول كلمة
        const hit = plugin.command.find(c => body === c || body.startsWith(c + " "));
        if (!hit) continue;
        const legacyArgs = body.slice(hit.length).trim().split(/\s+/).filter(Boolean);
        if (plugin.group && !isGroup) continue;
        if (plugin.admin && !isAdmin) {
          const groupAdmin = isGroup && (await isGroupAdmin(sock, jid, senderIds));
          if (!groupAdmin) continue;
        }
        handled = true;
        try {
          await plugin.handler(legacyM, {
            conn: sock,
            command: hit,
            args: legacyArgs,
            usedPrefix: hasPrefix ? firstWord[0] : ""
          });
        } catch (e) {
          console.error("PLUGIN RUN ERROR", path.basename(plugin.file), e.message);
          await reply("حصل خطأ في تنفيذ الأمر، جرب تاني.").catch(() => {});
        }
        break;
      }

      if (plugin.dev && !isDev) continue;
      if (plugin.admin && !isAdmin) continue;

      let matched = false;
      if (typeof plugin.match === "function") {
        matched = !!plugin.match(text, ctx);
      } else if (Array.isArray(plugin.commands)) {
        matched = plugin.commands.includes(cmdName);
      }
      if (!matched) continue;

      handled = true;
      try {
        await plugin.run(ctx);
      } catch (e) {
        console.error("PLUGIN RUN ERROR", plugin.name, e.message);
      }
      break;
    }

    if (DEBUG) console.log("ROUTE", handled ? "handled-by-plugin" : "no-plugin-matched", cmdName);

    // ما في plugin رد: نجرب بدائل الأقسام (.ادمن، .لوجو...)
    if (!handled) {
      for (const plugin of plugins) {
        if (!plugin.fallback) continue;
        try {
          if (await plugin.run(ctx)) { handled = true; break; }
        } catch (e) {
          console.error("FALLBACK ERROR", plugin.name, e.message);
        }
      }
    }

    // ما في أمر مطابق: نجرب الرد التلقائي (مش على رسائلك انت)
    if (!handled && (!m.key.fromMe || isSelfChat)) {
      for (const plugin of plugins) {
        if (!plugin.auto) continue;
        try {
          if (await plugin.run(ctx)) break;
        } catch (e) {
          console.error("AUTO REPLY ERROR", plugin.name, e.message);
        }
      }
    }
  }
}

/* ================= WhatsApp sessions ================= */

async function createSocket(phone) {
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath(phone));
  const sock = makeWASocket({
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    logger,
    browser: ["Ubuntu", "Chrome", "22.0.04"],
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  // نتتبع رسايل البوت (عشان ما يرد على نفسه) ونضيف علامة القناة عليها
  sock.sentIds = new Set();
  const rawSend = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, opts) => {
    let sent;
    try {
      sent = await rawSend(jid, withChannel(content), opts);
    } catch (e) {
      console.error("SEND ERROR", String(jid).split("@")[0], e.message);
      throw e;
    }
    if (sent?.key?.id) {
      sock.sentIds.add(sent.key.id);
      if (sock.sentIds.size > 500) sock.sentIds.delete(sock.sentIds.values().next().value);
    }
    return sent;
  };

  // الفريمورك القديم بيستخدم buttonV2، ولو مش موجودة نرسل نص عادي
  if (!sock.buttonV2) {
    sock.buttonV2 = (jid, opts, extra) =>
      sock.sendMessage(jid, { text: opts.text, footer: opts.footer }, extra);
  }

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("messages.upsert", ev => {
    handleIncoming(sock, ev).catch(e => console.error("HANDLER ERROR", e.message));
  });

  return sock;
}

const welcoming = new Set();

// رسالة الترحيب: بنعلّم الرقم "اترحب بيهو" بعد ما الرسالة تتبعت فعلاً، وبنعيد المحاولة
// لأنو واتساب بيقفل الاتصال بعد الربط مباشرة ويرجع يفتحو
async function sendWelcome(phone, sock) {
  if (db.welcomed.includes(phone) || welcoming.has(phone)) return;
  welcoming.add(phone);
  try {
    for (let attempt = 1; attempt <= 4; attempt++) {
      await sleep(attempt === 1 ? 3000 : 5000);
      const cur = sessions.get(phone);
      if (!cur || cur.sock !== sock) return; // السوكت اتبدل، الـ open الجديد بيكمل
      try {
        const w = await buildWelcome(phone, sock);
        let done = false;
        if (w.pic) {
          try {
            await sock.sendMessage(w.own, { image: { url: w.pic }, caption: w.text });
            done = true;
          } catch (e) {
            console.error("WELCOME PIC ERROR", phone, e.message);
          }
        }
        if (!done) await sock.sendMessage(w.own, { text: w.text });
        db.welcomed.push(phone);
        db.totalConnections++;
        saveDatabase();
        console.log("WELCOME SENT", phone);
        return;
      } catch (e) {
        console.error("WELCOME ERROR", phone, attempt, e.message);
      }
    }
  } finally {
    welcoming.delete(phone);
  }
}

function attachConnectionEvents(phone, sock) {
  sock.ev.on("connection.update", update => {
    const current = sessions.get(phone);
    if (!current || current.sock !== sock) return; // socket قديم، نتجاهله

    const { connection, lastDisconnect } = update;
    const statusCode = lastDisconnect?.error?.output?.statusCode;

    console.log("CONNECTION UPDATE", JSON.stringify({
      phone,
      connection,
      statusCode,
      message: lastDisconnect?.error?.message
    }));

    if (connection === "open") {
      current.status = "linked";
      current.reconnects = 0;
      current.persistent = true; // من هنا ورايح ما نستسلم أبداً، نفضل نحاول نرجعه
      clearTimeout(current.pairTimer);
      console.log("LINKED", phone);
      registryAdd(phone);

      (async () => {
        await resolveChannel(sock);
        await sendWelcome(phone, sock);
      })().catch(e => console.error("OPEN HANDLER ERROR", phone, e.message));
      return;
    }

    if (connection === "close") {
      if (statusCode === DisconnectReason.loggedOut) {
        console.log("LOGGED OUT", phone);
        if (current.status === "pending") db.failedConnections++;
        destroySession(phone, true);
        saveDatabase();
        return;
      }

      // الرقم اتفتح من مكان تاني بنفس الجلسة: نوقف بدل ما نتخانق معاه
      if (statusCode === DisconnectReason.connectionReplaced) {
        console.log("CONNECTION REPLACED", phone);
        destroySession(phone, false);
        return;
      }

      // الأرقام اللي اتربطت قبل كده (أو رجعت بعد إعادة التشغيل) ما بنوقف محاولات رجوعها
      if (!current.persistent && current.reconnects >= MAX_RECONNECTS) {
        console.log("RECONNECT LIMIT", phone);
        db.failedConnections++;
        destroySession(phone, false);
        saveDatabase();
        return;
      }

      const delay = Math.min(2000 * 2 ** Math.min(current.reconnects, 5), 60000);
      setTimeout(() => {
        const now = sessions.get(phone);
        if (!now || now.sock !== sock) return;
        startSession(phone, now.status, {
          reconnects: now.reconnects + 1,
          persistent: now.persistent
        }).catch(e => console.error("RECONNECT ERROR", phone, e.message));
      }, delay);
    }
  });
}

async function startSession(phone, status = "pending", opts = {}) {
  const sock = await createSocket(phone);
  const previous = sessions.get(phone);
  if (previous?.pairTimer) clearTimeout(previous.pairTimer);

  sessions.set(phone, {
    sock,
    status,
    reconnects: opts.reconnects || 0,
    persistent: !!opts.persistent,
    pairTimer: null
  });
  attachConnectionEvents(phone, sock);

  try { previous?.sock?.end(undefined); } catch {}
  return sessions.get(phone);
}

function destroySession(phone, removeFiles) {
  const entry = sessions.get(phone);
  if (entry) {
    clearTimeout(entry.pairTimer);
    sessions.delete(phone);
    try { entry.sock?.end(undefined); } catch {}
  }
  if (removeFiles) {
    fs.rmSync(sessionPath(phone), { recursive: true, force: true });
    registryRemove(phone);
  }
}

class PairError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// يولد كود الاقتران لرقم (بيستخدمه الـ API وأمر .تنصيب)
async function pairNumber(phone) {
  if (!isValidPhone(phone)) throw new PairError(400, "الرقم غير صحيح");
  if (db.maintenance) throw new PairError(503, "السيرفر في وضع الصيانة حالياً");
  if (db.bannedUsers.includes(phone)) throw new PairError(403, "الرقم محظور");
  if (isLinked(phone)) throw new PairError(409, "الرقم مرتبط بالفعل");
  if (!sessions.has(phone) && sessions.size >= effectiveLimit()) {
    throw new PairError(429, "وصلنا للحد الأقصى من التنصيبات");
  }

  // ربط جديد: نسمح برسالة ترحيب جديدة
  if (db.welcomed.includes(phone)) {
    db.welcomed = db.welcomed.filter(p => p !== phone);
    saveDatabase();
  }

  await startSession(phone, "pending");
  await sleep(2500);

  const sock = sessions.get(phone)?.sock;
  if (!sock) throw new Error("session lost");

  const code = await sock.requestPairingCode(phone);
  console.log("PAIR CODE GENERATED", phone, code);

  const current = sessions.get(phone);
  if (current?.sock === sock) {
    current.pairTimer = setTimeout(() => {
      if (sessions.get(phone)?.status !== "linked") {
        console.log("PAIR TIMEOUT", phone);
        db.failedConnections++;
        saveDatabase();
        destroySession(phone, true);
      }
    }, PAIRING_TIMEOUT_MS);
  }
  return code;
}

// بعد أي إعادة تشغيل للسيرفر: كل رقم كان مربوط يرجع تلقائي من غير ما صاحبه يعمل حاجة
async function restoreAllSessions() {
  const names = [...new Set([...fs.readdirSync(SESSION_DIR), ...loadRegistry()])];
  console.log("RESTORE START | sessions folder:", fs.readdirSync(SESSION_DIR).length, "| numbers.json:", loadRegistry().length);
  let restored = 0;

  for (const name of names) {
    const phone = cleanPhone(name);
    if (!isValidPhone(phone) || phone !== name) continue;
    if (db.bannedUsers.includes(phone)) continue;

    const credsFile = path.join(sessionPath(phone), "creds.json");
    if (!fs.existsSync(credsFile)) {
      console.log("NO CREDS (القرص مش دائم؟ الرقم محتاج يتربط من جديد)", phone);
      continue;
    }

    // جلسة ما اكتمل ربطها أصلاً: ما فيها فايدة، نمسحها
    try {
      const creds = JSON.parse(fs.readFileSync(credsFile, "utf8"));
      if (!creds.registered) {
        console.log("SKIP UNREGISTERED", phone);
        destroySession(phone, true);
        continue;
      }
    } catch (e) {
      console.error("CREDS READ ERROR", phone, e.message);
      continue;
    }

    try {
      await startSession(phone, "pending", { persistent: true });
      restored++;
      console.log("RESTORED", phone);
    } catch (e) {
      console.error("RESTORE ERROR", phone, e.message);
    }
    await sleep(RESTORE_GAP_MS); // نفتحهم واحد واحد عشان واتساب ما يحظر الاتصالات المتزامنة
  }

  console.log("RESTORE DONE", restored, "session(s)");
}

/* ================= app ================= */

const app = express();
app.use(express.json({ limit: "100kb" }));

// CORS عشان الصفحة لو على دومين تاني
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// ملفات الواجهة (CSS / JS / صور) من فولدر public
// فولدر plugins في جذر المشروع، فمش متاح للمتصفح أصلاً
app.use(express.static(path.join(__dirname, "public")));

// الصفحة الرئيسية: public/index.html
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

function requireAdmin(req, res, next) {
  const token = getCookie(req, "rico_admin");
  const exp = token && adminTokens.get(token);
  if (!exp || exp < Date.now()) {
    if (token) adminTokens.delete(token);
    return res.status(401).json({ message: "سجل دخول من جديد" });
  }
  next();
}

setInterval(() => {
  const now = Date.now();
  for (const [token, exp] of adminTokens) if (exp < now) adminTokens.delete(token);
}, 60 * 60 * 1000);

/* ----- عام ----- */

app.get("/api/health", (req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), sessions: sessions.size });
});

app.get("/api/public", (req, res) => {
  res.json({ maintenance: db.maintenance, available: Math.max(0, effectiveLimit() - sessions.size) });
});

app.get("/api/stats", (req, res) => {
  res.json({ users: connectedCount() });
});

app.get("/api/status", (req, res) => {
  const phone = cleanPhone(req.query.number);
  res.json({ linked: isValidPhone(phone) && isLinked(phone) });
});

app.get("/api/pair/status", (req, res) => {
  const phone = cleanPhone(req.query.number);
  res.j
