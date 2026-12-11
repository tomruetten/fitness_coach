import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { getStore } from './db/index.js';
import { clearSessionCookie, isAuthed, requireAuth, requireJsonHeader, setSessionCookie, encryptState, decryptState } from './auth/session.js';
import { garminLogin, garminLoginMfa, garminRefreshToken, pushWorkout, scheduleWorkout, deleteWorkout, authError } from './garmin/connect.js';
import { planToWorkout } from './garmin/workout.js';
import { loginOptions, registrationOptions, verifyLogin, verifyRegistration } from './auth/passkeys.js';
import { loadContext, loadSettings, todayIn } from './context.js';
import { planningContext, planDay, planWeek, readiness, slotOf, withDefaults } from './engine/planner.js';
import { raceInfo } from './engine/race.js';
import { runMigrations } from './migrations.js';
import { dayEnergy, bodyOf, weightTrend, trendAdvice } from './engine/energy.js';
import { estimateThreshold } from './engine/threshold.js';
import { fitnessState } from './engine/fitness.js';
import { trends, trendsWindow } from './engine/trends.js';
import { sessionFor, strengthAnalysis, exerciseInfo, exerciseCatalog, loggedDay } from './engine/strength.js';
import { addDays, diffDays, weekDates, weekday } from './engine/dates.js';
import { illnessState, illnessView, isSick, SEVERITIES } from './engine/illness.js';
import { GarminClient, jwtExp } from './garmin/client.js';
import { runSync } from './garmin/sync.js';
import { timingSafeEqual } from 'crypto';
import { trainingStatus } from './engine/status.js';
import { weekReview, consistency } from './engine/review.js';
import { forecast, adviceFor, defaultLocation } from './weather.js';
import { evaluateSession, matchingActivities } from './engine/evaluate.js';
import { pushReady, publicKey } from './push.js';
import { runNotifications, NOTIFICATIONS, getPrefs } from './notify.js';
import { mondayOf } from './engine/dates.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s));
const safeEq = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** @param {{store?:object, garmin?:()=>GarminClient, serveStatic?:boolean}} o */
const fitnessOut = ({ lthr, ...f }) => f;

/** VDOT der letzten 8 Wochen im Wochenabstand, für die Mini-Kurve auf der Startseite. */
function vdotHistory(ctx, settings) {
  const out = [];
  for (let i = 7; i >= 0; i--) {
    const d = addDays(ctx.date, -7 * i);
    const f = fitnessState({ activities: ctx.activities.filter((a) => a.local_date <= d), days: ctx.days.filter((x) => x.date <= d), settings, asOf: d });
    out.push(f.source === 'läufe' ? f.vdot : null);
  }
  return out;
}

export function createApp({ store = getStore(), garmin = null, serveStatic = false } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '200kb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', requireJsonHeader);

  const garminClient = () => {
    if (garmin) return garmin();
    return new GarminClient({
      apiKey: process.env.GARMIN_PERSONAL_API_KEY,
      tokenCache: { get: () => store.getSetting('garmin_token'), set: (v) => store.setSetting('garmin_token', v) },
    });
  };

  // Notausgang, wenn Garmin den Token-Abruf von Vercel aus verweigert: Token auf dem eigenen Rechner per curl holen und hier einfügen (gilt 24 h).
  app.post('/api/garmin/token', wrap(async (req, res) => {
    const raw = String(req.body?.token || '').replace(/^Bearer\s+/i, '').replace(/\s+/g, '');
    const exp = raw.split('.').length === 3 ? jwtExp(raw) : 0;
    if (raw.length < 100 || !exp || exp < Date.now() + 5 * 60e3) return res.status(400).json({ error: 'Das ist kein gültiger, noch nicht abgelaufener Token (er beginnt mit eyJ).' });
    await store.setSetting('garmin_token', { value: raw, exp, manual: true });
    res.json({ ok: true, expires_at: new Date(exp).toISOString() });
  }));

  app.get('/api/health', wrap(async (req, res) => {
    const has = (k) => !!process.env[k];
    const secretOk = (process.env.SESSION_SECRET || '').length >= 32;
    const missing = [];
    if (!has('SUPABASE_URL') || !has('SUPABASE_SERVICE_KEY')) missing.push('SUPABASE_URL/SUPABASE_SERVICE_KEY');
    if (!secretOk) missing.push('SESSION_SECRET (mind. 32 Zeichen)');
    if (!has('APP_ORIGIN')) missing.push('APP_ORIGIN');
    if (!has('SETUP_TOKEN')) missing.push('SETUP_TOKEN (nur für die Ersteinrichtung)');
    if (!has('GARMIN_PERSONAL_API_KEY')) missing.push('GARMIN_PERSONAL_API_KEY');
    let db = 'ok';
    try { await store.passkeys(); } catch (e) { db = String(e.message || e).slice(0, 200); }
    res.json({ ok: missing.length === 0 && db === 'ok', store: store.kind || 'memory', db, missing });
  }));

  // ---- Anmeldung -------------------------------------------------------------
  app.get('/api/auth/state', wrap(async (req, res) => {
    const keys = await store.passkeys();
    res.json({ setupNeeded: keys.length === 0, authed: isAuthed(req), passkeys: isAuthed(req) ? keys.map((k) => ({ id: k.id, label: k.label, created_at: k.created_at })) : undefined });
  }));

  // Erste Einrichtung nur mit SETUP_TOKEN; weitere Geräte nur mit bestehender Anmeldung.
  const canRegister = async (req) => {
    const keys = await store.passkeys();
    if (keys.length > 0) return isAuthed(req);
    const t = process.env.SETUP_TOKEN;
    return !!t && safeEq(req.body?.setupToken || '', t);
  };
  app.post('/api/auth/register/options', wrap(async (req, res) => {
    if (!(await canRegister(req))) return res.status(403).json({ error: 'Nicht erlaubt' });
    res.json(await registrationOptions(store, req));
  }));
  app.post('/api/auth/register/verify', wrap(async (req, res) => {
    if (!(await canRegister(req))) return res.status(403).json({ error: 'Nicht erlaubt' });
    await verifyRegistration(store, req, req.body);
    setSessionCookie(res);
    res.json({ ok: true });
  }));
  app.post('/api/auth/login/options', wrap(async (req, res) => res.json(await loginOptions(store, req))));
  app.post('/api/auth/login/verify', wrap(async (req, res) => {
    await verifyLogin(store, req, req.body);
    setSessionCookie(res);
    res.json({ ok: true });
  }));
  app.post('/api/auth/logout', (req, res) => { clearSessionCookie(res); res.json({ ok: true }); });

  // ---- Cron (Vercel sendet CRON_SECRET als Bearer-Token) -----------------------
  app.get('/api/cron/sync', wrap(async (req, res) => {
    const secret = process.env.CRON_SECRET;
    const given = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (!secret || !safeEq(given, secret)) return res.status(401).json({ error: 'Nicht erlaubt' });
    const settings = await loadSettings(store);
    let total = 0;
    for (let i = 0; i < 5; i++) {
      const r = await runSync(garminClient(), store, { settings, maxNew: 6, deadlineMs: 40000 });
      total += r.added;
      if (r.done) break;
    }
    let notified = null;
    try { notified = await runNotifications({ store }); } catch { /* Mitteilungen dürfen den Sync nicht stören */ }
    res.json({ ok: true, added: total, notified });
  }));

  // Mitteilungen: prüft Zeitfenster und Bedingungen. Vercel ruft das abends auf; der Morgenversand hängt am Sync-Cron.
  const syncOnce = async () => { const settings = await loadSettings(store); await runSync(garminClient(), store, { settings, maxNew: 6, deadlineMs: 20000 }); };
  app.get('/api/cron/notify', wrap(async (req, res) => {
    const secret = process.env.CRON_SECRET;
    const given = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (!secret || !safeEq(given, secret)) return res.status(401).json({ error: 'Nicht erlaubt' });
    res.json({ ok: true, ...(await runNotifications({ store, sync: syncOnce })) });
  }));

  app.use('/api', requireAuth);

  // ---- Trainings an die Garmin-Uhr senden -------------------------------------------
  const saveGarminLogin = async (r) => {
    await store.setSetting('garmin_oauth', { oauthToken: r.oauthToken, oauthTokenSecret: r.oauthTokenSecret, since: new Date().toISOString() });
    await store.setSetting('garmin_access', { accessToken: r.accessToken, expiresAt: r.expiresAt });
  };
  const garminAccess = async () => {
    const acc = await store.getSetting('garmin_access');
    if (acc?.accessToken && acc.expiresAt - Date.now() > 5 * 60 * 1000) return acc.accessToken;
    const o = await store.getSetting('garmin_oauth');
    if (!o?.oauthToken) throw authError('Nicht mit Garmin verbunden. Bitte im Profil verbinden.');
    const busy = (until) => Object.assign(new Error(`Garmin begrenzt gerade die Anfragen. Dein Login ist gespeichert, bitte in ein paar Minuten (ab ${new Date(until).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' })} Uhr) erneut senden.`), { code: 'GARMIN_BUSY' });
    const cool = await store.getSetting('garmin_cooldown');
    if (cool && cool > Date.now()) { if (acc?.accessToken && acc.expiresAt - Date.now() > 30 * 1000) return acc.accessToken; throw busy(cool); }
    let t;
    try { t = await garminRefreshToken(o.oauthToken, o.oauthTokenSecret); } catch (e) {
      // Noch gültigen alten Token weiterverwenden, solange er trägt.
      if (acc?.accessToken && acc.expiresAt - Date.now() > 30 * 1000) return acc.accessToken;
      // Nur ein vom Server abgelehnter Token verlangt eine neue Anmeldung. Drosselung, Sperre oder Netzfehler nicht:
      // ein erneutes Login würde die Drosselung nur verschärfen.
      if (e.status === 400 || e.status === 401) throw authError(`Garmin-Anmeldung ist abgelaufen (${e.message}). Bitte im Profil neu verbinden.`);
      const until = Date.now() + 10 * 60 * 1000;
      await store.setSetting('garmin_cooldown', until);
      throw busy(until);
    }
    await store.setSetting('garmin_cooldown', null);
    await store.setSetting('garmin_access', { accessToken: t.accessToken, expiresAt: t.expiresAt });
    return t.accessToken;
  };
  // Hinweis: 401 ist für die App-Sitzung reserviert (führt zum Login), deshalb Garmin-Fehler als 400/502.
  const garminFail = (res, e) => res.status(e.code === 'GARMIN_AUTH' ? 409 : e.code === 'GARMIN_BUSY' ? 503 : 502).json({ error: e.message, reconnect: e.code === 'GARMIN_AUTH' });

  app.get('/api/garmin/state', wrap(async (req, res) => {
    const o = await store.getSetting('garmin_oauth');
    res.json({ connected: !!o?.oauthToken, since: o?.since || null });
  }));
  app.post('/api/garmin/connect', wrap(async (req, res) => {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) return res.status(400).json({ error: 'E-Mail und Passwort eingeben' });
    try {
      const r = await garminLogin(email.trim(), password);
      if (r.mfaRequired) return res.json({ mfaRequired: true, mfaState: encryptState({ jar: r.jar, mfaMethod: r.mfaMethod, exp: Date.now() + 5 * 60 * 1000 }) });
      await saveGarminLogin(r);
      res.json({ connected: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  }));
  // Alternative zur Anmeldung vom Server aus: Token, den scripts/garmin-login.js auf dem eigenen Rechner erzeugt hat.
  app.post('/api/garmin/import', wrap(async (req, res) => {
    let tok;
    try { tok = JSON.parse(Buffer.from(String(req.body?.token || '').trim(), 'base64url').toString('utf8')); } catch { /* unten gemeldet */ }
    if (!tok?.o || !tok?.s) return res.status(400).json({ error: 'Token nicht lesbar. Bitte die komplette Zeile aus dem Skript einfügen.' });
    try {
      // Der Zugriffstoken aus dem Skript ist frisch; ihn direkt zu übernehmen vermeidet eine Anfrage, die Garmin vom Server aus oft drosselt.
      const r = tok.a && tok.e > Date.now() + 60 * 1000 ? { accessToken: tok.a, expiresAt: tok.e } : await garminRefreshToken(tok.o, tok.s);
      await saveGarminLogin({ ...r, oauthToken: tok.o, oauthTokenSecret: tok.s });
      res.json({ connected: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  }));
  app.post('/api/garmin/verify-mfa', wrap(async (req, res) => {
    const { mfaCode, mfaState } = req.body || {};
    const pending = decryptState(mfaState);
    if (!mfaCode) return res.status(400).json({ error: 'Code eingeben' });
    if (!pending || pending.exp < Date.now()) return res.status(400).json({ error: 'Vorgang abgelaufen. Bitte neu verbinden.' });
    try { await saveGarminLogin(await garminLoginMfa(String(mfaCode), pending.jar, pending.mfaMethod)); res.json({ connected: true }); } catch (e) { res.status(400).json({ error: e.message }); }
  }));
  app.post('/api/garmin/disconnect', wrap(async (req, res) => {
    await store.setSetting('garmin_oauth', null);
    await store.setSetting('garmin_access', null);
    res.json({ ok: true });
  }));
  app.post('/api/garmin/send', wrap(async (req, res) => {
    const ctx = await loadContext(store);
    const date = req.body?.date;
    if (!isDate(date) || date < ctx.today || date > addDays(ctx.today, 7)) return res.status(400).json({ error: 'Nur heute und die nächsten 7 Tage' });
    const plan = date === ctx.today ? planDay(ctx, { rd: readiness(ctx) }) : planWeek({ ...ctx, today: ctx.today }).find((p) => p.date === date) || planWeek({ ...ctx, date, today: ctx.today }).find((p) => p.date === date);
    const workout = planToWorkout(plan);
    if (!workout) return res.status(400).json({ error: 'Nur Läufe lassen sich an Garmin senden.' });
    try {
      const token = await garminAccess();
      const sent = (await store.getSetting('garmin_sent')) || {};
      if (sent[date]?.id) await deleteWorkout(token, sent[date].id); // geänderten Plan ersetzen statt doppelt anlegen
      const id = await pushWorkout(token, workout);
      sent[date] = { id, name: workout.workoutName, at: new Date().toISOString() };
      for (const k of Object.keys(sent)) if (k < addDays(ctx.today, -30)) delete sent[k];
      await store.setSetting('garmin_sent', sent);
      await scheduleWorkout(token, id, date);
      res.json({ ok: true, name: workout.workoutName, provisional: !!plan.provisional });
    } catch (e) { garminFail(res, e); }
  }));


  // ---- Daten -------------------------------------------------------------
  app.get('/api/today', wrap(async (req, res) => {
    await runMigrations(store);
    const [ctx, last] = await Promise.all([loadContext(store), store.getSetting('last_sync')]);
    const rd = readiness(ctx);
    const plan = planDay(ctx, { rd });
    const done = ctx.activities.filter((a) => a.local_date === ctx.date);
    const est = estimateThreshold(ctx.activities, ctx.settings, ctx.date);
    const pc = planningContext(ctx, rd.settings, rd);
    const { settings, ...rdOut } = rd;
    let session = null;
    if (plan.kind === 'strength_a' || plan.kind === 'strength_b') session = sessionFor({ plan, kind: plan.kind, template: await store.getSetting('strength_template'), sets: ctx.sets, date: ctx.date, notes: (await store.getSetting('exercise_notes')) || {} });
    const strength_done = loggedDay(ctx.sets, ctx.date, ((await store.getSetting('strength_order')) || {})[ctx.date]);
    const wlog = (await store.getSetting('weight_log')) || [];
    const gk = (await store.getSetting('garmin_kcal')) || {};
    const tomorrowKind = slotOf(rd.settings, addDays(ctx.date, 1)).kind;
    const energy = { ...dayEnergy({ settings: rd.settings, date: ctx.date, plan, session, activities: ctx.activities, days: ctx.days, allActivities: ctx.activities, strengthSets: strength_done?.sets || 0, nextPlan: { kind: tomorrowKind }, trend: weightTrend(wlog, ctx.date), illness: illnessState(ctx.settings, ctx.date, ctx.today) }), body: bodyOf(rd.settings), garmin: gk[ctx.date] || null, trend: weightTrend(wlog, ctx.date), advice: trendAdvice(weightTrend(wlog, ctx.date)), last_weight: wlog.length ? wlog[wlog.length - 1] : null };
    const history = vdotHistory(ctx, rd.settings);
    const ist = illnessState(ctx.settings, ctx.date, ctx.today);
    const tstatus = ist.sick ? { key: 'sick', label: 'Krank', color: '#8E8E93', text: 'Leistungsstand und Belastung werden während der Krankheit nicht bewertet. Gute Besserung.' }
      : ist.recovery ? { key: 'return', label: 'Wiedereinstieg', color: '#0A84FF', text: `Tag ${ist.recovery.since} von ${ist.recovery.ramp}: Die Belastung steigt in Stufen, Leistungsstand und Belastungsverhältnis werden in dieser Zeit nicht bewertet.` }
        : trainingStatus({ acwr: rd.acwr, history });
    const auto = !ctx.settings._status?.[ctx.date] && matchingActivities(plan, ctx.activities, ctx.date).length > 0;
    const evaluation = evaluateSession({ plan, activities: ctx.activities, rd, date: ctx.date }) || (done.length ? evaluateSession({ plan: null, activities: ctx.activities, rd, date: ctx.date, act: done.reduce((b, x) => ((x.duration_s || 0) > (b.duration_s || 0) ? x : b)) }) : null);
    const [gOauth, gSent] = await Promise.all([store.getSetting('garmin_oauth'), store.getSetting('garmin_sent')]);
    res.json({ date: ctx.date, garmin: { connected: !!gOauth?.oauthToken, sent: (gSent || {})[ctx.date] || null, can: !!planToWorkout(plan) }, status: plan.sick ? 'sick' : ctx.settings._status?.[ctx.date] || (auto || (strength_done && String(plan.kind).startsWith('strength')) ? 'done' : null), auto, strength_done, energy, evaluation, unfit: !!ctx.settings._unfit?.[ctx.date], illness: illnessView(ctx.settings, ctx.today), training_status: tstatus, session, plan, readiness: rdOut, done, fitness: { ...fitnessOut(pc.fit), history }, cycle: { week: pc.wp.c, deload: pc.wp.deload, target_km: pc.wp.target, last_km: Math.round(pc.wp.last * 10) / 10, avg4_km: Math.round(pc.wp.avg4 * 10) / 10, reason: pc.wp.reason }, thresholdSuggestion: est.suggestion.lthr ? { lthr: est.suggestion.lthr, basedOn: est.basedOn } : null, lastSync: last, thresholds: { lthr: ctx.settings.lthr, max_hr: ctx.settings.max_hr, lt_pace_s: ctx.settings.lt_pace_s, easy_pace_s: ctx.settings.easy_pace_s } });
  }));

  app.get('/api/week', wrap(async (req, res) => {
    const date = isDate(req.query.date) ? req.query.date : undefined;
    const ctx = await loadContext(store, { date });
    const plans = planWeek({ ...ctx, today: ctx.today });
    const dates = weekDates(ctx.date);
    const week = plans.map((p, i) => ({ ...p, done: ctx.activities.filter((a) => a.local_date === dates[i]).map((a) => ({ id: a.id, sport: a.sport, duration_s: a.duration_s, distance_m: a.distance_m, avg_hr: a.avg_hr, max_hr: a.max_hr, load: a.load, ascent_m: a.ascent_m, rpe: a.rpe, te: a.te_aerobic, te_aerobic: a.te_aerobic, cad: a.avg_cadence, avg_cadence: a.avg_cadence, segments: a.sport === 'running' ? a.best?.segments : undefined, zone_s: a.zone_s, splits: a.sport === 'running' ? a.km_splits : undefined })) }));
    const nextMon = addDays(dates[0], 7);
    const nx = planDay({ ...ctx, date: nextMon, today: ctx.today }, { provisional: true });
    const runKm = (list) => list.filter((a) => a.sport === 'running').reduce((s, a) => s + (a.distance_m || 0), 0) / 1000;
    const target = week.reduce((s, p) => s + (p.targets?.distance_km && !String(p.kind).startsWith('strength') ? Number(p.targets.distance_km) : 0), 0);
    const [gOauth, gSent] = await Promise.all([store.getSetting('garmin_oauth'), store.getSetting('garmin_sent')]);
    res.json({ next: { date: nx.date, weekday: nx.weekday, kind: nx.kind, label: nx.label, fixed: !!nx.fixed, title: nx.title, targets: nx.targets, provisional: true, garmin_can: !!planToWorkout(nx), moved: !!ctx.settings._ov?.[nextMon] }, today: ctx.today, garmin_connected: !!gOauth?.oauthToken, lthr: ctx.settings.lthr, consistency: consistency({ activities: ctx.activities, settings: ctx.settings, today: ctx.today }), target_km: Math.round(target * 10) / 10, done_km: Math.round(week.reduce((s, p) => s + runKm(p.done), 0) * 10) / 10, week: week.map((p) => { const auto = !ctx.settings._status?.[p.date] && matchingActivities(p, ctx.activities, p.date).length > 0; return { ...p, garmin_sent: (gSent || {})[p.date] || null, garmin_can: !!planToWorkout(p), status: p.sick ? 'sick' : ctx.settings._status?.[p.date] || (auto || (String(p.kind).startsWith('strength') && ctx.sets.some((s) => s.date === p.date && s.done !== false)) ? 'done' : null), auto, evaluation: p.date <= ctx.today ? evaluateSession({ plan: p, activities: ctx.activities, date: p.date }) : null }; }) });
  }));

  // Rückblick auf die letzte volle Woche (am Montag/Dienstag wird er oben in der Woche gezeigt).
  app.get('/api/review', wrap(async (req, res) => {
    const base = await loadContext(store);
    const monday = addDays(mondayOf(base.today), -7);
    const ctx = await loadContext(store, { date: addDays(monday, 6) });
    const planned = planWeek({ ...ctx, today: ctx.today });
    res.json({ ...weekReview({ activities: ctx.activities, days: ctx.days, settings: ctx.settings, monday, planned }), today: base.today });
  }));

  // Wetter für heute oder einen Tag der nächsten zwei Tage.
  app.get('/api/weather', wrap(async (req, res) => {
    const settings = await loadSettings(store);
    const today = todayIn(settings.timezone);
    const date = isDate(req.query.date) ? req.query.date : today;
    try {
      const hours = await forecast(settings.location || defaultLocation, settings.timezone);
      res.json({ weather: adviceFor(hours, date) });
    } catch { res.json({ weather: null }); }
  }));


  // Krank-Modus: melden, Schweregrad ändern, Tages-Check-in, beenden (Wiedereinstieg beginnt am Folgetag).
  app.get('/api/illness', wrap(async (req, res) => {
    const ctx = await loadContext(store);
    res.json(illnessView(ctx.settings, ctx.today));
  }));
  app.post('/api/illness', wrap(async (req, res) => {
    const settings = await loadSettings(store);
    const today = todayIn(settings.timezone);
    const cur = (await store.getSetting('illness')) || { episodes: [], log: {} };
    const eps = cur.episodes || [], log = cur.log || {};
    const open = eps.find((e) => !e.end);
    const { action } = req.body || {};
    const sev = SEVERITIES.includes(req.body?.severity) ? req.body.severity : null;
    if (action === 'start') {
      const start = isDate(req.body?.start) ? req.body.start : today;
      if (start > today || start < addDays(today, -14)) return res.status(400).json({ error: 'Startdatum nicht möglich' });
      if (open) { if (sev) open.severity = sev; if (start < open.start) open.start = start; }
      else {
        const prev = eps[eps.length - 1];
        // Rückfall kurz nach dem Ende: dieselbe Krankheit, es zählt die gesamte Pause
        if (prev && prev.end && diffDays(start, prev.end) <= 3) { prev.end = null; if (sev && SEVERITIES.indexOf(sev) > SEVERITIES.indexOf(prev.severity)) prev.severity = sev; }
        else eps.push({ start, end: null, severity: sev || 'mittel' });
      }
    } else if (action === 'severity') {
      if (!open || !sev) return res.status(400).json({ error: 'Keine offene Krankheit' });
      open.severity = sev;
    } else if (action === 'end') {
      if (!open) return res.status(400).json({ error: 'Keine offene Krankheit' });
      open.end = today > open.start ? addDays(today, -1) : open.start; // letzter kranker Tag: gestern
    } else if (action === 'cancel') {
      if (!open) return res.status(400).json({ error: 'Keine offene Krankheit' });
      eps.splice(eps.indexOf(open), 1);
      for (const k of Object.keys(log)) if (k >= open.start) delete log[k];
    } else if (action === 'log') {
      if (!['besser', 'gleich', 'schlechter'].includes(req.body?.value)) return res.status(400).json({ error: 'Wert unbekannt' });
      log[today] = req.body.value;
    } else return res.status(400).json({ error: 'Aktion unbekannt' });
    for (const k of Object.keys(log)) if (k < addDays(today, -150)) delete log[k];
    const next = { episodes: eps.slice(-12), log };
    await store.setSetting('illness', next);
    res.json({ ok: true, illness: illnessView({ _illness: next }, today) });
  }));

  // „Heute nicht fit“: stuft die heutige Einheit herunter. Nur für den heutigen Tag.
  // Ruhepuls-Wert eines Tages als Messfehler markieren (oder wieder zulassen); der Plan wird danach neu berechnet
  app.post('/api/day/rhr-ignore', wrap(async (req, res) => {
    const date = req.body?.date;
    if (!isDate(date)) return res.status(400).json({ error: 'Ungültiges Datum' });
    const today = (await loadContext(store)).today;
    if (date > today || date < addDays(today, -14)) return res.status(400).json({ error: 'Nur die letzten 14 Tage' });
    const all = (await store.getSetting('rhr_ignore')) || {};
    if (req.body?.ignore === false) delete all[date]; else all[date] = true;
    for (const k of Object.keys(all)) if (k < addDays(today, -60)) delete all[k];
    await store.setSetting('rhr_ignore', all);
    res.json({ ok: true });
  }));

  app.post('/api/day/unfit', wrap(async (req, res) => {
    const settings = await loadSettings(store);
    const today = todayIn(settings.timezone);
    const all = (await store.getSetting('unfit')) || {};
    if (req.body?.on === false) delete all[today]; else all[today] = true;
    for (const k of Object.keys(all)) if (k < addDays(today, -7)) delete all[k];
    await store.setSetting('unfit', all);
    res.json({ ok: true });
  }));

  // Push-Benachrichtigungen
  app.get('/api/push/state', wrap(async (req, res) => {
    const subs = (await store.getSetting('push_subs')) || [];
    const prefs = await getPrefs(store);
    res.json({ ready: pushReady(), key: publicKey(), count: subs.length, types: NOTIFICATIONS.map((n) => ({ id: n.id, title: n.title, desc: n.desc, on: !!prefs[n.id] })) });
  }));
  app.post('/api/push/prefs', wrap(async (req, res) => {
    const { id, on } = req.body || {};
    if (!NOTIFICATIONS.some((n) => n.id === id) || typeof on !== 'boolean') return res.status(400).json({ error: 'Unbekannte Mitteilung' });
    const prefs = await getPrefs(store);
    prefs[id] = on;
    await store.setSetting('notify_prefs', prefs);
    res.json({ ok: true });
  }));
  app.post('/api/push/subscribe', wrap(async (req, res) => {
    const s = req.body?.subscription;
    if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth || !/^https:\/\//.test(s.endpoint)) return res.status(400).json({ error: 'Abo ungültig' });
    const subs = ((await store.getSetting('push_subs')) || []).filter((x) => x.endpoint !== s.endpoint);
    subs.push({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } });
    await store.setSetting('push_subs', subs.slice(-5));
    res.json({ ok: true });
  }));
  app.post('/api/push/unsubscribe', wrap(async (req, res) => {
    const ep = req.body?.endpoint;
    await store.setSetting('push_subs', ((await store.getSetting('push_subs')) || []).filter((x) => x.endpoint !== ep));
    res.json({ ok: true });
  }));

  // Aktivitäten der letzten 31 Tage (leichte Liste) und Einzelansicht mit allen Auswertungen.
  const isRunAct = (a) => a.sport === 'running' && a.distance_m > 1500;
  const planKind = (ctx, d) => slotOf(ctx.settings, d).kind;
  const groupOfKind = (k) => (String(k).startsWith('run') ? 'running' : String(k).startsWith('strength') ? 'strength' : k === 'rest' ? null : 'cycling');
  app.get('/api/activities', wrap(async (req, res) => {
    const ctx = await loadContext(store);
    const from = addDays(ctx.today, -31);
    const list = ctx.activities.filter((a) => a.local_date >= from && a.local_date <= ctx.today && (a.duration_s || 0) > 300)
      .sort((x, y) => (y.start_time || '').localeCompare(x.start_time || ''))
      .map((a) => ({ id: a.id, date: a.local_date, sport: a.sport, duration_s: a.duration_s, distance_m: a.distance_m, avg_hr: a.avg_hr, te_aerobic: a.te_aerobic, extra: a.local_date >= mondayOf(ctx.today) && (groupOfKind(planKind(ctx, a.local_date)) !== a.sport || (a.sport === 'running' && !isRunAct(a))) }));
    res.json({ today: ctx.today, activities: list });
  }));
  app.get('/api/activity/:id', wrap(async (req, res) => {
    const ctx0 = await loadContext(store);
    const a = ctx0.activities.find((x) => String(x.id) === String(req.params.id));
    if (!a || a.local_date < addDays(ctx0.today, -35)) return res.status(404).json({ error: 'Aktivität nicht gefunden' });
    // Vor der laufenden Woche gab es noch keinen Plan: nur darstellen, nicht bewerten.
    const tracked = a.local_date >= mondayOf(ctx0.today);
    const plan = tracked ? planWeek({ ...ctx0, date: a.local_date, today: ctx0.today }).find((p) => p.date === a.local_date) : null;
    const rd = a.local_date === ctx0.today ? readiness(ctx0) : null;
    const evaluation = tracked ? evaluateSession({ plan, activities: ctx0.activities, rd, date: a.local_date, act: a }) : null;
    const { km_splits, best, ...rest } = a;
    res.json({ activity: { ...rest, splits: a.sport === 'running' ? km_splits : undefined, segments: a.sport === 'running' ? best?.segments : undefined }, plan: evaluation?.free ? null : plan, planned_label: plan?.label || null, evaluation, lthr: ctx0.settings.lthr });
  }));

  // Einheit manuell als erledigt oder ausgefallen kennzeichnen (auch nachträglich).
  app.post('/api/day/status', wrap(async (req, res) => {
    const settings = await loadSettings(store);
    const today = todayIn(settings.timezone);
    const { date, status } = req.body || {};
    if (!isDate(date) || date > today || date < addDays(today, -120)) return res.status(400).json({ error: 'Datum nicht möglich' });
    if (status !== null && status !== 'done' && status !== 'skipped') return res.status(400).json({ error: 'Status unbekannt' });
    const all = (await store.getSetting('day_status')) || {};
    if (status) all[date] = status; else delete all[date];
    for (const k of Object.keys(all)) if (k < addDays(today, -150)) delete all[k];
    await store.setSetting('day_status', all);
    res.json({ ok: true });
  }));

  // Woche umplanen: Einheiten zwischen Tagen tauschen (Datum -> Einheit). Beteiligt sind die Tage der laufenden Woche
  // und der Montag danach. Vergangene Tage dürfen ihre Einheit abgeben, solange sie nicht erledigt oder krank waren
  // (verpasste Einheit auf heute legen, Wochenend-Kraft auf Montag verschieben).
  app.post('/api/week/plan', wrap(async (req, res) => {
    const ctx = await loadContext(store);
    const settings = ctx.settings, today = ctx.today;
    const dates = weekDates(today), nextMon = addDays(dates[0], 7), all8 = [...dates, nextMon];
    const all = (await store.getSetting('day_overrides')) || {};
    const std = (d) => settings.week[weekday(d)]?.kind;
    const eff = (d) => all[d] || std(d);
    if (req.body?.reset) all8.forEach((d) => delete all[d]);
    else {
      const given = req.body?.days || {};
      const mine = all8.map((d) => given[d] ?? (d === nextMon ? eff(d) : undefined));
      const kinds = all8.map(eff).sort(); // Permutation der aktuell geltenden Einheiten (frühere Verschiebungen können Überhänge hinterlassen)
      if (mine.some((k) => !k) || [...mine].sort().join() !== kinds.join()) return res.status(400).json({ error: 'Ungültige Wochenplanung' });
      for (let i = 0; i < all8.length; i++) {
        const d = all8[i];
        if (mine[i] === eff(d) || d >= today) continue;
        const cur = eff(d);
        const done = settings._status?.[d] === 'done' || matchingActivities({ kind: cur }, ctx.activities, d).length > 0 || (String(cur).startsWith('strength') && ctx.sets.some((x) => x.date === d && x.done !== false));
        if (cur === 'rest' || done || isSick(settings, d, today)) return res.status(400).json({ error: 'Dieser vergangene Tag kann nicht verändert werden' });
      }
      all8.forEach((d, i) => { if (mine[i] === std(d)) delete all[d]; else all[d] = mine[i]; });
    }
    for (const k of Object.keys(all)) if (k < addDays(today, -60)) delete all[k];
    await store.setSetting('day_overrides', all);
    res.json({ ok: true });
  }));

  const RANGES = ['week', 'month', 'year'];
  app.get('/api/trends', wrap(async (req, res) => {
    const settings = await loadSettings(store);
    const date = todayIn(settings.timezone);
    const range = RANGES.includes(req.query.range) ? req.query.range : 'month';
    const w = trendsWindow(range, date);
    const [activities, days] = await Promise.all([store.activitiesSince(w.from), store.daysSince(w.days)]);
    res.json(trends({ activities, days, settings, date }, range));
  }));

  // ---- Kraft-Logbuch ---------------------------------------------------------
  const KINDS = ['strength_a', 'strength_b', 'strength_x'];
  app.get('/api/strength/session', wrap(async (req, res) => {
    const kind = KINDS.includes(req.query.kind) ? req.query.kind : 'strength_a';
    const ctx = await loadContext(store);
    const plan = planWeek(ctx).find((p) => p.kind === kind) || null;
    const logged = req.query.edit === '1' ? loggedDay(ctx.sets, ctx.date, ((await store.getSetting('strength_order')) || {})[ctx.date]) : null;
    res.json(sessionFor({ plan, kind, logged, template: await store.getSetting('strength_template'), sets: ctx.sets, date: ctx.date, notes: (await store.getSetting('exercise_notes')) || {}, blank: req.query.blank === '1' }));
  }));

  // Übungskatalog: wächst mit jeder Übung, die du anlegst oder trainierst.
  const cleanEx = (e) => ({ id: String(e.id || '').slice(0, 40), name: String(e.name || '').trim().slice(0, 60), sets: Math.max(1, Math.min(10, Number(e.sets) || 3)), reps: String(e.reps || '8').slice(0, 20) });
  async function registerCatalog(list) {
    const cat = (await store.getSetting('exercise_catalog')) || [];
    let changed = false;
    for (const raw of list) {
      const e = cleanEx(raw);
      if (!e.id || !e.name) continue;
      const i = cat.findIndex((c) => c.id === e.id);
      if (i < 0) { cat.push(e); changed = true; } else if (cat[i].sets !== e.sets || cat[i].reps !== e.reps || cat[i].name !== e.name) { cat[i] = e; changed = true; }
    }
    if (changed) await store.setSetting('exercise_catalog', cat.slice(-300));
  }
  app.get('/api/strength/exercises', wrap(async (req, res) => {
    const ctx = await loadContext(store);
    const planned = planWeek(ctx).filter((p) => p.exercises).flatMap((p) => p.exercises.map((e) => ({ id: e.id, name: e.name, sets: e.sets, reps: e.reps })));
    const sets = await store.setsSince(addDays(ctx.date, -400));
    const notes = (await store.getSetting('exercise_notes')) || {};
    const cat = exerciseCatalog({ catalog: (await store.getSetting('exercise_catalog')) || [], planned, sets });
    res.json({ exercises: cat.map((b) => exerciseInfo(b, { sets, date: ctx.date, notes })) });
  }));
  app.post('/api/strength/template', wrap(async (req, res) => {
    const kind = req.body?.kind;
    if (!KINDS.includes(kind)) return res.status(400).json({ error: 'Unbekannte Vorlage' });
    const all = (await store.getSetting('strength_template')) || {};
    if (req.body.exercises === null) delete all[kind];
    else {
      const slug = (n) => 'x_' + String(n).toLowerCase().replace(/[^a-z0-9äöüß]+/g, '_').slice(0, 30);
      all[kind] = (Array.isArray(req.body.exercises) ? req.body.exercises : []).slice(0, 15).map((e) => {
        const name = String(e.name || '').trim().slice(0, 60);
        return { id: String(e.id || slug(name)).slice(0, 40), name, sets: Math.max(1, Math.min(10, Number(e.sets) || 3)), reps: String(e.reps || '8').slice(0, 20) };
      }).filter((e) => e.name);
      if (!all[kind].length) delete all[kind];
    }
    await store.setSetting('strength_template', all);
    if (all[kind]) await registerCatalog(all[kind]);
    res.json({ ok: true });
  }));
  // Gespeicherte Workouts: Vorlagen, die sich in Kraft A/B/Eigene laden lassen.
  app.get('/api/strength/workouts', wrap(async (req, res) => {
    res.json({ workouts: (await store.getSetting('saved_workouts')) || [] });
  }));
  app.post('/api/strength/workouts', wrap(async (req, res) => {
    const all = (await store.getSetting('saved_workouts')) || [];
    if (req.body?.delete) {
      await store.setSetting('saved_workouts', all.filter((w) => w.id !== String(req.body.delete)));
      return res.json({ ok: true });
    }
    const name = String(req.body?.name || '').trim().slice(0, 40);
    if (!name) return res.status(400).json({ error: 'Bitte einen Namen eingeben' });
    const exercises = (Array.isArray(req.body?.exercises) ? req.body.exercises : []).slice(0, 15).map(cleanEx).filter((e) => e.id && e.name);
    if (!exercises.length) return res.status(400).json({ error: 'Keine Übungen zum Speichern' });
    const i = all.findIndex((w) => w.name.toLowerCase() === name.toLowerCase());
    const w = { id: i >= 0 ? all[i].id : 'w_' + Date.now().toString(36), name, exercises };
    if (i >= 0) all[i] = w; else all.push(w);
    await store.setSetting('saved_workouts', all.slice(-30));
    res.json({ ok: true, workout: w });
  }));
  app.post('/api/strength/sets', wrap(async (req, res) => {
    const date = isDate(req.body?.date) ? req.body.date : todayIn();
    const kind = KINDS.includes(req.body?.kind) ? req.body.kind : null;
    const rows = [];
    for (const e of (Array.isArray(req.body?.exercises) ? req.body.exercises : []).slice(0, 20)) {
      const id = String(e.id || '').slice(0, 40), name = String(e.name || '').slice(0, 60);
      if (!id || !name) continue;
      (Array.isArray(e.sets) ? e.sets : []).slice(0, 12).forEach((s, i) => {
        const reps = Math.round(Number(s.reps)), kg = Number(s.weight_kg);
        if (!(reps >= 0 && reps <= 300) || !(kg >= 0 && kg <= 600)) return;
        rows.push({ date, kind, exercise_id: id, exercise_name: name, set_no: i + 1, weight_kg: kg, reps, done: s.done !== false });
      });
    }
    if (req.body?.edit === true) await store.deleteSets(date);
    await store.replaceSets(date, rows);
    { // Reihenfolge der Übungen merken (die Tabelle sortiert nur nach Satznummer)
      const ord = (await store.getSetting('strength_order')) || {};
      ord[date] = [...new Set(rows.map((r) => r.exercise_id))];
      const keep = Object.keys(ord).sort().slice(-60);
      await store.setSetting('strength_order', Object.fromEntries(keep.map((k) => [k, ord[k]])));
    }
    const used = (Array.isArray(req.body?.exercises) ? req.body.exercises : []).filter((e) => Array.isArray(e.sets) && e.sets.length).map((e) => ({ id: e.id, name: e.name, sets: e.sets.length, reps: e.reps_spec || (e.sets[0]?.reps ?? 8) }));
    await registerCatalog(used);
    if (req.body?.notes && typeof req.body.notes === 'object') {
      const notes = (await store.getSetting('exercise_notes')) || {};
      for (const [id, v] of Object.entries(req.body.notes).slice(0, 40)) { const s = String(v || '').trim().slice(0, 400); if (s) notes[String(id).slice(0, 40)] = s; else delete notes[String(id).slice(0, 40)]; }
      await store.setSetting('exercise_notes', notes);
    }
    res.json({ ok: true, saved: rows.length });
  }));
  app.get('/api/strength/analysis', wrap(async (req, res) => {
    const settings = await loadSettings(store);
    const date = todayIn(settings.timezone);
    const range = RANGES.includes(req.query.range) ? req.query.range : 'month';
    const sets = await store.setsSince(addDays(date, -400));
    res.json(strengthAnalysis({ sets, range, ex: String(req.query.ex || ''), date }));
  }));

  app.get('/api/settings', wrap(async (req, res) => {
    const s = await loadSettings(store);
    const { _z2from, _z2to, _z4from, ...out } = s;
    const ctx = await loadContext(store);
    const est = estimateThreshold(ctx.activities, ctx.settings, ctx.date);
    const pc0 = planningContext(ctx, withDefaults(ctx.settings), null);
    const ri = raceInfo(withDefaults(ctx.settings), ctx.date, pc0.fit);
    const goal_status = ri ? { phase: ri.phase, label: ri.label, daysLeft: ri.daysLeft, weeksLeft: ri.weeksLeft, usedPace: ri.usedPace, capped: ri.capped, requiredVdot: ri.requiredVdot, currentVdot: ri.currentVdot } : null;
    const saved_workouts = ((await store.getSetting('saved_workouts')) || []).length;
    res.json({ ...out, nutrition: s.nutrition === 'halten' ? 'halten' : 'recomp', body: bodyOf(s), weight_trend: weightTrend((await store.getSetting('weight_log')) || [], ctx.date), goal_status, saved_workouts, illness: illnessView(ctx.settings, ctx.today), thresholdSuggestion: est.suggestion.lthr ? { lthr: est.suggestion.lthr, basedOn: est.basedOn } : null });
  }));
  app.post('/api/settings', wrap(async (req, res) => {
    const saved = (await store.getSetting('settings')) || {};
    const b = req.body || {};
    const next = { ...saved };
    const num = (v, lo, hi) => (Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi ? Number(v) : undefined);
    for (const [k, lo, hi] of [['lthr', 120, 210], ['max_hr', 140, 220], ['lt_pace_s', 180, 480], ['easy_pace_s', 240, 600], ['strength_max_min', 20, 180]]) {
      const v = num(b[k], lo, hi);
      if (v !== undefined) next[k] = v;
    }
    if (Array.isArray(b.races)) next.races = b.races.filter((r) => isDate(r?.date)).slice(0, 30).map((r) => ({ date: r.date, label: String(r.label || 'Rennen').slice(0, 40) }));
    if (b.goal) {
      const g = { ...(saved.goal || {}) };
      if (num(b.goal.time_s, 3600, 14400) !== undefined) g.time_s = num(b.goal.time_s, 3600, 14400);
      if (num(b.goal.distance_km, 1, 100) !== undefined) g.distance_km = num(b.goal.distance_km, 1, 100);
      if (b.goal.date === null || b.goal.date === '') g.date = null;
      else if (isDate(b.goal.date)) g.date = b.goal.date;
      next.goal = g;
    }
    if (['halten', 'recomp'].includes(b.nutrition)) next.nutrition = b.nutrition;
    if (b.body && typeof b.body === 'object') {
      const cur = bodyOf(saved);
      const body = { ...cur };
      for (const [k, lo, hi] of [['height_cm', 120, 230], ['weight_kg', 35, 200], ['age', 14, 90]]) { const v = num(b.body[k], lo, hi); if (v !== undefined) body[k] = v; }
      next.body = body;
      if (body.weight_kg !== cur.weight_kg || b.body.log_weight) {
        const log = ((await store.getSetting('weight_log')) || []).filter((e) => e.date !== todayIn());
        log.push({ date: todayIn(), kg: body.weight_kg });
        await store.setSetting('weight_log', log.slice(-120));
      }
    }
    await store.setSetting('settings', next);
    res.json({ ok: true });
  }));
  app.post('/api/threshold/apply', wrap(async (req, res) => {
    const ctx = await loadContext(store);
    const est = estimateThreshold(ctx.activities, ctx.settings, ctx.date);
    const saved = (await store.getSetting('settings')) || {};
    const applied = est.suggestion.lthr ? { lthr: est.suggestion.lthr } : {};
    await store.setSetting('settings', { ...saved, ...applied });
    res.json({ ok: true, applied });
  }));

  app.post('/api/strength/log', wrap(async (req, res) => {
    const rows = (Array.isArray(req.body?.entries) ? req.body.entries : []).slice(0, 40).map((e) => ({
      date: isDate(e.date) ? e.date : todayIn(),
      exercise_id: String(e.exercise_id || '').slice(0, 40),
      sets: Number.isFinite(Number(e.sets)) ? Number(e.sets) : null,
      reps: e.reps ? String(e.reps).slice(0, 30) : null,
      weight_kg: Number.isFinite(Number(e.weight_kg)) ? Number(e.weight_kg) : null,
      done_all: e.done_all !== false,
      rpe: Number.isFinite(Number(e.rpe)) ? Number(e.rpe) : null,
    })).filter((r) => r.exercise_id);
    await store.addStrength(rows);
    res.json({ ok: true, saved: rows.length });
  }));
  app.post('/api/pain', wrap(async (req, res) => {
    const level = Number(req.body?.level);
    if (!Number.isInteger(level) || level < 0 || level > 10) return res.status(400).json({ error: 'Schmerz 0 bis 10' });
    await store.addPain({ date: isDate(req.body.date) ? req.body.date : todayIn(), level, area: req.body.area ? String(req.body.area).slice(0, 40) : null });
    res.json({ ok: true });
  }));

  app.post('/api/sync', wrap(async (req, res) => {
    const settings = await loadSettings(store);
    try {
      const r = await runSync(garminClient(), store, { settings, maxNew: 6, deadlineMs: 40000, historyFrom: isDate(req.body?.from) ? req.body.from : null });
      res.json(r);
    } catch (e) {
      // Statt eines nichtssagenden „Serverfehler" den Grund zeigen (Garmin-Drosselung, abgelehnter Key, Speicherfehler …)
      console.error('Sync fehlgeschlagen:', e);
      const msg = String(e?.message || e).replace(/(apikey|bearer)\s+\S+/gi, '$1 …').slice(0, 220);
      res.status(502).json({ error: `Sync fehlgeschlagen: ${msg}` });
    }
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Nicht gefunden' }));

  if (serveStatic) {
    const pub = path.join(here, '..', 'public');
    app.use(express.static(pub, { setHeaders: (res, p) => { res.setHeader('Cache-Control', 'no-cache'); } }));
    app.get('*', (req, res) => res.sendFile(path.join(pub, 'index.html')));
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error('Fehler:', err);
    res.status(status).json({ error: status >= 500 ? (req.path.startsWith('/api/auth/') ? `Serverfehler: ${String(err.message).slice(0, 160)}` : 'Serverfehler') : err.message });
  });
  return app;
}
