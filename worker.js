/**
 * Instagram Comment-to-DM Automation (Cloudflare Workers + Google Sheet Control Panel)
 * - Can run every 5 minutes via Cloudflare Cron Trigger (disabled by default).
 * - Discovers Reels through bounded, rotating media and comment pages.
 * - Reads keyword rules + DM messages from a published Google Sheet CSV (add 1 row from your phone for any new Reel!).
 * - Skips manually replied and already-processed comments (Durable Object storage; legacy KV migration).
 * - Respects Meta's 7-day Private Reply window + safe hourly cap (60 DMs/hr) + max 5 sends/run + 15-min auto-cooldown on rate limits.
 *
 * Required Cloudflare Bindings & Environment Variables:
 *   Durable Object       : SWEEP_COORDINATOR (SweepCoordinator)
 *   KV Namespace Binding : STATE_KV (legacy state import)
 *   Secret               : IG_ACCESS_TOKEN   (Your Instagram/Meta Access Token)
 *   Variable             : IG_USER_ID        (e.g. "17841400000000000")
 *   Variable             : OWN_USERNAME      (e.g. "your_instagram_username")
 *   Variable             : SHEET_CSV_URL     (Published Google Sheet CSV URL)
 *   Secret               : ADMIN_SECRET      (Bearer token for /status and /run)
 */

const API_VERSION = "v26.0"; // Verify this version against your Meta app before deployment.
const MAX_REELS_TO_SCAN = 3;
const MAX_SENDS_PER_RUN = 5; // Upper bound; Meta quotas vary by app and account.
const MAX_DMS_PER_HOUR = 60; // Local safety cap, not a guarantee of Meta quota compliance.
const MAX_COMMENT_PAGES_PER_REEL = 4; // Up to 400 comments per reel
const RATE_LIMIT_COOLDOWN_SEC = 15 * 60; // Auto-pause 15 min on Meta (#4) rate limit so rolling window resets cleanly
const USE_BUTTON_CARD = true; // Send ManyChat-style Generic Template Button Card when dm_message contains a URL
const FETCH_TIMEOUT_MS = 15000;
const MEDIA_RETENTION_SEC = 7 * 24 * 3600;
function getConfig(env) {
  function integer(name, fallback, min, max) {
    const value = env[name];
    if (value === undefined || value === "") return fallback;
    if (!/^\d+$/.test(String(value)) || Number(value) < min || Number(value) > max) {
      throw new Error(`${name} must be an integer between ${min} and ${max}`);
    }
    return Number(value);
  }
  return {
    maxReels: integer("MAX_REELS_TO_SCAN", MAX_REELS_TO_SCAN, 1, 10),
    maxSends: integer("MAX_SENDS_PER_RUN", MAX_SENDS_PER_RUN, 1, 5),
    maxHourly: integer("MAX_DMS_PER_HOUR", MAX_DMS_PER_HOUR, 1, 60),
    maxPages: integer("MAX_COMMENT_PAGES_PER_REEL", MAX_COMMENT_PAGES_PER_REEL, 1, 4),
    cooldownSec: integer("RATE_LIMIT_COOLDOWN_SEC", RATE_LIMIT_COOLDOWN_SEC, 60, 86400),
  };
}

const DEFAULT_BUTTON_TITLE = "افتح الدليل الآن";

const PUBLIC_REPLIES = [
  "تم، بعتلك الدليل في الرسايل 👌",
  "شوف الإنبوكس عندك، اللينك وصلك حالا 🙌",
  "تمام، بعتلك الدليل على الخاص 🚀",
  "هتلاقي الدليل في الرسايل عندك 👇",
  "وصلك الدليل في الخاص، بالتوفيق يا رب 🔥",
];

function getApiBase(token, env = {}) {
  const version = env.META_API_VERSION || API_VERSION;
  if (!/^v\d+\.0$/.test(version)) throw new Error("META_API_VERSION must look like v26.0");
  const login = env.META_LOGIN || ((token || "").trim().startsWith("EA") ? "facebook" : "instagram");
  if (!["instagram", "facebook"].includes(login)) throw new Error("META_LOGIN must be instagram or facebook");
  return `https://graph.${login === "facebook" ? "facebook" : "instagram"}.com/${version}`;
}

function normalizeText(text = "") {
  return String(text)
    .trim()
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي");
}

/**
 * Full RFC-4180 CSV parser (supports multi-line Arabic messages & quoted commas from Google Sheets)
 */
function parseCSV(csvText) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r" && next === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        i++;
      } else if (ch === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (inQuotes) throw new Error("Invalid CSV: unterminated quoted field");
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function loadRules(env) {
  if (!env.SHEET_CSV_URL) throw new Error("Missing SHEET_CSV_URL");
  let sheetUrl;
  try { sheetUrl = new URL(env.SHEET_CSV_URL); } catch { throw new Error("Invalid SHEET_CSV_URL"); }
  if (sheetUrl.protocol !== "https:" || sheetUrl.username || sheetUrl.password) throw new Error("SHEET_CSV_URL must be an HTTPS URL without credentials");
  const res = await fetch(sheetUrl.toString(), { cf: { cacheTtl: 60 }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`Failed to fetch Google Sheet CSV: HTTP ${res.status}`);
  }
  const csv = await res.text();
  if (csv.length > 1024 * 1024) throw new Error("Google Sheet CSV exceeds 1 MB");
  const rows = parseCSV(csv.replace(/^\uFEFF/, ""));
  if (!rows.length) throw new Error("Google Sheet CSV is empty");
  const expected = ["keywords", "dm_message", "active", "media_id"];
  if (!expected.every((name, i) => (rows[0][i] || "").trim().toLowerCase() === name)) {
    throw new Error("Invalid CSV headers: expected keywords,dm_message,active,media_id");
  }
  if (rows.length < 2) return [];

  const rules = [];
  for (let i = 1; i < rows.length; i++) {
    const [rawKeywords = "", rawMessage = "", rawActive = "", rawMediaId = ""] = rows[i];
    const active = rawActive.trim().toUpperCase();
    if (rows[i].every((cell) => !cell.trim())) continue;
    if (!["YES", "TRUE", "1", "NO", "FALSE", "0"].includes(active)) {
      throw new Error(`Invalid active value on CSV row ${i + 1}`);
    }
    if (active === "NO" || active === "FALSE" || active === "0") continue;

    const keywords = rawKeywords
      .split(/[,،\n]+/)
      .map((k) => normalizeText(k))
      .filter(Boolean);
    const dmMessage = rawMessage.trim();
    const mediaId = rawMediaId.trim();

    if (keywords.length > 0 && dmMessage) {
      rules.push({ keywords, dmMessage, mediaId });
    }
  }
  return rules;
}

function findMatchingRule(commentText, mediaId, rules) {
  const norm = normalizeText(commentText);
  if (!norm) return null;
  // Unicode-aware boundaries avoid matching "yt" inside "city"; phrases and Arabic are supported.
  const word = /[\p{L}\p{N}\p{M}_]/u;
  for (const rule of rules) {
    if (rule.mediaId && rule.mediaId !== mediaId) continue;
    for (const kw of rule.keywords) {
      if (!kw) continue;
      let from = 0;
      while (from <= norm.length - kw.length) {
        const at = norm.indexOf(kw, from);
        if (at < 0) break;
        const before = Array.from(norm.slice(0, at)).at(-1);
        const after = Array.from(norm.slice(at + kw.length))[0];
        const first = Array.from(kw)[0], last = Array.from(kw).at(-1);
        if (!(before && word.test(before) && word.test(first)) && !(after && word.test(after) && word.test(last))) return rule;
        from = at + kw.length;
      }
    }
  }
  return null;
}

function isWithin7Days(tsStr) {
  if (typeof tsStr !== "string" || !tsStr.trim()) return false;
  const cleaned = tsStr.endsWith("+0000") ? tsStr.slice(0, -5) + "+00:00" : tsStr;
  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms)) return false;
  const age = Date.now() - ms;
  const maxAgeMs = (6 * 24 + 23) * 3600 * 1000;
  return age >= 0 && age <= maxAgeMs;
}

function safePagingUrl(next, base, path) {
  if (!next) return null;
  const url = new URL(next);
  const allowed = new URL(`${base}/${path}`);
  if (url.protocol !== "https:" || url.origin !== allowed.origin || url.pathname !== allowed.pathname || url.username || url.password) {
    throw new Error("Unsafe Meta pagination URL");
  }
  url.searchParams.delete("access_token");
  return url.toString();
}

function ownerAlreadyReplied(comment, ownUser, ownId) {
  if (!ownUser && !ownId) return false;
  const replies = comment?.replies?.data || [];
  return replies.some((r) => {
    const u = (r.username || r.from?.username || "").trim().toLowerCase();
    return (ownUser && u === ownUser) || (ownId && String(r.from?.id || "") === ownId);
  });
}

async function apiFetch(url, token, method = "GET", payload = null) {
  const opts = {
    method,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  };
  if (payload !== null) {
    opts.body = JSON.stringify(payload);
  }
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = null;
  }
  if (!res.ok) {
    // Do not expose Meta response bodies: they may include sensitive data.
    const apiError = json?.error || {};
    const code = Number(apiError.code);
    const limited = [4, 17, 32, 613].includes(code) || isRateLimitError(typeof apiError === "string" ? apiError : apiError.message || "");
    const error = new Error(`Meta API HTTP ${res.status}${Number.isFinite(code) && code ? ` (code ${code})` : ""}${limited ? " (rate limit)" : ""}`);
    error.metaCode = code;
    error.httpStatus = res.status;
    throw error;
  }
  if (!json || typeof json !== "object" || json.error) throw new Error("Meta API returned an invalid success response");
  // A private-reply success requires a message ID. Otherwise delivery is uncertain.
  const path = new URL(url).pathname;
  if (method === "POST" && path.endsWith("/messages") && !json.message_id) {
    throw new Error("Meta DM success response is missing message_id");
  }
  if (method === "POST" && path.endsWith("/replies") && !json.id) throw new Error("Meta public reply response is missing id");
  if (method === "GET" && (path.endsWith("/media") || path.endsWith("/comments")) && !Array.isArray(json.data)) throw new Error("Meta API response is missing data");
  return json;
}

function isRateLimitError(msg = "") {
  const s = String(msg).toLowerCase();
  return (
    s.includes("(#4)") ||
    s.includes("(#17)") ||
    s.includes("(#32)") ||
    s.includes("(#613)") ||
    /\bcode (4|17|32|613)\b/.test(s) ||
    s.includes("request limit reached") ||
    s.includes("rate limit") ||
    s.includes("http 429")
  );
}

function isAuthError(err) {
  return [401, 403].includes(err.httpStatus) || [10, 190, 200].includes(err.metaCode);
}

// Durable Object storage is authoritative. KV is read only for one-time migration.
async function loadState(env) {
  if (!env.STATE_STORE) throw new Error("Durable Object state storage is required");
  let raw = await env.STATE_STORE.get("state");
  const importing = !raw;
  if (!raw) raw = (env.STATE_KV ? await env.STATE_KV.get("state", "json") : null) || {};
  let usersByMedia = raw.usersByMedia && typeof raw.usersByMedia === "object" ? raw.usersByMedia : {};
  if (raw.memberKeys) {
    usersByMedia = {};
    for (const [mediaId, keys] of Object.entries(raw.memberKeys)) {
      const users = [];
      for (const key of keys) {
        const chunk = await env.STATE_STORE.get(key);
        if (!Array.isArray(chunk)) throw new Error("Missing durable user state chunk; restore from backup");
        users.push(...chunk);
      }
      usersByMedia[mediaId] = users;
    }
  }
  const state = {
    processed: Array.isArray(raw.processed) ? raw.processed : [],
    usersByMedia,
    mediaLastSeen: raw.mediaLastSeen && typeof raw.mediaLastSeen === "object" ? raw.mediaLastSeen : {},
    sentTs: Array.isArray(raw.sentTs) ? raw.sentTs : [],
    cooldownUntil: Number(raw.cooldownUntil || 0),
    pendingDm: raw.pendingDm || null,
    uncertain: Array.isArray(raw.uncertain) ? raw.uncertain : [],
    rejected: raw.rejected && typeof raw.rejected === "object" ? raw.rejected : {},
    halted: raw.halted || null,
    mediaOffset: Number.isInteger(raw.mediaOffset) && raw.mediaOffset >= 0 ? raw.mediaOffset : 0,
    mediaCursor: typeof raw.mediaCursor === "string" ? raw.mediaCursor : null,
    commentCursors: raw.commentCursors && typeof raw.commentCursors === "object" ? raw.commentCursors : {},
  };
  // Import once and atomically, including empty state, without storing a large legacy blob.
  if (importing) await saveState(env, state);
  return state;
}

async function saveState(env, state) {
  if (!env.STATE_STORE) throw new Error("Durable Object state storage is required");
  if (state.processed.length > 3000) state.processed = state.processed.slice(-3000);
  const memberKeys = {};
  const chunks = new Map();
  const encoder = new TextEncoder();
  for (const [mediaId, users] of Object.entries(state.usersByMedia)) {
    if (!/^[\w-]{1,128}$/.test(mediaId) || Object.hasOwn(Object.prototype, mediaId) || !Array.isArray(users)) throw new Error("Invalid stored media users");
    let current = [], bytes = 2;
    const addChunk = () => {
      const key = `members:${mediaId}:${memberKeys[mediaId].length}`;
      memberKeys[mediaId].push(key);
      chunks.set(key, current);
      current = []; bytes = 2;
    };
    memberKeys[mediaId] = [];
    for (const user of users) {
      if (typeof user !== "string") throw new Error("Invalid stored user identity");
      const size = encoder.encode(JSON.stringify(user)).length + 1;
      if (size > 60000) throw new Error("Stored user identity too large");
      if (bytes + size > 60000) addChunk();
      current.push(user); bytes += size;
    }
    if (current.length) addChunk();
  }
  const { usersByMedia, ...metadata } = state;
  // Storage transactions keep the chunks and manifest consistent even if a save fails.
  await env.STATE_STORE.transaction(async (txn) => {
    const previous = await txn.get("state");
    for (const [key, value] of chunks) await txn.put(key, value);
    for (const keys of Object.values(previous?.memberKeys || {})) {
      for (const key of keys) if (!chunks.has(key)) await txn.delete(key);
    }
    await txn.put("state", { ...metadata, memberKeys });
  });
}

function recordUncertain(state, pending) {
  if (!state.uncertain.some((item) => item.cid === pending.cid)) state.uncertain.push(pending);
  recordDm(state, pending);
}

function recordDm(state, pending) {
  if (!state.processed.includes(pending.cid)) state.processed.push(pending.cid);
  const users = new Set(state.usersByMedia[pending.mediaId] || []);
  for (const user of pending.userKeys || [pending.userKey]) if (user) users.add(user);
  state.usersByMedia[pending.mediaId] = Array.from(users);
  state.mediaLastSeen[pending.mediaId] ||= pending.ts;
  state.sentTs.push(pending.ts);
  state.pendingDm = null;
}

function buildDmPayload(cid, dmMessage) {
  const urlMatch = String(dmMessage || "").match(/https?:\/\/[^\s]+/i);
  if (USE_BUTTON_CARD && urlMatch) {
    const url = urlMatch[0].replace(/[),.،]+$/, "");
    const cleanLines = String(dmMessage)
      .replace(urlMatch[0], "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    // Generic template limits: title <= 80 chars, subtitle <= 80 chars, button title <= 20 chars
    const rawTitle = cleanLines[0] || "الدليل اللي طلبته جاهز 👇";
    const rawSubtitle = cleanLines.slice(1).join(" ") || "اضغط على الزرار تحت لفتح الدليل مباشرة";
    // Cards cannot preserve long text, extra lines or multiple URLs. Send the original text instead.
    const onlyOneUrl = (String(dmMessage).match(/https?:\/\/[^\s]+/gi) || []).length === 1;
    if (rawTitle.length > 80 || rawSubtitle.length > 80 || cleanLines.length > 2 || !onlyOneUrl) {
      return { recipient: { comment_id: cid }, message: { text: dmMessage } };
    }
    const title = rawTitle;
    const subtitle = rawSubtitle;

    return {
      recipient: { comment_id: cid },
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "generic",
            elements: [
              {
                title,
                subtitle,
                buttons: [
                  {
                    type: "web_url",
                    url,
                    title: DEFAULT_BUTTON_TITLE,
                  },
                ],
              },
            ],
          },
        },
      },
    };
  }

  return {
    recipient: { comment_id: cid },
    message: { text: dmMessage },
  };
}

async function runSweep(env, dryRun = false, maxOverride = 0) {
  const config = getConfig(env);
  const maxSendsThisRun = maxOverride > 0 ? Math.min(maxOverride, config.maxSends) : config.maxSends;
  const token = (env.IG_ACCESS_TOKEN || "").trim();
  const igUserId = (env.IG_USER_ID || "").trim();
  const ownUser = (env.OWN_USERNAME || "").trim().toLowerCase().replace(/^@/, "");
  if (!token) throw new Error("Missing IG_ACCESS_TOKEN secret");
  if (!igUserId || igUserId === "YOUR_IG_BUSINESS_USER_ID") throw new Error("Missing IG_USER_ID");
  if (!ownUser || ownUser === "your_instagram_username") throw new Error("Missing OWN_USERNAME");

  const state = await loadState(env);
  const nowSec = Math.floor(Date.now() / 1000);
  // A crash/timeout after dispatch has an unknown outcome. Prefer a missed DM to a duplicate.
  if (!dryRun && state.pendingDm) {
    recordUncertain(state, state.pendingDm);
    await saveState(env, state);
  }
  if (!dryRun && state.halted) return { ok: false, paused: true, reason: state.halted.reason, sentThisRun: 0 };
  if (!dryRun && Object.keys(state.rejected).length >= 3000) return { ok: false, paused: true, reason: "Too many rejected comments; review them before continuing", sentThisRun: 0 };
  if (!dryRun && state.uncertain.length >= 1000) return { ok: false, paused: true, reason: "Too many unresolved uncertain sends; review them before continuing", sentThisRun: 0 };
  const processedSet = new Set(state.processed);
  state.sentTs = state.sentTs.filter((t) => t >= nowSec - 3600 && t <= nowSec);
  if (!dryRun && state.cooldownUntil && nowSec < state.cooldownUntil) {
    return { ok: true, paused: true, reason: `Meta rate-limit cooldown active (${Math.ceil((state.cooldownUntil - nowSec) / 60)} min remaining, 0 API calls made)`, sentThisRun: 0, sentLastHour: state.sentTs.length };
  }
  if (!dryRun && state.sentTs.length >= config.maxHourly) {
    return { ok: true, paused: true, reason: `Hourly safe limit reached (${state.sentTs.length}/${config.maxHourly})`, sentThisRun: 0, sentLastHour: state.sentTs.length };
  }

  const base = getApiBase(token, env);
  const rules = await loadRules(env);
  if (!rules.length) return { ok: true, message: "No active rules found in Google Sheet.", sentThisRun: 0 };
  let mediaRes;
  const mediaPath = `${encodeURIComponent(igUserId)}/media`;
  const firstMediaUrl = `${base}/${mediaPath}?fields=id,timestamp,media_product_type&limit=25`;
  let mediaUrl = firstMediaUrl;
  if (state.mediaCursor) {
    try { mediaUrl = safePagingUrl(state.mediaCursor, base, mediaPath); }
    catch {
      // A version/login change invalidates old cursors. Never follow the old URL.
      state.mediaCursor = null;
      state.mediaOffset = 0;
      if (!dryRun) await saveState(env, state);
    }
  }
  try {
    mediaRes = await apiFetch(mediaUrl, token);
  } catch (err) {
    if (!dryRun && isRateLimitError(err.message)) {
      state.cooldownUntil = Math.floor(Date.now() / 1000) + config.cooldownSec;
      await saveState(env, state);
      return { ok: true, paused: true, rateLimited: true, reason: `Meta rate limit on media fetch — cooling down: ${err.message}`, sentThisRun: 0 };
    }
    if (!dryRun && isAuthError(err)) {
      state.halted = { reason: `Meta authorization/permission failure: ${err.message}`, at: Math.floor(Date.now() / 1000) };
      await saveState(env, state);
      return { ok: false, paused: true, reason: state.halted.reason, sentThisRun: 0 };
    }
    // Expired paging cursors are reset for the next sweep, not retried in a loop.
    if (!dryRun && state.mediaCursor && err.httpStatus >= 400 && err.httpStatus < 500) {
      state.mediaCursor = null;
      state.mediaOffset = 0;
      await saveState(env, state);
    }
    throw err;
  }
  const allReels = (mediaRes.data || []).filter((m) => m.media_product_type === "REELS");
  const offset = state.mediaOffset < allReels.length ? state.mediaOffset : 0;
  const mediaList = allReels.slice(offset, offset + config.maxReels);
  const followingMedia = safePagingUrl(mediaRes.paging?.next, base, mediaPath);
  const nextOffset = offset + mediaList.length;
  const moreMedia = nextOffset < allReels.length || !!followingMedia;
  for (const media of mediaList) {
    const id = String(media.id || "");
    if (!/^[\w-]+$/.test(id) || Object.hasOwn(Object.prototype, id)) throw new Error("Invalid media ID in Meta response");
  }
  let stateDirty = false;
  if (!dryRun) {
    for (const [id, rejection] of Object.entries(state.rejected)) {
      if (rejection.updatedAt < nowSec - MEDIA_RETENTION_SEC) delete state.rejected[id];
    }
    // Keep dedupe for media not seen for seven days, including imported legacy media.
    for (const id of Object.keys(state.usersByMedia)) state.mediaLastSeen[id] ||= nowSec;
    for (const media of mediaList) state.mediaLastSeen[String(media.id)] = nowSec;
    for (const id of Object.keys(state.mediaLastSeen)) {
      if (state.mediaLastSeen[id] < nowSec - MEDIA_RETENTION_SEC) {
        delete state.usersByMedia[id];
        delete state.mediaLastSeen[id];
      }
    }
    stateDirty = true;
  }
  let sentThisRun = 0, scannedComments = 0, skippedOwner = 0, reelsScanned = 0;
  let moreComments = false;
  let rateLimited = false;
  const actions = [];
  let subrequestBudget = 42;
  const markProcessed = (cid) => {
    processedSet.add(cid);
    state.processed.push(cid);
    stateDirty = true;
  };
  const checkpoint = async () => {
    if (!dryRun && stateDirty) {
      await saveState(env, state);
      stateDirty = false;
    }
  };

  try {
    for (const media of mediaList) {
      if (rateLimited || sentThisRun >= maxSendsThisRun || subrequestBudget < 4) break;
      const mediaId = String(media.id || "");
      reelsScanned++;
      const messagedUsers = new Set(state.usersByMedia[mediaId] || []);
      const fields = encodeURIComponent("id,text,username,timestamp,from,replies{id,username,from}");
      const firstCommentsUrl = `${base}/${mediaId}/comments?fields=${fields}&limit=100`;
      let nextUrl = firstCommentsUrl;
      if (state.commentCursors[mediaId]) {
        try { nextUrl = safePagingUrl(state.commentCursors[mediaId], base, `${mediaId}/comments`); }
        catch {
          delete state.commentCursors[mediaId];
          if (!dryRun) stateDirty = true;
        }
      }
      const comments = [];
      let pages = 0;
      while (nextUrl && pages < config.maxPages && subrequestBudget > 4) {
        subrequestBudget--;
        try {
          const result = await apiFetch(nextUrl, token);
          comments.push(...(result.data || []));
          nextUrl = safePagingUrl(result.paging?.next, base, `${mediaId}/comments`);
          pages++;
        } catch (err) {
          if (!dryRun && isRateLimitError(err.message)) {
            rateLimited = true;
            state.cooldownUntil = Math.floor(Date.now() / 1000) + config.cooldownSec;
            stateDirty = true;
            actions.push({ rateLimited: true, error: err.message });
            break;
          }
          if (!dryRun && isAuthError(err)) {
            state.halted = { reason: `Meta authorization/permission failure: ${err.message}`, at: Math.floor(Date.now() / 1000) };
            stateDirty = true;
            actions.push({ error: state.halted.reason });
            break;
          }
          if (!dryRun && state.commentCursors[mediaId] && err.httpStatus >= 400 && err.httpStatus < 500) {
            delete state.commentCursors[mediaId];
            stateDirty = true;
          }
          throw err;
        }
      }
      if (rateLimited || state.halted) break;
      moreComments ||= !!nextUrl;
      let pageComplete = true;
      comments.sort((a, b) => String(a.timestamp || "").localeCompare(String(b.timestamp || "")));
      scannedComments += comments.length;
      for (const c of comments) {
        if (rateLimited || sentThisRun >= maxSendsThisRun || subrequestBudget < 3) { pageComplete = false; break; }
        if (!dryRun && state.sentTs.length >= config.maxHourly) { pageComplete = false; break; }
        const cid = String(c.id || "");
        const text = c.text || "";
        const username = (c.username || c.from?.username || "").trim();
        const userId = c.from?.id ? String(c.from.id) : "";
        const userKeys = [...new Set([username.toLowerCase(), userId].filter(Boolean))];
        const userKey = userKeys[0] || "";
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cid) || Object.hasOwn(Object.prototype, cid) || processedSet.has(cid)) continue;
        if (!userKey || userKeys.some((key) => key.length > 300) || c.replies?.paging?.next) {
          actions.push({ warn: `Skipped ${cid}: missing user identity or incomplete replies` });
          continue;
        }
        const rejection = state.rejected[cid];
        if (rejection && (rejection.blocked || rejection.nextAt > nowSec)) continue;
        if ((ownUser && username.toLowerCase() === ownUser) || (userId && userId === igUserId)) {
          if (!dryRun) markProcessed(cid);
          continue;
        }
        // Invalid or future timestamps are not permanently marked: Meta may correct them.
        if (!isWithin7Days(c.timestamp)) continue;
        if (ownerAlreadyReplied(c, ownUser, igUserId)) {
          skippedOwner++;
          for (const key of userKeys) messagedUsers.add(key);
          if (!dryRun) {
            markProcessed(cid);
            state.usersByMedia[mediaId] = Array.from(messagedUsers);
          }
          continue;
        }
        if (userKeys.some((key) => messagedUsers.has(key))) {
          for (const key of userKeys) messagedUsers.add(key);
          if (!dryRun) {
            markProcessed(cid);
            state.usersByMedia[mediaId] = Array.from(messagedUsers);
          }
          continue;
        }
        // Unmatched comments remain eligible when rules are changed later.
        const rule = findMatchingRule(text, mediaId, rules);
        if (!rule) continue;
        const publicReply = PUBLIC_REPLIES[Math.floor(Math.random() * PUBLIC_REPLIES.length)];
        if (dryRun) {
          actions.push({ dryRun: true, mediaId, user: `@${username}`, comment: text.slice(0, 40), publicReply });
          for (const key of userKeys) messagedUsers.add(key);
          sentThisRun++;
          continue;
        }

        // Write-ahead intent: never send if we cannot durably record the attempt.
        state.pendingDm = { cid, mediaId, userKey, userKeys, ts: Math.floor(Date.now() / 1000) };
        stateDirty = true;
        await checkpoint();
        subrequestBudget--;
        try {
          await apiFetch(`${base}/${encodeURIComponent(igUserId)}/messages`, token, "POST", buildDmPayload(cid, rule.dmMessage));
        } catch (err) {
          actions.push({ error: `DM failed for @${username} (${cid}): ${err.message}` });
          if (err.httpStatus >= 400 && err.httpStatus < 500 && err.httpStatus !== 408) {
            state.pendingDm = null;
            if (isRateLimitError(err.message)) {
              rateLimited = true;
              state.cooldownUntil = Math.floor(Date.now() / 1000) + config.cooldownSec;
            } else if ([401, 403].includes(err.httpStatus) || [10, 190, 200].includes(err.metaCode)) {
              state.halted = { reason: `Meta authorization/permission failure: ${err.message}`, at: Math.floor(Date.now() / 1000) };
            } else {
              const attempt = (state.rejected[cid]?.attempt || 0) + 1;
              state.rejected[cid] = { attempt, updatedAt: Math.floor(Date.now() / 1000), nextAt: Math.floor(Date.now() / 1000) + Math.min(3600, 600 * 2 ** (attempt - 1)), blocked: attempt >= 3, error: err.message };
            }
            stateDirty = true;
            await checkpoint();
            if (rateLimited || state.halted) break;
            continue;
          }
          // Leave the intent for conservative recovery and stop this run.
          if (isRateLimitError(err.message)) {
            rateLimited = true;
            state.cooldownUntil = Math.floor(Date.now() / 1000) + config.cooldownSec;
            stateDirty = true;
            await checkpoint();
          }
          actions.push({ warn: `DM outcome unknown for ${cid}; it will not be retried automatically.` });
          break;
        }
        recordDm(state, state.pendingDm);
        delete state.rejected[cid];
        processedSet.add(cid);
        for (const key of userKeys) messagedUsers.add(key);
        stateDirty = true;
        await checkpoint(); // Persist before the public reply or any further network request.
        sentThisRun++;
        actions.push({ sent: true, mediaId, user: `@${username}`, publicReply });
        try {
          subrequestBudget--;
          await apiFetch(`${base}/${encodeURIComponent(cid)}/replies`, token, "POST", { message: publicReply });
        } catch (err) {
          actions.push({ warn: `Public reply failed for ${cid}: ${err.message}` });
          if (isRateLimitError(err.message)) {
            rateLimited = true;
            state.cooldownUntil = Math.floor(Date.now() / 1000) + config.cooldownSec;
            stateDirty = true;
            await checkpoint();
          }
        }
      }
      if (!pageComplete || state.pendingDm || state.halted || rateLimited) moreComments = true;
      if (!dryRun && pageComplete && !state.pendingDm && !state.halted && !rateLimited) {
        if (nextUrl) state.commentCursors[mediaId] = nextUrl;
        else delete state.commentCursors[mediaId];
        stateDirty = true;
      }
      if (state.pendingDm || state.halted) break;
    }
  } finally {
    if (!dryRun) {
      const progress = offset + reelsScanned;
      if (progress < allReels.length) state.mediaOffset = progress;
      else { state.mediaOffset = 0; state.mediaCursor = followingMedia; }
      stateDirty = true;
    }
    await checkpoint();
  }
  return { ok: !state.halted && !actions.some((action) => action.error || action.warn), dryRun, rateLimited, activeRules: rules.length, reelsScanned, commentsScanned: scannedComments, pagination: { moreMedia: moreMedia || offset + reelsScanned < allReels.length, moreComments }, skippedOwnerReplied: skippedOwner, sentThisRun, sentLastHour: state.sentTs.length, hourlyCap: config.maxHourly, actions };
}

// One named Durable Object serializes cron, manual runs and status across all isolates.
export class SweepCoordinator {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = { ...env, STATE_STORE: ctx.storage };
    this.busy = false;
  }

  async fetch(request) {
    if (this.busy) return Response.json({ ok: false, error: "A sweep or status request is already running" }, { status: 409 });
    this.busy = true;
    try {
      const url = new URL(request.url);
      if (url.pathname === "/run") {
        const dry = url.searchParams.get("dry") === "1";
        try {
          const result = await runSweep(this.env, dry, parseInt(url.searchParams.get("max") || "0", 10) || 0);
          if (!dry) {
            const warnings = result.actions?.filter((action) => action.error || action.warn).length || 0;
            const summary = { at: new Date().toISOString(), ok: result.ok !== false, paused: !!result.paused, rateLimited: !!result.rateLimited, sent: result.sentThisRun || 0, warnings, pagination: result.pagination || null, reason: result.reason || null };
            await this.ctx.storage.put("lastRun", summary);
            if (!summary.ok || warnings) await this.ctx.storage.put("lastFailure", summary);
          }
          return Response.json(result);
        } catch (err) {
          if (!dry) {
            const failure = { at: new Date().toISOString(), ok: false, error: err.message };
            await this.ctx.storage.put("lastRun", failure);
            await this.ctx.storage.put("lastFailure", failure);
          }
          throw err;
        }
      }
      if (url.pathname === "/resume") {
        const state = await loadState(this.env);
        state.halted = null;
        await saveState(this.env, state);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/review") {
        let body;
        try { body = await request.json(); } catch { return Response.json({ ok: false, error: "Expected JSON" }, { status: 400 }); }
        if (!body || typeof body.commentId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.commentId) || Object.hasOwn(Object.prototype, body.commentId) || !["acknowledge", "retry", "reset_rejection"].includes(body.action)) return Response.json({ ok: false, error: "Invalid review request" }, { status: 400 });
        const state = await loadState(this.env);
        const cid = body.commentId;
        if (body.action === "reset_rejection") {
          if (!state.rejected[cid]) return Response.json({ ok: false, error: "Rejected comment not found" }, { status: 404 });
          delete state.rejected[cid];
        } else {
          const index = state.uncertain.findIndex((item) => item.cid === cid);
          if (index < 0) return Response.json({ ok: false, error: "Uncertain comment not found" }, { status: 404 });
          const item = state.uncertain[index];
          if (body.action === "retry") {
            state.processed = state.processed.filter((id) => id !== cid);
            const keys = new Set(item.userKeys || [item.userKey]);
            state.usersByMedia[item.mediaId] = (state.usersByMedia[item.mediaId] || []).filter((user) => !keys.has(user));
          }
          state.uncertain.splice(index, 1);
        }
        await saveState(this.env, state);
        return Response.json({ ok: true, action: body.action });
      }
      if (url.pathname === "/status") {
        const state = await loadState(this.env);
        let rules = [];
        let sheet = { ok: true };
        try { rules = await loadRules(this.env); } catch (err) { sheet = { ok: false, error: err.message }; }
        const nowSec = Math.floor(Date.now() / 1000);
        let config;
        let configuration = { ok: true };
        try { config = getConfig(this.env); } catch (err) { configuration = { ok: false, error: err.message }; }
        let tokenCheck = { state: this.env.IG_ACCESS_TOKEN ? "not_checked" : "missing" };
        if (url.searchParams.get("check") === "1" && this.env.IG_ACCESS_TOKEN) {
          try {
            const token = this.env.IG_ACCESS_TOKEN.trim();
            const identity = await apiFetch(`${getApiBase(token, this.env)}/${encodeURIComponent(this.env.IG_USER_ID || "me")}?fields=id`, token);
            tokenCheck = identity.id ? { state: "valid" } : { state: "inconclusive" };
          } catch (err) { tokenCheck = { state: "failed", error: err.message }; }
        }
        return Response.json({ ok: sheet.ok && configuration.ok, sheet, configuration, activeRules: rules.length, rulesPreview: rules.map((r) => ({ keywords: r.keywords, hasMediaFilter: !!r.mediaId })), totalProcessedComments: state.processed.length, sentLastHour: state.sentTs.filter((t) => t >= nowSec - 3600 && t <= nowSec).length, hourlyCap: config?.maxHourly ?? null, cooldownMinutesRemaining: state.cooldownUntil > nowSec ? Math.ceil((state.cooldownUntil - nowSec) / 60) : 0, pendingDm: state.pendingDm, uncertain: state.uncertain, rejected: state.rejected, halted: state.halted, tokenCheck, lastRun: await this.ctx.storage.get("lastRun") || null, lastFailure: await this.ctx.storage.get("lastFailure") || null });
      }
      return new Response("Not found", { status: 404 });
    } catch (err) {
      return Response.json({ ok: false, error: err.message }, { status: 500 });
    } finally {
      this.busy = false;
    }
  }
}

function coordinator(env) {
  if (!env.SWEEP_COORDINATOR) throw new Error("Missing SWEEP_COORDINATOR Durable Object binding");
  return env.SWEEP_COORDINATOR.get(env.SWEEP_COORDINATOR.idFromName("global"));
}

export { parseCSV, normalizeText, findMatchingRule, isWithin7Days, buildDmPayload, isRateLimitError, runSweep };

async function secretsEqual(a, b) {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([crypto.subtle.digest("SHA-256", encoder.encode(a)), crypto.subtle.digest("SHA-256", encoder.encode(b))]);
  const x = new Uint8Array(left), y = new Uint8Array(right);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i] ^ y[i];
  return difference === 0;
}

export default {
  // 1) Automatic 24/7 Cron Trigger (every 5 minutes)
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
      const response = await coordinator(env).fetch("https://coordinator/run");
      const result = await response.json();
      console.log("CRON_RESULT:", JSON.stringify({ ok: result.ok, paused: !!result.paused, rateLimited: !!result.rateLimited, sentThisRun: result.sentThisRun, commentsScanned: result.commentsScanned, pagination: result.pagination }));
      if (!response.ok || result.ok === false) console.error("CRON_FAILED:", response.status, result.error || result.reason || "sweep had failures; see status");
      } catch (err) {
        console.error("CRON_FAILED:", err.message);
        throw err;
      }
    })());
  },

  // Admin secrets are accepted only in an Authorization header, never in URLs.
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/" && request.method === "GET") {
      return new Response("Sysy IG Auto-DM Worker is running.", { headers: { "Cache-Control": "no-store" } });
    }
    if (url.searchParams.has("secret")) {
      return Response.json({ ok: false, error: "URL secrets are not accepted. Use Authorization: Bearer." }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    if (!["/status", "/run", "/resume", "/review"].includes(url.pathname)) return new Response("Not found", { status: 404 });
    const auth = request.headers.get("Authorization") || "";
    const configured = (env.ADMIN_SECRET || "").trim();
    const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!configured || !provided || provided.length > 1024 || !(await secretsEqual(provided, configured))) {
      return Response.json({ ok: false, error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store", "WWW-Authenticate": "Bearer" } });
    }
    const expectedMethod = url.pathname === "/status" ? "GET" : "POST";
    if (request.method !== expectedMethod) return new Response("Method not allowed", { status: 405, headers: { Allow: expectedMethod, "Cache-Control": "no-store" } });
    if (url.pathname === "/run") {
      const dry = url.searchParams.get("dry");
      const max = url.searchParams.get("max");
      if (dry !== null && dry !== "0" && dry !== "1") return Response.json({ ok: false, error: "dry must be 0 or 1" }, { status: 400 });
      if (max !== null && (!/^[1-5]$/.test(max))) return Response.json({ ok: false, error: "max must be an integer from 1 to 5" }, { status: 400 });
    }
    try {
      const internalUrl = new URL(url.pathname, "https://coordinator");
      for (const key of url.pathname === "/run" ? ["dry", "max"] : ["check"]) {
        if (url.searchParams.has(key)) internalUrl.searchParams.set(key, url.searchParams.get(key));
      }
      let options;
      if (url.pathname === "/review") {
        const body = await request.text();
        if (body.length > 4096) return Response.json({ ok: false, error: "Request too large" }, { status: 413 });
        options = { method: "POST", body, headers: { "Content-Type": "application/json" } };
      }
      const response = await coordinator(env).fetch(internalUrl.toString(), options);
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    } catch (err) {
      console.error("ADMIN_REQUEST_FAILED:", err.message);
      return Response.json({ ok: false, error: "Internal error" }, { status: 500, headers: { "Cache-Control": "no-store" } });
    }
  },
};
