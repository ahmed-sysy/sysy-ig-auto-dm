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
const MAX_SENDS_PER_RUN = 5; // 5 DMs + 5 public replies = 10 writes + ~5 reads = 15 calls/run (180/hr @ every 5 min, safely under Meta's 200 calls/hr dev ceiling)
const MAX_DMS_PER_HOUR = 60; // 60 DMs + 60 public replies + ~60 reads = ~180 total Meta API calls/hr
const MAX_COMMENT_PAGES_PER_REEL = 4; // Up to 400 comments per reel
const RATE_LIMIT_COOLDOWN_SEC = 15 * 60; // Auto-pause 15 min on Meta (#4) rate limit so rolling window resets cleanly
const USE_BUTTON_CARD = true; // Send ManyChat-style Generic Template Button Card when dm_message contains a URL
const DEFAULT_BUTTON_TITLE = "افتح الدليل الآن";

const PUBLIC_REPLIES = [
  "تم، بعتلك الدليل في الرسايل 👌",
  "شوف الإنبوكس عندك، اللينك وصلك حالا 🙌",
  "تمام، بعتلك الدليل على الخاص 🚀",
  "هتلاقي الدليل في الرسايل عندك 👇",
  "وصلك الدليل في الخاص، بالتوفيق يا رب 🔥",
];

function getApiBase(token) {
  const t = (token || "").trim();
  if (t.startsWith("EA")) {
    return `https://graph.facebook.com/${API_VERSION}`;
  }
  return `https://graph.instagram.com/${API_VERSION}`;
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
  const res = await fetch(env.SHEET_CSV_URL, { cf: { cacheTtl: 60 } });
  if (!res.ok) {
    throw new Error(`Failed to fetch Google Sheet CSV: HTTP ${res.status}`);
  }
  const csv = await res.text();
  const rows = parseCSV(csv);
  if (rows.length < 2) return [];

  const rules = [];
  for (let i = 1; i < rows.length; i++) {
    const [rawKeywords = "", rawMessage = "", rawActive = "YES", rawMediaId = ""] = rows[i];
    const active = rawActive.trim().toUpperCase();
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
  for (const rule of rules) {
    if (rule.mediaId && rule.mediaId !== mediaId) continue;
    if (rule.keywords.some((kw) => norm.includes(kw))) {
      return rule;
    }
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
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return json;
}

function isRateLimitError(msg = "") {
  const s = String(msg).toLowerCase();
  return (
    s.includes("(#4)") ||
    s.includes("(#17)") ||
    s.includes("(#32)") ||
    s.includes("(#613)") ||
    s.includes("request limit reached") ||
    s.includes("rate limit") ||
    s.includes("http 403") ||
    s.includes("http 429")
  );
}

async function loadState(env) {
  if (!env.STATE_KV) {
    return { processed: [], usersByMedia: {}, sentTs: [], cooldownUntil: 0 };
  }
  const raw = await env.STATE_KV.get("state", "json");
  if (!raw) {
    return { processed: [], usersByMedia: {}, sentTs: [], cooldownUntil: 0 };
  }
  return {
    processed: Array.isArray(raw.processed) ? raw.processed : [],
    usersByMedia: raw.usersByMedia && typeof raw.usersByMedia === "object" ? raw.usersByMedia : {},
    sentTs: Array.isArray(raw.sentTs) ? raw.sentTs : [],
    cooldownUntil: Number(raw.cooldownUntil || 0),
  };
}

async function saveState(env, state) {
  if (!env.STATE_KV) return;
  // Keep state compact (last 3,000 comment IDs)
  if (state.processed.length > 3000) {
    state.processed = state.processed.slice(-3000);
  }
  await env.STATE_KV.put("state", JSON.stringify(state));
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
    const title = rawTitle.length > 78 ? rawTitle.slice(0, 77).trim() + "…" : rawTitle;
    const subtitle = rawSubtitle.length > 78 ? rawSubtitle.slice(0, 77).trim() + "…" : rawSubtitle;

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
  const maxSendsThisRun = maxOverride > 0 ? Math.min(maxOverride, MAX_SENDS_PER_RUN) : MAX_SENDS_PER_RUN;
  const token = (env.IG_ACCESS_TOKEN || "").trim();
  const igUserId = (env.IG_USER_ID || "me").trim();
  const ownUser = (env.OWN_USERNAME || "").trim().toLowerCase().replace(/^@/, "");
  if (!token) throw new Error("Missing IG_ACCESS_TOKEN secret");

  const state = await loadState(env);
  const processedSet = new Set(state.processed);
  const nowSec = Math.floor(Date.now() / 1000);
  state.sentTs = state.sentTs.filter((t) => t >= nowSec - 3600);

  // If Meta previously returned (#4) rate limit, pause with 0 API calls until cooldown finishes
  if (!dryRun && state.cooldownUntil && nowSec < state.cooldownUntil) {
    const minsLeft = Math.ceil((state.cooldownUntil - nowSec) / 60);
    return {
      ok: true,
      paused: true,
      reason: `Meta rate-limit cooldown active (${minsLeft} min remaining, 0 API calls made)`,
      sentThisRun: 0,
      sentLastHour: state.sentTs.length,
    };
  }

  if (!dryRun && state.sentTs.length >= MAX_DMS_PER_HOUR) {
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
    return { ok: true, message: "No active rules found in Google Sheet.", sentThisRun: 0 };
  }

  // 1) Fetch latest Reels automatically
  let mediaRes;
  try {
    mediaRes = await apiFetch(
      `${base}/${igUserId}/media?fields=id,timestamp,media_product_type&limit=${MAX_REELS_TO_SCAN}`,
      token
    );
  } catch (err) {
    if (!dryRun && isRateLimitError(err.message)) {
      state.cooldownUntil = nowSec + RATE_LIMIT_COOLDOWN_SEC;
      await saveState(env, state);
      return { ok: true, paused: true, reason: `Meta rate limit on media fetch — cooling down 15 min: ${err.message}`, sentThisRun: 0 };
    }
    throw err;
  }
  const mediaList = (mediaRes.data || []).filter((m) => isWithin7Days(m.timestamp));

  let sentThisRun = 0;
  let scannedComments = 0;
  let skippedOwner = 0;
  let rateLimited = false;
  let stateDirty = false;
  const actions = [];
  let subrequestBudget = 44; // Leave margin below Cloudflare's 50 limit
  subrequestBudget -= 2; // Sheet + media list

  for (const media of mediaList) {
    if (rateLimited || sentThisRun >= maxSendsThisRun || subrequestBudget < 4) break;
    const mediaId = String(media.id);
    const messagedUsers = new Set(state.usersByMedia[mediaId] || []);

    // Fetch comments (up to MAX_COMMENT_PAGES_PER_REEL pages)
    const fields = encodeURIComponent("id,text,username,timestamp,from,replies{id,username,from}");
    let nextUrl = `${base}/${mediaId}/comments?fields=${fields}&limit=100`;
    const comments = [];
    let pages = 0;

    while (nextUrl && pages < MAX_COMMENT_PAGES_PER_REEL && subrequestBudget > 4) {
      subrequestBudget--;
      try {
        const cRes = await apiFetch(nextUrl, token);
        comments.push(...(cRes.data || []));
        nextUrl = cRes.paging?.next || null;
        pages++;
      } catch (cErr) {
        if (!dryRun && isRateLimitError(cErr.message)) {
          rateLimited = true;
          state.cooldownUntil = Math.floor(Date.now() / 1000) + RATE_LIMIT_COOLDOWN_SEC;
          stateDirty = true;
          actions.push({ rateLimited: true, error: cErr.message });
          break;
        }
        throw cErr;
      }
    }
    if (rateLimited) break;

    // Oldest first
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
        messagedUsers.add(userKey);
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

      try {
        // Send Private Reply (ManyChat-style Generic Template Button Card if URL present)
        subrequestBudget--;
        const dmPayload = buildDmPayload(cid, rule.dmMessage);
        await apiFetch(`${base}/${igUserId}/messages`, token, "POST", dmPayload);

        // Send Randomized Public Reply
        try {
          subrequestBudget--;
          await apiFetch(`${base}/${cid}/replies`, token, "POST", {
            message: publicReply,
          });
        } catch (pubErr) {
          actions.push({ warn: `Public reply failed for ${cid}: ${pubErr.message}` });
          if (isRateLimitError(pubErr.message)) {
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
      } catch (dmErr) {
        actions.push({ error: `DM failed for @${username} (${cid}): ${dmErr.message}` });
        if (isRateLimitError(dmErr.message)) {
          // Stop immediately on Meta (#4) rate limit — NEVER hammer the API!
          rateLimited = true;
          state.cooldownUntil = Math.floor(Date.now() / 1000) + RATE_LIMIT_COOLDOWN_SEC;
          stateDirty = true;
          break;
        }
      }
    }
  }

  if (!dryRun && stateDirty) {
    await saveState(env, state);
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
    const secret = url.searchParams.get("secret") || "";

    const adminSecret = (env.ADMIN_SECRET || "").trim();
    if (!adminSecret || secret !== adminSecret) {
      return new Response("Sysy IG Auto-DM Worker is running.", { status: 200 });
    }

    try {
      if (url.pathname === "/status") {
        const state = await loadState(env);
        const rules = await loadRules(env);
        const nowSec = Math.floor(Date.now() / 1000);
        const lastHour = state.sentTs.filter((t) => t >= nowSec - 3600).length;
        const cooldownMinLeft = state.cooldownUntil && nowSec < state.cooldownUntil
          ? Math.ceil((state.cooldownUntil - nowSec) / 60)
          : 0;
        return Response.json({
          ok: true,
          activeRules: rules.length,
          rulesPreview: rules.map((r) => ({ keywords: r.keywords, hasMediaFilter: !!r.mediaId })),
          totalProcessedComments: state.processed.length,
          sentLastHour: lastHour,
          hourlyCap: MAX_DMS_PER_HOUR,
          cooldownMinutesRemaining: cooldownMinLeft,
        });
      }

      if (url.pathname === "/run") {
        const dry = url.searchParams.get("dry") === "1";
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
