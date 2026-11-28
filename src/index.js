// Telegram File Uploader Bot — Cloudflare Workers
// A production-grade Telegram file-delivery bot: forced channel
// membership, deep-link file delivery, per-message auto-delete,
// exact rate limiting with Durable Objects, admin moderation,
// broadcast, and multi-account failover sync.
//
// Secrets are never committed. Set them with wrangler:
//   npx wrangler secret put BOT_TOKEN
//   npx wrangler secret put WEBHOOK_SECRET
// Env vars (wrangler.toml [vars]):
//   CHANNEL_USERNAMES — comma-separated channel usernames, without @
//   ADMIN_IDS         — comma-separated Telegram user ids of bot admins
//   BACKUP_WORKER_URL — optional URL of a standby worker for KV sync
//
// Auto-delete, exactly 61 seconds after sending:
// each sent file gets its own Durable Object alarm. No idle polling,
// no every-minute sweep. The alarm wakes only for that one message,
// 61 seconds after it was sent, and deletes it. No warning message is
// sent on delivery; the redownload button is sent by the alarm only
// after the file is deleted (and only once per delivery, by the last
// file's alarm).
// KV binding:
//   FILES — KV namespace: key `file:<code>` ->
//           { files: [{file_id, file_name, size}], title,
//             uploaded_at: ms epoch, updated_at: ms epoch }

const BOT_USERNAME = "your-bot-username"; // set to your bot username, without @
const DELETE_MS = 61000;
const NEWEST_COUNT = 8;
const RL_MAX = 120; // max requests in the window before mute
const RL_WINDOW_MS = 4 * 60 * 1000; // 4 minutes, sliding window
const MUTE_MS = 2 * 60 * 1000; // 2 minutes of silence
const MUTEHIST_WINDOW_MS = 10 * 60 * 1000; // 10 minutes: 2 mutes inside = permanent mute

function channelList(env) {
  return String(env.CHANNEL_USERNAMES || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Forces right-to-left (right-aligned) rendering: inserts U+200F
// (RIGHT-TO-LEFT MARK) at the start of the message and after every
// newline, so Telegram treats every line as an RTL paragraph.
function rtl(text) {
  return "\u200F" + text.replace(/\n/g, "\n\u200F");
}

function mainKeyboard() {
  return {
    keyboard: [[{ text: "جدیدترین ها 🎉" }]],
    resize_keyboard: true,
  };
}

function formatJalali(ts) {
  try {
    return new Intl.DateTimeFormat("fa-IR-u-ca-persian-nu-latn", {
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

function randomCode() {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => chars[b % chars.length]).join("");
}

async function syncToBackup(env, code, entry) {
  if (!env.BACKUP_WORKER_URL) return;
  try {
    await fetch(`${env.BACKUP_WORKER_URL}/sync?secret=${encodeURIComponent(env.WEBHOOK_SECRET || "")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry ? { code, entry } : { code, delete: true }),
    });
  } catch {}
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

// Returns the list of channels the user has NOT joined yet.
async function getMissingChannels(env, userId) {
  const missing = [];
  for (const ch of channelList(env)) {
    try {
      const j = await tg(env, "getChatMember", { chat_id: `@${ch}`, user_id: userId });
      if (!j.ok) {
        missing.push(ch);
        continue;
      }
      const s = j.result?.status;
      if (!(s === "member" || s === "administrator" || s === "creator")) missing.push(ch);
    } catch {
      missing.push(ch);
    }
  }
  return missing;
}

function isAdmin(env, userId) {
  const ids = String(env.ADMIN_IDS || env.ADMIN_ID || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.includes(String(userId));
}

// --- Ban & anti-spam  ---
// Ban: KV `banned:<userId>` -> { id, reason, banned_by, banned_at }.
// Anti-spam: more than 100 requests in a sliding 5-minute window
// mutes the user for 2 minutes. Admins are exempt from the mute.
async function getBan(env, userId) {
  if (!userId) return null;
  try {
    const raw = await env.FILES.get(`banned:${userId}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function sendBanNoticeOnce(env, chatId, userId) {
  const seen = await env.FILES.get(`bannotice:${userId}`);
  if (seen) return;
  await env.FILES.put(`bannotice:${userId}`, "1", { expirationTtl: 3600 });
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: "🚫 شما از این بات بن شده‌اید. برای رفع بن با ادمین تماس بگیر.",
  });
}

async function syncBanToBackup(env, userId, entry) {
  if (!env.BACKUP_WORKER_URL) return;
  try {
    await fetch(`${env.BACKUP_WORKER_URL}/sync?secret=${encodeURIComponent(env.WEBHOOK_SECRET || "")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry ? { ban: String(userId), entry } : { unban: String(userId) }),
    });
  } catch {}
}

// Returns true when the request may proceed. False when the user is
// muted (a notice was already sent when the mute started).
// Admins are exempt: callers only call this for non-admins.
// Counting lives in the RateLimiter Durable Object (one instance per
// user), because KV read-modify-write loses increments when requests
// arrive fast. On error, fail open (don't block users).
async function checkRateLimit(env, chatId, userId) {
  try {
    const id = env.RATE_LIMITER.idFromName(`rl:${userId}`);
    const stub = env.RATE_LIMITER.get(id);
    const r = await stub.fetch("https://rl/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: String(userId) }),
    });
    const d = await r.json();
    if (d.allowed) return true;
    if (d.action === "mute_temp") {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "⏸️ به‌خاطر ارسال بیش از حد درخواست، ۲ دقیقه در حالت سکوت هستی. بعد از ۲ دقیقه دوباره می‌تونی از بات استفاده کنی.",
      });
    } else if (d.action === "mute_perm") {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "🚫 به‌خاطر تکرار اسپم، سکوت تو دائم شد. برای رفع سکوت با ادمین تماس بگیر.",
      });
      await notifyAdmins(env, `🚨 کاربر ${userId} به‌خاطر اسپم مکرر سکوت دائم شد (۲ بار سکوت در ۱۰ دقیقه).\nبرای رفع سکوت: /unmute ${userId}`);
    }
    return false;
  } catch {
    return true;
  }
}

// Sends a message to every admin (their chat with the bot is the
// admin panel).
// Broadcasts the admin's replied-to message to every bot user.
// Runs awaited (not via waitUntil — background tasks were silently
// dropped here, ). The admin who
// sends it is skipped. A KV lock prevents overlapping broadcasts.
// copyMessage is used (not forward), so the ad looks like it comes
// from the bot. Returns the summary counts.
async function runBroadcast(env, adminChatId, fromChatId, messageId) {
  let sent = 0;
  let failed = 0;
  try {
    const list = await env.FILES.list({ prefix: "user:" });
    const ids = list.keys.map((k) => k.name.slice(5)).filter((id) => id !== String(adminChatId));
    for (const id of ids) {
      try {
        const r = await tg(env, "copyMessage", {
          chat_id: Number(id),
          from_chat_id: fromChatId,
          message_id: messageId,
        });
        if (r && r.ok) sent += 1;
        else failed += 1;
      } catch {
        failed += 1;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
  } catch {}
  try { await env.FILES.delete("broadcast:lock"); } catch {}
  try {
    await tg(env, "sendMessage", {
      chat_id: adminChatId,
      text: `📣 تبلیغ فرستاده شد.\n✅ موفق: ${sent} نفر\n❌ ناموفق: ${failed} نفر${failed ? "\n(ناموفق‌ها معمولا بات رو بلاک کردن.)" : ""}`,
    });
  } catch {}
  return { sent, failed };
}

async function notifyAdmins(env, text) {
  const ids = String(env.ADMIN_IDS || env.ADMIN_ID || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of ids) {
    try {
      await tg(env, "sendMessage", { chat_id: Number(id), text });
    } catch {}
  }
}

async function sendJoinPrompt(env, chatId, code, missing) {
  const list = (missing && missing.length ? missing : channelList(env))
    .map((c) => `@${c}`)
    .join("\n");
  const again = code ? `\n\nبعد از عضو شدن، دکمه «عضو شدم ✅» رو بزن.` : "";
  const buttons = (missing && missing.length ? missing : channelList(env)).map((c) => [
    { text: `📢 ${c}`, url: `https://t.me/${c}` },
  ]);
  buttons.push([{ text: "عضو شدم ✅", callback_data: code ? `check_join:${code}` : "check_join" }]);
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text:
      "🔒 برای استفاده از بات، اول عضو کانال زیر شو:\n\n" +
      list +
      "\n\nبعد از عضو شدن، دکمه «عضو شدم» رو بزن." +
      again,
    reply_markup: { inline_keyboard: buttons },
  });
}

async function sendFile(env, chatId, code) {
  const raw = await env.FILES.get(`file:${code}`);
  if (!raw) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "این فایل تو بات پیدا نشد. شاید لینکش قدیمیه؛ از کانال دوباره بزنش.",
      reply_markup: mainKeyboard(),
    });
    return;
  }
  const entry = JSON.parse(raw);
  const files = Array.isArray(entry.files) ? entry.files : [entry];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const sent = await tg(env, "sendDocument", {
      chat_id: chatId,
      document: file.file_id,
    });
    if (!sent?.ok) continue;
    if (sent.result?.message_id) {
      try {
        const id = env.DELETER.idFromName(`${chatId}:${sent.result.message_id}`);
        const stub = env.DELETER.get(id);
        await stub.fetch("https://deleter/set", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, message_id: sent.result.message_id, code, sendRedownload: i === files.length - 1 }),
        });
      } catch {}
    }
  }
}

async function sendNewest(env, chatId) {
  const list = await env.FILES.list({ prefix: "file:" });
  const entries = [];
  for (const key of list.keys) {
    const raw = await env.FILES.get(key.name);
    if (!raw) continue;
    try {
      const entry = JSON.parse(raw);
      entries.push({ code: key.name.replace("file:", ""), entry });
    } catch {}
  }
  entries.sort((a, b) => (b.entry.uploaded_at || b.entry.updated_at || 0) - (a.entry.uploaded_at || a.entry.updated_at || 0));
  const newest = entries.slice(0, NEWEST_COUNT);
  if (!newest.length) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "هنوز فایلی آپلود نشده.",
      reply_markup: mainKeyboard(),
    });
    return;
  }
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lines = newest.map(({ code, entry }) => {
    const date = formatJalali(entry.uploaded_at || entry.updated_at || Date.now());
    return `🕐 تاریخ آپلود : ${esc(date)}\n📥 <a href="https://t.me/${BOT_USERNAME}?start=${esc(code)}">دانلود فایل</a>`;
  });
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: "🎉 جدیدترین ها\n🎉 جدیدترین فایل ها :\n\n" + lines.join("\n\n"),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: mainKeyboard(),
  });
}

// Durable Object: wakes exactly once, 61 seconds after a file is sent,
// deletes that one message, then (only for the last file of a delivery)
// sends the redownload button, and forgets it.
export class Deleter {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const job = await request.json();
    await this.state.storage.put("job", job);
    await this.state.storage.setAlarm(Date.now() + DELETE_MS);
    return new Response("ok");
  }

  async alarm() {
    const job = await this.state.storage.get("job");
    if (job) {
      try {
        await tg(this.env, "deleteMessage", { chat_id: job.chat_id, message_id: job.message_id });
      } catch {}
      // The file is gone now, so offer the redownload button. Only the last
      // file of a delivery sends it (sendRedownload), so it appears once.
      if (job.sendRedownload && job.code) {
        try {
          await tg(this.env, "sendMessage", {
            chat_id: job.chat_id,
            text: "🔄 اگه فایل پاک شد یا دوباره می‌خوای، دکمه زیر رو بزن:",
            reply_markup: {
              inline_keyboard: [[{ text: "دانلود مجدد 🔄", callback_data: `redownload:${job.code}` }]],
            },
          });
        } catch {}
      }
      await this.state.storage.delete("job");
    }
  }
}

// Per-user rate limiter. One instance per user id; requests are
// handled one at a time, so counting is exact. (KV read-modify-write
// loses increments under fast requests — verified : 27
// sequential requests left the KV counter at 7.) Mute state is mirrored
// to KV (`muted:<id>`, `mutehist:<id>`) so /muted can list muted users
// and /unmute can find them.
export class RateLimiter {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  _json(obj) {
    return new Response(JSON.stringify(obj), {
      headers: { "Content-Type": "application/json" },
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/clear" && request.method === "POST") {
      await this.state.storage.deleteAll();
      return this._json({ ok: true });
    }
    if (url.pathname !== "/check" || request.method !== "POST") {
      return new Response("not found", { status: 404 });
    }
    const { userId } = await request.json();
    const now = Date.now();
    let st = (await this.state.storage.get("state")) || {
      c: 0,
      w: now,
      mutedUntil: 0,
      permanent: false,
      mutes: [],
    };
    if (st.permanent) return this._json({ allowed: false, action: "muted" });
    if (st.mutedUntil > now) return this._json({ allowed: false, action: "muted" });
    if (st.mutedUntil) {
      st.mutedUntil = 0;
      try { await this.env.FILES.delete(`muted:${userId}`); } catch {}
    }
    if (now - st.w > RL_WINDOW_MS) st = { ...st, c: 0, w: now };
    st.c += 1;
    if (st.c > RL_MAX) {
      st.c = 0;
      st.w = now;
      st.mutes = (st.mutes || []).filter((ts) => now - ts < MUTEHIST_WINDOW_MS);
      st.mutes.push(now);
      await this.state.storage.put("state", st);
      try { await this.env.FILES.put(`mutehist:${userId}`, JSON.stringify(st.mutes)); } catch {}
      if (st.mutes.length >= 2) {
        st.permanent = true;
        await this.state.storage.put("state", st);
        try {
          await this.env.FILES.put(`muted:${userId}`, JSON.stringify({ until: 0, permanent: true }));
        } catch {}
        return this._json({ allowed: false, action: "mute_perm" });
      }
      st.mutedUntil = now + MUTE_MS;
      await this.state.storage.put("state", st);
      try {
        await this.env.FILES.put(`muted:${userId}`, JSON.stringify({ until: st.mutedUntil }));
      } catch {}
      return this._json({ allowed: false, action: "mute_temp" });
    }
    await this.state.storage.put("state", st);
    return this._json({ allowed: true });
  }
}

// Log a failed update to KV so the cause can be inspected later
// (list `errlog:*` keys). Never throws.
async function logUpdateError(env, err, update) {
  try {
    const kind = update?.callback_query ? "callback" : update?.message ? "message" : "other";
    await env.FILES.put(
      `errlog:${Date.now()}`,
      JSON.stringify({
        msg: String((err && err.message) || err),
        kind,
        text: update?.message?.text || update?.callback_query?.data || "",
        from: update?.message?.from?.id || update?.callback_query?.from?.id || 0,
      }),
      { expirationTtl: 604800 },
    );
  } catch {}
}

// Process one Telegram update (message or callback). Awaited
// synchronously by the webhook handler (background waitUntil tasks
// were silently dropped here, ). Any error is caught by
// the caller and logged, so the webhook never returns 500.
async function handleTelegramUpdate(env, update, ctx) {
    // Privacy : the bot only works in private chats.
    // If it is added to a group, it leaves immediately and ignores the
    // update — so no one can probe the bot (or its admins) from a group,
    // and files never leak into a group chat. Channels are untouched
    // (the bot must stay admin of the forced-join channel).
    const updChat = update.message?.chat || update.callback_query?.message?.chat;
    if (updChat && (updChat.type === "group" || updChat.type === "supergroup")) {
      try {
        await tg(env, "leaveChat", { chat_id: updChat.id });
      } catch {}
      return;
    }

    // Callback buttons: "عضو شدم ✅" and "دانلود مجدد 🔄".
    if (update.callback_query) {
      const cq = update.callback_query;
      const chatId = cq.message.chat.id;
      const userId = cq.from.id;
      const data = cq.data || "";
      if (await getBan(env, userId)) {
        await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "🚫 شما از این بات بن شده‌اید.", show_alert: true });
        return;
      }
      if (!isAdmin(env, userId)) {
        const allowed = await checkRateLimit(env, chatId, userId);
        if (!allowed) {
          await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
          return;
        }
      }
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
      if (data.startsWith("redownload:")) {
        const code = data.split(":")[1] || "";
        const missing = await getMissingChannels(env, userId);
        if (missing.length) {
          await sendJoinPrompt(env, chatId, code, missing);
        } else if (code) {
          await sendFile(env, chatId, code);
        }
        return;
      }
      if (data.startsWith("check_join")) {
        const code = data.includes(":") ? data.split(":")[1] : "";
        const missing = await getMissingChannels(env, userId);
        if (!missing.length) {
          if (code) {
            await sendFile(env, chatId, code);
          } else {
            await tg(env, "sendMessage", {
              chat_id: chatId,
              text: "✅ عضو کانال شدی!\n\nحالا روی لینک هر فایل تو کانال بزن تا برات بیاد، یا دکمه «جدیدترین ها 🎉» رو بزن.",
              reply_markup: mainKeyboard(),
            });
          }
        } else {
          await sendJoinPrompt(env, chatId, code, missing);
        }
      }
      return;
    }

    const msg = update.message;
    if (!msg) return;

    const chatId = msg.chat.id;
    const userId = msg.from?.id;
    const text = (msg.text || "").trim();
    const plainText = text.replace(/🎉/g, "").trim();

    // Ban & anti-spam: banned users get one notice per hour, then
    // silence; more than 100 requests in 5 minutes mutes a user
    // for 2 minutes. Admins are exempt from the mute.
    if (userId) {
      if (await getBan(env, userId)) {
        await sendBanNoticeOnce(env, chatId, userId);
        return;
      }
      if (!isAdmin(env, userId)) {
        const allowed = await checkRateLimit(env, chatId, userId);
        if (!allowed) return;
      }
    }

    // Record the user, but only when the record is missing or older than
    // an hour: a KV put on every message burned the free tier's daily
    // write quota (1000/day) and blocked /add . Reads are
    // cheap (100k/day), so check first, then write only when needed.
    if (msg.from?.id) {
      try {
        const key = `user:${msg.from.id}`;
        const existing = await env.FILES.get(key);
        let stale = true;
        if (existing) {
          try {
            const last = Date.parse(JSON.parse(existing).last_seen || "");
            if (!Number.isNaN(last) && Date.now() - last < 3600_000) stale = false;
          } catch {}
        }
        if (stale) {
          await env.FILES.put(
            key,
            JSON.stringify({
              id: msg.from.id,
              first_name: msg.from.first_name || "",
              username: msg.from.username || "",
              last_seen: new Date().toISOString(),
            })
          );
        }
      } catch {}
    }

    if (text === "/users" && isAdmin(env, userId)) {
      const list = await env.FILES.list({ prefix: "user:" });
      const users = [];
      for (const key of list.keys) {
        const raw = await env.FILES.get(key.name);
        if (!raw) continue;
        try {
          users.push(JSON.parse(raw));
        } catch {}
      }
      const lines = users.map((u) => {
        const name = u.username ? `@${u.username}` : u.first_name || u.id;
        const date = (u.last_seen || "").slice(0, 10);
        return `${name} — ${u.id} — ${date}`;
      });
      const header = `👥 کاربران بات: ${list.keys.length} نفر\n\n`;
      const body = lines.length ? lines.join("\n") : "هنوز کسی از بات استفاده نکرده.";
      // Split into chunks under Telegram's 4096-char message limit so no
      // user is ever hidden (the old code cut the list at 50 users).
      const chunks = [];
      let cur = header;
      for (const line of body.split("\n")) {
        if ((cur + line + "\n").length > 4000) {
          chunks.push(cur);
          cur = "";
        }
        cur += line + "\n";
      }
      if (cur.trim()) chunks.push(cur);
      for (const chunk of chunks) {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: chunk.trimEnd(),
          reply_markup: mainKeyboard(),
        });
      }
      return;
    }

    // Admin: reply to a document or video with /add <code> [custom title].
    // Manual only — forward auto-add is OFF .
    const repliedMedia = msg.reply_to_message?.document || msg.reply_to_message?.video || msg.reply_to_message?.animation;
    if (text.startsWith("/add") && isAdmin(env, userId) && repliedMedia) {
      const parts = text.split(/\s+/);
      const code = (parts[1] || "").trim();
      const customTitle = parts.slice(2).join(" ").trim();
      if (!code) {
        await tg(env, "sendMessage", { chat_id: chatId, text: "کد فایل رو بگو، مثلا: /add film123 عنوان" });
        return;
      }
      const doc = repliedMedia;
      const existingRaw = await env.FILES.get(`file:${code}`);
      let entry;
      if (existingRaw) {
        const parsed = JSON.parse(existingRaw);
        entry = Array.isArray(parsed.files)
          ? parsed
          : { files: [parsed], title: parsed.file_name || "", uploaded_at: Date.now() };
        if (!entry.uploaded_at) entry.uploaded_at = Date.now();
      } else {
        entry = { files: [], title: "", uploaded_at: Date.now() };
      }
      const isNewCode = entry.files.length === 0;
      entry.files.push({ file_id: doc.file_id, file_name: doc.file_name || "", size: doc.file_size || 0 });
      entry.updated_at = Date.now();
      if (customTitle) entry.title = customTitle;
      if (!entry.title) entry.title = (doc.file_name || code).replace(/\.pdf$/i, "");
      await env.FILES.put(`file:${code}`, JSON.stringify(entry));
      await syncToBackup(env, code, entry);
      const link = `https://t.me/${BOT_USERNAME}?start=${code}`;
      if (isNewCode) {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: `✅ فایل با کد ${code} ذخیره شد.\nعنوان لینک: ${entry.title}\nتاریخ آپلود: ${formatJalali(entry.uploaded_at)}\nلینکش:\n${link}`,
          reply_markup: mainKeyboard(),
        });
      } else {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: `✅ فایل به بسته ${code} اضافه شد. حالا این بسته ${entry.files.length} تا فایل داره و با همون لینک قبلی همه‌شون فرستاده می‌شن.\nعنوان لینک: ${entry.title}\n${link}`,
          reply_markup: mainKeyboard(),
        });
      }
      return;
    }

    // /ban — admin only. /ban <user_id> [reason], or reply to a user's
    // message with /ban [reason]. Admins cannot be banned.
    if (text.split(/\s+/)[0] === "/ban" && isAdmin(env, userId)) {
      const parts = text.split(/\s+/);
      let target = "";
      let reason = "";
      if (msg.reply_to_message?.from?.id) {
        target = String(msg.reply_to_message.from.id);
        reason = parts.slice(1).join(" ").trim();
      } else if (parts[1]) {
        target = parts[1].replace(/[^0-9]/g, "");
        reason = parts.slice(2).join(" ").trim();
      }
      if (!target) {
        await tg(env, "sendMessage", { chat_id: chatId, text: "آیدی کاربر رو بگو، مثلا: /ban 123456789 اسپم\nیا روی پیام کاربر ریپلای بزن و بنویس /ban" });
        return;
      }
      if (isAdmin(env, target)) {
        await tg(env, "sendMessage", { chat_id: chatId, text: "نمی‌تونی یه ادمین رو بن کنی." });
        return;
      }
      const entry = { id: Number(target), reason, banned_by: userId, banned_at: Date.now() };
      await env.FILES.put(`banned:${target}`, JSON.stringify(entry));
      await syncBanToBackup(env, target, entry);
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: `🚫 کاربر ${target} بن شد.${reason ? `\nدلیل: ${reason}` : ""}`,
        reply_markup: mainKeyboard(),
      });
      return;
    }

    // /unban — admin only.
    if (text.split(/\s+/)[0] === "/unban" && isAdmin(env, userId)) {
      const target = (text.split(/\s+/)[1] || "").replace(/[^0-9]/g, "");
      if (!target) {
        await tg(env, "sendMessage", { chat_id: chatId, text: "آیدی کاربر رو بگو، مثلا: /unban 123456789" });
        return;
      }
      const existing = await env.FILES.get(`banned:${target}`);
      if (!existing) {
        await tg(env, "sendMessage", { chat_id: chatId, text: `کاربر ${target} بن نیست.` });
        return;
      }
      await env.FILES.delete(`banned:${target}`);
      await syncBanToBackup(env, target, null);
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: `✅ بن کاربر ${target} برداشته شد.`,
        reply_markup: mainKeyboard(),
      });
      return;
    }

    // /banned — admin only. Lists banned users.
    if (text === "/banned" && isAdmin(env, userId)) {
      const list = await env.FILES.list({ prefix: "banned:" });
      const users = [];
      for (const key of list.keys.slice(0, 50)) {
        const raw = await env.FILES.get(key.name);
        if (!raw) continue;
        try { users.push(JSON.parse(raw)); } catch {}
      }
      const lines = users.map((u) => {
        const date = formatJalali(u.banned_at || Date.now());
        return `${u.id}${u.reason ? ` — ${u.reason}` : ""} — ${date}`;
      });
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: users.length ? `🚫 کاربران بن‌شده (${users.length} نفر):\n\n${lines.join("\n")}` : "هیچ کاربری بن نیست.",
        reply_markup: mainKeyboard(),
      });
      return;
    }

    // /unmute — admin only. Lifts a mute (temporary or permanent).
    if (text.split(/\s+/)[0] === "/unmute" && isAdmin(env, userId)) {
      const target = (text.split(/\s+/)[1] || "").replace(/[^0-9]/g, "");
      if (!target) {
        await tg(env, "sendMessage", { chat_id: chatId, text: "آیدی کاربر رو بگو، مثلا: /unmute 123456789" });
        return;
      }
      const existing = await env.FILES.get(`muted:${target}`);
      if (!existing) {
        await tg(env, "sendMessage", { chat_id: chatId, text: `کاربر ${target} در سکوت نیست.` });
        return;
      }
      await env.FILES.delete(`muted:${target}`);
      await env.FILES.delete(`mutehist:${target}`);
      await env.FILES.delete(`rl:${target}`);
      try {
        const id = env.RATE_LIMITER.idFromName(`rl:${target}`);
        await env.RATE_LIMITER.get(id).fetch("https://rl/clear", { method: "POST" });
      } catch {}
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: `✅ سکوت کاربر ${target} برداشته شد.`,
        reply_markup: mainKeyboard(),
      });
      return;
    }

    // /muted — admin only. Lists muted users (temporary + permanent).
    if (text === "/muted" && isAdmin(env, userId)) {
      const now = Date.now();
      const list = await env.FILES.list({ prefix: "muted:" });
      const lines = [];
      for (const key of list.keys.slice(0, 50)) {
        const raw = await env.FILES.get(key.name);
        if (!raw) continue;
        let m = {};
        try { m = JSON.parse(raw); } catch {}
        const id = key.name.replace("muted:", "");
        if (m.permanent) {
          lines.push(`${id} — 🚫 دائم`);
        } else if (m.until && m.until > now) {
          const secs = Math.ceil((m.until - now) / 1000);
          lines.push(`${id} — ⏸️ ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")} مانده`);
        } else {
          await env.FILES.delete(key.name);
        }
      }
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: lines.length ? `🔇 کاربران در سکوت (${lines.length} نفر):\n\n${lines.join("\n")}` : "هیچ کاربری در سکوت نیست.",
        reply_markup: mainKeyboard(),
      });
      return;
    }

    if (text.startsWith("/list") && isAdmin(env, userId)) {
      const list = await env.FILES.list({ prefix: "file:" });
      const codes = list.keys.map((k) => k.name.replace("file:", ""));
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: codes.length ? `کدهای ذخیره‌شده:\n${codes.join("\n")}` : "هنوز فایلی ذخیره نشده.",
        reply_markup: mainKeyboard(),
      });
      return;
    }

    // /broadcast — admin only. Reply to a message (text, photo,
    // video, file...) with /broadcast and it is copied to every bot
    // user. Runs in the background; the admin gets a summary when done.
    if (text.split(/\s+/)[0] === "/broadcast" && isAdmin(env, userId)) {
      const replied = msg.reply_to_message;
      if (!replied) {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: "روی پیام تبلیغ ریپلای بزن و بنویس: /broadcast",
          reply_markup: mainKeyboard(),
        });
        return;
      }
      if (replied.poll) {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: "نظرسنجی رو نمی‌شه تبلیغ کرد؛ متن، عکس، ویدیو یا فایل بفرست.",
          reply_markup: mainKeyboard(),
        });
        return;
      }
      const lock = await env.FILES.get("broadcast:lock");
      if (lock) {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: "یه تبلیغ دیگه در حال ارساله، چند لحظه صبر کن.",
          reply_markup: mainKeyboard(),
        });
        return;
      }
      await env.FILES.put("broadcast:lock", String(Date.now()), { expirationTtl: 180 });
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "📣 تبلیغ در حال ارسال به همه کاربراست…",
        reply_markup: mainKeyboard(),
      });
      await runBroadcast(env, chatId, chatId, replied.message_id);
      return;
    }

    if (text === "/help") {
      if (isAdmin(env, userId)) {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: rtl(
            "📖 راهنمای دستورات File Uploader\n\n" +
            "👤 دستورات همه:\n" +
            "• باز کردن فایل با لینک کانال: /start کد\n" +
            "• ۸ تا از جدیدترین فایل‌ها (دکمه «جدیدترین ها 🎉» پایین بات): /newest\n" +
            "• آیدی تلگرام خودت: /id\n" +
            "• همین راهنما: /help\n\n" +
            "➕ اضافه کردن فایل (ادمین — دستی):\n" +
            "• فایل، ویدیو یا گیف رو بفرست، روش ریپلای بزن و بنویس: /add کد\n" +
            "• اگه عنوان هم می‌خوای، بعد از کد بنویس: /add کد عنوان\n" +
            "• به هر فایل همون کد رو بده؛ همه‌شون زیر همون کد جمع می‌شن و با یه لینک همه فرستاده می‌شن\n" +
            "• فوروارد خودکار خاموشه؛ اضافه کردن فقط با /add انجام می‌شه\n\n" +
            "🗂️ مدیریت فایل‌ها (ادمین):\n" +
            "• لیست کدهای ذخیره‌شده: /list\n" +
            "• حذف فایل: /del کد\n" +
            "• کاربران بات: /users\n\n" +
            "📣 تبلیغ همگانی (ادمین):\n" +
            "• روی پیام تبلیغ ریپلای بزن و بنویس: /broadcast\n" +
            "• پیام برای همه کاربران بات فرستاده می‌شه (به‌جز خودت)\n\n" +
            "🚫 بن کردن کاربر (ادمین):\n" +
            "• بن کردن با آیدی: /ban آیدی\n" +
            "• یا روی پیام کاربر ریپلای بزن و بنویس: /ban\n" +
            "• رفع بن: /unban آیدی\n" +
            "• لیست بن‌شده‌ها: /banned\n\n" +
            "🔇 سکوت، ضد اسپم (ادمین):\n" +
            "• بیشتر از ۱۲۰ درخواست در ۴ دقیقه → ۲ دقیقه سکوت\n" +
            "• ۲ بار سکوت در ۱۰ دقیقه → سکوت دائم + خبر به ادمین‌ها\n" +
            "• رفع سکوت: /unmute آیدی\n" +
            "• لیست سکوت‌شده‌ها: /muted\n" +
            "• ادمین‌ها از ضد اسپم معاف‌اند\n\n" +
            "⏰ حذف خودکار: هر فایل ۶۱ ثانیه بعد از فرستادن پاک می‌شه.\n" +
            "🔒 جوین اجباری: کاربر باید عضو کانال‌های تنظیم‌شده در CHANNEL_USERNAMES باشه.\n" +
            "🛡️ فقط چت خصوصی: بات تو گروه کار نمی‌کنه؛ اگه به گروهی اضافه بشه خودش خارج می‌شه."),
          reply_markup: mainKeyboard(),
        });
      } else {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: rtl(
            "👋 به File Uploader خوش اومدی\n\n" +
            "فایل‌ها فقط از طریق لینک مخصوص هر فایل تو کانال باز می‌شن:\n" +
            "https://t.me/your-channel\n\n" +
            "دستورات:\n" +
            "• باز کردن فایل با لینک: /start کد\n" +
            "• ۸ تا از جدیدترین فایل‌ها (یا دکمه «جدیدترین ها 🎉» پایین بات): /newest\n" +
            "• آیدی تلگرام خودت: /id\n" +
            "• همین راهنما: /help\n\n" +
            "⏰ هر فایل ۶۱ ثانیه بعد از فرستادن پاک می‌شه؛ فورواردش کن به سیو خودت."),
          reply_markup: mainKeyboard(),
        });
      }
      return;
    }

    if (text.startsWith("/del") && isAdmin(env, userId)) {
      const code = (text.split(/\s+/)[1] || "").trim();
      if (!code) {
        await tg(env, "sendMessage", { chat_id: chatId, text: "کد فایل رو بگو، مثلا: /del film123" });
        return;
      }
      const existing = await env.FILES.get(`file:${code}`);
      if (!existing) {
        await tg(env, "sendMessage", { chat_id: chatId, text: `کد ${code} پیدا نشد.` });
        return;
      }
      await env.FILES.delete(`file:${code}`);
      await syncToBackup(env, code, null);
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: `🗑️ فایل با کد ${code} حذف شد.`,
        reply_markup: mainKeyboard(),
      });
      return;
    }

    if (text === "/id") {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: `آیدی تلگرام تو: ${userId}`,
        reply_markup: mainKeyboard(),
      });
      return;
    }

    // «جدیدترین ها» — the one menu button. Also /newest.
    if (plainText === "جدیدترین ها" || text === "/newest") {
      const missing = await getMissingChannels(env, userId);
      if (missing.length) {
        await sendJoinPrompt(env, chatId, "", missing);
        return;
      }
      await sendNewest(env, chatId);
      return;
    }

    // /start <code> — entry from a channel link.
    if (text.startsWith("/start")) {
      const code = (text.split(/\s+/)[1] || "").trim();
      const missing = await getMissingChannels(env, userId);
      if (missing.length) {
        await sendJoinPrompt(env, chatId, code, missing);
        return;
      }
      if (!code) {
        await tg(env, "sendMessage", {
          chat_id: chatId,
          text: rtl(
            "👋 به File Uploader خوش اومدی\n\n" +
            "فایل‌ها فقط از طریق لینک مخصوص هر فایل تو کانال باز می‌شن، یا با دکمه «جدیدترین ها 🎉» پایین بات می‌تونی ۸ تا از جدیدترین‌ها رو ببینی."),
          reply_markup: mainKeyboard(),
        });
        return;
      }
      await sendFile(env, chatId, code);
      return;
    }

    // Forward auto-add is OFF : files/videos are
    // added manually only, by replying with /add <code>. An admin who
    // forwards a file gets this guidance instead of an auto-link.
    if ((msg.document || msg.video || msg.animation) && isAdmin(env, userId)) {
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "فوروارد خودکار خاموشه. برای اضافه کردن، روی فایل، ویدیو یا گیف ریپلای بزن و بنویس: /add کد",
        reply_markup: mainKeyboard(),
      });
      return;
    }

    // Any other text: point back to the channels / newest button.
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "فایل‌ها فقط از طریق لینک مخصوص هر فایل تو کانال باز می‌شن، یا با دکمه «جدیدترین ها 🎉» پایین بات.",
      reply_markup: mainKeyboard(),
    });
    return;
}


export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/setup" && request.method === "GET") {
      if (url.searchParams.get("secret") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: `${url.origin}/telegram`,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message", "callback_query"],
        }),
      });
      return new Response(JSON.stringify(await r.json()), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.pathname === "/sync" && request.method === "POST") {
      if (url.searchParams.get("secret") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      try {
        const body = await request.json();
        if (body.ban) {
          await env.FILES.put(`banned:${body.ban}`, JSON.stringify(body.entry));
          return new Response("ok", { status: 200 });
        }
        if (body.unban) {
          await env.FILES.delete(`banned:${body.unban}`);
          return new Response("ok", { status: 200 });
        }
        const code = String(body.code || "").trim();
        if (!code) return new Response("bad code", { status: 400 });
        if (body.delete) {
          await env.FILES.delete(`file:${code}`);
        } else if (body.entry) {
          await env.FILES.put(`file:${code}`, JSON.stringify(body.entry));
        } else {
          return new Response("bad body", { status: 400 });
        }
        return new Response("ok", { status: 200 });
      } catch {
        return new Response("bad body", { status: 400 });
      }
    }

    if (url.pathname !== "/telegram" || request.method !== "POST") {
      return new Response("Telegram file uploader bot is running.", { status: 200 });
    }
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("forbidden", { status: 403 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("bad json", { status: 400 });
    }
    // Process synchronously (await) and then answer 200. Background
    // waitUntil tasks were silently dropped in this worker ,
    // so /add and user recording stopped working. Errors are caught
    // and logged to KV, never 500.
    try {
      await handleTelegramUpdate(env, update, ctx);
    } catch (e) {
      await logUpdateError(env, e, update);
    }
    return new Response("ok", { status: 200 });
  },
};
