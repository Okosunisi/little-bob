const express = require('express');
const path = require('path');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
// Hosted databases like Supabase require SSL: set DATABASE_SSL=true to turn it on.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined
});

/* ---------- base62 ---------- */
// Encoding a unique sequence ID can never collide: unique in, unique out.
// Random strings would need a collision check + retry on every insert and
// get worse as the table fills (birthday problem).
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
function encode(id) {
  let n = BigInt(id);
  if (n === 0n) return '0';
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out;
}

/* ---------- LRU cache (reads vastly outnumber writes) ---------- */
const CACHE_MAX = 10000;
const cache = new Map();
function cacheGet(code) {
  if (!cache.has(code)) return undefined;
  const url = cache.get(code);
  cache.delete(code);
  cache.set(code, url); // mark as most recently used
  return url;
}
function cacheSet(code, url) {
  cache.set(code, url);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

/* ---------- click counting: buffer in memory, flush in one query ---------- */
// Doing UPDATE ... clicks = clicks + 1 per redirect would turn every read into
// a write and make hot links fight over the same row lock.
let pending = new Map();
async function flushClicks() {
  if (pending.size === 0) return;
  const batch = pending;
  pending = new Map();
  try {
    await pool.query(
      `UPDATE links SET clicks = clicks + v.n
         FROM unnest($1::text[], $2::int[]) AS v(code, n)
        WHERE links.code = v.code`,
      [[...batch.keys()], [...batch.values()]]
    );
  } catch (err) {
    console.error('click flush failed, re-queueing', err.message);
    for (const [c, n] of batch) pending.set(c, (pending.get(c) || 0) + n);
  }
}
const flushTimer = setInterval(flushClicks, 5000);
flushTimer.unref();

/* ---------- helpers ---------- */
const RESERVED = new Set(['api', 'health', 'favicon.ico', 'index.html']);
const ALIAS_RE = /^[A-Za-z0-9_-]{3,32}$/;
const UNIQUE_VIOLATION = '23505';

function validUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  try {
    const u = new URL(raw.trim());
    return ['http:', 'https:'].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

/* ---------- app ---------- */
const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => res.json({ ok: true }));

app.post('/api/shorten', async (req, res) => {
  const url = validUrl(req.body && req.body.url);
  if (!url) return res.status(400).json({ error: 'Please enter a valid http(s) URL.' });

  const alias = req.body.alias ? String(req.body.alias).trim() : null;

  try {
    // Custom alias: let the UNIQUE index decide. No "SELECT then INSERT" gap.
    if (alias) {
      if (!ALIAS_RE.test(alias) || RESERVED.has(alias.toLowerCase())) {
        return res.status(400).json({ error: 'Alias must be 3-32 letters, numbers, - or _.' });
      }
      try {
        await pool.query('INSERT INTO links (code, url) VALUES ($1, $2)', [alias, url]);
      } catch (err) {
        if (err.code === UNIQUE_VIOLATION) {
          return res.status(409).json({ error: 'That alias is already taken.' });
        }
        throw err;
      }
      return res.status(201).json({ code: alias, shortUrl: `${BASE_URL}/${alias}`, url });
    }

    // Generated code: take a unique ID from the sequence, then encode it.
    // Retry only covers the rare case where a custom alias already took that exact string.
    for (let attempt = 0; attempt < 5; attempt++) {
      const { rows } = await pool.query("SELECT nextval('links_id_seq') AS id");
      const code = encode(rows[0].id);
      try {
        await pool.query('INSERT INTO links (id, code, url) VALUES ($1, $2, $3)', [rows[0].id, code, url]);
        return res.status(201).json({ code, shortUrl: `${BASE_URL}/${code}`, url });
      } catch (err) {
        if (err.code !== UNIQUE_VIOLATION) throw err;
      }
    }
    res.status(503).json({ error: 'Could not allocate a code, please retry.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
});

app.get('/api/stats/:code', async (req, res) => {
  const { rows } = await pool.query('SELECT code, url, clicks, created_at FROM links WHERE code = $1', [req.params.code]);
  if (!rows[0]) return res.status(404).json({ error: 'Not found' });
  const extra = pending.get(rows[0].code) || 0;
  res.json({ ...rows[0], clicks: Number(rows[0].clicks) + extra });
});

// Hot path: cache -> DB -> redirect. 302 so clicks keep reaching us and links can be changed later.
app.get('/:code', async (req, res, next) => {
  const { code } = req.params;
  if (!ALIAS_RE.test(code) && !/^[0-9A-Za-z]{1,11}$/.test(code)) return next();
  try {
    let url = cacheGet(code);
    if (!url) {
      const { rows } = await pool.query('SELECT url FROM links WHERE code = $1', [code]);
      if (!rows[0]) return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
      url = rows[0].url;
      cacheSet(code, url);
    }
    pending.set(code, (pending.get(code) || 0) + 1);
    res.redirect(302, url);
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

if (require.main === module) {
  const server = app.listen(PORT, () => console.log(`Little Bob running on ${BASE_URL}`));
  const shutdown = async () => {
    server.close();
    await flushClicks();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { app, encode };
