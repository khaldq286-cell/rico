// plugins/logo.js — قسم اللوجو في RICO BOT
//
// الأوامر:
//   .لوجو                          → يعرض شعار RICO BOT + طريقة الاستخدام
//   .لوجو كلاود اسم [وصف]          → تصميم بواسطة Claude (SVG ويتحول لصورة)
//   .لوجو شات جي بي تي اسم [وصف]   → تصميم بواسطة ChatGPT
//   .لوجو جمناي اسم [وصف]          → تصميم بواسطة Gemini
//   .لوجو مجاني اسم [وصف]          → تصميم من مولد مجاني (من غير مفتاح)
//
// المتغيرات (كلها اختيارية، اللي ما اتضاف بيتعطل بس):
//   ANTHROPIC_API_KEY          → لـ كلاود (+ AI_MODEL)
//   OPENAI_API_KEY             → لـ شات جي بي تي (+ OPENAI_IMAGE_MODEL، الافتراضي gpt-image-1)
//   GEMINI_API_KEY             → لـ جمناي (+ GEMINI_IMAGE_MODEL، الافتراضي gemini-2.5-flash-image)
//   LOGO_URL                   → رابط صورة شعار البوت (بديل لملف plugins/assets/logo.png)
//
// كلاود بيحتاج مكتبة sharp لتحويل SVG لصورة:  npm i sharp
// صورة البوت بتقدر تتغير من الإعدادات لاحقاً: db.settings[رقم البوت].logo (مسار أو رابط).

const fs = require("fs");
const path = require("path");

const LOCAL_LOGO = path.join(__dirname, "assets", "logo.png");
const CLAUDE_MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
const OPENAI_MODEL = process.env.OPENAI_IMAGE_MODEL || "gpt-image-1";
const GEMINI_MODEL = process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image";
const CMD_RE = /^[.!\/#](?:لوجو|لوغو|logo)(?=\s|$)/i;
const COOLDOWN_MS = 30 * 1000;
const TIMEOUT_MS = 90 * 1000;
const LINE = "── ⋅ ⋅ ── 🪻 ── ⋅ ⋅ ──";

/* ================= أدوات ================= */

const cleanNum = v => String(v || "").split("@")[0].split(":")[0].replace(/\D/g, "");
const normAr = s => String(s || "").replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي");
const botNumber = sock => cleanNum(sock?.user?.id);

function settingsOf(sock) {
  return (global.db && global.db.settings && global.db.settings[botNumber(sock)]) || {};
}

const panel = (title, body) => `*⪩ ${title} ↯ •*\n${LINE}\n\n${body}\n\n${LINE}\n> ⦂ RICO BOT ╷`;

async function fetchBuffer(url, opts = {}) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

function buildPrompt(name, desc) {
  return (
    `Professional logo design for "${name}". ` +
    `${desc ? "Style and ideas: " + desc + ". " : "Modern, minimal and memorable. "}` +
    `Vector-style flat logo, centered on a clean plain background, strong shapes, ` +
    `balanced colors, no mockups, no watermark.`
  );
}

/* ================= مزودو التصميم ================= */

// كلاود: بيرسم SVG وبعدين نحولو لصورة PNG
async function viaClaude(name, desc) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("NO_KEY");

  let sharp;
  try { sharp = require("sharp"); } catch { throw new Error("NO_SHARP"); }

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 3500,
      system:
        "You are a professional logo designer. Reply with ONE complete SVG only, no explanation, no markdown fences. " +
        'Use viewBox="0 0 1024 1024", a solid or gradient background rect, simple strong shapes, ' +
        "and use only basic system fonts (Arial, sans-serif) for any text. No external images or links.",
      messages: [{ role: "user", content: buildPrompt(name, desc) }]
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });

  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || "api error");

  const raw = (d.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  const m = raw.match(/<svg[\s\S]*<\/svg>/i);
  if (!m) throw new Error("NO_SVG");

  // نشيل أي سكربتات أو روابط خارجية احتياطاً
  const svg = m[0]
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/\son\w+="[^"]*"/gi, "")
    .replace(/(?:xlink:)?href="(?!#)[^"]*"/gi, "");

  return sharp(Buffer.from(svg)).resize(1024, 1024).png().toBuffer();
}

async function viaChatGPT(name, desc) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("NO_KEY");

  const r = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: OPENAI_MODEL, prompt: buildPrompt(name, desc), size: "1024x1024", n: 1 }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });

  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || "api error");

  const item = d.data?.[0];
  if (item?.b64_json) return Buffer.from(item.b64_json, "base64");
  if (item?.url) return fetchBuffer(item.url);
  throw new Error("NO_IMAGE");
}

async function viaGemini(name, desc) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("NO_KEY");

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ parts: [{ text: buildPrompt(name, desc) }] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"] }
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });

  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || "api error");

  const parts = d.candidates?.[0]?.content?.parts || [];
  const img = parts.find(p => (p.inlineData || p.inline_data)?.data);
  const data = (img?.inlineData || img?.inline_data)?.data;
  if (!data) throw new Error("NO_IMAGE");
  return Buffer.from(data, "base64");
}

// مولد مجاني من غير مفتاح
async function viaFree(name, desc) {
  const prompt = encodeURIComponent(buildPrompt(name, desc));
  const seed = Math.floor(Math.random() * 1e9);
  return fetchBuffer(
    `https://image.pollinations.ai/prompt/${prompt}?width=1024&height=1024&nologo=true&seed=${seed}`
  );
}

const PROVIDERS = [
  { key: "claude", label: "كلاود", re: /^(?:كلاود|claude)(?=\s|$)/i, run: viaClaude },
  { key: "chatgpt", label: "شات جي بي تي", re: /^(?:شات جي بي تي|شات|chatgpt|gpt)(?=\s|$)/i, run: viaChatGPT },
  { key: "gemini", label: "جمناي", re: /^(?:جمناي|جيمناي|جيميناي|gemini)(?=\s|$)/i, run: viaGemini },
  { key: "free", label: "مجاني", re: /^(?:مجاني|free)(?=\s|$)/i, run: viaFree }
];

/* ================= شعار البوت ================= */

function botLogoSource(sock) {
  const custom = settingsOf(sock).logo || process.env.LOGO_URL;
  if (custom) {
    if (/^https?:\/\//i.test(custom)) return { url: custom };
    if (fs.existsSync(custom)) return fs.readFileSync(custom);
  }
  if (fs.existsSync(LOCAL_LOGO)) return fs.readFileSync(LOCAL_LOGO);
  return null;
}

function usage() {
  return panel("RICO BOT ⦂ لوجو",
    "صمم لوجو لمشروعك أو اسمك 🎨\n\n" +
    "⦂ .لوجو كلاود اسم [وصف]\n" +
    "⦂ .لوجو شات جي بي تي اسم [وصف]\n" +
    "⦂ .لوجو جمناي اسم [وصف]\n" +
    "⦂ .لوجو مجاني اسم [وصف]\n\n" +
    "مثال: .لوجو مجاني الصقر لونه ذهبي وأسود"
  );
}

/* ================= الإضافة ================= */

const cooldown = new Map();

module.exports = {
  name: "logo",
  category: "logo",
  commands: ["لوجو"], // للعرض في القائمة

  match: text => CMD_RE.test(String(text || "").trim()),

  async run(ctx) {
    if (settingsOf(ctx.sock).mode === "private" && !ctx.isAdmin) return;

    const arg = String(ctx.text).trim().replace(CMD_RE, "").trim();

    // .لوجو بدون كلام: شعار البوت
    if (!arg) {
      const src = botLogoSource(ctx.sock);
      const caption = usage();
      if (src) {
        return ctx.sock.sendMessage(
          ctx.jid,
          { image: src, caption },
          { quoted: ctx.msg }
        );
      }
      return ctx.reply(caption);
    }

    const body = normAr(arg);
    const provider = PROVIDERS.find(p => p.re.test(body));
    if (!provider) return ctx.reply(usage());

    const rest = arg.slice(body.match(provider.re)[0].length).trim();
    const [name, ...descWords] = rest.split(/\s+/);
    if (!name) return ctx.reply(`اكتب اسم اللوجو بعد الأمر، مثال:\n.لوجو ${provider.label} الصقر`);

    const now = Date.now();
    const last = cooldown.get(ctx.sender) || 0;
    if (now - last < COOLDOWN_MS) {
      const wait = Math.ceil((COOLDOWN_MS - (now - last)) / 1000);
      return ctx.reply(`استنى ${wait} ثانية وجرب تاني ⏳`);
    }
    cooldown.set(ctx.sender, now);
    if (cooldown.size > 2000) cooldown.clear();

    await ctx.reply(`🎨 ثواني بصمم ليك لوجو *${name}* بواسطة ${provider.label} ...`);

    try {
      const image = await provider.run(name.slice(0, 40), descWords.join(" ").slice(0, 200));
      await ctx.sock.sendMessage(
        ctx.jid,
        { image, caption: `🎨 لوجو *${name}* ⦂ ${provider.label}\n> ⦂ RICO BOT ╷` },
        { quoted: ctx.msg }
      );
    } catch (e) {
      cooldown.delete(ctx.sender);
      console.error("LOGO ERROR", provider.key, e.message);

      let msg = "تعذر تصميم اللوجو الآن، جرب مرة تانية أو جرب مزود تاني 🙏";
      if (e.message === "NO_KEY") msg = `${provider.label} غير مفعل حالياً، جرب .لوجو مجاني`;
      if (e.message === "NO_SHARP") msg = "تصميم كلاود محتاج مكتبة sharp في السيرفر، جرب .لوجو مجاني";
      await ctx.reply(msg);
    }
  }
};
