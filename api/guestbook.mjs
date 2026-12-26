// Guestbook API: one shared wall holding the 10 most recent notes.
//
//   GET    /api/guestbook            public; returns { notes, rev }, oldest note first
//   POST   /api/guestbook            adds a note; at most 3 per visitor in any 10 minutes.
//                                    Body { id?, src, n, fx, fy, r }; resending the same id is a safe retry.
//   DELETE /api/guestbook?id=<id>    admin only; header "Authorization: Bearer <GB_ADMIN_KEY>"
//
// Notes live in Upstash Redis, reached over its REST API with plain fetch (no SDK).
// Every write runs as a Lua script. Redis runs a script as one atomic step, so the
// 10-note cap and the rate limit hold even when visitors submit at the same moment.
//
// Environment (server-side only, never sent to the browser):
//   KV_REST_API_URL, KV_REST_API_TOKEN   set by the Vercel Upstash integration
//   GB_ADMIN_KEY                         at least 32 characters; admin delete is off without it
//   VERCEL_ENV                           set by Vercel; picks the key prefix below

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { decodeJpeg, JpegError } from './_lib/jpeg.mjs';

const MAX_NOTES = 10;
const RATE_LIMIT = 3;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const NOTE_W = 300, NOTE_H = 310;
const MAX_SRC_CHARS = 150 * 1024;
const MAX_BODY_CHARS = 200 * 1024;
const MAX_NAME = 40;
const MAX_TILT = 7;
const STORE_TIMEOUT_MS = 5000;
const CDN_CACHE_SECONDS = 5;

const JPEG_PREFIX = 'data:image/jpeg;base64,';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const NOTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STRIP_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

// Redis runs each script below as one atomic step: no other command runs in between.
// Redis does not roll back a script that fails halfway, so both scripts check every
// key first and only start writing once nothing can fail. Return code -1 = bad data.
const KEY_CHECKS = `
local function wrong(key, kind)
  local t = redis.call('TYPE', key).ok
  return t ~= 'none' and t ~= kind
end
`;

// Read the wall and its revision as one consistent snapshot.
// KEYS: notes list, revision counter. ARGV: max notes
const READ_SCRIPT = `
return {redis.call('LRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1), redis.call('GET', KEYS[2])}
`;

// Duplicate check, rate limit check, insert and trim in one atomic step.
// The note id comes from the browser (one per drawing), so a retry after a lost reply
// is recognised instead of pinning the same note twice.
// KEYS: notes list, revision counter, this visitor's recent submit ids (sorted set by time)
// ARGV: note JSON, now ms, window ms, limit, max notes, note id, stored JSON prefix '{"id":"<id>",'
// Returns {1, rev, list} added, {2, rev, list} already added (nothing written), {0, retry ms} rate limited
const ADD_SCRIPT = KEY_CHECKS + `
if wrong(KEYS[1], 'list') or wrong(KEYS[2], 'string') or wrong(KEYS[3], 'zset') then return {-1} end
local rev = tonumber(redis.call('GET', KEYS[2]) or '0')
if not rev then return {-1} end
local items = redis.call('LRANGE', KEYS[1], 0, -1)
local seen = redis.call('ZSCORE', KEYS[3], ARGV[6])
for _, item in ipairs(items) do
  if string.sub(item, 1, #ARGV[7]) == ARGV[7] then seen = true end
end
if seen then return {2, rev, items} end
local now, win = tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now - win)
if redis.call('ZCARD', KEYS[3]) >= tonumber(ARGV[4]) then
  local oldest = redis.call('ZRANGE', KEYS[3], 0, 0, 'WITHSCORES')
  return {0, tonumber(oldest[2]) + win - now}
end
redis.call('LPUSH', KEYS[1], ARGV[1])
redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[5]) - 1)
redis.call('SET', KEYS[2], rev + 1)
redis.call('ZADD', KEYS[3], now, ARGV[6])
redis.call('PEXPIRE', KEYS[3], win)
return {1, rev + 1, redis.call('LRANGE', KEYS[1], 0, -1)}
`;

// Find a note by id and remove it in one atomic step.
// KEYS: notes list, revision counter. ARGV: the stored note's JSON prefix '{"id":"<id>",'
const DELETE_SCRIPT = KEY_CHECKS + `
if wrong(KEYS[1], 'list') or wrong(KEYS[2], 'string') then return {-1} end
local rev = tonumber(redis.call('GET', KEYS[2]) or '0')
if not rev then return {-1} end
local items = redis.call('LRANGE', KEYS[1], 0, -1)
for _, item in ipairs(items) do
  if string.sub(item, 1, #ARGV[1]) == ARGV[1] then
    redis.call('LREM', KEYS[1], 1, item)
    redis.call('SET', KEYS[2], rev + 1)
    return {1, rev + 1, redis.call('LRANGE', KEYS[1], 0, -1)}
  end
end
return {0, rev, items}
`;

class StoreError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'StoreError';
  }
}

/* ---- storage ---- */
const keys = () => {
  const p = { production: 'gb:', preview: 'gb:preview:' }[process.env.VERCEL_ENV] || 'gb:dev:';
  return { notes: `${p}notes`, rev: `${p}rev`, rate: id => `${p}rl:${id}` };
};

const store = async (path, command) => {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new StoreError('not configured');
  let res;
  try {
    res = await fetch(url.replace(/\/+$/, '') + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(STORE_TIMEOUT_MS)
    });
  } catch (e) {
    throw new StoreError(e && e.name === 'TimeoutError' ? 'timeout' : 'unreachable');
  }
  let body;
  try { body = await res.json(); } catch { throw new StoreError(`unreadable response (${res.status})`); }
  if (!res.ok || (body && body.error)) throw new StoreError(`rejected (${res.status})`);
  return body;
};

const evalScript = async (script, keyList, args) =>
  (await store('', ['EVAL', script, String(keyList.length), ...keyList, ...args.map(String)])).result;

const readWall = async () => {
  const k = keys();
  const out = (await store('', ['EVAL_RO', READ_SCRIPT, '2', k.notes, k.rev, String(MAX_NOTES)])).result;
  if (!Array.isArray(out) || !Array.isArray(out[0])) throw new StoreError('bad read result');
  return { items: out[0], rev: Number(out[1]) || 0 };
};

// Stored newest first; the page expects oldest first.
const toNotes = items => items
  .map(s => { try { return JSON.parse(s); } catch { return null; } })
  .filter(n => n && typeof n.id === 'string' && typeof n.src === 'string')
  .slice(0, MAX_NOTES)
  .reverse();

/* ---- request checks ---- */
const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  }
});

const sameOrigin = request => {
  const origin = request.headers.get('origin');
  if (!origin) return true; // not a browser (curl etc.); still rate limited
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  try { return new URL(origin).host === host; } catch { return false; }
};

// Visitors are told apart by IP address. Vercel sets x-forwarded-for itself and
// does not pass through values sent by the client. IPv6 is grouped by /64, since
// one connection usually controls a whole /64. See README for the limits of this.
const ipv6Prefix = ip => {
  const addr = ip.split('%')[0];
  const parts = addr.split('::');
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  if (tail.length && tail[tail.length - 1].includes('.')) tail.splice(-1, 1, '0', '0');
  const fill = 8 - head.length - tail.length;
  if (parts.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array(parts.length === 2 ? fill : 0).fill('0'), ...tail];
  if (!groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':') + '::/64';
};

const visitorId = request => {
  const forwarded = request.headers.get('x-forwarded-for');
  let ip = (forwarded ? forwarded.split(',')[0] : request.headers.get('x-real-ip') || '').trim().toLowerCase();
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) ip = mapped[1];
  else if (ip.includes(':')) ip = ipv6Prefix(ip) || ip;
  // Keyed hash, so the stored value can't be turned back into an IP from the database alone.
  return createHmac('sha256', process.env.GB_ADMIN_KEY || 'guestbook-rate-limit').update(ip || 'unknown').digest('hex').slice(0, 32);
};

const cleanName = value => {
  if (value == null) value = '';
  if (typeof value !== 'string') return null;
  const name = value.replace(/\s+/g, ' ').replace(STRIP_CHARS, '').replace(/ {2,}/g, ' ').trim();
  return name.length > MAX_NAME ? null : name || 'anonymous';
};

const inRange = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

// The image must be a JPEG data URL that fully decodes to exactly 300x310 pixels.
const checkImage = src => {
  if (typeof src !== 'string' || src.length > MAX_SRC_CHARS || !src.startsWith(JPEG_PREFIX)) return false;
  const b64 = src.slice(JPEG_PREFIX.length);
  if (b64.length % 4 || !BASE64.test(b64)) return false;
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.toString('base64') !== b64) return false;
  try {
    decodeJpeg(bytes, { width: NOTE_W, height: NOTE_H });
    return true;
  } catch (e) {
    if (e instanceof JpegError) return false;
    throw e;
  }
};

// null: admin disabled, false: wrong or missing key, true: authorised
const isAdmin = request => {
  const key = process.env.GB_ADMIN_KEY || '';
  if (key.length < 32) return null;
  const m = (request.headers.get('authorization') || '').match(/^Bearer (\S+)$/);
  if (!m) return false;
  const given = createHash('sha256').update(m[1]).digest();
  const expected = createHash('sha256').update(key).digest();
  return timingSafeEqual(given, expected);
};

/* ---- handlers ---- */
const list = async () => {
  const { items, rev } = await readWall();
  return reply(200, { notes: toNotes(items), rev }, {
    'Cache-Control': 'public, max-age=0, must-revalidate',
    'Vercel-CDN-Cache-Control': `max-age=${CDN_CACHE_SECONDS}`
  });
};

const add = async request => {
  if (!sameOrigin(request)) return reply(403, { error: 'forbidden_origin' });
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('content-type') || '')) return reply(415, { error: 'unsupported_media_type' });
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY_CHARS) return reply(413, { error: 'too_large' });
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) return reply(413, { error: 'too_large' });

  let body;
  try { body = JSON.parse(text); } catch { return reply(400, { error: 'invalid_json' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'invalid_json' });

  const n = cleanName(body.n);
  if (n === null) return reply(400, { error: 'invalid_name' });
  if (!inRange(body.fx, 0, 1) || !inRange(body.fy, 0, 1) || !inRange(body.r, -MAX_TILT, MAX_TILT)) return reply(400, { error: 'invalid_position' });
  if (body.id !== undefined && (typeof body.id !== 'string' || !NOTE_ID.test(body.id))) return reply(400, { error: 'invalid_id' });
  if (!checkImage(body.src)) return reply(400, { error: 'invalid_image' });

  const id = body.id || randomUUID();
  const note = {
    id,
    src: body.src,
    n,
    fx: Math.round(body.fx * 1e4) / 1e4,
    fy: Math.round(body.fy * 1e4) / 1e4,
    r: Math.round(body.r * 100) / 100,
    t: Date.now()
  };
  const k = keys();
  const result = await evalScript(ADD_SCRIPT, [k.notes, k.rev, k.rate(visitorId(request))],
    [JSON.stringify(note), note.t, RATE_WINDOW_MS, RATE_LIMIT, MAX_NOTES, id, `{"id":"${id}",`]);
  if (!Array.isArray(result) || ![0, 1, 2].includes(result[0])) throw new StoreError('bad stored data');
  if (result[0] === 0) {
    const retryAfter = Math.max(1, Math.ceil(Number(result[1]) / 1000));
    return reply(429, { error: 'rate_limited', retryAfter }, { 'Retry-After': String(retryAfter) });
  }
  return reply(result[0] === 1 ? 201 : 200, { id, notes: toNotes(result[2]), rev: Number(result[1]), ...(result[0] === 2 && { duplicate: true }) });
};

const remove = async request => {
  const admin = isAdmin(request);
  if (admin === null) return reply(403, { error: 'admin_disabled' });
  if (!admin) return reply(401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!NOTE_ID.test(id)) return reply(400, { error: 'invalid_id' });
  const k = keys();
  const result = await evalScript(DELETE_SCRIPT, [k.notes, k.rev], [`{"id":"${id}",`]);
  if (!Array.isArray(result) || result[0] === -1) throw new StoreError('bad stored data');
  const notes = toNotes(result[2]);
  return result[0] === 1
    ? reply(200, { deleted: id, notes, rev: Number(result[1]) })
    : reply(404, { error: 'not_found', notes, rev: Number(result[1]) });
};

export default {
  async fetch(request) {
    try {
      if (request.method === 'GET') return await list();
      if (request.method === 'POST') return await add(request);
      if (request.method === 'DELETE') return await remove(request);
      return reply(405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, DELETE' });
    } catch (e) {
      if (e instanceof StoreError) {
        console.error(JSON.stringify({ event: 'guestbook_store_error', reason: e.message }));
        return reply(503, { error: 'unavailable' }, { 'Retry-After': '30' });
      }
      console.error(JSON.stringify({ event: 'guestbook_error', name: e && e.name }));
      return reply(500, { error: 'internal' });
    }
  }
};
