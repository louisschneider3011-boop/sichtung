// Admin-Schutz: Wer eine Anfrage im Namen eines Admins stellt, braucht das Cookie,
// das es nur gegen die Admin-PIN gibt. Die PIN liegt als Secret ADMIN_PIN in
// Cloudflare, niemals im Repo. Ohne gesetztes Secret ist der Schutz aus.

const COOKIE = 'cl_admin';
const MAX_TRIES = 5;
const LOCK_MS = 15 * 60000;

const deny = () => Response.json({ error: 'Admin-PIN nötig', pin_required: true }, { status: 401 });

async function token(pin) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode('cine-louis-admin-v1'));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function login(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unbekannt';
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS pin_tries (ip TEXT PRIMARY KEY, n INTEGER NOT NULL, last INTEGER NOT NULL)').run();
  const row = await env.DB.prepare('SELECT n, last FROM pin_tries WHERE ip = ?').bind(ip).first();
  const fresh = row && Date.now() - row.last < LOCK_MS;
  if (fresh && row.n >= MAX_TRIES) {
    return Response.json({ error: 'Zu viele Versuche, bitte 15 Minuten warten' }, { status: 429 });
  }
  const { pin } = await request.json().catch(() => ({}));
  if (typeof pin !== 'string' || await token(pin) !== await token(env.ADMIN_PIN)) {
    await env.DB.prepare(
      'INSERT INTO pin_tries (ip, n, last) VALUES (?, ?, ?) ON CONFLICT(ip) DO UPDATE SET n = excluded.n, last = excluded.last'
    ).bind(ip, fresh ? row.n + 1 : 1, Date.now()).run();
    return Response.json({ error: 'Falsche PIN' }, { status: 403 });
  }
  await env.DB.prepare('DELETE FROM pin_tries WHERE ip = ?').bind(ip).run();
  return Response.json({ ok: true }, {
    headers: { 'Set-Cookie': `${COOKIE}=${await token(env.ADMIN_PIN)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000` }
  });
}

// Wer steht in der Anfrage als handelnde Person, und ist das ein Admin?
async function actsAsAdmin(request, env, url) {
  const ids = url.searchParams.getAll('user_id');
  let name = null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const body = await request.clone().json().catch(() => null);
    if (body) {
      ids.push(body.user_id, body.userId, body.from_user_id);
      if (url.pathname === '/api/users' && typeof body.name === 'string') name = body.name.trim();
    }
  }
  if (name && await env.DB.prepare('SELECT 1 FROM users WHERE name = ? AND is_admin = 1').bind(name).first()) return true;
  for (const id of ids) {
    if (typeof id === 'string' && id &&
        await env.DB.prepare('SELECT 1 FROM users WHERE id = ? AND is_admin = 1').bind(id).first()) return true;
  }
  return false;
}

export async function onRequest({ request, env, next }) {
  const url = new URL(request.url);
  if (!env.ADMIN_PIN) return next();
  if (url.pathname === '/api/admin-login' && request.method === 'POST') return login(request, env);
  if (await actsAsAdmin(request, env, url)) {
    const cookie = (request.headers.get('Cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]+)`));
    if (!cookie || cookie[1] !== await token(env.ADMIN_PIN)) return deny();
  }
  return next();
}
