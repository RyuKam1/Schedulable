// Counts 👍 / 👎 reactions per Schedulable release.
//   POST /api/update-feedback  { version, vote: "up" | "down", previous?: "up" | "down" }
//   GET  /api/update-feedback  (admin only: requires Authorization: Bearer <SCHEDULABLE_ADMIN_TOKEN>)
// Storage: Upstash Redis (Vercel Marketplace).

const crypto = require("crypto");

const REDIS_URL =
  process.env.SCHEDULABLE_KV_REST_API_URL ||
  process.env.SCHEDULABLE_UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN =
  process.env.SCHEDULABLE_KV_REST_API_TOKEN ||
  process.env.SCHEDULABLE_UPSTASH_REDIS_REST_TOKEN;
const ADMIN_TOKEN = process.env.SCHEDULABLE_ADMIN_TOKEN || "";

const VERSION_RE = /^[\w.\-]{1,32}$/;
const VOTES = ["up", "down"];
const VERSIONS_SET = "schedulable:feedback:versions";
const keyFor = (version) => `schedulable:feedback:${version}`;

async function redis(commands) {
  const res = await fetch(`${REDIS_URL}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error(`Redis error ${res.status}`);
  return res.json();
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

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (!REDIS_URL || !REDIS_TOKEN) {
    return res.status(503).json({ ok: false });
  }

  try {
    if (req.method === "POST") {
      if (!isSameSiteOrigin(req)) {
        return res.status(403).json({ ok: false });
      }
      let body = req.body;
      if (typeof body === "string") {
        if (body.length > 512) return res.status(413).json({ ok: false });
        try {
          body = JSON.parse(body || "{}");
        } catch (e) {
          return res.status(400).json({ ok: false });
        }
      }
      const { version, vote, previous } = body || {};

      if (!VERSION_RE.test(String(version || "")) || !VOTES.includes(vote)) {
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
      return res.status(200).json({ ok: true, results });
    }

    res.setHeader("Allow", "POST");
    return res.status(405).end();
  } catch (err) {
    return res.status(500).json({ ok: false });
  }
};
