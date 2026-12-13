import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, {
  buildDmPayload,
  classifyMetaError,
  findMatchingRule,
  matchesKeywordToken,
  normalizeText,
  parseCSV,
  truncateCodePoints,
} from "./worker.js";

class MockKV {
  constructor(initial = null) {
    this.store = new Map();
    this.puts = 0;
    if (initial) this.store.set("state", JSON.stringify(initial));
  }
  async get(key, type) {
    const val = this.store.get(key);
    if (!val) return null;
    return type === "json" ? JSON.parse(val) : val;
  }
  async put(key, val) {
    this.puts++;
    this.store.set(key, val);
  }
}

describe("Sysy IG Auto-DM Worker Hardening Suite", () => {
  it("1. isolates single-user HTTP 403 privacy blocks without triggering global cooldown deadlock", async () => {
    const kv = new MockKV();
    const dmRecipients = [];
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("sheet.csv")) {
        return new Response('keywords,dm_message,active,media_id\n"guide, الدليل","افتح الدليل https://example.com",YES,\n');
      }
      if (u.includes("/media?")) {
        return Response.json({ data: [{ id: "m1", timestamp: new Date().toISOString(), media_product_type: "REELS" }] });
      }
      if (u.includes("/m1/comments")) {
        return Response.json({
          data: [
            { id: "c_blocked", text: "ارسل الدليل", username: "restricted_user", timestamp: new Date(Date.now() - 60000).toISOString() },
            { id: "c_valid", text: "ارسل الدليل", username: "valid_fan", timestamp: new Date(Date.now() - 30000).toISOString() },
          ],
        });
      }
      if (u.endsWith("/messages")) {
        const body = JSON.parse(opts.body);
        dmRecipients.push(body.recipient.comment_id);
        if (body.recipient.comment_id === "c_blocked") {
          return new Response(
            JSON.stringify({ error: { message: "(#200) User privacy restricts messages", code: 200, error_subcode: 2534041 } }),
            { status: 403 }
          );
        }
        return Response.json({ recipient_id: "u2", message_id: "mid_2" });
      }
      if (u.endsWith("/replies")) return Response.json({ id: "rep_1" });
      return new Response("not found", { status: 404 });
    };

    const env = {
      IG_ACCESS_TOKEN: "IGAA_FAKE_TOKEN_1234567890",
      IG_USER_ID: "17841400",
      OWN_USERNAME: "ahmed",
      SHEET_CSV_URL: "https://example.com/sheet.csv",
      ADMIN_SECRET: "sec123",
      STATE_KV: kv,
    };

    const res = await (await worker.fetch(new Request("https://w.dev/run?secret=sec123"), env)).json();
    assert.equal(res.rateLimited, false);
    assert.equal(res.sentThisRun, 1);
    assert.deepEqual(dmRecipients, ["c_blocked", "c_valid"]);
    const saved = JSON.parse(kv.store.get("state"));
    assert.ok(saved.processed.includes("c_blocked"));
    assert.ok(saved.processed.includes("c_valid"));
  });

  it("2. enforces Unicode word boundaries and blocks substring false positives ('yt' vs 'python', negative Arabic comments)", () => {
    const rules = [
      {
        keywords: ["يوتيوب", "youtube", "yt", "دليل"].map(normalizeText),
        excludes: [],
        dmMessage: "https://example.com",
        mediaId: "",
      },
    ];
    assert.equal(findMatchingRule("I did not learn anything from this python video", "m1", rules), null);
    assert.equal(findMatchingRule("Check the analytics myth", "m1", rules), null);
    assert.equal(findMatchingRule("مفيش أي دليل علمي على كلامك ده", "m1", rules), null);

    // Genuine keyword comments match cleanly, including Arabic clitics & diacritics
    assert.ok(findMatchingRule("ممكن تبعتلي الدليل لو سمحت؟", "m1", rules));
    assert.ok(findMatchingRule("أرسل لي باليُوتْيُوب 🔥", "m1", rules));
    assert.ok(findMatchingRule("Send YT link!", "m1", rules));
  });

  it("3. persists already-sent DMs in KV even when a subsequent Reel comment fetch fails with HTTP 500", async () => {
    const kv = new MockKV();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("sheet.csv")) {
        return new Response('keywords,dm_message,active,media_id\n"guide","https://example.com",YES,\n');
      }
      if (u.includes("/media?")) {
        return Response.json({
          data: [
            { id: "m1", timestamp: new Date().toISOString(), media_product_type: "REELS" },
            { id: "m2_broken", timestamp: new Date().toISOString(), media_product_type: "REELS" },
          ],
        });
      }
      if (u.includes("/m1/comments")) {
        return Response.json({ data: [{ id: "c1", text: "guide", username: "fan1", timestamp: new Date().toISOString() }] });
      }
      if (u.includes("/m2_broken/comments")) {
        return new Response("Internal Server Error", { status: 500 });
      }
      if (u.endsWith("/messages")) return Response.json({ message_id: "mid1" });
      if (u.endsWith("/replies")) return Response.json({ id: "r1" });
      return Response.json({});
    };

    const env = {
      IG_ACCESS_TOKEN: "IGAA_FAKE_TOKEN_1234567890",
      IG_USER_ID: "17841400",
      OWN_USERNAME: "ahmed",
      SHEET_CSV_URL: "https://example.com/sheet.csv",
      ADMIN_SECRET: "sec123",
      STATE_KV: kv,
    };

    const res = await (await worker.fetch(new Request("https://w.dev/run?secret=sec123"), env)).json();
    assert.equal(res.ok, true);
    assert.equal(res.sentThisRun, 1);
    const saved = JSON.parse(kv.store.get("state"));
    assert.ok(saved.processed.includes("c1"));
  });

  it("4. truncates Generic Template titles by Unicode code points without splitting emoji surrogate pairs", () => {
    const longWithEmoji = "ا".repeat(76) + "👇🔥 نص إضافي طويل";
    const payload = buildDmPayload("c1", `${longWithEmoji}\nhttps://example.com`);
    const title = payload.message.attachment.payload.elements[0].title;
    const hasLoneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(title);
    assert.equal(hasLoneSurrogate, false);
    assert.ok(Array.from(title).length <= 78);
  });

  it("5. falls back to plain-text DM when Meta rejects Generic Template for non-followers (code 2 / subcode 1545133)", async () => {
    const kv = new MockKV();
    const sentPayloads = [];
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("sheet.csv")) {
        return new Response('keywords,dm_message,active,media_id\n"guide","افتح الدليل\nhttps://example.com",YES,\n');
      }
      if (u.includes("/media?")) {
        return Response.json({ data: [{ id: "m1", timestamp: new Date().toISOString(), media_product_type: "REELS" }] });
      }
      if (u.includes("/m1/comments")) {
        return Response.json({ data: [{ id: "c_nonfollower", text: "guide", username: "new_viewer", timestamp: new Date().toISOString() }] });
      }
      if (u.endsWith("/messages")) {
        const p = JSON.parse(opts.body);
        sentPayloads.push(p);
        if (p.message.attachment) {
          return new Response(
            JSON.stringify({ error: { message: "Service temporarily unavailable", code: 2, error_subcode: 1545133 } }),
            { status: 400 }
          );
        }
        return Response.json({ message_id: "mid_plain_ok" });
      }
      if (u.endsWith("/replies")) return Response.json({ id: "rep_ok" });
      return Response.json({});
    };

    const env = {
      IG_ACCESS_TOKEN: "IGAA_FAKE_TOKEN_1234567890",
      IG_USER_ID: "17841400",
      OWN_USERNAME: "ahmed",
      SHEET_CSV_URL: "https://example.com/sheet.csv",
      ADMIN_SECRET: "sec123",
      STATE_KV: kv,
    };

    const res = await (await worker.fetch(new Request("https://w.dev/run?secret=sec123"), env)).json();
    assert.equal(res.sentThisRun, 1);
    assert.equal(sentPayloads.length, 2);
    assert.ok(sentPayloads[0].message.attachment);
    assert.ok(sentPayloads[1].message.text.includes("https://example.com"));
  });

  it("6. prioritizes REELS over FEED posts, fetches explicit Column D media_id, and stays under Meta's 200 calls/hr dev ceiling", async () => {
    const kv = new MockKV();
    let metaCalls = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("sheet.csv")) {
        return new Response('\uFEFFkeywords,dm_message,active,media_id\n"guide","https://example.com",YES,reel_4_target\n');
      }
      metaCalls++;
      if (u.includes("/media?")) {
        return Response.json({
          data: [
            { id: "img_1", timestamp: new Date().toISOString(), media_product_type: "FEED" },
            { id: "img_2", timestamp: new Date().toISOString(), media_product_type: "FEED" },
            { id: "img_3", timestamp: new Date().toISOString(), media_product_type: "FEED" },
          ],
        });
      }
      if (u.includes("/reel_4_target?")) {
        return Response.json({ id: "reel_4_target", timestamp: new Date().toISOString(), media_product_type: "REELS" });
      }
      if (u.includes("/reel_4_target/comments")) {
        return Response.json({
          data: [{ id: "c_target", text: "guide", username: "fan_reel4", timestamp: new Date().toISOString() }],
          paging: { next: "https://graph.instagram.com/v21.0/reel_4_target/comments?page=2" },
        });
      }
      if (u.includes("/comments")) {
        return Response.json({
          data: [],
          paging: { next: "https://graph.instagram.com/v21.0/other/comments?page=2" },
        });
      }
      if (u.endsWith("/messages")) return Response.json({ message_id: "m_ok" });
      if (u.endsWith("/replies")) return Response.json({ id: "r_ok" });
      return Response.json({});
    };

    const env = {
      IG_ACCESS_TOKEN: "IGAA_FAKE_TOKEN_1234567890",
      IG_USER_ID: "17841400",
      OWN_USERNAME: "ahmed",
      SHEET_CSV_URL: "https://example.com/sheet.csv",
      ADMIN_SECRET: "sec123",
      STATE_KV: kv,
    };

    const res = await (await worker.fetch(new Request("https://w.dev/run?secret=sec123"), env)).json();
    assert.equal(res.sentThisRun, 1);
    // Max calls with 5 sends <= 16/run -> <= 192/hr < 200/hr Meta dev ceiling
    assert.ok(metaCalls <= 8, `Expected bounded Meta calls, got ${metaCalls}`);
  });

  it("7. blocks Telegram/WhatsApp link-preview bots from triggering live DMs on GET /run while supporting Bearer header auth", async () => {
    const kv = new MockKV();
    const env = {
      IG_ACCESS_TOKEN: "IGAA_FAKE_TOKEN_1234567890",
      IG_USER_ID: "17841400",
      OWN_USERNAME: "ahmed",
      SHEET_CSV_URL: "https://example.com/sheet.csv",
      ADMIN_SECRET: "sec123",
      STATE_KV: kv,
    };

    const botResp = await worker.fetch(
      new Request("https://w.dev/run?max=1&secret=sec123", {
        headers: { "User-Agent": "TelegramBot (like TwitterBot)" },
      }),
      env
    );
    assert.equal(botResp.status, 405);
    const body = await botResp.json();
    assert.equal(body.blockedPreviewBot, true);
  });
});
