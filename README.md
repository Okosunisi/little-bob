# Little Bob

A small URL shortener built with Node.js, Express and PostgreSQL. Built to deal with the problems that only show up under concurrency.

## Run it

```bash
npm install
createdb littlebob
export DATABASE_URL=postgres://localhost:5432/littlebob
npm run db:init   # skip this if you built the table in the Supabase SQL Editor
# Supabase or Neon: also run  export DATABASE_SSL=true
npm start            # http://localhost:3000
npm run test:race    # in a second terminal
```

Never commit your real `DATABASE_URL`. See `.env.example` for the variables the app reads.

## How it works

**Short codes (base62).** Each link gets a unique ID from a Postgres sequence, and the code is that ID encoded in base62 (`0-9A-Za-z`). Unique IDs always give unique codes, so there is no "generate, check, retry" loop. Random strings collide more often as the table grows. The sequence starts at 100,000,000 so codes begin at 5 characters.

**Race condition.** The naive flow is `SELECT code` then `INSERT`. Two requests can both see "free" and both insert. Little Bob skips the check: a `UNIQUE` index on `code` is the source of truth, `INSERT` runs directly, and Postgres error `23505` becomes a `409 Conflict`. Exactly one concurrent request wins. `npm run test:race` proves it.

**Read-heavy redirects.** `GET /:code` checks an in-memory LRU cache first, falls back to an indexed lookup, and uses a `302`. Click counts are buffered in memory and flushed in one batched `UPDATE` every 5 seconds (and on shutdown), so reads never write and hot links don't contend on a row lock.

## API

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/shorten` | `{ url, alias? }` returns `{ code, shortUrl }` |
| GET | `/:code` | 302 redirect |
| GET | `/api/stats/:code` | url, clicks, created_at |

## Next steps

Rate limiting, expiring links, Redis as a shared cache across multiple instances.
