// ============ database/database.js — RICO BOT ============
// قاعدة بيانات بسيطة في ملف JSON واحد (db.json)
// المكان: DATA_DIR/db.json (ولو DATA_DIR مش محدد: جذر المشروع)

const fs = require("fs");
const path = require("path");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..");
const DB_FILE = path.join(DATA_DIR, "db.json");
const TMP_FILE = DB_FILE + ".tmp";

const defaults = () => ({
  installLimit: Number(process.env.INSTALL_LIMIT) || 50, // أقصى عدد تنصيبات
  installAdjust: 0,          // زيادة/نقصان من لوحة المطور
  maintenance: false,
  totalConnections: 0,
  failedConnections: 0,
  commands: {},
  bannedUsers: [],
  announcements: [],
  support: [],
  groups: {},
  users: {},
  welcomed: [],
  channelJid: null
});

function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });

  let saved = {};
  for (const file of [DB_FILE, TMP_FILE]) {
    try {
      if (fs.existsSync(file)) {
        saved = JSON.parse(fs.readFileSync(file, "utf8"));
        break;
      }
    } catch (e) {
      console.error("DB LOAD ERROR", path.basename(file), e.message);
    }
  }

  return { ...defaults(), ...saved };
}

function save(db) {
  // نكتب في ملف مؤقت وبعدين نبدّل، عشان الملف ما يتلف لو السيرفر وقف وسط الكتابة
  fs.writeFileSync(TMP_FILE, JSON.stringify(db));
  fs.renameSync(TMP_FILE, DB_FILE);
}

module.exports = { load, save };
