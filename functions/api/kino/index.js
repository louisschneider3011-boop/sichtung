// Kinomodus: one live screening at a time. The host steers it from the phone,
// /leinwand shows it on the projector, guests check in and give a secret
// verdict that only becomes a normal rating once it is revealed.
//
// GET  /api/kino?user_id=..                         -> { session, now }
// POST /api/kino { user_id, action:'start', movie }  (admin)
//                { user_id, action:'phase', phase }  (admin)
//                { user_id, action:'end' }           (admin)
//                { user_id, action:'join' }
//                { user_id, action:'verdict', rating, note, scores }

const PHASES = ['einlass', 'trailer', 'film', 'pause', 'urteil', 'enthuellung'];

const TABLES = [
  `CREATE TABLE IF NOT EXISTS kino_live (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     host_id TEXT NOT NULL REFERENCES users(id),
     movie TEXT NOT NULL,
     phase TEXT NOT NULL DEFAULT 'einlass',
     phase_at INTEGER NOT NULL,
     film_starts INTEGER NOT NULL DEFAULT 0,
     film_ms INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     ended_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS kino_guests (
     session_id INTEGER NOT NULL REFERENCES kino_live(id),
     user_id TEXT NOT NULL REFERENCES users(id),
     joined_at TEXT NOT NULL DEFAULT (datetime('now')),
     rating REAL,
     note TEXT,
     scores TEXT,
     PRIMARY KEY (session_id, user_id)
   )`
];

const fail = (error, status) => Response.json({ error }, { status });

const COUNTDOWN_MS = 13000; // countdown on the screen until the picture goes black
const CREDITS_MS = 120000;  // a little slack for a pause made on the player itself

// Playing time so far, without pauses and countdown.
function playedMs(s) {
  if (s.phase !== 'film') return s.film_ms;
  return s.film_ms + Math.max(0, Date.now() - s.phase_at - (s.film_starts === 1 ? COUNTDOWN_MS : 0));
}

// When the running time is over the verdict opens by itself.
async function openSession(env) {
  const s = await readSession(env);
  if (!s || s.phase !== 'film') return s;
  const runtime = JSON.parse(s.movie).runtime;
  if (!runtime || playedMs(s) < runtime * 60000 + CREDITS_MS) return s;
  await env.DB.prepare(
    `UPDATE kino_live SET phase = 'urteil', film_ms = ?, phase_at = ? WHERE id = ? AND phase = 'film' AND phase_at = ?`
  ).bind(playedMs(s), Date.now(), s.id, s.phase_at).run();
  return readSession(env);
}

async function readSession(env) {
  try {
    // An evening that nobody ended closes itself after twelve hours.
    return await env.DB.prepare(
      `SELECT * FROM kino_live WHERE ended_at IS NULL AND created_at > datetime('now', '-12 hours')
       ORDER BY id DESC LIMIT 1`
    ).first();
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return null;
    throw e;
  }
}

async function view(env, s, userId) {
  if (!s) return null;
  const { results: guests } = await env.DB.prepare(
    `SELECT g.user_id, g.rating, g.note, u.name, u.color
     FROM kino_guests g JOIN users u ON u.id = g.user_id
     WHERE g.session_id = ? ORDER BY g.joined_at ASC, g.rowid ASC`
  ).bind(s.id).all();

  const movie = JSON.parse(s.movie);
  const open = s.phase === 'enthuellung';
  const out = {
    id: s.id, host_id: s.host_id, movie, phase: s.phase, phase_at: s.phase_at, film_starts: s.film_starts,
    // Until the reveal nobody learns more than who is done.
    guests: guests.map(g => ({
      user_id: g.user_id, name: g.name, color: g.color, done: g.rating !== null,
      ...(open ? { rating: g.rating, note: g.note } : {}),
      ...(g.user_id === userId ? { mine: g.rating } : {})
    }))
  };

  if (open) {
    const given = guests.filter(g => g.rating !== null).map(g => g.rating);
    const avg = given.length ? given.reduce((a, b) => a + b, 0) / given.length : null;
    out.average = avg === null ? null : Math.round(avg * 10) / 10;

    // Place in the crew ranking, counted like the ranking in the app:
    // average of all ratings, films with at least two of them.
    const { results: rows } = await env.DB.prepare(
      `SELECT movie_tmdb_id AS id, ROUND(AVG(rating), 1) AS a FROM ratings
       GROUP BY movie_tmdb_id HAVING COUNT(*) >= 2`
    ).all();
    const own = rows.find(r => r.id === movie.tmdb_id);
    if (own) {
      out.rank = rows.filter(r => r.a > own.a).length + 1;
      out.ranked = rows.length;
    }
  }
  return out;
}

export async function onRequestGet({ request, env }) {
  const userId = new URL(request.url).searchParams.get('user_id');
  const session = await view(env, await openSession(env), userId);
  return Response.json({ session, now: Date.now() }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function onRequestPost({ request, env }) {
  const body = await request.json().catch(() => ({}));
  const { user_id, action } = body;

  const user = user_id
    ? await env.DB.prepare('SELECT id, is_admin FROM users WHERE id = ?').bind(user_id).first() : null;
  if (!user) return fail('Unbekannter Nutzer, bitte neu eintragen', 401);

  const reply = async () => Response.json({ ok: true, session: await view(env, await openSession(env), user_id), now: Date.now() });

  if (['start', 'phase', 'end'].includes(action) && !user.is_admin) {
    return fail('Das Kino steuert der Gastgeber', 403);
  }

  if (action === 'start') {
    const m = body.movie;
    if (!m || !m.tmdb_id || !m.title) return fail('Film fehlt', 400);
    for (const sql of TABLES) await env.DB.prepare(sql).run();
    await env.DB.prepare(`UPDATE kino_live SET ended_at = datetime('now') WHERE ended_at IS NULL`).run();
    const keep = ['tmdb_id', 'title', 'original_title', 'poster_path', 'backdrop_path', 'release_date',
      'overview', 'genres', 'runtime', 'director', 'trailer_key'];
    const movie = Object.fromEntries(keep.map(k => [k, m[k] ?? null]));
    const row = await env.DB.prepare(
      'INSERT INTO kino_live (host_id, movie, phase_at) VALUES (?, ?, ?) RETURNING id'
    ).bind(user_id, JSON.stringify(movie), Date.now()).first();
    await env.DB.prepare('INSERT INTO kino_guests (session_id, user_id) VALUES (?, ?)').bind(row.id, user_id).run();
    return reply();
  }

  const s = await openSession(env);
  if (!s) return fail('Gerade läuft kein Kino', 404);

  if (action === 'end') {
    await env.DB.prepare(`UPDATE kino_live SET ended_at = datetime('now') WHERE id = ?`).bind(s.id).run();
    return reply();
  }

  if (action === 'phase') {
    if (!PHASES.includes(body.phase)) return fail('Unbekannte Phase', 400);
    if (body.phase === s.phase) return reply(); // double tap
    if (body.phase === 'enthuellung') {
      const { results } = await env.DB.prepare(
        'SELECT * FROM kino_guests WHERE session_id = ? AND rating IS NOT NULL').bind(s.id).all();
      if (!results.length) return fail('Noch hat niemand bewertet', 400);
      await publish(env, JSON.parse(s.movie), results);
    }
    await env.DB.prepare(
      'UPDATE kino_live SET phase = ?, phase_at = ?, film_starts = film_starts + ?, film_ms = ? WHERE id = ?'
    ).bind(body.phase, Date.now(), body.phase === 'film' ? 1 : 0, playedMs(s), s.id).run();
    return reply();
  }

  if (action === 'join') {
    await env.DB.prepare('INSERT OR IGNORE INTO kino_guests (session_id, user_id) VALUES (?, ?)').bind(s.id, user_id).run();
    return reply();
  }

  if (action === 'verdict') {
    const { rating, note, scores } = body;
    if (s.phase !== 'urteil') return fail('Das Urteil ist gerade nicht offen', 409);
    if (typeof rating !== 'number' || rating < 0.5 || rating > 10) return fail('Ungültige Note', 400);
    await env.DB.prepare(
      `INSERT INTO kino_guests (session_id, user_id, rating, note, scores) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, user_id) DO UPDATE SET rating = excluded.rating, note = excluded.note, scores = excluded.scores`
    ).bind(s.id, user_id, rating, note || null, scores ? JSON.stringify(scores) : null).run();

    // Everybody done: the reveal starts on its own, with a breath in between.
    const { results: all } = await env.DB.prepare('SELECT * FROM kino_guests WHERE session_id = ?').bind(s.id).all();
    if (all.length > 1 && all.every(g => g.rating !== null)) {
      await publish(env, JSON.parse(s.movie), all);
      await env.DB.prepare(`UPDATE kino_live SET phase = 'enthuellung', phase_at = ? WHERE id = ? AND phase = 'urteil'`)
        .bind(Date.now() + 2500, s.id).run();
    }
    return reply();
  }

  return fail('Unbekannte Aktion', 400);
}

// The reveal turns every secret verdict into a normal rating.
async function publish(env, m, guests) {
  await env.DB.prepare(
    `INSERT INTO movies (tmdb_id, title, original_title, poster_path, backdrop_path, release_date, overview, genres, runtime, director)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tmdb_id) DO NOTHING`
  ).bind(m.tmdb_id, m.title, m.original_title, m.poster_path, m.backdrop_path, m.release_date,
    m.overview, m.genres, m.runtime, m.director).run();
  for (const g of guests) {
    await env.DB.prepare(
      `INSERT INTO ratings (movie_tmdb_id, user_id, rating, note, scores, watched_at, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(movie_tmdb_id, user_id) DO UPDATE SET
         rating = excluded.rating, note = excluded.note, scores = excluded.scores, updated_at = datetime('now')`
    ).bind(m.tmdb_id, g.user_id, g.rating, g.note, g.scores).run();
  }
}
