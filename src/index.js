const express = require("express");
const line = require("@line/bot-sdk");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const required = ["LINE_CHANNEL_ACCESS_TOKEN", "LINE_CHANNEL_SECRET", "SUPABASE_URL", "SUPABASE_SECRET_KEY"];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

const config = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};
const client = new line.messagingApi.MessagingApiClient({ channelAccessToken: config.channelAccessToken });
const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const LOG_FILE = path.join(DATA_DIR, "events.jsonl");
const ADMIN_IDS = new Set((process.env.ADMIN_USER_IDS || "").split(",").map(x => x.trim()).filter(Boolean));
const SPAM_WINDOW_MS = Number(process.env.SPAM_WINDOW_MS || 10000);
const SPAM_LIMIT = Number(process.env.SPAM_LIMIT || 5);
const WARN_LIMIT = Number(process.env.WARN_LIMIT || 3);
const LINK_BLOCK = (process.env.LINK_BLOCK || "true").toLowerCase() === "true";
const SUPABASE_URL = process.env.SUPABASE_URL.replace(/\/$/, "");
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

fs.mkdirSync(DATA_DIR, { recursive: true });

function emptyState() {
  return { groups: {}, recent: {}, warnings: {}, notified: {} };
}
function normalizeState(data) {
  return { groups: data?.groups || {}, recent: data?.recent || {}, warnings: data?.warnings || {}, notified: data?.notified || {} };
}
function loadLocalState() {
  try { return normalizeState(JSON.parse(fs.readFileSync(STATE_FILE, "utf8"))); }
  catch { return emptyState(); }
}
let state = emptyState();

async function supabaseRequest(method, body) {
  const url = `${SUPABASE_URL}/rest/v1/ozone_state${method === "GET" ? "?id=eq.main&select=data" : "?on_conflict=id"}`;
  const response = await fetch(url, {
    method,
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
      "Content-Type": "application/json",
      ...(method === "POST" ? { Prefer: "resolution=merge-duplicates,return=minimal" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`Supabase ${method} failed (${response.status}): ${await response.text()}`);
  return method === "GET" ? response.json() : null;
}
async function loadState() {
  const rows = await supabaseRequest("GET");
  if (Array.isArray(rows) && rows.length) state = normalizeState(rows[0].data);
  else {
    state = loadLocalState();
    await supabaseRequest("POST", [{ id: "main", data: state, updated_at: new Date().toISOString() }]);
  }
  console.log("State loaded from Supabase");
}
async function saveState() {
  const tmp = STATE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
  await supabaseRequest("POST", [{ id: "main", data: state, updated_at: new Date().toISOString() }]);
}
function groupState(groupId) {
  if (!state.groups[groupId]) state.groups[groupId] = { enabled: true, blockedWords: ["เครดิตฟรี", "เว็บพนัน", "รับโปรโมท"] };
  if (!Array.isArray(state.groups[groupId].blockedWords)) state.groups[groupId].blockedWords = [];
  if (typeof state.groups[groupId].enabled !== "boolean") state.groups[groupId].enabled = true;
  return state.groups[groupId];
}
function logEvent(event) {
  const row = { at: new Date().toISOString(), ...event };
  fs.appendFileSync(LOG_FILE, JSON.stringify(row) + "\n");
  console.log(JSON.stringify(row));
}
function isAdmin(userId) { return ADMIN_IDS.has(userId); }
function hasUrl(text) { return /(https?:\/\/|www\.|line\.me\/|t\.me\/|bit\.ly\/)/i.test(text); }
function normalize(text) { return (text || "").toLowerCase().replace(/\s+/g, " ").trim(); }
async function reply(replyToken, text) {
  if (!replyToken) return;
  try { await client.replyMessage({ replyToken, messages: [{ type: "text", text }] }); }
  catch (e) { console.error("Reply failed:", e.message); }
}
async function push(groupId, text) {
  try { await client.pushMessage({ to: groupId, messages: [{ type: "text", text }] }); }
  catch (e) { console.error("Push failed:", e.message); }
}

async function handleMessage(event) {
  const { groupId, userId } = event.source || {};
  const message = event.message || {};
  if (!groupId || !userId || message.type !== "text") return;
  const text = message.text || "";
  const cmd = text.trim();
  const gs = groupState(groupId);

  if (cmd === "!myid") return reply(event.replyToken, `LINE User ID ของคุณ: ${userId}`);
  if (cmd.startsWith("!")) {
    if (!isAdmin(userId)) return reply(event.replyToken, "คำสั่งนี้สำหรับผู้ดูแลระบบเท่านั้น");
    const [action, ...args] = cmd.slice(1).split(/\s+/);
    const value = args.join(" ").trim();
    if (action === "guard") {
      if (value === "on") gs.enabled = true;
      else if (value === "off") gs.enabled = false;
      else return reply(event.replyToken, "วิธีใช้: !guard on หรือ !guard off");
      await saveState(); logEvent({ type: "guard", groupId, userId, enabled: gs.enabled });
      return reply(event.replyToken, `ระบบป้องกัน${gs.enabled ? "เปิด" : "ปิด"}แล้ว`);
    }
    if (action === "status") return reply(event.replyToken, `สถานะ: ${gs.enabled ? "เปิด" : "ปิด"}\nกรองลิงก์: ${LINK_BLOCK ? "เปิด" : "ปิด"}\nคำต้องห้าม: ${gs.blockedWords.join(", ") || "ไม่มี"}\nคำสั่ง: !guard on/off, !bad add/remove, !warnings, !resetwarn USER_ID, !log, !myid`);
    if (action === "bad" && args[0] === "add") {
      const word = args.slice(1).join(" ").trim();
      if (!word) return reply(event.replyToken, "วิธีใช้: !bad add คำ");
      if (!gs.blockedWords.includes(word)) gs.blockedWords.push(word);
      await saveState(); return reply(event.replyToken, `เพิ่มคำต้องห้าม: ${word}`);
    }
    if (action === "bad" && args[0] === "remove") {
      const word = args.slice(1).join(" ").trim();
      if (!word) return reply(event.replyToken, "วิธีใช้: !bad remove คำ");
      gs.blockedWords = gs.blockedWords.filter(w => w !== word);
      await saveState(); return reply(event.replyToken, `นำคำออกจากรายการ: ${word}`);
    }
    if (action === "warnings") {
      const prefix = `${groupId}:`;
      const rows = Object.entries(state.warnings)
        .filter(([key, count]) => key.startsWith(prefix) && Number(count) > 0)
        .map(([key, count]) => ({ userId: key.slice(prefix.length), count: Number(count) }))
        .sort((a, b) => b.count - a.count);
      const summary = rows.slice(0, 15).map((x, i) => `${i + 1}. ${x.userId} — ${x.count} ครั้ง`).join("\n");
      return reply(event.replyToken, rows.length ? `รายการคำเตือนในกลุ่มนี้ (${rows.length} คน)\\n${summary}${rows.length > 15 ? "\\nแสดง 15 รายการแรก" : ""}` : "ยังไม่มีสมาชิกที่ได้รับคำเตือนในกลุ่มนี้");
    }
    if (action === "resetwarn") {
      const targetUserId = args[0];
      if (!targetUserId) return reply(event.replyToken, "วิธีใช้: !resetwarn LINE_USER_ID");
      const targetKey = `${groupId}:${targetUserId}`;
      const previousCount = Number(state.warnings[targetKey] || 0);
      delete state.warnings[targetKey];
      delete state.notified[targetKey];
      await saveState();
      logEvent({ type: "warning_reset", groupId, userId, targetUserId, previousCount });
      return reply(event.replyToken, `ล้างคำเตือนของ ${targetUserId} แล้ว (เดิม ${previousCount} ครั้ง)`);
    }
    if (action === "log") {
      let rows = [];
      try { rows = fs.readFileSync(LOG_FILE, "utf8").split("\\n").filter(Boolean).slice(-8); } catch {}
      const summary = rows.map(r => {
        const x = JSON.parse(r);
        const detail = x.reason || (x.enabled === undefined ? "" : `guard ${x.enabled ? "on" : "off"}`) || (x.targetUserId ? `ล้างคำเตือน ${x.targetUserId} (${x.previousCount || 0})` : "");
        return `${x.at} | ${x.type || "event"} | ${x.userId || "-"} | ${detail}`;
      }).join("\\n");
      return reply(event.replyToken, summary || "ยังไม่มีบันทึกเหตุการณ์");
    }
    return reply(event.replyToken, "คำสั่งไม่ถูกต้อง พิมพ์ !status เพื่อดูคำสั่ง");
  }
  if (!gs.enabled) return;

  const now = Date.now();
  const key = `${groupId}:${userId}`;
  const recent = (state.recent[key] || []).filter(t => now - t < SPAM_WINDOW_MS);
  recent.push(now); state.recent[key] = recent;
  let reason = LINK_BLOCK && hasUrl(text) ? "พบลิงก์" : "";
  const normalized = normalize(text);
  const forbidden = gs.blockedWords.find(w => normalized.includes(normalize(w)));
  if (!reason && forbidden) reason = `พบคำต้องห้าม: ${forbidden}`;
  if (!reason && recent.length >= SPAM_LIMIT) reason = "ส่งข้อความถี่เกินกำหนด";

  if (reason) {
    state.warnings[key] = (state.warnings[key] || 0) + 1;
    const count = state.warnings[key];
    await saveState(); logEvent({ type: "moderation", groupId, userId, reason, warningCount: count, message: text.slice(0, 300) });
    await reply(event.replyToken, `⚠️ ตรวจพบพฤติกรรมที่อาจผิดกฎ (${reason})\nเตือนครั้งที่ ${count}\nกรุณาปฏิบัติตามกฎของกลุ่ม`);
    if (count >= WARN_LIMIT && !state.notified[key]) {
      state.notified[key] = true; await saveState();
      await push(groupId, `แจ้งผู้ดูแล: สมาชิกมีการแจ้งเตือนครบ ${count} ครั้ง\\nLINE User ID: ${userId}\\nกรุณาตรวจสอบด้วยตนเอง หากจัดการแล้วสามารถใช้ !resetwarn ${userId} เพื่อล้างคำเตือน`);
    }
  } else await saveState();
}

async function handleEvent(event) {
  try {
    if (event.type === "message") await handleMessage(event);
    else if (event.type === "join" && event.source?.groupId) {
      groupState(event.source.groupId); await saveState(); logEvent({ type: "bot_joined", groupId: event.source.groupId });
      await reply(event.replyToken, "สวัสดีครับ ฉันคือ LINE GROUP GUARDIAN\nระบบป้องกันกลุ่มพร้อมทำงาน\nผู้ดูแลใช้ !status เพื่อตรวจสอบสถานะ");
    }
  } catch (e) { console.error("Event handling error:", e); }
}

app.get("/", (_req, res) => res.status(200).send("LINE Group Guardian is running"));
app.get("/health", (_req, res) => res.status(200).json({ ok: true, service: "line-group-guardian" }));

// Keep the request body raw until LINE signature validation has completed.
app.post("/webhook", express.raw({ type: "application/json" }), (req, res) => {
  const signature = req.get("x-line-signature");
  if (!signature || !Buffer.isBuffer(req.body)) return res.status(400).send("Invalid webhook request");
  const expected = crypto.createHmac("sha256", config.channelSecret).update(req.body).digest("base64");
  const a = Buffer.from(expected, "utf8"); const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    console.error("SignatureValidationFailed: check LINE_CHANNEL_SECRET and webhook configuration");
    return res.status(401).send("Invalid signature");
  }
  let body;
  try { body = JSON.parse(req.body.toString("utf8")); }
  catch { return res.status(400).send("Invalid JSON"); }
  res.status(200).end();
  for (const event of body.events || []) void handleEvent(event);
});

loadState().then(() => {
  app.listen(PORT, () => console.log(`LINE Group Guardian listening on ${PORT}`));
}).catch(error => {
  console.error("Failed to initialize persistent Supabase state:", error);
  process.exit(1);
});
