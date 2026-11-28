// plugins/games.js — قسم الألعاب في RICO BOT
//
// الأوامر:
//   .العاب          قائمة الألعاب
//   .علم            علم دولة عربية + 3 خيارات (100 RC)
//   .تفكيك          اسم شخصية مشهورة، اكتبه حروف متفرقة (100 RC)
//   .تركيب          حروف متفرقة، ركّب الاسم (100 RC)
//   .سؤال           سؤال ثقافي بأربعة خيارات (50 RC)
//   .لغز            لغز (75 RC)
//   .تخمين          خمّن الرقم من 1 إلى 50 (100 RC)
//   .تقييم @زول     تقييم عشوائي للتسلية
//   .زواج           البوت يزوّج اتنين من القروب عشوائي
//   .نقاط           رصيدك وألقابك
//   .متصدرين        أغنى 10 لاعبين
//   .متجر / .شراء N اشترِ لقب بالـ RC
//   .انهاء          إنهاء الجولة الشغالة (أدمن القروب)
//
// الإجابة: اكتب رقم الخيار (.1 أو 1) أو الإجابة نفسها.
// الرصيد (RC) بيتخزن في db.gameStats[رقم البوت].
// الجولات الشغالة بتتسجل في global.ricoGames عشان الذكاء الاصطناعي ما يبلع الإجابات.

const PREFIX = /^[.!\/#]/;
const LINE = "── ⋅ ⋅ ── 🪻 ── ⋅ ⋅ ──";
const PRIZE = { flag: 100, tafkeek: 100, tarkeeb: 100, quiz: 50, riddle: 75, guess: 100 };
const TIME = { flag: 45, tafkeek: 40, tarkeeb: 40, quiz: 30, riddle: 45, guess: 90 };

/* ================= البيانات ================= */

const COUNTRIES = [
  ["السودان", "sd"], ["مصر", "eg"], ["الكويت", "kw"], ["السعودية", "sa"],
  ["الإمارات", "ae"], ["قطر", "qa"], ["البحرين", "bh"], ["عمان", "om"],
  ["اليمن", "ye"], ["العراق", "iq"], ["سوريا", "sy"], ["لبنان", "lb"],
  ["الأردن", "jo"], ["فلسطين", "ps"], ["ليبيا", "ly"], ["تونس", "tn"],
  ["الجزائر", "dz"], ["المغرب", "ma"], ["موريتانيا", "mr"], ["الصومال", "so"],
  ["جيبوتي", "dj"], ["جزر القمر", "km"]
];

const NAMES = [
  "كرستيانو", "ميسي", "نيمار", "مبابي", "رونالدينيو", "مارادونا", "زيدان", "هالاند",
  "بيكاسو", "اينشتاين", "نيوتن", "ناروتو", "لوفي", "ساسكي", "غوكو", "كيلوا",
  "زورو", "ايرين", "باتمان", "سبايدرمان", "مايكل جاكسون", "محمد صلاح", "بيليه", "انيستا"
].filter(n => !n.includes(" ")); // الأسماء المفردة بس عشان التفكيك يكون واضح

const QUESTIONS = [
  ["ما هي عاصمة السودان؟", ["الخرطوم", "أم درمان", "بورتسودان", "كسلا"], 0],
  ["ما هو أطول نهر في أفريقيا؟", ["الكونغو", "النيل", "النيجر", "الزامبيزي"], 1],
  ["كم عدد أيام السنة الهجرية تقريباً؟", ["300", "354", "365", "400"], 1],
  ["ما هو أكبر كوكب في المجموعة الشمسية؟", ["زحل", "الأرض", "المشتري", "المريخ"], 2],
  ["ما هي عاصمة اليابان؟", ["سيول", "بكين", "طوكيو", "بانكوك"], 2],
  ["من أول إنسان وطئ سطح القمر؟", ["يوري غاغارين", "نيل أرمسترونغ", "بزّ ألدرين", "جون غلين"], 1],
  ["كم عدد أركان الإسلام؟", ["4", "5", "6", "7"], 1],
  ["ما هو أكبر محيط في العالم؟", ["الأطلسي", "الهندي", "المتجمد", "الهادئ"], 3],
  ["ما هي اللغة الرسمية في البرازيل؟", ["الإسبانية", "البرتغالية", "الفرنسية", "الإنجليزية"], 1],
  ["ما هو أسرع حيوان بري؟", ["الأسد", "الحصان", "الفهد", "الغزال"], 2],
  ["كم لاعباً في كل فريق داخل الملعب في كرة القدم؟", ["9", "10", "11", "12"], 2],
  ["أهرامات الجيزة الشهيرة تقع في؟", ["السودان", "مصر", "ليبيا", "العراق"], 1],
  ["من فاز بكأس العالم 2022؟", ["فرنسا", "البرازيل", "الأرجنتين", "كرواتيا"], 2],
  ["من مؤلف رواية «موسم الهجرة إلى الشمال»؟", ["نجيب محفوظ", "الطيب صالح", "غسان كنفاني", "جبران خليل جبران"], 1],
  ["كم عدد قارات العالم؟", ["5", "6", "7", "8"], 2],
  ["ما اسم العنصر الكيميائي الذي رمزه O؟", ["الذهب", "الأكسجين", "الحديد", "الهيدروجين"], 1],
  ["ما هي أكبر دولة عربية مساحةً؟", ["السعودية", "السودان", "الجزائر", "ليبيا"], 2],
  ["أين يلتقي النيل الأزرق بالنيل الأبيض؟", ["الخرطوم", "عطبرة", "مروي", "ود مدني"], 0],
  ["كم عدد سور القرآن الكريم؟", ["110", "112", "114", "116"], 2],
  ["ما هو أصغر كوكب في المجموعة الشمسية؟", ["عطارد", "المريخ", "الزهرة", "بلوتو"], 0],
  ["ما هو أعلى جبل في العالم؟", ["كيليمانجارو", "إفرست", "مون بلان", "الألب"], 1],
  ["ما هي عاصمة مصر؟", ["الإسكندرية", "الجيزة", "القاهرة", "أسوان"], 2],
  ["ما هي عملة السودان؟", ["الريال", "الدينار", "الجنيه السوداني", "الدرهم"], 2],
  ["متى استقل السودان؟", ["1 يناير 1956", "6 مارس 1957", "21 أكتوبر 1964", "9 يوليو 2011"], 0],
  ["أي حيوان يُلقب بسفينة الصحراء؟", ["الحصان", "الجمل", "الحمار", "الثور"], 1]
];

// [اللغز، [الإجابات المقبولة]]
const RIDDLES = [
  ["شيء كلما أخذت منه كبر، شنو هو؟", ["الحفرة", "حفرة"]],
  ["له أسنان ولا يعض، شنو هو؟", ["المشط", "مشط"]],
  ["يمشي بلا رجلين ويبكي بلا عينين، شنو هو؟", ["السحاب", "الغيم", "سحاب", "غيم"]],
  ["شيء يكتب ولا يقرأ، شنو هو؟", ["القلم", "قلم"]],
  ["يتكلم بكل اللغات ولا يعرف لغة، شنو هو؟", ["الصدى", "صدى"]],
  ["شيء يوجد في الليل ثلاث مرات وفي النهار مرة، شنو هو؟", ["حرف اللام", "اللام", "لام"]],
  ["كلما زاد نقص، شنو هو؟", ["العمر", "عمر"]],
  ["له عقربان ولا يلدغ، شنو هو؟", ["الساعة", "ساعة"]],
  ["يتبعك أينما ذهبت ولا يأكل، شنو هو؟", ["الظل", "ظل"]],
  ["شيء تملكه لكن الناس يستخدمونه أكثر منك، شنو هو؟", ["الاسم", "اسم", "اسمك"]],
  ["شيء يمر بسرعة ولا يرجع أبداً، شنو هو؟", ["الوقت", "وقت", "الزمن"]]
];

const SHOP = [
  { name: "⚡ البرق", price: 150 },
  { name: "🧠 العبقري", price: 250 },
  { name: "🦁 أسد السودان", price: 300 },
  { name: "🐪 شيخ العرب", price: 400 },
  { name: "👑 ملك الألعاب", price: 500 }
];

const MARRY_LINES = [
  "وتفتحو مطعم فول في السوق 🍲",
  "وتسكنو في بيت جالوص تحت ضل النيمة 🌳",
  "والعزومة علينا كلنا، ما تنسونا 😂",
  "وأول طفل يطلع هلالابي والتاني مريخابي 🔴🔵",
  "والمهر جوال بصل وكيس عدس 😅",
  "وتعملو حفلة في الحوش لحدي الفجر 🎶",
  "وشهر العسل في الجزيرة أبا 🏝️",
  "وتشربو شاي بالنعناع كل عصرية ☕",
  "ويكون بيتكم أحلى بيت في الحلة 🏡",
  "وربنا يجعلها زيجة بركة ونصيب ❤️"
];

/* ================= أدوات ================= */

const cleanNum = v => String(v || "").split("@")[0].split(":")[0].replace(/\D/g, "");
const botNumber = sock => cleanNum(sock?.user?.id);
const save = () => { if (global.saveDB) global.saveDB(); };
const rand = arr => arr[Math.floor(Math.random() * arr.length)];
const tag = jid => "@" + cleanNum(jid);
const panel = (title, body) => `*⪩ ${title} ↯ •*\n${LINE}\n\n${body}\n\n${LINE}\n> ⦂ RICO BOT ╷`;

const normBase = s =>
  String(s || "")
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .trim();

const normAns = s => normBase(s).replace(/^ال/, "");

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function settingsOf(sock) {
  return (global.db && global.db.settings && global.db.settings[botNumber(sock)]) || {};
}

const say = (ctx, text, mentions = []) =>
  ctx.sock.sendMessage(ctx.jid, { text, mentions }, { quoted: ctx.msg });

function playerJid(ctx) {
  const k = ctx.msg.key || {};
  if (k.participant) return k.participant;
  return ctx.jid.endsWith("@g.us") ? `${ctx.sender}@s.whatsapp.net` : ctx.jid;
}

function getTarget(ctx) {
  const ci = ctx.msg.message?.extendedTextMessage?.contextInfo || {};
  return (ci.mentionedJid && ci.mentionedJid[0]) || ci.participant || playerJid(ctx);
}

/* ================= الرصيد والإحصائيات ================= */

function store(sock) {
  const root = (global.db.gameStats ||= {});
  return (root[botNumber(sock)] ||= {});
}

function userOf(sock, id, jid) {
  const u = (store(sock)[id] ||= { rc: 0, wins: 0, title: null, titles: [], jid });
  if (jid) u.jid = jid;
  return u;
}

/* ================= الجولات ================= */

const rounds = new Map(); // "bot|jid" -> round
const rkey = ctx => `${botNumber(ctx.sock)}|${ctx.jid}`;

function syncActive() {
  const set = (global.ricoGames instanceof Set ? global.ricoGames : (global.ricoGames = new Set()));
  set.clear();
  for (const r of rounds.values()) set.add(r.jid);
}

function endRound(key) {
  const r = rounds.get(key);
  if (!r) return;
  clearTimeout(r.timer);
  rounds.delete(key);
  syncActive();
}

function startRound(ctx, round) {
  const key = rkey(ctx);
  Object.assign(round, { key, jid: ctx.jid, sock: ctx.sock, done: false });
  round.timer = setTimeout(async () => {
    if (rounds.get(key) !== round || round.done) return;
    endRound(key);
    try {
      await round.sock.sendMessage(round.jid, {
        text: `⏰ انتهى الوقت ولا زول جاوب!\n✅ الإجابة: ${round.reveal}`
      });
    } catch {}
  }, round.seconds * 1000);
  if (round.timer.unref) round.timer.unref();
  rounds.set(key, round);
  syncActive();
}

// يرجع { correct, guess? } لو الرسالة محاولة إجابة، وإلا null
function evaluate(r, text) {
  const bare = String(text || "").trim().replace(PREFIX, "").trim();
  if (!bare) return null;

  if (r.type === "mc") {
    const m = /^(\d)/.exec(bare);
    if (m) {
      const i = Number(m[1]) - 1;
      return i >= 0 && i < r.options.length ? { correct: i === r.answer } : null;
    }
    const n = normBase(bare);
    const i = r.options.findIndex(o => normBase(o) === n);
    return i >= 0 ? { correct: i === r.answer } : null;
  }

  if (r.type === "text") {
    return r.answers.includes(normAns(bare)) ? { correct: true } : null;
  }

  if (r.type === "spaced") {
    const n = normBase(bare.replace(/[-_.،,]+/g, " "));
    return n === r.spaced ? { correct: true } : null;
  }

  if (r.type === "guess") {
    if (!/^\d{1,3}$/.test(bare)) return null;
    const g = Number(bare);
    return { correct: g === r.number, guess: g };
  }
  return null;
}

async function award(ctx, r) {
  r.done = true;
  endRound(r.key);

  const jid = playerJid(ctx);
  const u = userOf(ctx.sock, ctx.sender, jid);
  u.rc += r.prize;
  u.wins += 1;
  save();

  await say(
    ctx,
    `*ممتاز 🎉 لقد ربح ${tag(jid)} ${r.prize}RC*\n` +
      `✅ الإجابة: ${r.reveal}\n💰 رصيدك: ${u.rc} RC\n` +
      `اكتب .متجر واختر من القائمة 🛒`,
    [jid]
  );
}

/* ================= الألعاب ================= */

const emojiFlag = iso =>
  iso.toUpperCase().split("").map(c => String.fromCodePoint(127397 + c.charCodeAt(0))).join("");

async function playFlag(ctx) {
  const [name, iso] = rand(COUNTRIES);
  const others = shuffle(COUNTRIES.filter(c => c[0] !== name)).slice(0, 2).map(c => c[0]);
  const options = shuffle([name, ...others]);
  const answer = options.indexOf(name);

  startRound(ctx, {
    type: "mc", options, answer, reveal: name,
    prize: PRIZE.flag, seconds: TIME.flag
  });

  const list = options.map((o, i) => `.${i + 1} ⦂ ${o}`).join("\n");
  const caption =
    `*العلم 👆*\nاسم الدولة:\n${list}\n\n🏆 الجائزة: ${PRIZE.flag} RC ⏳ ${TIME.flag} ثانية`;

  try {
    await ctx.sock.sendMessage(
      ctx.jid,
      { image: { url: `https://flagcdn.com/w640/${iso}.png`, }, caption },
      { quoted: ctx.msg }
    );
  } catch {
    // لو الصورة ما اتحملت نرسل العلم كإيموجي
    await say(ctx, `${emojiFlag(iso)}\n\n${caption}`);
  }
}

async function playTafkeek(ctx) {
  const name = rand(NAMES);
  startRound(ctx, {
    type: "spaced", spaced: normBase(name).split("").join(" "), reveal: name.split("").join(" "),
    prize: PRIZE.tafkeek, seconds: TIME.tafkeek
  });
  await say(ctx, panel("تفكيك الاسم",
    `الاسم:\n*${name}*\n\nفكّكو حروف متفرقة بينها مسافات، مثال: م ح م د\n` +
    `أول زول يكتبو صاح يربح!\n\n🏆 الجائزة: ${PRIZE.tafkeek} RC ⏳ ${TIME.tafkeek} ثانية`));
}

async function playTarkeeb(ctx) {
  const name = rand(NAMES);
  const letters = name.split("");
  let mixed = shuffle(letters);
  for (let i = 0; i < 5 && mixed.join("") === name; i++) mixed = shuffle(letters);

  startRound(ctx, {
    type: "text", answers: [normAns(name)], reveal: name,
    prize: PRIZE.tarkeeb, seconds: TIME.tarkeeb
  });
  await say(ctx, panel("تركيب الاسم",
    `الحروف:\n*${mixed.join(" ")}*\n\nركّبو واكتب الاسم كامل.\n` +
    `أول زول يركّب يربح!\n\n🏆 الجائزة: ${PRIZE.tarkeeb} RC ⏳ ${TIME.tarkeeb} ثانية`));
}

async function playQuiz(ctx) {
  const [q, opts, ans] = rand(QUESTIONS);
  const correct = opts[ans];
  const options = shuffle(opts);

  startRound(ctx, {
    type: "mc", options, answer: options.indexOf(correct), reveal: correct,
    prize: PRIZE.quiz, seconds: TIME.quiz
  });
  const list = options.map((o, i) => `.${i + 1} ⦂ ${o}`).join("\n");
  await say(ctx, panel("سؤال ثقافي",
    `${q}\n\n${list}\n\n🏆 الجائزة: ${PRIZE.quiz} RC ⏳ ${TIME.quiz} ثانية`));
}

async function playRiddle(ctx) {
  const [q, answers] = rand(RIDDLES);
  startRound(ctx, {
    type: "text", answers: answers.map(normAns), reveal: answers[0],
    prize: PRIZE.riddle, seconds: TIME.riddle
  });
  await say(ctx, panel("لغز",
    `${q}\n\nاكتب إجابتك!\n\n🏆 الجائزة: ${PRIZE.riddle} RC ⏳ ${TIME.riddle} ثانية`));
}

async function playGuess(ctx) {
  const number = 1 + Math.floor(Math.random() * 50);
  startRound(ctx, {
    type: "guess", number, reveal: String(number),
    prize: PRIZE.guess, seconds: TIME.guess
  });
  await say(ctx, panel("لعبة التخمين",
    `فكرت في رقم من 1 لـ 50 🤔\nاكتب تخمينك، وبقول ليك أعلى ولا أقل.\n\n` +
    `🏆 الجائزة: ${PRIZE.guess} RC ⏳ ${TIME.guess} ثانية`));
}

/* ================= التسلية: تقييم وزواج ================= */

const sleepMs = ms => new Promise(r => setTimeout(r, ms));

// نفس الرسالة بتتعدل خطوة خطوة لحد ما توصل 100%، وبعدين النتيجة كلها في نفس الرسالة
const loadingFrame = (title, p) => {
  const filled = Math.round(p / 10);
  return `${title}\n${"▰".repeat(filled)}${"▱".repeat(10 - filled)} ${p}%`;
};

async function editMsg(ctx, key, text, mentions) {
  try {
    await ctx.sock.sendMessage(ctx.jid, { text, mentions, edit: key });
    return true;
  } catch (e) {
    console.error("GAME EDIT ERROR", e.message);
    return false;
  }
}

// بتشتغل في حوالي 65 ثانية: 10 تعديلات، وآخر تعديل هو النتيجة
async function animateThenShow(ctx, title, finalText, mentions = []) {
  let sent = null;
  try {
    sent = await ctx.sock.sendMessage(ctx.jid, { text: loadingFrame(title, 0), mentions }, { quoted: ctx.msg });
  } catch (e) {
    console.error("GAME SEND ERROR", e.message);
  }
  const key = sent?.key;
  if (!key) return say(ctx, finalText, mentions);

  for (let p = 10; p <= 90; p += 10) {
    await sleepMs(6500);
    await editMsg(ctx, key, loadingFrame(title, p), mentions);
  }
  await sleepMs(6500);
  if (!(await editMsg(ctx, key, finalText, mentions))) return say(ctx, finalText, mentions);
}

async function playRate(ctx) {
  const target = getTarget(ctx);
  const male = Math.floor(Math.random() * 101);
  const female = 100 - male;
  const [on, off] = rand([["🟥", "⬜"], ["▰", "▱"]]);

  const m = Math.round(male / 10);
  const f = 10 - m;
  const maleBar = on.repeat(m) + off.repeat(10 - m);
  const femaleBar = off.repeat(10 - f) + on.repeat(f);

  await animateThenShow(ctx, "جاري التقييم 📊",
    `*⪩ تقييم ${tag(target)} ↯ •*\n${LINE}\n\n` +
    `مـعدل الـذڪـورة ${male}%\n${maleBar}\n\n` +
    `مـعدل الانـــوثـة ${female}%\n${femaleBar}\n\n` +
    `مـلاحظة يا جماعة نحن نلعب بس 🦧`,
    [target]);
}

async function playMarry(ctx) {
  if (!ctx.jid.endsWith("@g.us")) return ctx.reply("لعبة الزواج في القروبات بس 👥");

  let meta;
  try { meta = await ctx.sock.groupMetadata(ctx.jid); } catch { meta = null; }
  const me = [botNumber(ctx.sock), cleanNum(ctx.sock.user?.lid)];
  const members = (meta?.participants || []).map(p => p.id).filter(id => id && !me.includes(cleanNum(id)));
  if (members.length < 2) return ctx.reply("القروب محتاج عضوين على الأقل.");

  const [bride, groom] = shuffle(members);
  await animateThenShow(ctx, "جاري البحث عن الزوجين 💍",
    `*⪩ مراسم الزواج 💍 ↯ •*\n${LINE}\n\n` +
    `العـروس 👰\n${tag(bride)}\n\nالعـريس 🤵\n${tag(groom)}\n\n${LINE}\n` +
    `مبـروك لـيكو ان شاء الله تولدو 100طفل 👶\n${rand(MARRY_LINES)}`,
    [bride, groom]);
}

/* ================= الرصيد والمتجر ================= */

async function showProfile(ctx) {
  const u = userOf(ctx.sock, ctx.sender, playerJid(ctx));
  await ctx.reply(panel("رصيدك",
    `💰 الرصيد: ${u.rc} RC\n🏆 مرات الفوز: ${u.wins}\n` +
    `🎖️ اللقب: ${u.title || "ما عندك لقب بعد"}\n\nاكتب .متجر عشان تشتري لقب 🛒`));
}

async function showTop(ctx) {
  const list = Object.values(store(ctx.sock))
    .filter(u => u.rc > 0)
    .sort((a, b) => b.rc - a.rc)
    .slice(0, 10);

  if (!list.length) return ctx.reply("ما في لاعبين لسه، ابدأ لعبة واربح أول RC 🎮");

  const lines = list.map((u, i) =>
    `⦑ ${i + 1} ⦒ ⦂ ${tag(u.jid)}${u.title ? " " + u.title : ""} — ${u.rc} RC`);
  await say(ctx, panel("المتصدرين 🏆", lines.join("\n")), list.map(u => u.jid));
}

async function showShop(ctx) {
  const list = SHOP.map((it, i) => `⦑ ${i + 1} ⦒ ⦂ ${it.name} — ${it.price} RC`).join("\n");
  await ctx.reply(panel("متجر RICO 🛒", `${list}\n\nللشراء اكتب: .شراء رقم\nمثال: .شراء 2`));
}

async function buyItem(ctx, arg) {
  const n = parseInt(arg, 10);
  const item = SHOP[n - 1];
  if (!item) return ctx.reply("اكتب رقم من القائمة، مثال: .شراء 2\n(.متجر عشان تشوف القائمة)");

  const u = userOf(ctx.sock, ctx.sender, playerJid(ctx));
  if (u.titles.includes(item.name)) {
    u.title = item.name;
    save();
    return ctx.reply(`🎖️ لقب ${item.name} عندك أصلاً، وتم تفعيلو.`);
  }
  if (u.rc < item.price) {
    return ctx.reply(`رصيدك ما كفاية 😅\nمحتاج ${item.price} RC وعندك ${u.rc} RC.`);
  }

  u.rc -= item.price;
  u.titles.push(item.name);
  u.title = item.name;
  save();
  await ctx.reply(`✅ مبروك! اشتريت لقب ${item.name}\n💰 رصيدك الآن: ${u.rc} RC`);
}

/* ================= القائمة والأوامر ================= */

function gamesMenu() {
  return panel("قسم الألعاب 🎮",
    `⦂ .علم ⦂ خمّن اسم الدولة من علمها\n` +
    `⦂ .تفكيك ⦂ فكّك اسم شخصية مشهورة\n` +
    `⦂ .تركيب ⦂ ركّب الاسم من الحروف\n` +
    `⦂ .سؤال ⦂ أسئلة ثقافية\n` +
    `⦂ .لغز ⦂ ألغاز\n` +
    `⦂ .تخمين ⦂ خمّن الرقم\n` +
    `⦂ .تقييم @زول ⦂ تقييم للتسلية\n` +
    `⦂ .زواج ⦂ البوت يزوّج اتنين من القروب\n` +
    `⦂ .نقاط ⦂ رصيدك\n` +
    `⦂ .متصدرين ⦂ أغنى اللاعبين\n` +
    `⦂ .متجر ⦂ اشترِ ألقاب بالـ RC`);
}

async function isGroupAdmin(ctx) {
  try {
    const meta = await ctx.sock.groupMetadata(ctx.jid);
    const ids = [ctx.sender, cleanNum(ctx.msg.key.participant), cleanNum(ctx.msg.key.participantAlt)].filter(Boolean);
    return (meta.participants || []).some(p =>
      p.admin && [p.id, p.jid, p.lid, p.phoneNumber].filter(Boolean).map(cleanNum).some(x => ids.includes(x)));
  } catch {
    return false;
  }
}

const normAr = s => String(s || "").replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي");

const PLAY = {
  "علم": playFlag,
  "تفكيك": playTafkeek,
  "تفيكك": playTafkeek,
  "تركيب": playTarkeeb,
  "سؤال": playQuiz,
  "لغز": playRiddle,
  "تخمين": playGuess
};

const OTHER = new Set(["العاب", "تقييم", "زواج", "نقاط", "رصيدي", "متصدرين", "متجر", "شراء", "انهاء"]);

function parse(text) {
  const t = String(text || "").trim();
  if (!PREFIX.test(t)) return null;
  const [first, ...rest] = normAr(t.slice(1).trim()).split(/\s+/);
  if (!first) return null;
  if (!(first in PLAY) && !OTHER.has(first)) return null;
  return { cmd: first, arg: rest.join(" ") };
}

async function handleCommand(ctx, p) {
  const key = rkey(ctx);

  if (p.cmd === "العاب") return ctx.reply(gamesMenu());
  if (p.cmd === "تقييم") return playRate(ctx);
  if (p.cmd === "زواج") return playMarry(ctx);
  if (p.cmd === "نقاط" || p.cmd === "رصيدي") return showProfile(ctx);
  if (p.cmd === "متصدرين") return showTop(ctx);
  if (p.cmd === "متجر") return showShop(ctx);
  if (p.cmd === "شراء") return buyItem(ctx, p.arg);

  if (p.cmd === "انهاء") {
    const r = rounds.get(key);
    if (!r) return ctx.reply("ما في جولة شغالة الآن.");
    const allowed = !ctx.jid.endsWith("@g.us") || ctx.isAdmin || (await isGroupAdmin(ctx));
    if (!allowed) return ctx.reply("إنهاء الجولة للأدمن بس 🔒");
    endRound(key);
    return ctx.reply(`🛑 تم إنهاء الجولة.\n✅ الإجابة كانت: ${r.reveal}`);
  }

  // ألعاب الجولات
  if (rounds.has(key)) {
    return ctx.reply("في جولة شغالة في المحادثة دي 🎯 جاوب عليها أول، أو الأدمن يكتب .انهاء");
  }
  await PLAY[p.cmd](ctx);
}

/* ================= الإضافة ================= */

module.exports = {
  name: "games",
  category: "games",

  // للعرض في قائمة .اوامر
  commands: [
    "العاب", "علم", "تفكيك", "تركيب", "سؤال", "لغز", "تخمين",
    "تقييم", "زواج", "نقاط", "متصدرين", "متجر", "شراء"
  ],

  match(text, ctx) {
    if (settingsOf(ctx.sock).mode === "private" && !ctx.isAdmin) return false;
    if (parse(text)) return true;

    const r = rounds.get(rkey(ctx));
    return !!(r && !r.done && evaluate(r, text));
  },

  async run(ctx) {
    try {
      const p = parse(ctx.text);
      if (p) return await handleCommand(ctx, p);

      const r = rounds.get(rkey(ctx));
      if (!r || r.done) return;

      const res = evaluate(r, ctx.text);
      if (!res) return;

      if (res.correct) return await award(ctx, r);

      // التخمين: نلمّح أعلى ولا أقل
      if (r.type === "guess") {
        await ctx.reply(res.guess < r.number ? "⬆️ أعلى من كدا" : "⬇️ أقل من كدا");
      }
    } catch (e) {
      console.error("GAMES ERROR", e.message);
      await ctx.reply("حصل خطأ في اللعبة، جرب تاني.").catch(() => {});
    }
  }
};
