// Counts 👍 / 👎 reactions per Schedulable release.
//   POST /api/update-feedback  { version, vote: "up" | "down", previous?: "up" | "down" }
//   POST /api/update-feedback  { type: "message", feedback, name?, version?, reaction? }
//   GET  /api/update-feedback  (admin only: requires Authorization: Bearer <SCHEDULABLE_ADMIN_TOKEN>)
//   GET  /api/update-feedback?messages=1[&before=N]  (admin only, newest first)
// Storage: Upstash Redis (Vercel Marketplace).

const crypto = require("crypto");

const REDIS_URL =
  process.env.SCHEDULABLE_KV_REST_API_URL ||
  process.env.SCHEDULABLE_UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN =
  process.env.SCHEDULABLE_KV_REST_API_TOKEN ||
  process.env.SCHEDULABLE_UPSTASH_REDIS_REST_TOKEN;
const ADMIN_TOKEN = process.env.SCHEDULABLE_ADMIN_TOKEN || "";
const RECIPIENT = process.env.SCHEDULABLE_FEEDBACK_EMAIL?.trim();

const VERSION_RE = /^[\w.\-]{1,32}$/;
const VOTES = ["up", "down"];
const VERSIONS_SET = "schedulable:feedback:versions";
const keyFor = (version) => `schedulable:feedback:${version}`;
const MESSAGES = "schedulable:feedback:messages:v1";
const PAGE_SIZE = 100;

async function redis(commands) {
  const res = await fetch(`${REDIS_URL}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`Redis error ${res.status}`);
  const replies = await res.json();
  if (!Array.isArray(replies) || replies.length !== commands.length ||
      replies.some(reply => !reply || reply.error || !("result" in reply))) {
    throw new Error("Feedback storage failed");
  }
  return replies;
}

function toCounts(flatHash) {
  const counts = { up: 0, down: 0 };
  const arr = Array.isArray(flatHash) ? flatHash : [];
  for (let i = 0; i < arr.length; i += 2) {
    if (VOTES.includes(arr[i])) {
      counts[arr[i]] = Math.max(0, Number(arr[i + 1]) || 0);
    }
  }
  return counts;
}

function isAuthorizedAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const auth = String((req.headers && req.headers.authorization) || "");
  const prefix = "Bearer ";
  if (!auth.startsWith(prefix)) return false;
  const supplied = Buffer.from(auth.slice(prefix.length));
  const expected = Buffer.from(ADMIN_TOKEN);
  if (supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(supplied, expected);
}

function isSameSiteOrigin(req) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true;
  const host = req.headers && req.headers.host;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch (e) {
    return false;
  }
}

async function emailMessage(message, origin) {
  if (!RECIPIENT) return "unconfirmed";
  try {
    const response = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(RECIPIENT).replace("%40", "@")}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: origin,
        Referer: `${origin}/`,
      },
      body: JSON.stringify({
        _subject: "Schedulable feedback",
        _template: "table",
        _captcha: "false",
        App: message.version ? `Schedulable (v${message.version})` : "Schedulable",
        Server: message.server,
        Name: message.name || "Anonymous",
        ...(message.reaction && { Reaction: message.reaction === "up" ? "Like" : "Dislike" }),
        Feedback: message.feedback,
      }),
    });
    const data = await response.json();
    if (/\bactivat/i.test(data?.message || "")) return "activation";
    if (response.ok && [true, "true"].includes(data?.success)) return "accepted";
    return "rejected";
  } catch {
    // A timeout does not tell us whether an email was delivered. Never resend blindly.
    return "unconfirmed";
  }
}

async function submitMessage(req, res, body) {
  if (!req.headers.origin || !/^application\/json\b/i.test(req.headers["content-type"] || "")) {
    return res.status(403).json({ ok: false });
  }
  const { name = "", feedback, version = null, reaction = null } = body;
  if (typeof feedback !== "string" || !feedback.trim() || feedback.length > 3000 ||
      typeof name !== "string" || name.length > 80 || /[\r\n]/.test(name) ||
      (version !== null && (typeof version !== "string" || !VERSION_RE.test(version))) ||
      (reaction !== null && !VOTES.includes(reaction))) {
    return res.status(400).json({ ok: false });
  }
  const { origin, host } = new URL(req.headers.origin);
  const message = {
    name: name.trim() || null, feedback: feedback.trim(), version, reaction,
    server: host, createdAt: new Date().toISOString(), email: "unconfirmed",
  };
  let position;
  if (REDIS_URL && REDIS_TOKEN) {
    try {
      // A short shared burst limit avoids storing visitor identifiers.
      const counter = `schedulable:feedback:rate:${Math.floor(Date.now() / 60000)}`;
      const [{ result: attempts }] = await redis([["INCR", counter], ["EXPIRE", counter, 120]]);
      if (attempts > 30) return res.status(429).json({ ok: false });
      const [entry] = await redis([["RPUSH", MESSAGES, JSON.stringify(message)]]);
      position = entry.result;
    } catch {
      // Keep the email route available if storage is temporarily offline.
    }
  }
  message.email = await emailMessage(message, origin);
  const saved = Number.isSafeInteger(position) && position > 0;
  if (saved && message.email !== "unconfirmed") {
    // The list is append-only, so concurrent submissions retain their own index.
    try {
      await redis([["LSET", MESSAGES, position - 1, JSON.stringify(message)]]);
    } catch {
      // The saved copy still exists, marked unconfirmed.
    }
  }
  const emailed = message.email === "accepted";
  return res.status(saved || emailed ? 200 : 503).json({ ok: saved || emailed, saved, emailed });
}

async function messagePage(before) {
  const end = before === undefined
    ? (await redis([["LLEN", MESSAGES]]))[0].result
    : Number(before);
  const start = Math.max(0, end - PAGE_SIZE);
  const entries = end ? (await redis([["LRANGE", MESSAGES, start, end - 1]]))[0].result : [];
  return { messages: entries.reverse().map(entry => JSON.parse(entry)), nextBefore: start || null };
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  try {
    if (req.method === "POST") {
      if (!isSameSiteOrigin(req)) {
        return res.status(403).json({ ok: false });
      }
      let body = req.body;
      if (Number(req.headers["content-length"]) > 20000) return res.status(413).json({ ok: false });
      if (typeof body === "string") {
        if (Buffer.byteLength(body) > 20000) return res.status(413).json({ ok: false });
        try {
          body = JSON.parse(body || "{}");
        } catch (e) {
          return res.status(400).json({ ok: false });
        }
      }
      if (body?.type === "message") return await submitMessage(req, res, body);
      if (!REDIS_URL || !REDIS_TOKEN) return res.status(503).json({ ok: false });
      if (Buffer.byteLength(JSON.stringify(body || {})) > 512) return res.status(413).json({ ok: false });
      const { version, vote, previous } = body || {};

      if (typeof version !== "string" || !VERSION_RE.test(version) || !VOTES.includes(vote)) {
        return res.status(400).json({ ok: false });
      }
      if (previous !== undefined && previous !== null && !VOTES.includes(previous)) {
        return res.status(400).json({ ok: false });
      }
      if (previous === vote) return res.status(200).json({ ok: true });

      const commands = [
        ["SADD", VERSIONS_SET, version],
        ["HINCRBY", keyFor(version), vote, 1],
      ];
      if (VOTES.includes(previous)) {
        commands.push(["HINCRBY", keyFor(version), previous, -1]);
      }
      await redis(commands);
      return res.status(200).json({ ok: true });
    }

    if (req.method === "GET") {
      if (!isAuthorizedAdmin(req)) {
        return res.status(404).end();
      }
      if (!REDIS_URL || !REDIS_TOKEN) return res.status(503).json({ ok: false });
      const includeMessages = req.query?.messages === "1";
      const before = req.query?.before;
      if (includeMessages && before !== undefined) {
        if (typeof before !== "string" || !/^[1-9]\d{0,12}$/.test(before)) {
          return res.status(400).json({ ok: false });
        }
        return res.status(200).json({ ok: true, ...await messagePage(before) });
      }
      const one = req.query && req.query.version;
      if (one) {
        if (!VERSION_RE.test(String(one))) {
          return res.status(400).json({ ok: false });
        }
        const [{ result }] = await redis([["HGETALL", keyFor(one)]]);
        return res
          .status(200)
          .json({ ok: true, version: one, ...toCounts(result) });
      }

      const [{ result: versions }] = await redis([["SMEMBERS", VERSIONS_SET]]);
      const list = Array.isArray(versions) ? versions.sort() : [];
      const hashes = list.length
        ? await redis(list.map((v) => ["HGETALL", keyFor(v)]))
        : [];
      const results = list.map((v, i) => ({
        version: v,
        ...toCounts(hashes[i].result),
      }));
      const page = includeMessages ? await messagePage() : {};
      return res.status(200).json({ ok: true, results, ...page });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).end();
  } catch (err) {
    return res.status(500).json({ ok: false });
  }
};
