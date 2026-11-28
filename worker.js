/**
 * 24/7 Free Instagram Comment-to-DM Automation (Cloudflare Workers + Google Sheet Control Panel)
 * - Runs every 5 minutes via Cloudflare Cron Trigger (even when PC is OFF) — $0/month forever!
 * - Auto-discovers your latest 3 Reels (NO media_id needed ever!).
 * - Reads keyword rules + DM messages from a published Google Sheet CSV (add 1 row from your phone for any new Reel!).
 * - Automatically skips comments you already replied to manually + already-processed comments (stored in KV: STATE_KV).
 * - Respects Meta's 7-day Private Reply window + safe hourly cap (60 DMs/hr) + max 5 sends/run + 15-min auto-cooldown on rate limits.
 *
 * Required Cloudflare Bindings & Environment Variables:
 *   KV Namespace Binding : STATE_KV
 *   Secret               : IG_ACCESS_TOKEN   (Your Instagram/Meta Access Token)
 *   Variable             : IG_USER_ID        (e.g. "17841400000000000")
 *   Variable             : OWN_USERNAME      (e.g. "your_instagram_username")
 *   Variable             : SHEET_CSV_URL     (Published Google Sheet CSV URL)
 *   Secret               : ADMIN_SECRET      (Any strong password you pick for /status and /run?dry=1)
 */

const API_VERSION = "v21.0";
const MAX_REELS_TO_SCAN = 3;
const MAX_MEDIA_FETCH_CANDIDATES = 8; // Fetch recent media so feed image posts do not evict active Reels
const MAX_SENDS_PER_RUN = 5; // 5 DMs + 5 public replies = 10 writes + <=5 reads = <=15 calls/run (<=180/hr < Meta's 200/hr dev ceiling)
const MAX_DMS_PER_HOUR = 60;
const MAX_COMMENT_PAGES_PER_REEL = 1; // 100 newest comments/reel keeps read calls bounded under 200/hr ceiling
const RATE_LIMIT_COOLDOWN_SEC = 15 * 60;
const FETCH_TIMEOUT_MS = 10_000;
const TOKEN_REFRESH_INTERVAL_SEC = 25 * 24 * 3600; // Refresh 60-day IGAA tokens every 25 days
const MAX_TRACKED_MEDIA = 50;
const MAX_USERS_PER_MEDIA = 500;
const USE_BUTTON_CARD = true;
const DEFAULT_BUTTON_TITLE = "افتح الدليل الآن";

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001, 80002, 80006]);
const TERMINAL_COMMENT_CODES = new Set([551, 10900, 10903]);
const TERMINAL_COMMENT_SUBCODES = new Set([1545041, 1893049, 2534014, 2534022, 2534025, 2534041]);
const LINK_PREVIEW_BOT_RE = /TelegramBot|WhatsApp|Slackbot|Twitterbot|facebookexternalhit|Discordbot|LinkedInBot|SkypeUriPreview/i;

const PUBLIC_REPLIES = [
  "تم، بعتلك الدليل في الرسايل 👌",
  "شوف الإنبوكس عندك، اللينك وصلك حالا 🙌",
  "تمام، بعتلك الدليل على الخاص 🚀",
  "هتلاقي الدليل في الرسايل عندك 👇",
  "وصلك الدليل في الخاص، بالتوفيق يا رب 🔥",
];

class MetaApiError extends Error {
  constructor(status, text, parsedError = null) {
    super(`HTTP ${status}: ${String(text || "").slice(0, 300)}`);
    this.name = "MetaApiError";
    this.status = status;
    this.code = typeof parsedError?.code === "number" ? parsedError.code : undefined;
    this.subcode = typeof parsedError?.error_subcode === "number" ? parsedError.error_subcode : undefined;
    this.isTransient = parsedError?.is_transient === true;
    this.metaMessage = typeof parsedError?.message === "string" ? parsedError.message : "";
  }
}

function getApiBase(token) {
  const t = (token || "").trim();
  if (t.startsWith("EA")) {
    return `https://graph.facebook.com/${API_VERSION}`;
  }
  return `https://graph.instagram.com/${API_VERSION}`;
}

export function normalizeText(text = "") {
  return String(text)
    .trim()
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي");
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Truncates by Unicode code points (Array.from) so 2-unit UTF-16 emoji surrogate pairs
 * are never sliced in half into invalid lone surrogates (\uD800-\uDFFF).
 */
export function truncateCodePoints(text = "", maxCodePoints = 78) {
  const cps = Array.from(String(text));
  if (cps.length <= maxCodePoints) return cps.join("");
  return cps.slice(0, maxCodePoints - 1).join("").trim() + "…";
}

/**
 * Unicode-aware whole-token / phrase matcher.
 * - Prevents short ASCII tokens like "yt" from matching inside "anything", "python", or "analytics".
 * - Allows common attached Arabic clitics (ال / وال / بال / فال / لل / و / ف / ب / ل) on Arabic words >= 3 chars.
 */
export function matchesKeywordToken(normalizedComment, normalizedKeyword) {
  if (!normalizedComment || !normalizedKeyword) return false;
  const isArabicWord = /^[\u0600-\u06FF]{3,}$/.test(normalizedKeyword);
  const arabicPrefix = isArabicWord ? "(?:وال|بال|فال|لل|ال|و|ف|ب|ل)?" : "";
  const pattern = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_])${arabicPrefix}${escapeRegex(normalizedKeyword)}(?:$|[^\\p{L}\\p{N}_])`,
    "u"
  );
  return pattern.test(normalizedComment);
}

/**
 * Full RFC-4180 CSV parser (strips UTF-8 BOM & supports multi-line Arabic messages + quoted commas)
 */
export function parseCSV(csvText) {
  const cleanCsv = String(csvText || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < cleanCsv.length; i++) {
    const ch = cleanCsv[i];
    const next = cleanCsv[i + 1];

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
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function loadRules(env) {
  if (!env.SHEET_CSV_URL) {
    return [];
  }
  const res = await fetch(env.SHEET_CSV_URL, {
    cf: { cacheTtl: 60 },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Google Sheet CSV: HTTP ${res.status}`);
  }
  const csv = await res.text();
  const rows = parseCSV(csv);
  if (rows.length < 2) return [];

  const rules = [];
  for (let i = 1; i < rows.length; i++) {
    const [
      rawKeywords = "",
      rawMessage = "",
      rawActive = "YES",
      rawMediaId = "",
      rawExcludes = "",
    ] = rows[i];
    const active = rawActive.trim().toUpperCase();
    if (active === "NO" || active === "FALSE" || active === "0") continue;

    const keywords = [];
    const excludes = [];
    for (const token of rawKeywords.split(/[,،\n]+/)) {
      const trimmed = token.trim();
      if (!trimmed) continue;
      if ((trimmed.startsWith("!") || trimmed.startsWith("-")) && trimmed.length > 1) {
        const normEx = normalizeText(trimmed.slice(1));
        if (normEx) excludes.push(normEx);
      } else {
        const normKw = normalizeText(trimmed);
        if (normKw) keywords.push(normKw);
      }
    }
    for (const ex of rawExcludes.split(/[,،\n]+/)) {
      const normEx = normalizeText(ex);
      if (normEx) excludes.push(normEx);
    }

    const dmMessage = rawMessage.trim();
    const mediaId = rawMediaId.trim();

    if (keywords.length > 0 && dmMessage) {
      rules.push({ keywords, excludes, dmMessage, mediaId });
    }
  }
  return rules;
}

const DEFAULT_ARABIC_NEGATIONS = [
  "مفيش اي دليل",
  "مفيش دليل",
  "لا يوجد دليل",
  "بدون دليل",
  "فين الدليل العلمي",
];

export function findMatchingRule(commentText, mediaId, rules) {
  const norm = normalizeText(commentText);
  if (!norm) return null;
  for (const rule of rules) {
    if (rule.mediaId && rule.mediaId !== mediaId) continue;
    if (rule.excludes?.some((ex) => matchesKeywordToken(norm, ex) || norm.includes(ex))) {
      continue;
    }
    const matchedKw = rule.keywords.find((kw) => matchesKeywordToken(norm, kw));
    if (!matchedKw) continue;
    if (
      (matchedKw === "دليل" || matchedKw === "الدليل") &&
      DEFAULT_ARABIC_NEGATIONS.some((neg) => norm.includes(neg))
    ) {
      continue;
    }
    return rule;
  }
  return null;
}

function isWithin7Days(tsStr) {
  if (!tsStr) return true;
  const cleaned = tsStr.endsWith("+0000") ? tsStr.slice(0, -5) + "+00:00" : tsStr;
  const ms = Date.parse(cleaned);
  if (Number.isNaN(ms)) return true;
  const maxAgeMs = (6 * 24 + 23) * 3600 * 1000; // 6d 23h safety margin
  return Date.now() - ms <= maxAgeMs;
}

function ownerAlreadyReplied(comment, ownUser) {
  if (!ownUser) return false;
  const replies = comment?.replies?.data || [];
  return replies.some((r) => {
    const u = (r.username || r.from?.username || "").trim().toLowerCase();
    return u === ownUser;
  });
}

async function apiFetch(url, token, method = "GET", payload = null) {
  const opts = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
    json = { raw: text };
  }
  if (!res.ok || json?.error) {
    throw new MetaApiError(res.status, text, json?.error || null);
  }
  return json;
}

/**
 * Distinguishes true account/app rate limits from per-comment terminal refusals
 * (such as a single user blocking DMs via HTTP 403 / code 200 subcode 2534041)
 * and non-follower template rejections (code 2 subcode 1545133 / code 100).
 */
export function classifyMetaError(err) {
  const status = err?.status ?? 0;
  const code = err?.code;
  const subcode = err?.subcode;
  const msg = String(err?.metaMessage || err?.message || "").toLowerCase();

  if (code === 190 || code === 102 || status === 401) {
    return "auth";
  }
  if (
    (code !== undefined && TERMINAL_COMMENT_CODES.has(code)) ||
    (subcode !== undefined && TERMINAL_COMMENT_SUBCODES.has(subcode))
  ) {
    return "terminal_comment";
  }
  if (
    status === 429 ||
    (code !== undefined && RATE_LIMIT_CODES.has(code)) ||
    msg.includes("(#4)") ||
    msg.includes("(#17)") ||
    msg.includes("(#32)") ||
    msg.includes("(#613)") ||
    msg.includes("request limit reached") ||
    msg.includes("rate limit")
  ) {
    return "rate_limit";
  }
  if (code === 2 && subcode === 1545133) {
    return "template_rejected";
  }
  if (status === 400 && code === 100 && subcode === undefined) {
    return "template_rejected";
  }
  if (status === 403 || (status >= 400 && status < 500)) {
    return "terminal_comment";
  }
  return "transient";
}

async function loadState(env) {
  if (!env.STATE_KV) {
    return { processed: [], usersByMedia: {}, sentTs: [], cooldownUntil: 0, tokenOverride: null, tokenRefreshedAt: 0 };
  }
  const raw = await env.STATE_KV.get("state", "json");
  if (!raw) {
    return { processed: [], usersByMedia: {}, sentTs: [], cooldownUntil: 0, tokenOverride: null, tokenRefreshedAt: 0 };
  }
  return {
    processed: Array.isArray(raw.processed) ? raw.processed : [],
    usersByMedia: raw.usersByMedia && typeof raw.usersByMedia === "object" ? raw.usersByMedia : {},
    sentTs: Array.isArray(raw.sentTs) ? raw.sentTs : [],
    cooldownUntil: Number(raw.cooldownUntil || 0),
    tokenOverride: typeof raw.tokenOverride === "string" ? raw.tokenOverride : null,
    tokenRefreshedAt: Number(raw.tokenRefreshedAt || 0),
  };
}

async function saveState(env, state, activeMediaIds = null) {
  if (!env.STATE_KV) return;
  if (state.processed.length > 3000) {
    state.processed = state.processed.slice(-3000);
  }
  // Prune usersByMedia so KV JSON never grows unboundedly across months of Reels
  const mediaKeys = Object.keys(state.usersByMedia || {});
  if (activeMediaIds && activeMediaIds.size > 0 && mediaKeys.length > MAX_TRACKED_MEDIA) {
    const keepKeys = mediaKeys.filter((k) => activeMediaIds.has(k)).slice(-MAX_TRACKED_MEDIA);
    const nextMap = {};
    for (const k of keepKeys) {
      nextMap[k] = (state.usersByMedia[k] || []).slice(-MAX_USERS_PER_MEDIA);
    }
    state.usersByMedia = nextMap;
  } else {
    if (mediaKeys.length > MAX_TRACKED_MEDIA) {
      for (const k of mediaKeys.slice(0, mediaKeys.length - MAX_TRACKED_MEDIA)) {
        delete state.usersByMedia[k];
      }
    }
    for (const k of Object.keys(state.usersByMedia || {})) {
      if (Array.isArray(state.usersByMedia[k]) && state.usersByMedia[k].length > MAX_USERS_PER_MEDIA) {
        state.usersByMedia[k] = state.usersByMedia[k].slice(-MAX_USERS_PER_MEDIA);
      }
    }
  }
  await env.STATE_KV.put("state", JSON.stringify(state));
}

async function resolveActiveToken(env, state, nowSec, dryRun) {
  const envToken = (env.IG_ACCESS_TOKEN || "").trim();
  const activeToken = (state.tokenOverride || envToken).trim();
  if (!activeToken) throw new Error("Missing IG_ACCESS_TOKEN secret");

  // Page/System-User tokens (EA...) do not use ig_refresh_token; 60-day IG Login tokens (IGAA...) do.
  if (dryRun || activeToken.startsWith("EA")) {
    return { token: activeToken, refreshed: false };
  }
  if (state.tokenRefreshedAt === 0) {
    state.tokenRefreshedAt = nowSec;
    return { token: activeToken, refreshed: true };
  }
  if (nowSec - state.tokenRefreshedAt < TOKEN_REFRESH_INTERVAL_SEC) {
    return { token: activeToken, refreshed: false };
  }

  try {
    const refreshUrl = new URL("https://graph.instagram.com/refresh_access_token");
    refreshUrl.searchParams.set("grant_type", "ig_refresh_token");
    refreshUrl.searchParams.set("access_token", activeToken);
    const res = await fetch(refreshUrl.toString(), {
      method: "GET",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && typeof json.access_token === "string" && json.access_token.length > 20) {
      state.tokenOverride = json.access_token;
      state.tokenRefreshedAt = nowSec;
      return { token: json.access_token, refreshed: true };
    }
  } catch {
    // Keep existing token on transient refresh error; retry next sweep.
  }
  return { token: activeToken, refreshed: false };
}

export function buildDmPayload(cid, dmMessage, forcePlainText = false) {
  const urlMatch = String(dmMessage || "").match(/https?:\/\/[^\s]+/i);
  if (!forcePlainText && USE_BUTTON_CARD && urlMatch) {
    const url = urlMatch[0].replace(/[),.،]+$/, "");
    const cleanLines = String(dmMessage)
      .replace(urlMatch[0], "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    // Generic template limits: title <= 80 chars, subtitle <= 80 chars, button title <= 20 chars
    const rawTitle = cleanLines[0] || "الدليل اللي طلبته جاهز 👇";
    const rawSubtitle = cleanLines.slice(1).join(" ") || "اضغط على الزرار تحت لفتح الدليل مباشرة";
    const title = truncateCodePoints(rawTitle, 78);
    const subtitle = truncateCodePoints(rawSubtitle, 78);
    const buttonTitle = truncateCodePoints(DEFAULT_BUTTON_TITLE, 20);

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
                    title: buttonTitle,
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
    message: { text: String(dmMessage || "") },
  };
}

async function verifySecretConstantTime(provided, expected) {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function extractAdminSecret(request, url) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const headerSecret = request.headers.get("X-Admin-Secret");
  if (headerSecret) return headerSecret.trim();
  return (url.searchParams.get("secret") || "").trim();
}

async function runSweep(env, dryRun = false, maxOverride = 0) {
  const maxSendsThisRun = maxOverride > 0 ? Math.min(maxOverride, MAX_SENDS_PER_RUN) : MAX_SENDS_PER_RUN;
  const igUserId = (env.IG_USER_ID || "me").trim();
  const ownUser = (env.OWN_USERNAME || "").trim().toLowerCase().replace(/^@/, "");

  const state = await loadState(env);
  const processedSet = new Set(state.processed);
  const nowSec = Math.floor(Date.now() / 1000);
  state.sentTs = state.sentTs.filter((t) => t >= nowSec - 3600);

  const { token, refreshed: tokenDirty } = await resolveActiveToken(env, state, nowSec, dryRun);
  let stateDirty = tokenDirty;

  if (!dryRun && state.cooldownUntil && nowSec < state.cooldownUntil) {
    const minsLeft = Math.ceil((state.cooldownUntil - nowSec) / 60);
    if (stateDirty) await saveState(env, state);
    return {
      ok: true,
      paused: true,
      reason: `Meta rate-limit cooldown active (${minsLeft} min remaining, 0 API calls made)`,
      sentThisRun: 0,
      sentLastHour: state.sentTs.length,
    };
  }

  if (!dryRun && state.sentTs.length >= MAX_DMS_PER_HOUR) {
    if (stateDirty) await saveState(env, state);
    return {
      ok: true,
      paused: true,
      reason: `Hourly safe limit reached (${state.sentTs.length}/${MAX_DMS_PER_HOUR})`,
      sentThisRun: 0,
      sentLastHour: state.sentTs.length,
    };
  }

  const base = getApiBase(token);
  const rules = await loadRules(env);
  if (rules.length === 0) {
    if (!dryRun && stateDirty) await saveState(env, state);
    return { ok: true, message: "No active rules found in Google Sheet.", sentThisRun: 0 };
  }

  let subrequestBudget = 44;
  subrequestBudget -= 2; // Sheet + media list

  // 1) Fetch recent media & prioritize Reels within 7-day window + include any explicit rule.mediaId
  let mediaRes;
  try {
    mediaRes = await apiFetch(
      `${base}/${encodeURIComponent(igUserId)}/media?fields=id,timestamp,media_product_type&limit=${MAX_MEDIA_FETCH_CANDIDATES}`,
      token
    );
  } catch (err) {
    if (!dryRun && classifyMetaError(err) === "rate_limit") {
      state.cooldownUntil = nowSec + RATE_LIMIT_COOLDOWN_SEC;
      await saveState(env, state);
      return {
        ok: true,
        paused: true,
        reason: `Meta rate limit on media fetch — cooling down 15 min: ${err.message}`,
        sentThisRun: 0,
      };
    }
    if (!dryRun && stateDirty) await saveState(env, state);
    throw err;
  }

  const freshMedia = (mediaRes.data || []).filter((m) => isWithin7Days(m.timestamp));
  const reelsFirst = [
    ...freshMedia.filter((m) => m.media_product_type === "REELS"),
    ...freshMedia.filter((m) => m.media_product_type !== "REELS"),
  ];
  const selectedMap = new Map();
  for (const m of reelsFirst) {
    if (selectedMap.size >= MAX_REELS_TO_SCAN) break;
    selectedMap.set(String(m.id), m);
  }

  // Ensure explicit Column D media_id targets are never silently dropped when >3 newer posts exist
  const explicitIds = [...new Set(rules.map((r) => r.mediaId).filter(Boolean))];
  for (const targetId of explicitIds) {
    if (selectedMap.has(targetId) || subrequestBudget < 6) continue;
    const inFresh = freshMedia.find((m) => String(m.id) === targetId);
    if (inFresh) {
      selectedMap.set(targetId, inFresh);
      continue;
    }
    subrequestBudget--;
    try {
      const mInfo = await apiFetch(
        `${base}/${encodeURIComponent(targetId)}?fields=id,timestamp,media_product_type`,
        token
      );
      if (mInfo?.id && isWithin7Days(mInfo.timestamp)) {
        selectedMap.set(String(mInfo.id), mInfo);
      }
    } catch {
      // Explicit media_id may be >7d old or inaccessible; skip safely without aborting other Reels.
    }
  }

  const mediaList = Array.from(selectedMap.values());
  const activeMediaIds = new Set(mediaList.map((m) => String(m.id)));

  let sentThisRun = 0;
  let scannedComments = 0;
  let skippedOwner = 0;
  let rateLimited = false;
  const actions = [];

  try {
    for (const media of mediaList) {
      if (rateLimited || sentThisRun >= maxSendsThisRun || subrequestBudget < 4) break;
      const mediaId = String(media.id);
      const messagedUsers = new Set(state.usersByMedia[mediaId] || []);

      const fields = encodeURIComponent("id,text,username,timestamp,from,replies{id,username,from}");
      let nextUrl = `${base}/${encodeURIComponent(mediaId)}/comments?fields=${fields}&order=reverse_chronological&limit=100`;
      const comments = [];
      let pages = 0;
      let mediaFetchFailed = false;

      while (nextUrl && pages < MAX_COMMENT_PAGES_PER_REEL && subrequestBudget > 4) {
        subrequestBudget--;
        try {
          const cRes = await apiFetch(nextUrl, token);
          comments.push(...(cRes.data || []));
          nextUrl = cRes.paging?.next || null;
          pages++;
        } catch (cErr) {
          const errKind = classifyMetaError(cErr);
          if (!dryRun && errKind === "rate_limit") {
            rateLimited = true;
            state.cooldownUntil = Math.floor(Date.now() / 1000) + RATE_LIMIT_COOLDOWN_SEC;
            stateDirty = true;
            actions.push({ rateLimited: true, error: cErr.message });
            break;
          }
          // Isolate per-media failure so already-sent DMs on earlier Reels are never lost!
          mediaFetchFailed = true;
          actions.push({ warn: `Comments fetch failed for media ${mediaId}: ${cErr.message}` });
          break;
        }
      }
      if (rateLimited) break;
      if (mediaFetchFailed) continue;

      // Oldest first among retrieved batch
      comments.sort((a, b) => String(a.timestamp || "").localeCompare(String(b.timestamp || "")));
      scannedComments += comments.length;

      for (const c of comments) {
        if (rateLimited || sentThisRun >= maxSendsThisRun || subrequestBudget < 3) break;
        if (!dryRun && state.sentTs.length >= MAX_DMS_PER_HOUR) break;

        const cid = String(c.id || "");
        const text = c.text || "";
        const username = (c.username || c.from?.username || "").trim();
        const userKey = username.toLowerCase() || String(c.from?.id || cid);

        if (!cid || processedSet.has(cid)) continue;
        if (ownUser && username.toLowerCase() === ownUser) continue;
        if (!isWithin7Days(c.timestamp)) continue;

        if (ownerAlreadyReplied(c, ownUser)) {
          skippedOwner++;
          processedSet.add(cid);
          state.processed.push(cid);
          messagedUsers.add(userKey);
          state.usersByMedia[mediaId] = Array.from(messagedUsers);
          stateDirty = true;
          continue;
        }

        if (messagedUsers.has(userKey)) continue;

        const rule = findMatchingRule(text, mediaId, rules);
        if (!rule) continue;

        const publicReply = PUBLIC_REPLIES[Math.floor(Math.random() * PUBLIC_REPLIES.length)];

        if (dryRun) {
          actions.push({ dryRun: true, mediaId, user: `@${username}`, comment: text.slice(0, 40), publicReply });
          messagedUsers.add(userKey);
          sentThisRun++;
          continue;
        }

        let dmDelivered = false;
        try {
          subrequestBudget--;
          const dmPayload = buildDmPayload(cid, rule.dmMessage, false);
          await apiFetch(`${base}/${encodeURIComponent(igUserId)}/messages`, token, "POST", dmPayload);
          dmDelivered = true;
        } catch (dmErr) {
          const errKind = classifyMetaError(dmErr);
          const hasUrl = /https?:\/\/[^\s]+/i.test(rule.dmMessage);

          // If Generic Template card was rejected for a non-follower (e.g. code 100 or 2/1545133), attempt 1 plain-text fallback
          if (errKind === "template_rejected" && USE_BUTTON_CARD && hasUrl && subrequestBudget > 2) {
            try {
              subrequestBudget--;
              const fallbackPayload = buildDmPayload(cid, rule.dmMessage, true);
              await apiFetch(`${base}/${encodeURIComponent(igUserId)}/messages`, token, "POST", fallbackPayload);
              dmDelivered = true;
              actions.push({ info: `Button card rejected for @${username}; plain-text DM fallback succeeded.` });
            } catch (fbErr) {
              const fbKind = classifyMetaError(fbErr);
              actions.push({ error: `DM + plain fallback failed for @${username} (${cid}): ${fbErr.message}` });
              if (fbKind === "rate_limit") {
                rateLimited = true;
                state.cooldownUntil = Math.floor(Date.now() / 1000) + RATE_LIMIT_COOLDOWN_SEC;
                stateDirty = true;
                break;
              }
              // Mark comment processed so a burned/un-replyable comment never blocks future runs
              processedSet.add(cid);
              state.processed.push(cid);
              stateDirty = true;
              continue;
            }
          } else if (errKind === "rate_limit") {
            actions.push({ error: `Rate limit on DM for @${username} (${cid}): ${dmErr.message}` });
            rateLimited = true;
            state.cooldownUntil = Math.floor(Date.now() / 1000) + RATE_LIMIT_COOLDOWN_SEC;
            stateDirty = true;
            break;
          } else if (errKind === "terminal_comment") {
            // Single user blocked DMs or comment already replied/expired -> mark processed and continue!
            actions.push({ skippedTerminal: `Skipped un-replyable comment ${cid} (@${username}): ${dmErr.message}` });
            processedSet.add(cid);
            state.processed.push(cid);
            stateDirty = true;
            continue;
          } else {
            // Auth or 5xx/timeout (may have been delivered on Meta's side -> record processed to prevent duplicate DMs)
            actions.push({ error: `DM uncertain/failed for @${username} (${cid}): ${dmErr.message}` });
            if (errKind !== "auth") {
              processedSet.add(cid);
              state.processed.push(cid);
              stateDirty = true;
            }
            if (errKind === "auth") break;
            continue;
          }
        }

        if (dmDelivered) {
          // Only post "Check your DMs" public reply AFTER the private DM actually succeeded
          try {
            subrequestBudget--;
            await apiFetch(`${base}/${encodeURIComponent(cid)}/replies`, token, "POST", {
              message: publicReply,
            });
          } catch (pubErr) {
            actions.push({ warn: `Public reply failed for ${cid}: ${pubErr.message}` });
            if (classifyMetaError(pubErr) === "rate_limit") {
              rateLimited = true;
              state.cooldownUntil = Math.floor(Date.now() / 1000) + RATE_LIMIT_COOLDOWN_SEC;
            }
          }

          processedSet.add(cid);
          state.processed.push(cid);
          messagedUsers.add(userKey);
          state.usersByMedia[mediaId] = Array.from(messagedUsers);
          state.sentTs.push(Math.floor(Date.now() / 1000));
          state.cooldownUntil = 0;
          stateDirty = true;
          sentThisRun++;
          actions.push({ sent: true, mediaId, user: `@${username}`, publicReply });
        }
      }
    }
  } finally {
    if (!dryRun && stateDirty) {
      await saveState(env, state, activeMediaIds);
    }
  }

  return {
    ok: true,
    dryRun,
    rateLimited,
    activeRules: rules.length,
    reelsScanned: mediaList.length,
    commentsScanned: scannedComments,
    skippedOwnerReplied: skippedOwner,
    sentThisRun,
    sentLastHour: state.sentTs.length,
    hourlyCap: MAX_DMS_PER_HOUR,
    actions,
  };
}

export default {
  // 1) Automatic 24/7 Cron Trigger (every 5 minutes)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runSweep(env, false).then((res) => {
        console.log("CRON_RESULT:", JSON.stringify(res));
      })
    );
  },

  // 2) Manual Status & Dry-Run Check from your Browser/Phone
  async fetch(request, env) {
    const url = new URL(request.url);
    const adminSecret = (env.ADMIN_SECRET || "").trim();
    const providedSecret = extractAdminSecret(request, url);

    if (!(await verifySecretConstantTime(providedSecret, adminSecret))) {
      return new Response("Sysy IG Auto-DM Worker is running.", { status: 200 });
    }

    try {
      if (url.pathname === "/status") {
        const state = await loadState(env);
        const rules = await loadRules(env);
        const nowSec = Math.floor(Date.now() / 1000);
        const lastHour = state.sentTs.filter((t) => t >= nowSec - 3600).length;
        const cooldownMinLeft =
          state.cooldownUntil && nowSec < state.cooldownUntil
            ? Math.ceil((state.cooldownUntil - nowSec) / 60)
            : 0;
        return Response.json({
          ok: true,
          activeRules: rules.length,
          rulesPreview: rules.map((r) => ({
            keywords: r.keywords,
            excludes: r.excludes,
            hasMediaFilter: !!r.mediaId,
          })),
          totalProcessedComments: state.processed.length,
          sentLastHour: lastHour,
          hourlyCap: MAX_DMS_PER_HOUR,
          cooldownMinutesRemaining: cooldownMinLeft,
        });
      }

      if (url.pathname === "/run") {
        const dry = url.searchParams.get("dry") === "1";
        const ua = request.headers.get("User-Agent") || "";
        if (!dry && request.method === "GET" && LINK_PREVIEW_BOT_RE.test(ua)) {
          return Response.json(
            {
              ok: false,
              blockedPreviewBot: true,
              reason: "Blocked automated chat link-preview bot from triggering live DMs.",
            },
            { status: 405 }
          );
        }
        const maxParam = parseInt(url.searchParams.get("max") || "0", 10) || 0;
        const result = await runSweep(env, dry, maxParam);
        return Response.json(result);
      }

      return Response.json({
        ok: true,
        endpoints: [
          "/status?secret=YOUR_SECRET",
          "/run?dry=1&secret=YOUR_SECRET",
          "/run?secret=YOUR_SECRET",
        ],
      });
    } catch (err) {
      return Response.json({ ok: false, error: err.message }, { status: 500 });
    }
  },
};
