// Govee-Licht, nur fuer Admins. Die Middleware verlangt dafuer zusaetzlich die Admin-PIN.
// Der Schluessel liegt als Secret GOVEE_KEY in Cloudflare, niemals im Repo.
//
// GET  /api/licht?user_id=..                                   -> { lampen: [{ id, sku, name, online, an, hell, farbe, kann }] }
// POST /api/licht { user_id, id, sku, an | hell (1-100) | farbe (0-16777215) }

const fail = (error, status) => Response.json({ error }, { status });

async function govee(env, pfad, body) {
  const r = await fetch((env.GOVEE_URL || 'https://openapi.api.govee.com/router/api/v1') + pfad, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000),
    headers: { 'Govee-API-Key': env.GOVEE_KEY, 'Content-Type': 'application/json' }
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 || r.status === 403) throw Error('Govee nimmt den Schlüssel nicht an');
  if (r.status === 429) throw Error('Zu viele Befehle, bitte kurz warten');
  if (!r.ok || (j.code && j.code !== 200)) throw Error('Govee: ' + (j.message || j.msg || r.status));
  return j;
}

async function darf(env, userId) {
  if (!env.ADMIN_PIN) return fail('Erst die Admin-PIN einrichten', 403);
  const u = userId && await env.DB.prepare('SELECT is_admin FROM users WHERE id = ?').bind(userId).first();
  if (!u || !u.is_admin) return fail('Das Licht steuert der Gastgeber', 403);
  if (!env.GOVEE_KEY) return fail('Govee ist noch nicht verbunden', 503);
  return null;
}

async function zustand(env, l) {
  try {
    const j = await govee(env, '/device/state', { requestId: crypto.randomUUID(), payload: { sku: l.sku, device: l.id } });
    const w = Object.fromEntries((j.payload?.capabilities || []).map(c => [c.instance, c.state?.value]));
    return { ...l, online: w.online !== false, an: w.powerSwitch === 1, hell: Number(w.brightness) || null, farbe: Number(w.colorRgb) || null };
  } catch (e) {
    return { ...l, online: true, an: null, hell: null, farbe: null };
  }
}

export async function onRequestGet({ request, env }) {
  const nein = await darf(env, new URL(request.url).searchParams.get('user_id'));
  if (nein) return nein;
  try {
    const j = await govee(env, '/user/devices');
    const liste = (j.data || []).map(d => ({
      id: String(d.device), sku: d.sku, name: d.deviceName || d.sku, kann: (d.capabilities || []).map(c => c.instance)
    })).filter(l => l.kann.includes('powerSwitch')).slice(0, 20)
      .map(l => ({ ...l, kann: l.kann.filter(k => ['brightness', 'colorRgb'].includes(k)) }));
    return Response.json({ lampen: await Promise.all(liste.map(l => zustand(env, l))) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return fail(e.message, 502); }
}

export async function onRequestPost({ request, env }) {
  const b = await request.json().catch(() => ({}));
  const nein = await darf(env, b.user_id);
  if (nein) return nein;
  if (typeof b.id !== 'string' || typeof b.sku !== 'string') return fail('Lampe fehlt', 400);
  let c;
  if (typeof b.an === 'boolean') c = { type: 'devices.capabilities.on_off', instance: 'powerSwitch', value: b.an ? 1 : 0 };
  else if (Number.isInteger(b.hell) && b.hell >= 1 && b.hell <= 100) c = { type: 'devices.capabilities.range', instance: 'brightness', value: b.hell };
  else if (Number.isInteger(b.farbe) && b.farbe >= 0 && b.farbe <= 0xffffff) c = { type: 'devices.capabilities.color_setting', instance: 'colorRgb', value: b.farbe };
  else return fail('Ungültiger Befehl', 400);
  try {
    await govee(env, '/device/control', { requestId: crypto.randomUUID(), payload: { sku: b.sku, device: b.id, capability: c } });
    return Response.json({ ok: true });
  } catch (e) { return fail(e.message, 502); }
}
