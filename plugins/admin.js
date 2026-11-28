// plugins/admin.js — قسم الإدارة في RICO BOT
// الأوامر: .ترقية .انزال .ترحيب .وداع .كتم .فك الكتم .مانع
//          .قبول طلبات الانضمام .رفض الطلبات الانضمام .اضافة حد .زيادة الحد
//          .قفل .فتح  + إضافات: .طرد .رابط .منشن .تحذيرات
//
// ملاحظات:
// - الأمر بيشتغل للأدمن في القروب (أو صاحب البوت) بس.
// - البوت لازم يكون أدمن في القروب عشان ينفذ (حذف، طرد، قفل، ترقية...).
// - الإعدادات بتتحفظ لكل رقم بوت لحالو في db.rico[رقم البوت][القروب].

const PREFIX = /^[.!\/#]/;
const LINE = "── ⋅ ⋅ ── 🪻 ── ⋅ ⋅ ──";
const MAX_WARNS = 3;
const SPAM_LIMIT = 6;      // عدد الرسائل
const SPAM_WINDOW = 8000;  // خلال كم ملي ثانية
const PENDING_MS = 2 * 60 * 1000;
const JOIN_CHECK_MS = 60 * 1000;

const LINK_RE = /(?:https?:\/\/|www\.|chat\.whatsapp\.com\/|wa\.me\/|t\.me\/|\b[a-z0-9-]{2,}\.(?:com|net|org|io|me|gg|xyz|ly|info|app|site|link)\b)/i;

/* ================= أدوات ================= */

const panel = (title, body) => `*⪩ ${title} ↯ •*\n${LINE}\n\n${body}\n\n${LINE}\n> ⦂ RICO BOT ╷`;
const cleanNum = v => String(v || "").split("@")[0].split(":")[0].replace(/\D/g, "");
const normAr = s => String(s || "").replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").trim();
const botNumber = sock => cleanNum(sock?.user?.id);
const save = () => { if (global.saveDB) global.saveDB(); };

function settingsOf(sock) {
  return (global.db && global.db.settings && global.db.settings[botNumber(sock)]) || {};
}

function newCfg() {
  return {
    antiMode: 0,                       // 0 مقفول، 1 حذف+تحذير، 2 حذف+طرد، 3 تحذير فقط
    muted: [],
    warns: {},
    welcome: { on: false, text: null },
    bye: { on: false, text: null },
    joinAccept: 0,
    joinReject: 0
  };
}

function peek(sock, jid) {
  return global.db?.rico?.[botNumber(sock)]?.[jid] || null;
}

function cfg(sock, jid) {
  const root = (global.db.rico ||= {});
  const bot = (root[botNumber(sock)] ||= {});
  return (bot[jid] ||= newCfg());
}

const idsOf = p => [p.id, p.jid, p.lid, p.phoneNumber].filter(Boolean).map(cleanNum).filter(Boolean);

function adminSet(meta) {
  const s = new Set();
  for (const p of meta.participants || []) {
    if (p.admin) idsOf(p).forEach(x => s.add(x));
  }
  return s;
}

function senderIds(ctx) {
  const k = ctx.msg?.key || {};
  return [...new Set([ctx.sender, cleanNum(k.participant), cleanNum(k.participantAlt)].filter(Boolean))];
}

function botIsAdmin(meta, sock) {
  const admins = adminSet(meta);
  return [botNumber(sock), cleanNum(sock.user?.lid)].filter(Boolean).some(x => admins.has(x));
}

async function metaOf(sock, jid, fresh) {
  const cache = (sock.__metaCache ||= new Map());
  const hit = cache.get(jid);
  if (!fresh && hit && Date.now() - hit.t < 30000) return hit.m;
  try {
    const m = await sock.groupMetadata(jid);
    cache.set(jid, { m, t: Date.now() });
    return m;
  } catch {
    return null;
  }
}

function getTargets(ctx, arg) {
  const ci = ctx.msg.message?.extendedTextMessage?.contextInfo || {};
  const out = new Set(ci.mentionedJid || []);
  if (ci.participant) out.add(ci.participant);
  for (const w of String(arg || "").split(/\s+/)) {
    const d = w.replace(/\D/g, "");
    if (d.length >= 7 && d.length <= 15) out.add(`${d}@s.whatsapp.net`);
  }
  return [...out];
}

const say = (ctx, text, mentions = []) =>
  ctx.sock.sendMessage(ctx.jid, { text, mentions }, { quoted: ctx.msg });

const tag = jid => "@" + cleanNum(jid);

/* ================= الأوامر ================= */

const CMDS = [
  ["promote", /^(?:ترقيه|رفع)(?=\s|$)/],
  ["demote", /^(?:انزال|تنزيل)(?=\s|$)/],
  ["welcome", /^ترحيب(?=\s|$)/],
  ["bye", /^وداع(?=\s|$)/],
  ["unmute", /^فك (?:ال)?كتم(?=\s|$)/],
  ["mute", /^كتم(?=\s|$)/],
  ["anti", /^مانع(?=\s|$)/],
  ["acceptJoin", /^قبول (?:ال)?طلبات(?: الانضمام)?(?=\s|$)/],
  ["rejectJoin", /^رفض (?:ال)?طلبات(?: الانضمام)?(?=\s|$)/],
  ["addLimit", /^اضافه حد(?=\s|$)/],
  ["raiseLimit", /^زياده (?:ال)?حد(?=\s|$)/],
  ["lock", /^قفل(?=\s|$)/],
  ["open", /^فتح(?=\s|$)/],
  ["kick", /^طرد(?=\s|$)/],
  ["link", /^رابط(?=\s|$)/],
  ["tagall", /^منشن(?=\s|$)/],
  ["warns", /^تحذيرات(?=\s|$)/]
];

const NEEDS_BOT = new Set(["promote", "demote", "lock", "open", "kick", "link"]);

// اختيارات معلقة: بعد .مانع مثلاً الزول يكتب .1 أو .2 أو .3
const pending = new Map(); // "jid|sender" -> { type, exp }
const pkey = ctx => `${ctx.jid}|${ctx.sender}`;

function hasPending(ctx) {
  const p = pending.get(pkey(ctx));
  if (!p) return false;
  if (p.exp < Date.now()) { pending.delete(pkey(ctx)); return false; }
  return true;
}

function parse(ctx) {
  const t = String(ctx.text || "").trim();
  if (!PREFIX.test(t)) return null;
  const raw = t.slice(1).trim();
  const body = normAr(raw);

  if (/^\d{1,3}$/.test(body)) {
    return hasPending(ctx) ? { cmd: "digit", arg: body } : null;
  }

  for (const [cmd, re] of CMDS) {
    const m = re.exec(body);
    if (m) return { cmd, arg: raw.slice(m[0].length).trim() };
  }
  return null;
}

/* ================= المراقبة (مانع + كتم) ================= */

const spamLog = new Map(); // "jid|id" -> [timestamps]

function isSpam(jid, id) {
  const key = `${jid}|${id}`;
  const now = Date.now();
  const list = (spamLog.get(key) || []).filter(t => now - t < SPAM_WINDOW);
  list.push(now);
  spamLog.set(key, list);
  if (spamLog.size > 3000) spamLog.clear();
  return list.length >= SPAM_LIMIT;
}

async function moderate(ctx) {
  const { sock, jid, msg } = ctx;
  if (!jid.endsWith("@g.us") || msg.key.fromMe) return;

  const c = peek(sock, jid);
  if (!c || (!c.antiMode && !(c.muted && c.muted.length))) return;

  const meta = await metaOf(sock, jid, false);
  if (!meta) return;

  const ids = senderIds(ctx);
  if (ctx.isAdmin || ids.some(x => adminSet(meta).has(x))) return;
  if (!botIsAdmin(meta, sock)) return;

  const who = msg.key.participant || `${ctx.sender}@s.whatsapp.net`;
  const del = () => sock.sendMessage(jid, { delete: msg.key });

  // المكتومين: نحذف أي رسالة ليهم
  if (ids.some(x => (c.muted || []).includes(x))) {
    await del();
    return;
  }

  if (!c.antiMode) return;
  const bad = LINK_RE.test(ctx.text) || isSpam(jid, ids[0] || ctx.sender);
  if (!bad) return;

  if (c.antiMode === 3) {
    await sock.sendMessage(jid, {
      text: `⚠️ ${tag(who)} تحذير: ممنوع الروابط والسبام في القروب.`,
      mentions: [who]
    });
    return;
  }

  await del();

  if (c.antiMode === 2) {
    await sock.groupParticipantsUpdate(jid, [who], "remove");
    await sock.sendMessage(jid, {
      text: `🚫 تم طرد ${tag(who)} بسبب الروابط أو السبام.`,
      mentions: [who]
    });
    return;
  }

  // الخيار 1: حذف + تحذير (وعند 3 تحذيرات يتطرد)
  const key = ids[0] || cleanNum(who);
  const n = (c.warns[key] = (c.warns[key] || 0) + 1);
  if (n >= MAX_WARNS) {
    delete c.warns[key];
    save();
    await sock.groupParticipantsUpdate(jid, [who], "remove");
    await sock.sendMessage(jid, {
      text: `🚫 ${tag(who)} وصل ${MAX_WARNS} تحذيرات وتم طرده.`,
      mentions: [who]
    });
    return;
  }
  save();
  await sock.sendMessage(jid, {
    text: `⚠️ ${tag(who)} تحذير ${n}/${MAX_WARNS}: ممنوع الروابط والسبام.`,
    mentions: [who]
  });
}

/* ================= الترحيب والوداع + طلبات الانضمام ================= */

const DEFAULT_WELCOME = "نورتنا يا @user 🌹 حبابك في {group}";
const DEFAULT_BYE = "الله معاك يا @user 🤍 ربنا يحفظك";

function fill(text, jid, group) {
  return String(text).replace(/@user/g, tag(jid)).replace(/\{group\}/g, group || "القروب");
}

async function checkJoinRequests(sock) {
  const all = global.db?.rico?.[botNumber(sock)];
  if (!all) return;

  for (const [jid, c] of Object.entries(all)) {
    if (!c.joinAccept && !c.joinReject) continue;
    try {
      const list = await sock.groupRequestParticipantsList(jid);
      const jids = list.map(r => r.jid || r.phone_number).filter(Boolean);
      const n = jids.length;
      if (!n) continue;

      if (c.joinAccept && n >= c.joinAccept) {
        await sock.groupRequestParticipantsUpdate(jid, jids, "approve");
        await sock.sendMessage(jid, { text: `✅ تم قبول ${n} طلب انضمام.` });
      } else if (c.joinReject && n >= c.joinReject) {
        await sock.groupRequestParticipantsUpdate(jid, jids, "reject");
        await sock.sendMessage(jid, { text: `❌ تم رفض ${n} طلب انضمام.` });
      }
    } catch {
      // البوت مش أدمن أو طلع من القروب، نتجاهل
    }
  }
}

// بنربط الأحداث أول مرة البوت يشوف رسالة بعد التشغيل
function hook(sock) {
  if (sock.__adminHooked) return;
  sock.__adminHooked = true;

  sock.ev.on("group-participants.update", async ev => {
    try {
      const c = peek(sock, ev.id);
      if (!c) return;

      const isAdd = ev.action === "add";
      const isLeave = ev.action === "remove";
      if (!(isAdd && c.welcome?.on) && !(isLeave && c.bye?.on)) return;

      const meta = await metaOf(sock, ev.id, true);
      const subject = meta?.subject;
      const list = (ev.participants || [])
        .map(p => (typeof p === "string" ? p : p.id || p.phoneNumber))
        .filter(Boolean);

      for (const jid of list) {
        const tpl = isAdd ? c.welcome.text || DEFAULT_WELCOME : c.bye.text || DEFAULT_BYE;
        await sock.sendMessage(ev.id, { text: fill(tpl, jid, subject), mentions: [jid] });
      }
    } catch (e) {
      console.error("ADMIN EVENT ERROR", e.message);
    }
  });

  const timer = setInterval(() => checkJoinRequests(sock).catch(() => {}), JOIN_CHECK_MS);
  if (timer.unref) timer.unref();
  sock.ev.on("connection.update", u => {
    if (u.connection === "close") clearInterval(timer);
  });
}

/* ================= تنفيذ الأوامر ================= */

const isOn = s => /^(?:تشغيل|on)$/i.test(s);
const isOff = s => /^(?:ايقاف|إيقاف|off)$/i.test(s);

const ANTI_NAMES = {
  1: "حذف الرسالة وتحذير العضو",
  2: "حذف الرسالة وازالة العضو",
  3: "تحذير فقط"
};

async function execute(ctx, p, meta, c) {
  const { sock, jid } = ctx;
  const arg = p.arg;

  switch (p.cmd) {
    case "digit": {
      const n = Number(arg);
      const key = pkey(ctx);
      const pd = pending.get(key);

      if (pd.type === "anti") {
        if (n < 1 || n > 3) return ctx.reply("اختار .1 أو .2 أو .3");
        c.antiMode = n;
        pending.delete(key);
        save();
        return ctx.reply(`✅ تم تفعيل المانع: ${ANTI_NAMES[n]}`);
      }
      if (n < 1 || n > 1000) return ctx.reply("الحد لازم يكون بين 1 و 1000");
      if (pd.type === "joinAccept") {
        c.joinAccept = n;
        pending.delete(key);
        save();
        return ctx.reply(`✅ بقبل طلبات الانضمام لما توصل ${n} طلب.`);
      }
      c.joinReject = n;
      pending.delete(key);
      save();
      return ctx.reply(`✅ برفض طلبات الانضمام لما توصل ${n} طلب.`);
    }

    case "promote":
    case "demote": {
      const targets = getTargets(ctx, arg);
      if (!targets.length) return ctx.reply("منشن العضو أو رد على رسالتو.");
      await sock.groupParticipantsUpdate(jid, targets, p.cmd);
      const word = p.cmd === "promote" ? "ترقية لأدمن 👑" : "إنزال من الإدارة ⬇️";
      return say(ctx, `✅ تم ${word}: ${targets.map(tag).join(" ")}`, targets);
    }

    case "kick": {
      const targets = getTargets(ctx, arg);
      if (!targets.length) return ctx.reply("منشن العضو أو رد على رسالتو.");
      await sock.groupParticipantsUpdate(jid, targets, "remove");
      const by = ctx.msg.key.participant || `${ctx.sender}@s.whatsapp.net`;
      const who = targets.map(tag).join(" ");
      return say(
        ctx,
        `🚫 تم طرد ${who} من القروب بواسطة ${tag(by)}`,
        [...targets, by]
      );
    }

    case "mute":
    case "unmute": {
      const targets = getTargets(ctx, arg);
      if (!targets.length) return ctx.reply("منشن العضو أو رد على رسالتو.");
      const nums = targets.map(cleanNum);
      if (p.cmd === "mute") {
        for (const n of nums) if (!c.muted.includes(n)) c.muted.push(n);
      } else {
        c.muted = c.muted.filter(n => !nums.includes(n));
      }
      save();
      const msg = p.cmd === "mute"
        ? `🔇 تم كتم ${targets.map(tag).join(" ")}، رسايلو بتتحذف.`
        : `🔊 تم فك الكتم عن ${targets.map(tag).join(" ")}`;
      return say(ctx, msg, targets);
    }

    case "welcome":
    case "bye": {
      const slot = p.cmd === "welcome" ? c.welcome : c.bye;
      const label = p.cmd === "welcome" ? "الترحيب" : "الوداع";
      const dflt = p.cmd === "welcome" ? DEFAULT_WELCOME : DEFAULT_BYE;

      if (isOn(arg)) { slot.on = true; save(); return ctx.reply(`✅ تم تشغيل ${label}.`); }
      if (isOff(arg)) { slot.on = false; save(); return ctx.reply(`⛔ تم إيقاف ${label}.`); }
      if (arg) {
        slot.text = arg.slice(0, 500);
        slot.on = true;
        save();
        return ctx.reply(`✅ تم حفظ رسالة ${label} وتشغيلها.`);
      }
      return ctx.reply(panel(label,
        `الحالة: ${slot.on ? "شغال ✅" : "موقوف ⛔"}\n` +
        `الرسالة: ${slot.text || dflt}\n\n` +
        `.${p.cmd} تشغيل\n.${p.cmd} ايقاف\n.${p.cmd} نص الرسالة\n` +
        `(استخدم @user للمنشن و{group} لاسم القروب)`
      ));
    }

    case "anti": {
      if (isOff(arg)) {
        c.antiMode = 0;
        pending.delete(pkey(ctx));
        save();
        return ctx.reply("⛔ تم إيقاف مانع الروابط والسبام.");
      }
      pending.set(pkey(ctx), { type: "anti", exp: Date.now() + PENDING_MS });
      return ctx.reply(panel("مانع الروابط والسبام",
        `الحالة: ${c.antiMode ? ANTI_NAMES[c.antiMode] : "موقوف"}\n\n` +
        `اختار:\n` +
        `.1 ⦂ ${ANTI_NAMES[1]}\n` +
        `.2 ⦂ ${ANTI_NAMES[2]}\n` +
        `.3 ⦂ ${ANTI_NAMES[3]}\n\n` +
        `للإيقاف: .مانع ايقاف`
      ));
    }

    case "acceptJoin": {
      if (isOff(arg)) { c.joinAccept = 0; save(); return ctx.reply("⛔ تم إيقاف قبول الطلبات التلقائي."); }
      pending.set(pkey(ctx), { type: "joinAccept", exp: Date.now() + PENDING_MS });
      return ctx.reply(panel("قبول طلبات الانضمام",
        `لما طلبات الانضمام توصل الحد، بقبلها كلها.\n` +
        `الحد الحالي: ${c.joinAccept || "موقوف"}\n\n` +
        `اختار:\n.10\n.15\n.اضافة حد 20 (حد مخصص)\n\nللإيقاف: .قبول طلبات الانضمام ايقاف`
      ));
    }

    case "rejectJoin": {
      if (isOff(arg)) { c.joinReject = 0; save(); return ctx.reply("⛔ تم إيقاف رفض الطلبات التلقائي."); }
      pending.set(pkey(ctx), { type: "joinReject", exp: Date.now() + PENDING_MS });
      return ctx.reply(panel("رفض طلبات الانضمام",
        `لما طلبات الانضمام توصل الحد، برفضها كلها.\n` +
        `الحد الحالي: ${c.joinReject || "موقوف"}\n\n` +
        `اختار:\n.30\n.50\n.زيادة الحد 80 (حد مخصص)\n\nللإيقاف: .رفض الطلبات الانضمام ايقاف`
      ));
    }

    case "addLimit":
    case "raiseLimit": {
      const n = parseInt(arg, 10);
      if (!Number.isInteger(n) || n < 1 || n > 1000) {
        return ctx.reply(`اكتب الرقم بعد الأمر، مثال: .${p.cmd === "addLimit" ? "اضافة حد 20" : "زيادة الحد 80"}`);
      }
      if (p.cmd === "addLimit") {
        c.joinAccept = n;
        save();
        return ctx.reply(`✅ بقبل طلبات الانضمام لما توصل ${n} طلب.`);
      }
      c.joinReject = n;
      save();
      return ctx.reply(`✅ برفض طلبات الانضمام لما توصل ${n} طلب.`);
    }

    case "lock":
      await sock.groupSettingUpdate(jid, "announcement");
      return ctx.reply("🔒 تم قفل القروب، الأدمن بس يقدر يرسل.");

    case "open":
      await sock.groupSettingUpdate(jid, "not_announcement");
      return ctx.reply("🔓 تم فتح القروب، الكل يقدر يرسل.");

    case "link": {
      const code = await sock.groupInviteCode(jid);
      return ctx.reply(`🔗 رابط القروب:\nhttps://chat.whatsapp.com/${code}`);
    }

    case "tagall": {
      const members = (meta.participants || []).map(m => m.id).filter(Boolean);
      const lines = members.map(m => `⦂ ${tag(m)}`).join("\n");
      return say(ctx, `*📢 ${arg || "نداء للكل"}*\n${LINE}\n${lines}`, members);
    }

    case "warns": {
      const targets = getTargets(ctx, arg);
      if (targets.length) {
        const lines = targets.map(t => `⦂ ${tag(t)}: ${c.warns[cleanNum(t)] || 0}/${MAX_WARNS}`).join("\n");
        return say(ctx, `*⚠️ التحذيرات*\n${LINE}\n${lines}`, targets);
      }
      const entries = Object.entries(c.warns);
      if (!entries.length) return ctx.reply("ما في زول عندو تحذيرات 👌");
      const jids = entries.map(([n]) => `${n}@s.whatsapp.net`);
      const lines = entries.map(([n, v]) => `⦂ @${n}: ${v}/${MAX_WARNS}`).join("\n");
      return say(ctx, `*⚠️ التحذيرات*\n${LINE}\n${lines}`, jids);
    }
  }
}

/* ================= الإضافة ================= */

module.exports = {
  name: "admin",
  category: "admins",

  // للعرض في قائمة .اوامر
  commands: [
    "ترقية", "انزال", "ترحيب", "وداع", "كتم", "فك الكتم", "مانع",
    "قبول طلبات الانضمام", "رفض الطلبات الانضمام", "اضافة حد", "زيادة الحد",
    "قفل", "فتح", "طرد", "رابط", "منشن", "تحذيرات"
  ],

  // match هنا بيعمل مراقبة كل رسالة (مانع + كتم) من غير ما يمنع باقي الـ plugins
  match(text, ctx) {
    hook(ctx.sock);
    moderate(ctx).catch(e => console.error("MODERATE ERROR", e.message));
    return !!parse(ctx);
  },

  async run(ctx) {
    const p = parse(ctx);
    if (!p) return;

    const { sock, jid } = ctx;

    if (!jid.endsWith("@g.us")) {
      return ctx.reply("الأمر دا شغال في القروبات بس 👥");
    }
    if (settingsOf(sock).mode === "private" && !ctx.isAdmin) return;

    const meta = await metaOf(sock, jid, true);
    if (!meta) return ctx.reply("ما قدرت أقرأ بيانات القروب، جرب تاني.");

    const admins = adminSet(meta);
    const allowed = ctx.isAdmin || senderIds(ctx).some(x => admins.has(x));
    if (!allowed) return ctx.reply("الأمر دا للأدمن بس 🔒");

    if (NEEDS_BOT.has(p.cmd) && !botIsAdmin(meta, sock)) {
      return ctx.reply("خلّيني أدمن في القروب أول عشان أنفذ الأمر دا 🙏");
    }

    try {
      await execute(ctx, p, meta, cfg(sock, jid));
    } catch (e) {
      console.error("ADMIN ERROR", p.cmd, e.message);
      await ctx.reply("حصل خطأ، اتأكد إني أدمن وجرب تاني.").catch(() => {});
    }
  }
};
