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
// مسار الحفظ: أولاً متغير DATA_DIR لو متضاف، وإلا من ملف data-dir.txt جنب main.js
const DATA_DIR_FILE = path.join(__dirname, "data-dir.txt");
function readDataDirFile() {
  try {
    return fs.readFileSync(DATA_DIR_FILE, "utf8").trim();
  } catch {
    return "";
  }
}
const DATA_DIR = process.env.DATA_DIR || readDataDirFile() || __dirname;
if (!process.env.DATA_DIR && DATA_DIR === __dirname) {
  console.warn("WARNING: DATA_DIR غير مضبوط ولا في data-dir.txt. الجلسات راح تنمسح عند كل deploy.");
}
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
const BUILD = "r17-sections"; // علامة النسخة: بتظهر في آخر القائمة وفي اللوغ
const CHANNEL_NAME = "RICO BOT";

// أرقام المطورين (على مستوى المنصة كلها)
const ADMIN_NUMBERS = String(process.env.RICO_ADMIN_NUMBERS || "")
  .split(",")
  .map(v => String(v).replace(/\D/g, "").replace(/^0+/, ""))
  .filter(Boolean);
// رقم المطور الأساسي: دايماً يكون عنده لوحة المطور
const DEV_OWNER = "24926041710";
if (!ADMIN_NUMBERS.includes(DEV_OWNER)) ADMIN_NUMBERS.push(DEV_OWNER);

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
db.channelJid ||= process.env.CHANNEL_JID || null;

// الـ plugins القديمة بتتوقع global.db و global.saveDB
global.db = db;

const sessions = new Map();    // phone -> { sock, status, reconnects, persistent, pairTimer }
const adminTokens = new Map(); // token -> expiresAt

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
  owner: "المطور",
  info: "المعلومات",
  replies: "الردود",
  other: "أخرى"
};

// الأقسام المتفق عليها: الأمر بيدخل القسم بالاسم، بغض النظر عن فولدر الملف
const SECTION_ORDER = ["admins", "games", "group", "replies", "info", "tools", "ai", "logo", "islam", "owner", "other"];

// اسم الأمر اللي بيظهر تحت "الأقسام" في القائمة لكل قسم
const SECTION_CMD = {
  admins: "ادمن", games: "العاب", group: "قروب", replies: "الردود", info: "معلومات", tools: "ادوات",
  islam: "اسلام", logo: "لوجو", ai: "ai", edit: "edit"
};
const COMMAND_SECTIONS = {};
const addSection = (key, names) => names.forEach(n => (COMMAND_SECTIONS[n] = key));

addSection("admins", [
  "ايديت", "ترقية", "انزال", "ترحيب", "وداع", "كتم", "فك الكتم", "مانع",
  "قبول طلبات الانضمام", "رفض الطلبات الانضمام", "اضافة حد", "زيادة الحد",
  "قفل", "فتح", "طرد", "رابط", "منشن", "تحذيرات"
]);
addSection("games", [
  "العاب", "علم", "تفكيك", "تركيب", "سؤال", "لغز", "تخمين", "تقييم",
  "زواج", "نقاط", "متصدرين", "متجر", "شراء", "نكتة", "حكمة"
]);
addSection("ai", ["ai"]);
addSection("logo", ["لوجو", "لوغو", "logo"]);

const MENU_LINE = "── ⋅ ⋅ ── 🪻 ── ⋅ ⋅ ──";

// نص القائمة الرئيسية (نفسو بيتبعت كترحيب بعد الربط)
function menuHeader(sections) {
  const icons = ["🔷", "🧧", "⚜", "🔶", "🪻", "🌙", "👑", "🛡️", "📌"];
  const rows = sections.map((s, i) => {
    const last = i === sections.length - 1;
    return `> ${last ? "└" : "├"}─ ${icons[i % icons.length]} *${s.title}*`;
  });
  const cmds = sections.map(s => SECTION_CMD[s.key]).filter(Boolean).map(c => "." + c);
  return (
    `━━ ╼╃ ⌬〔 ⦿⃟RICO BOT 〕⌬ ╾✦ ━━\n` +
    `   ✦ *اخـــــتار قـــسم* ✦\n` +
    `╾❖ ━━\n` +
    rows.join("\n") + `\n` +
    `╾❖ ━━\n` +
    `─── ‹ 📜 *☾ الأقسام ☽* › ───\n` +
    cmds.map(c => `> ➤ ${c}`).join("\n") + `\n` +
    `╾❖ ━━\n` +
    `  『 ⦿⃟𝑹𝑰𝑪𝑶 𝑩𝑶𝑻 』`
  );
}
// رسالة الترحيب بالشكل الجديد: إطار البوت + بيانات المستخدم + السجل + القائمة
const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

// يجيب رابط صورة البروفايل لأول رقم ينجح، أو null لو مخفية
async function getProfilePic(sock, jids) {
  for (const j of jids.filter(Boolean)) {
    try {
      const url = await withTimeout(sock.profilePictureUrl(j, "image"), 4000);
      if (url) return url;
    } catch {}
  }
  return null;
}

const toLatinDigits = v => String(v).replace(/[٠-٩]/g, d => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
const installCooldown = new Map();

class PairError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// يولد كود الاقتران لرقم (بيستخدمه أمر .تنصيب)
async function pairNumber(phone) {
  if (!isValidPhone(phone)) throw new PairError(400, "الرقم غير صحيح");
  if (db.maintenance) throw new PairError(503, "السيرفر في وضع الصيانة حالياً");
  if (db.bannedUsers.includes(phone)) throw new PairError(403, "الرقم محظور");
  if (isLinked(phone)) throw new PairError(409, "الرقم مرتبط بالفعل");
  if (!sessions.has(phone) && sessions.size >= effectiveLimit()) {
    throw new PairError(429, "وصلنا للحد الأقصى من التنصيبات");
  }
  db.welcomed = db.welcomed.filter(p => p !== phone);
  saveDatabase();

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

function buildWelcomeText(sock, phone, pingMs) {
  const name = String(sock.user?.name || "").trim() || phone;
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Khartoum", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date());
  const get = t => fmt.find(x => x.type === t)?.value || "00";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const time = `${get("hour")}:${get("minute")}:${get("second")}`;
  const uptime = new Date(process.uptime() * 1000).toISOString().slice(11, 19);
  const sections = buildSections(true, false);
  const cmdCount = sections.reduce((n, s) => n + s.cmds.length, 0);

  return (
    `━━ ╼╃ ⌬〔 ⦿⃟RICO BOT 〕⌬ ╾✦ ━━\n` +
    `> ├─ 🧧 الاسم : ${name}\n` +
    `> ├─ ⚜ المطور : 𝑹𝑰𝑪𝑶\n` +
    `> ├─ 🔷 التاريخ : ${date}\n` +
    `> └─ ⌛ الوقت : ${time}\n` +
    `╾❖ ━━\n` +
    `─── ‹ 📜 *☾ السجِل ☽* › ───\n` +
    `> ⏳ التشغيل : ${uptime}\n` +
    `> 👁️‍🗨️ الأوامر : ${cmdCount}\n` +
    `> 📂 الأقسام : ${sections.length}\n` +
    `> ⚡ الاستجابة : ${pingMs}ms\n` +
    `╾❖ ━━\n` +
    `*لـــــــا تحــــاول فـــــهم RICO BOT*\n` +
    ` 『 ⦿⃟𝑹𝑰𝑪𝑶 𝑩𝑶𝑻 』`
  );
}

const menuPlugin = {
  name: "menu",
  category: "other",
  commands: ["اوامر", "menu", "قائمة"],
  run: async ctx => {
    const sections = buildSections(ctx.isAdmin, ctx.isDev);
    if (!sections.length) return ctx.reply("ما في أوامر محملة حالياً.");

    const arg = ctx.args[0];
    const line = "── ⋅ ⋅ ── 🪻 ── ⋅ ⋅ ──";

    if (!arg) {
      // القائمة بصورة البوت (البروفايل) + منشن للمستخدم اللي طلبها
      const userJid = `${ctx.sender}@s.whatsapp.net`;
      const caption = `${menuHeader(sections)}\n👤 @${ctx.sender}\n_نسخة: ${BUILD}_`;
      const pic = await getProfilePic(ctx.sock, [stripDevice(ctx.sock.user?.id)]);
      try {
        if (pic) {
          return await ctx.sock.sendMessage(ctx.jid, { image: { url: pic }, caption, mentions: [userJid] }, { quoted: ctx.msg });
        }
        return await ctx.sock.sendMessage(ctx.jid, { text: caption, mentions: [userJid] }, { quoted: ctx.msg });
      } catch (e) {
        console.error("MENU PIC ERROR", e.message);
        return ctx.reply(caption);
      }
    }

    const sec = sections[Number(arg) - 1] || sections.find(s => s.key === arg || s.title === arg);
    if (!sec) return ctx.reply("القسم ده مش موجود، اكتب .اوامر عشان تشوف الأقسام.");

    const list = sec.cmds
      .map((c, i) => `⦑ ${i + 1} ⦒ ⦂ .${c.name}${c.admin ? " 🔒" : ""}`)
      .join("\n");
    return ctx.reply(
      `*⪩ ${sec.title} ↯ •*\n${line}\n\n${list}\n\n${line}\n` +
      ` = لـ ريكو بس`
    );
  }
};

// إضافات مدمجة: القائمة وأوامر المطور
// dev: true  = للمطورين بس (RICO_ADMIN_NUMBERS)، لأنها بتأثر على المنصة كلها
const SECTION_ALIASES = {
  "ادمن": "admins", "الادمن": "admins", "admin": "admins",
  "اسلام": "islam", "الاسلام": "islam",
  "العاب": "games", "الالعاب": "games",
  "لوجو": "logo", "لوغو": "logo", "logo": "logo",
  "ai": "ai", "ذكاء": "ai", "ايديت": "edit", "المطور": "owner",
  "مرح": "games", "ادوات": "tools", "الادوات": "tools"
};

const sectionFallback = {
  name: "section-fallback",
  fallback: true,
  run: async ctx => {
    const first = ctx.text.split(/\s+/)[0] || "";
    if (!/^[.!\/#]/.test(first)) return false;
    const key = SECTION_ALIASES[first.slice(1).toLowerCase()];
    if (!key) return false;
    const sec = buildSections(true, ctx.isDev).find(x => x.key === key);
    if (!sec || !sec.cmds.length) {
      await ctx.reply(`قسم ${CATEGORY_NAMES[key] || key}: ما في أوامر محملة فيهو حالياً.`);
      return true;
    }
    const list = sec.cmds.map(c => `➤ .${c.name}${c.admin ? " 🔒" : ""}`).join("\n");
    await ctx.reply(`━━ ╼╃ ⌬〔 ⦿⃟RICO BOT 〕⌬ ╾✦ ━━\n   ✦ *${sec.title}* ✦\n╾❖ ━━\n${list}\n╾❖ ━━`);
    return true;
  }
};

const installPlugin = {
  name: "install",
  category: "other",
  match: text => /^[.!\/#]تنصيب(\s|$)/.test(text),
  run: async ctx => {
    if (ctx.isGroup) return ctx.reply("ابعت الأمر في الخاص عشان الكود ما يظهر للناس.");
    const digits = toLatinDigits(ctx.args.join("")).replace(/\D/g, "");
    if (!digits) return ctx.reply("ادخل رقمك\nمثـال\n.تنصيب 249××××××××××");
    if (digits.startsWith("0") || digits.length < 10 || digits.length > 15) {
      return ctx.reply("الرقم غير صحيح، اكتبو بمفتاح الدولة من غير صفر ومن غير +\nمثـال\n.تنصيب 249××××××××××");
    }
    const wait = Math.ceil(((installCooldown.get(ctx.sender) || 0) + 60000 - Date.now()) / 1000);
    if (!ctx.isAdmin && wait > 0) return ctx.reply(`استنى ${wait} ثانية وجرب تاني.`);
    installCooldown.set(ctx.sender, Date.now());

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
};

/* ---------- الأقسام الجديدة: الحالة والمعلومات، المرح، الأدوات ---------- */

const BOT_STARTED = Date.now();
const fmtUptime = ms => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 3600)} س ${Math.floor((s % 3600) / 60)} د ${s % 60} ث`;
};
const firstWordOf = text => String(text || "").trim().split(/\s+/)[0].replace(/^[.!\/#]/, "").toLowerCase();

const infoPlugin = {
  name: "info",
  category: "info",
  commands: ["حالة", "معلومات"],
  run: async ctx => {
    const first = firstWordOf(ctx.text);
    if (first === "حالة") {
      return ctx.reply(
        `━━ ╼╃ ⌬〔 حالة البوت 〕⌬ ╾✦ ━━\n` +
        `> ├─ ⏳ التشغيل : ${fmtUptime(Date.now() - BOT_STARTED)}\n` +
        `> ├─ 📶 الأرقام المتصلة : ${connectedCount()}\n` +
        `> ├─ 🧮 الحد الأقصى : ${effectiveLimit()}\n` +
        `> ├─ 🛠 الصيانة : ${db.maintenance ? "⛔ مفعّلة" : "✅ متوقفة"}\n` +
        `> └─ 🔖 النسخة : ${BUILD}\n` +
        `╾❖ ━━`
      );
    }
    const sections = buildSections(true, false);
    const cmdCount = sections.reduce((n, s) => n + s.cmds.length, 0);
    return ctx.reply(
      `━━ ╼╃ ⌬〔 معلومات البوت 〕⌬ ╾✦ ━━\n` +
      `> ├─ 🤖 الاسم : RICO BOT\n` +
      `> ├─ 👨‍💻 المطور : 𝑹𝑰𝑪𝑶\n` +
      `> ├─ 📂 الأقسام : ${sections.length}\n` +
      `> ├─ 👁️‍🗨️ الأوامر : ${cmdCount}\n` +
      `> └─ 🔖 النسخة : ${BUILD}\n` +
      `╾❖ ━━`
    );
  }
};

const JOKES = [
  "ليه الكمبيوتر ما بيقدر ينام؟ لأنو دايماً عندو شغل مفتوح 💻",
  "واحد سأل صاحبو: إنت ليه دايماً متأخر؟ قال: الساعة دايماً ماشة قدامي ⏰",
  "قالوا للسمكة: إنتي ليه ساكتة؟ قالت: أنا في الميّة وما عندي كلام 🐟"
];
const QUOTES = [
  "الصبر مفتاح الفرج.",
  "اللي بدور يلقى، والجد ما بضيع.",
  "خليك طيب، والدنيا بتمشي معاك.",
  "القراية نور، والكلام الحلو صدقة."
];
const pickRandom = arr => arr[Math.floor(Math.random() * arr.length)];

const funPlugin = {
  name: "fun",
  category: "games",
  commands: ["نكتة", "حكمة"],
  run: async ctx => {
    const first = firstWordOf(ctx.text);
    const text = first === "نكتة" ? pickRandom(JOKES) : pickRandom(QUOTES);
    return ctx.reply(`*⪩ ${first === "نكتة" ? "نكتة" : "حكمة"} ↯ •*\n\n${text}\n\n> ⦂ RICO BOT ╷`);
  }
};

const toolsPlugin = {
  name: "tools",
  category: "tools",
  commands: ["وقت", "حاسبة"],
  run: async ctx => {
    const first = firstWordOf(ctx.text);
    if (first === "وقت") {
      const now = new Intl.DateTimeFormat("ar-SD", {
        timeZone: "Africa/Khartoum", dateStyle: "full", timeStyle: "medium"
      }).format(new Date());
      return ctx.reply(`⏰ الوقت الآن في الخرطوم:\n${now}`);
    }
    // الحاسبة: أرقام وعمليات بسيطة بس، عشان ما ندخل أي كود غريب
    const expr = String(ctx.text).trim().replace(/^\S+\s*/, "").replace(/\s+/g, "").slice(0, 60);
    if (!expr) return ctx.reply("اكتب العملية بعد الأمر، مثال:\n.حاسبة 12*(3+4)");
    if (!/^[0-9+\-*/().%]+$/.test(expr)) return ctx.reply("الحاسبة بتقبل أرقام وعمليات (+ - * / % و الأقواس) بس.");
    try {
      const result = Function(`"use strict"; return (${expr});`)();
      if (typeof result !== "number" || !isFinite(result)) throw new Error("bad");
      return ctx.reply(`🧮 ${expr} = *${result}*`);
    } catch {
      return ctx.reply("العملية دي ما مفهومة، تأكد من الأقواس والأرقام.");
    }
  }
};

// قسم الإسلام: بيستخدم plugins/Islam.js (الأذكار والأحاديث والسور)
// الأوامر لازم تكون هنا عشان تظهر في الأقسام وفي .اوامر
const islamPlugin = {
  name: "islam",
  category: "islam",
  commands: ["اسلام", "اذكار", "اسماء", "حديث", "السور", "سورة", "اية"],
  run: async ctx => {
    const islam = require(path.join(__dirname, "plugins", "Islam.js"));
    const handled = await islam.handle(ctx.sock, ctx.msg, { text: ctx.text, from: ctx.jid, prefix: "." });
    if (!handled) await ctx.reply("اكتب .اسلام عشان تشوف أوامر القسم.");
  }
};

// قسم الردود: ملف plugins/welcome.js (الردود التلقائية على الكلام العادي)
// الأمر ده بس بيعرض الكلمات اللي البوت بيرد عليها، والتعديل بيتم في الملف نفسو
const repliesPlugin = {
  name: "replies",
  category: "replies",
  commands: ["الردود"],
  run: async ctx => {
    let mod;
    try {
      mod = require(path.join(__dirname, "plugins", "welcome.js"));
    } catch (e) {
      console.error("REPLIES LOAD ERROR", e.message);
      return ctx.reply("ملف الردود ما قدرت أقراه الآن.");
    }
    const triggers = mod.replies.map(([keys]) => keys[0]);
    const shown = triggers.slice(0, 40).map((t, i) => `> ${i + 1}. ${t}`).join("\n");
    const more = triggers.length > 40 ? `\n> ... و${triggers.length - 40} كلمات تانية` : "";
    return ctx.reply(
      `━━ ╼╃ ⌬〔 الردود التلقائية 〕⌬ ╾✦ ━━\n` +
      `> ├─ 📌 الحالة : ${mod.CONFIG.enabled ? "✅ شغالة" : "⛔ متوقفة"}\n` +
      `> ├─ 👥 القروبات : ${mod.CONFIG.inGroups ? "✅ بترد" : "⛔ لا"}\n` +
      `> └─ 🧩 مجموعات الكلام : ${mod.replies.length}\n` +
      `╾❖ ━━\n${shown}${more}\n╾❖ ━━`
    );
  }
};

const builtinPlugins = [
  installPlugin,
  sectionFallback,
  {
    name: "greeting",
    match: (text, ctx) => !ctx.isGroup && (!ctx.msg.key.fromMe || ctx.isSelfChat) && /^(ال)?سلام/.test(text),
    run: async ctx => {
      await ctx.reply("وعليكم السلام ورحمة الله 👋");
    }
  },
  menuPlugin,
  devPlugin,
  groupPlugin,
  complaintPlugin,
  infoPlugin,
  funPlugin,
  repliesPlugin,
  toolsPlugin,
  islamPlugin,
  {
    name: "admin-stats",
    admin: true,
    dev: true,
    category: "owner",
    commands: ["stats"],
    run: async ctx => {
      await ctx.reply(`الأرقام المتصلة: ${connectedCount()}\nالحد الأقصى: ${effectiveLimit()}`);
    }
  },
  {
    name: "admin-maintenance",
    admin: true,
    dev: true,
    category: "owner",
    commands: ["maintenance"],
    run: async ctx => {
      db.maintenance = !db.maintenance;
      saveDatabase();
      await ctx.reply(db.maintenance ? "تم تفعيل وضع الصيانة" : "تم إيقاف وضع الصيانة");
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
      if (typeof mod.handle === "function" && !mod.commands) {
        plugins.push({
          file: full,
          name: path.basename(full),
          auto: true,
          category: "other",
          run: async ctx => !!(await mod.handle(ctx.sock, ctx.msg, { text: ctx.text, from: ctx.jid, prefix: ".", isGroup: ctx.isGroup }))
        });
        continue;
      }
      const list = Array.isArray(exp) ? exp : [exp];

      for (const p of list) {
        if (typeof p === "function") {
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
          plugins.push({ file: full, ...p, category: p.category || folderCategory(full) });
        }
      }
    } catch (e) {
      console.error("PLUGIN LOAD ERROR", path.basename(full), e.message);
    }
  }

  const names = plugins.filter(p => p.legacy).flatMap(p => p.command);
  const modern = plugins.filter(p => !p.legacy && p.file).flatMap(p => p.commands || []);
  console.log("PLUGINS LOADED", plugins.length, "| LEGACY COMMANDS:", names.length, "| NEW COMMANDS:", modern.length);
  console.log("AUTO-REPLY PLUGINS:", plugins.filter(p => p.auto).length);
  console.log("COMMANDS:", [...names, ...modern].join(", "));
}

// يبني الأقسام للقائمة من الملفات نفسها، ويخفي أقسام الأدمن عن غيره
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
async function isGroupAdmin(sock, jid, sender) {
  try {
    const meta = await sock.groupMetadata(jid);
    const p = meta.participants.find(x => cleanPhone(x.id) === sender);
    return !!p && (p.admin === "admin" || p.admin === "superadmin");
  } catch {
    return false;
  }
}

// الحظر من مكانين: bannedUsers (من الواجهة) و users (من أمر .بان القديم)
function isBanned(sender) {
  return db.bannedUsers.includes(sender) || !!db.users[`${sender}@s.whatsapp.net`]?.banned;
}

function getMessageText(m) {
  const msg = m.message || {};
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    ""
  ).trim();
}

async function handleIncoming(sock, { messages, type }) {
  if (type !== "notify") return;

  const myNumber = cleanPhone(sock.user?.id?.split(":")[0]?.split("@")[0]);

  for (const m of messages) {
    const jid = m.key.remoteJid;
    if (!jid || jid === "status@broadcast") continue;

    const isGroup = jid.endsWith("@g.us");
    const myLid = stripDevice(sock.user?.lid);
    const isSelfChat = !isGroup && (cleanPhone(jid) === myNumber || (!!myLid && stripDevice(jid) === myLid));

    // ردود البوت نفسه ما نعالجها أبداً
    if (m.key.fromMe && sock.sentIds.has(m.key.id)) continue;

    const sender = m.key.fromMe ? myNumber : cleanPhone(m.key.participant || jid);
    if (isBanned(sender)) continue;
    // إشعارات تغيير البروفايل في القروب (بتتعالج هنا، وما بتدخل الأوامر)
    if (m.messageStubType && handleGroupStub(sock, m)) continue;
    // وضع الإيقاف عند الكل: البوت ما بيرد على أي حد إلا المطور
    if (db.paused && !isDevNumber(sender)) continue;

    const text = getMessageText(m);
    if (!text) continue;

    // isOwner: صاحب الرقم المنصّب (يستخدم كل الأوامر في أي شات)
    // isDev:   مطور المنصة (RICO_ADMIN_NUMBERS) للأوامر اللي بتأثر على السيرفر كله
    const isOwner = !!m.key.fromMe || sender === myNumber || (!!myLid && stripDevice(m.key.participant || jid) === myLid);
    const isDev = isDevNumber(sender);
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
    const ctx = { sock, jid, msg: m, text, sender, args, isAdmin, isOwner, isDev, isGroup, isSelfChat, reply };

    // شكل الفريمورك القديم: m.chat و m.reply و m.mentionedJid
    const legacyM = {
      ...m,
      chat: jid,
      isGroup,
      sender,
      text,
      mentionedJid: m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [],
      reply
    };

    let handled = false;

    for (const plugin of plugins) {
      if (plugin.auto) continue; // الردود التلقائية بعد الأوامر

      if (plugin.legacy) {
        // نطابق الأمر كامل (حتى لو أكتر من كلمة) مش بس أول كلمة
        const hit = plugin.command.find(c => body === c || body.startsWith(c + " "));
        if (!hit) continue;
        const legacyArgs = body.slice(hit.length).trim().split(/\s+/).filter(Boolean);
        if (plugin.group && !isGroup) continue;
        if (plugin.admin && !isAdmin) {
          const groupAdmin = isGroup && (await isGroupAdmin(sock, jid, sender));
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

    // ما في plugin رد: نجرب بدائل الأقسام (.ادمن، .العاب...)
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
    const sent = await rawSend(jid, withChannel(content), opts);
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
  sock.ev.on("groups.update", updates => handleGroupUpdate(sock, updates));

  sock.ev.on("messages.upsert", ev => {
    handleIncoming(sock, ev).catch(e => console.error("HANDLER ERROR", e.message));
  });

  return sock;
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
      registryAdd(phone); // نحفظ الرقم في numbers.json عشان يرجع بعد أي تشغيل

      // لو الجلسة رجعت بعد تشغيل السيرفر (مش ربط جديد): نبعت الترحيب تاني بدون ما نعيد الربط
      const welcomeAgain = !!current.restored;
      current.restored = false;

      (async () => {
        await resolveChannel(sock);

        // رسالة ترحيب لكل ربط جديد، وكمان لكل رجوع بعد تشغيل السيرفر
        if (!db.welcomed.includes(phone) || welcomeAgain) {
          await sleep(1500);
          const to = `${phone}@s.whatsapp.net`;
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              // نقيس الاستجابة بسؤال واتساب عن الرقم (بمهلة 8 ثواني)، ونبني الرسالة بعدها
              const t0 = Date.now();
              await Promise.race([
                sock.onWhatsApp(to).catch(() => {}),
                new Promise(r => setTimeout(r, 8000))
              ]);
              const pingMs = Date.now() - t0;
              const welcome = buildWelcomeText(sock, phone, pingMs);
              const pic = await getProfilePic(sock, [stripDevice(sock.user?.id)]);
              let sentOk = false;
              if (pic) {
                try {
                  await sock.sendMessage(to, { image: { url: pic }, caption: welcome });
                  sentOk = true;
                } catch (e) {
                  console.error("WELCOME PIC ERROR", phone, e.message);
                }
              }
              if (!sentOk) await sock.sendMessage(to, { text: welcome });
              await sleep(1200); // رسالة القائمة لوحدها عشان ما تتداخل مع الترحيب
              await sock.sendMessage(to, { text: menuHeader(buildSections(true, false)) });
              if (!db.welcomed.includes(phone)) {
                db.welcomed.push(phone);
                db.totalConnections++;
              }
              saveDatabase();
              console.log("WELCOME SENT", phone, welcomeAgain ? "(after restore)" : "");
              break;
            } catch (e) {
              console.error("WELCOME ERROR", phone, attempt, e.message);
              await sleep(4000);
            }
          }
        }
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
    restored: !!opts.restored,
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

// بعد أي إعادة تشغيل للسيرفر: كل رقم كان مربوط يرجع تلقائي من غير ما صاحبه يعمل حاجة
async function restoreAllSessions() {
  const dirNames = fs.existsSync(SESSION_DIR) ? fs.readdirSync(SESSION_DIR) : [];
  const names = [...new Set([...dirNames, ...loadRegistry()])];
  console.log("RESTORE START | DATA_DIR:", DATA_DIR, "| sessions folder:", dirNames.length, "| numbers.json:", loadRegistry().length);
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
      await startSession(phone, "pending", { persistent: true, restored: true });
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
  res.json({ linked: isValidPhone(phone) && isLinked(phone) });
});

app.post("/api/pair", async (req, res) => {
  try {
    const phone = cleanPhone(req.body?.phone || req.body?.number);
    if (!isValidPhone(phone)) {
      return res.status(400).json({ success: false, message: "الرقم غير صحيح" });
    }
    if (db.maintenance) {
      return res.status(503).json({ success: false, message: "السيرفر في وضع الصيانة حالياً" });
    }
    if (db.bannedUsers.includes(phone)) {
      return res.status(403).json({ success: false, message: "الرقم محظور" });
    }
    if (isLinked(phone)) {
      return res.status(409).json({ success: false, message: "الرقم مرتبط بالفعل" });
    }
    if (!sessions.has(phone) && sessions.size >= effectiveLimit()) {
      return res.status(429).json({ success: false, message: "وصلنا للحد الأقصى من التنصيبات" });
    }

    db.welcomed = db.welcomed.filter(p => p !== phone);
    saveDatabase();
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

    res.json({ success: true, code });

  } catch (e) {
    console.error("PAIR ERROR", e.message);
    db.failedConnections++;
    saveDatabase();
    res.status(500).json({ success: false, message: "تعذر توليد الكود، حاول مرة تانية" });
  }
});

app.post("/api/reconnect", async (req, res) => {
  try {
    const phone = cleanPhone(req.body?.phone || req.body?.number);
    if (!isValidPhone(phone)) return res.status(400).json({ success: false, message: "الرقم غير صحيح" });
    if (isLinked(phone)) return res.json({ success: true, message: "متصل بالفعل" });
    if (!fs.existsSync(path.join(sessionPath(phone), "creds.json"))) {
      return res.status(404).json({ success: false, message: "ما فيش جلسة محفوظة لهذا الرقم" });
    }
    await startSession(phone, "pending", { persistent: true });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: "فشل إعادة الاتصال" });
  }
});

app.post("/api/support", (req, res) => {
  const msg = String(req.body?.msg || "").trim().slice(0, 2000);
  if (!msg) return res.status(400).json({ success: false, message: "اكتب المشكلة" });
  db.support.push({
    msg,
    contact: String(req.body?.contact || "").slice(0, 200),
    at: new Date().toISOString()
  });
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/ai", async (req, res) => {
  const text = String(req.body?.text || "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ success: false, message: "اكتب سؤالك" });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(503).json({ success: false, message: "الذكاء الاصطناعي غير مفعل" });

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: AI_MODEL,
        max_tokens: 700,
        system: AI_SYSTEM,
        messages: [{ role: "user", content: text }]
      })
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error?.message || "anthropic error");
    // نجمع كل الأجزاء في فقرة واحدة عشان الرد يطلع رسالة واحدة بس
    const reply = (d.content || [])
      .filter(b => b.type === "text")
      .map(b => b.text)
      .join(" ")
      .replace(/\s*\n+\s*/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    res.json({ success: true, reply: reply || "ما قدرت أرد، جرب تاني." });
  } catch (e) {
    console.error("AI ERROR", e.message);
    res.status(502).json({ success: false, message: "تعذر الرد الآن، حاول بعد شوية" });
  }
});

/* ----- المطور ----- */

app.post("/api/developer/login", (req, res) => {
  const hash = crypto.createHash("sha256").update(String(req.body?.password || "")).digest();
  if (!crypto.timingSafeEqual(hash, ADMIN_HASH)) {
    return res.status(401).json({ message: "الكود غلط" });
  }
  const token = crypto.randomBytes(32).toString("hex");
  const maxAge = 12 * 60 * 60 * 1000;
  adminTokens.set(token, Date.now() + maxAge);

  const secure = isSecure(req);
  res.cookie("rico_admin", token, {
    httpOnly: true,
    secure,
    sameSite: secure ? "none" : "lax",
    maxAge
  });
  res.json({ success: true });
});

app.post("/api/developer/logout", (req, res) => {
  const token = getCookie(req, "rico_admin");
  if (token) adminTokens.delete(token);
  res.clearCookie("rico_admin", { httpOnly: true, sameSite: "none", secure: true });
  res.json({ success: true });
});

app.get("/api/developer/stats", requireAdmin, (req, res) => {
  res.json({
    users: sessions.size,
    connected: connectedCount(),
    failed: db.failedConnections,
    limit: effectiveLimit(),
    banned: db.bannedUsers.length,
    maintenance: db.maintenance
  });
});

app.post("/api/developer/limit", requireAdmin, (req, res) => {
  const n = Number(req.body?.limit);
  if (!Number.isInteger(n) || n < 1) return res.status(400).json({ message: "الحد لازم رقم صحيح أكبر من صفر" });
  db.installLimit = n;
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/adjust", requireAdmin, (req, res) => {
  const delta = Number(req.body?.delta);
  if (!Number.isInteger(delta)) return res.status(400).json({ message: "القيمة غلط" });
  db.installAdjust += delta;
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/maintenance", requireAdmin, (req, res) => {
  db.maintenance = Boolean(req.body?.on);
  saveDatabase();
  res.json({ success: true, maintenance: db.maintenance });
});

app.post("/api/developer/ban", requireAdmin, (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  if (!isValidPhone(phone)) return res.status(400).json({ message: "الرقم غير صحيح" });
  if (!db.bannedUsers.includes(phone)) db.bannedUsers.push(phone);
  destroySession(phone, true);
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/unban", requireAdmin, (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  db.bannedUsers = db.bannedUsers.filter(p => p !== phone);
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/announce", requireAdmin, async (req, res) => {
  const text = String(req.body?.announcement || "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ message: "اكتب الإعلان" });

  let sent = 0;
  for (const [phone, entry] of sessions) {
    if (entry.status !== "linked") continue;
    try {
      await entry.sock.sendMessage(`${phone}@s.whatsapp.net`, { text });
      sent++;
    } catch (e) {
      console.error("ANNOUNCE ERROR", phone, e.message);
    }
  }

  db.announcements.push({ text, sent, at: new Date().toISOString() });
  saveDatabase();
  res.json({ success: true, sent });
});

app.get("/api/developer/commands", requireAdmin, (req, res) => {
  const span = PERIODS[req.query.period] || PERIODS.d;
  const since = Date.now() - span;
  const rows = Object.entries(db.commands)
    .map(([cmd, times]) => [cmd, times.filter(t => t >= since).length])
    .filter(r => r[1] > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);
  res.json(rows);
});

app.get("/api/developer/numbers", requireAdmin, (req, res) => {
  const rows = [...sessions].map(([phone, entry]) => ({
    number: phone,
    status: entry.status === "linked" ? "متصل" : "قيد الربط",
    banned: db.bannedUsers.includes(phone)
  }));
  res.json(rows);
});

/* ================= التشغيل ================= */

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`RICO server running on port ${PORT} | BUILD ${BUILD}`);
  loadPlugins()
    .then(() => restoreAllSessions())
    .catch(e => console.error("STARTUP ERROR", e.message));
});

function shutdown() {
  flushDatabase();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("unhandledRejection", e => console.error("UNHANDLED", e?.message || e));
