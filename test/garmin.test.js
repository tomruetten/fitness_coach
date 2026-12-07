import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planToWorkout } from '../server/garmin/workout.js';
import { setHttp } from '../server/garmin/connect.js';
import { createApp } from '../server/app.js';
import { createMemoryStore } from '../server/db/memory.js';
import { COOKIE, createToken } from '../server/auth/session.js';

const seg = (m, k, pace_s) => ({ m, k, pace_s });
const vo2 = { kind: 'run_quality', title: 'VO2max 4 × 4 min', summary: 'Intervalle', profile: [seg(15, 'easy', 366), seg(4, 'int', 258), seg(3, 'rec', 366), seg(4, 'int', 258), seg(3, 'rec', 366), seg(4, 'int', 258), seg(3, 'rec', 366), seg(4, 'int', 258), seg(10, 'easy', 366)] };

test('Intervalle werden zu Aufwärmen, Wiederholungsgruppe, letzter Belastung und Auslaufen', () => {
  const w = planToWorkout(vo2);
  const s = w.workoutSegments[0].workoutSteps;
  assert.deepEqual(s.map((x) => x.type), ['ExecutableStepDTO', 'RepeatGroupDTO', 'ExecutableStepDTO', 'ExecutableStepDTO']);
  assert.equal(s[0].stepType.stepTypeKey, 'warmup');
  assert.equal(s[1].numberOfIterations, 3);
  assert.deepEqual(s[1].workoutSteps.map((x) => x.stepType.stepTypeKey), ['interval', 'recovery']);
  assert.equal(s[1].workoutSteps[0].endConditionValue, 240);
  assert.equal(s[2].stepType.stepTypeKey, 'interval');
  assert.equal(s[3].stepType.stepTypeKey, 'cooldown');
  const mps = 1000 / 258;
  assert.ok(s[1].workoutSteps[0].targetValueOne > mps && s[1].workoutSteps[0].targetValueTwo < mps);
  // Gesamtdauer bleibt wie geplant: 15 + 4 × 4 + 3 × 3 + 10 = 50 min
  const total = (st) => st.reduce((a, x) => a + (x.type === 'RepeatGroupDTO' ? x.numberOfIterations * total(x.workoutSteps) : x.endConditionValue), 0);
  assert.equal(total(s), 50 * 60);
});

test('Langer Lauf mit Endbeschleunigung und Nicht-Läufe', () => {
  const w = planToWorkout({ kind: 'run_long', title: 'Langer Lauf', profile: [seg(60, 'easy', 366), seg(10, 'thr', 300)] });
  assert.deepEqual(w.workoutSegments[0].workoutSteps.map((x) => x.stepType.stepTypeKey), ['interval', 'interval']);
  assert.equal(planToWorkout({ kind: 'strength_a', title: 'Kraft', profile: [] }), null);
  assert.equal(planToWorkout({ kind: 'rest' }), null);
});

async function boot() {
  const store = createMemoryStore();
  const server = await new Promise((r) => { const s = createApp({ store }).listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, body) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'X-Requested-With': 'fit', 'Content-Type': 'application/json', Cookie: `${COOKIE}=${createToken()}` }, body: body ? JSON.stringify(body) : undefined });
  return { store, call, close: () => server.close() };
}

test('Senden: erneuert Token, legt an, plant ein und ersetzt beim zweiten Mal', async () => {
  const t = await boot();
  const calls = [];
  setHttp(async (url, opt = {}) => {
    const u = String(url); calls.push(`${opt.method || 'GET'} ${new URL(u).pathname}`);
    if (u.includes('thegarth')) throw new Error('offline');
    if (u.includes('/oauth/exchange/user/2.0')) return new Response(JSON.stringify({ access_token: 'AT', expires_in: 3600 }), { status: 200 });
    if (u.endsWith('/workout-service/workout') && opt.method === 'POST') return new Response(JSON.stringify({ workoutId: calls.length }), { status: 200 });
    return new Response('', { status: 200 });
  });
  try {
    // nicht verbunden
    const week = await (await t.call('/api/week')).json();
    const day = [...week.week, week.next].find((p) => p.garmin_can && p.date >= week.today); // sonntags liegt der nächste Lauf in der Folgewoche
    if (!day) { t.skip?.('kein Lauf mehr ab heute in dieser Woche (z. B. sonntags)'); return; }
    let r = await t.call('/api/garmin/send', { date: day.date });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).reconnect, true);
    // verbunden
    await t.store.setSetting('garmin_oauth', { oauthToken: 'a', oauthTokenSecret: 'b' });
    r = await t.call('/api/garmin/send', { date: day.date });
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    assert.ok(calls.some((c) => c === 'POST /workout-service/workout'));
    assert.ok(calls.some((c) => c.startsWith('POST /workout-service/schedule/')));
    assert.ok((await (await t.call('/api/week')).json()).week.find((p) => p.date === day.date).garmin_sent);
    // erneut senden löscht das alte Training
    r = await t.call('/api/garmin/send', { date: day.date });
    assert.equal(r.status, 200);
    assert.ok(calls.some((c) => c.startsWith('DELETE /workout-service/workout/')));
    // Datum in der Vergangenheit oder weit in der Zukunft
    assert.equal((await t.call('/api/garmin/send', { date: '2020-01-01' })).status, 400);
    // trennen
    await t.call('/api/garmin/disconnect', {});
    assert.equal((await (await t.call('/api/garmin/state')).json()).connected, false);
  } finally { setHttp(null); t.close(); }
});

test('Token-Import prüft den Token per Erneuerung und speichert ihn', async () => {
  const t = await boot();
  setHttp(async (url) => {
    const u = String(url);
    if (u.includes('thegarth')) throw new Error('offline');
    if (u.includes('/oauth/exchange/user/2.0')) return new Response(JSON.stringify({ access_token: 'AT', expires_in: 3600 }), { status: 200 });
    return new Response('', { status: 200 });
  });
  try {
    assert.equal((await t.call('/api/garmin/import', { token: 'kaputt' })).status, 400);
    const token = Buffer.from(JSON.stringify({ o: 'a', s: 'b' })).toString('base64url');
    assert.equal((await t.call('/api/garmin/import', { token })).status, 200);
    assert.equal((await (await t.call('/api/garmin/state')).json()).connected, true);
  } finally { setHttp(null); t.close(); }
});

test('Token-Import mit frischem Zugriffstoken braucht keine Anfrage an Garmin', async () => {
  const t = await boot();
  let hits = 0;
  setHttp(async () => { hits++; return new Response('Rate limited', { status: 429 }); });
  try {
    const token = Buffer.from(JSON.stringify({ o: 'a', s: 'b', a: 'AT', e: Date.now() + 3600e3 })).toString('base64url');
    assert.equal((await t.call('/api/garmin/import', { token })).status, 200);
    assert.equal(hits, 0);
    assert.equal((await t.store.getSetting('garmin_access')).accessToken, 'AT');
  } finally { setHttp(null); t.close(); }
});

test('Kilometer-Splits: Pausen zählen nicht zur Zeit, Grenzen werden interpoliert', async () => {
  const { kmSplits } = await import('../server/garmin/fit.js');
  // 3,0 m/s, jede Sekunde ein Punkt; bei 1500 m 70 s Pause (keine Messpunkte), danach weiter
  const s = []; let t = 0, d = 0;
  for (let i = 0; i < 1000; i++) {
    if (Math.round(d) === 1500 && !s.pause) { s.pause = true; t += 70; }
    s.push({ t, dt: 1, hr: 150, speed: 3, dist: d, cad: 85, frac: 0, alt: 100 });
    t += 1; d += 3;
  }
  const sp = kmSplits(s);
  assert.equal(sp.length, 2);
  // 1000 m bei 3 m/s = 333 s, trotz 70 s Pause im 2. Kilometer
  assert.ok(Math.abs(sp[0].pace_s - 333) <= 1, String(sp[0].pace_s));
  assert.ok(Math.abs(sp[1].pace_s - 333) <= 2, String(sp[1].pace_s));
  assert.equal(sp[0].gap_s, undefined);
});

test('Senden: Drosselung beim Token-Refresh fordert keine neue Anmeldung und pausiert weitere Versuche', async () => {
  const t = await boot();
  let hits = 0;
  setHttp(async () => { hits++; return new Response('Too Many Requests', { status: 429 }); });
  try {
    await t.store.setSetting('garmin_oauth', { oauthToken: 'a', oauthTokenSecret: 'b' });
    await t.store.setSetting('garmin_access', { accessToken: 'alt', expiresAt: Date.now() - 1000 });
    const week = await (await t.call('/api/week')).json();
    const day = [...week.week, week.next].find((p) => p.garmin_can && p.date >= week.today);
    if (!day) return;
    const r = await t.call('/api/garmin/send', { date: day.date });
    const j = await r.json();
    assert.equal(r.status, 503); assert.equal(j.reconnect, false); assert.match(j.error, /begrenzt/);
    const first = hits;
    assert.equal((await t.call('/api/garmin/send', { date: day.date })).status, 503);
    assert.equal(hits, first, 'Abkühlzeit: keine weitere Anfrage an Garmin');
    // abgelehnter Token (400) verlangt dagegen neue Anmeldung
    await t.store.setSetting('garmin_cooldown', null);
    setHttp(async () => new Response('bad', { status: 401 }));
    const r2 = await t.call('/api/garmin/send', { date: day.date });
    assert.equal(r2.status, 409); assert.equal((await r2.json()).reconnect, true);
  } finally { setHttp(null); t.close(); }
});

test('Sync: Fehler von Garmin werden mit Grund gemeldet statt als „Serverfehler"', async () => {
  const store = createMemoryStore();
  const garmin = () => ({ searchActivities: async () => { throw new Error('Garmin 429 bei /activities, Authorization: Bearer abc123'); } });
  const server = await new Promise((r) => { const s = createApp({ store, garmin }).listen(0, () => r(s)); });
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/sync`, { method: 'POST', headers: { 'X-Requested-With': 'fit', 'Content-Type': 'application/json', Cookie: `${COOKIE}=${createToken()}` }, body: '{}' });
    const j = await r.json();
    assert.equal(r.status, 502);
    assert.match(j.error, /Sync fehlgeschlagen: Garmin 429/);
    assert.ok(!j.error.includes('abc123'), 'Token wird nicht ausgegeben');
  } finally { server.close(); }
});

test('GarminClient: Token-Abruf höchstens einmal pro Fehlerfenster, Sperre wird gemeldet, alter Token springt ein', async () => {
  const { GarminClient } = await import('../server/garmin/client.js');
  const jwt = (exp) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000) })).toString('base64url')}.s`;
  const res = (status, body = '') => new Response(body, { status });
  const mem = () => { let v = null; return { get: async () => v, set: async (x) => { v = x; } }; };
  // Erfolg
  const ok = jwt(Date.now() + 86400e3);
  const c1 = new GarminClient({ apiKey: 'k', tokenCache: mem(), fetchImpl: async () => res(200, ok) });
  assert.equal(await c1.getToken(), ok);
  // Sperre: Garmin-Antwort mit retryInSeconds -1 -> Meldung mit Grund, danach KEIN weiterer Abruf (auch nicht von einer neuen Instanz)
  let n = 0; const cache = mem();
  const mk = () => new GarminClient({ apiKey: 'k', tokenCache: cache, fetchImpl: async () => { n++; return res(500, '{"count":6589,"limit":100,"retryInSeconds":-1}'); } });
  await assert.rejects(mk().getToken(), /Abruf-Limit erreicht/);
  await assert.rejects(mk().getToken(), /sperrt den Token-Abruf/);
  await assert.rejects(mk().getToken(), /sperrt den Token-Abruf/);
  assert.equal(n, 1, 'nur ein Abruf trotz drei Versuchen');
  // Einfacher 500 ohne Limit: Störung bei Garmin, kurze Pause
  const c2 = new GarminClient({ apiKey: 'k', tokenCache: mem(), fetchImpl: async () => res(500, 'oops') });
  await assert.rejects(c2.getToken(), /Störung bei Garmin/);
  // gecachter Token noch gültig (30 min), Garmin down: Token wird benutzt
  const old = { value: jwt(Date.now() + 1800e3), exp: Date.now() + 1800e3 };
  const c3 = new GarminClient({ apiKey: 'k', tokenCache: { get: async () => old, set: async () => {} }, fetchImpl: async () => res(500) });
  assert.equal(await c3.getToken(), old.value);
  // 401: Key abgelehnt
  const c4 = new GarminClient({ apiKey: 'k', tokenCache: mem(), fetchImpl: async () => res(401) });
  await assert.rejects(c4.getToken(), /lehnte den API-Key ab \(HTTP 401\)/);
  // Token ohne JWT-Format wird nicht bei jedem Aufruf neu geholt
  let m = 0; const c5 = new GarminClient({ apiKey: 'k', tokenCache: mem(), fetchImpl: async () => { m++; return res(200, 'opaque-token'); } });
  await c5.getToken(); await c5.getToken(); await c5.getToken();
  assert.equal(m, 1);
});

test('Garmin-Token manuell einfügen und Cache eines anderen Keys ignorieren', async () => {
  const t = await boot();
  const jwt = (exp) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000) })).toString('base64url')}.${'x'.repeat(90)}`;
  assert.equal((await t.call('/api/garmin/token', { token: 'abc' })).status, 400);
  assert.equal((await t.call('/api/garmin/token', { token: jwt(Date.now() - 1000) })).status, 400);
  const good = jwt(Date.now() + 86400e3);
  assert.equal((await t.call('/api/garmin/token', { token: `Bearer ${good}` })).status, 200);
  assert.equal((await t.store.getSetting('garmin_token')).value, good);
  t.close();
  const { GarminClient } = await import('../server/garmin/client.js');
  let n = 0;
  const old = { value: 'alt', exp: Date.now() + 86400e3, keyId: 'fremd', blockedUntil: Date.now() + 3600e3, lastError: 'x' };
  const c = new GarminClient({ apiKey: 'neu', tokenCache: { get: async () => old, set: async () => {} }, fetchImpl: async () => { n++; return new Response('h.' + Buffer.from('{"exp":9999999999}').toString('base64url') + '.s', { status: 200 }); } });
  assert.match(await c.getToken(), /^h\./); assert.equal(n, 1);
});
