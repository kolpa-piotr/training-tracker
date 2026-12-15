/**
 * Training tracker back end (Google Apps Script, bound to a Google Sheet).
 *
 * What it does
 *  - Every morning: pulls your Garmin data from intervals.icu (sleep, HRV, resting HR,
 *    VO2 max, activities) into this Sheet.
 *  - Stores what you log after sessions, your goals and settings.
 *  - Asks Mistral for coach suggestions after a log, and for a weekly review every Sunday.
 *    Only short summaries are sent: no name, email or GPS.
 *  - Serves everything as JSON to your web app and home screen widget, protected by a token.
 *
 * One-time setup (see the setup guide):
 *  1. Project Settings -> Script properties: add INTERVALS_KEY and MISTRAL_KEY.
 *  2. Run setup() once from the editor and allow the permissions.
 *  3. Deploy -> New deployment -> Web app, execute as Me, access Anyone.
 */

const TABS = {
  wellness: ['date', 'rhr', 'hrv', 'sleep', 'sleepScore', 'vo2', 'ctl', 'atl'],
  activities: ['id', 'date', 'sport', 'name', 'type', 'min', 'dist', 'hr', 'load', 'nonstop', 'fast100'],
  logs: ['id', 'date', 'sport', 'saved', 'json'],
  state: ['key', 'json']
};
const DEFAULT_PREFS = { sports: { pool: true, boxing: true, run: false, cali: false }, metrics: { rhr: true, hrv: true, sleep: true, vo2: true, load: true }, planV: 2, sessions: 3, plan: { pool: { perWeek: 1, days: [3, 5] }, boxing: { perWeek: 1, days: [1] }, run: { perWeek: 0, days: [] }, cali: { perWeek: 0, days: [] } }, weekPlans: {}, paused: {}, checkins: {}, profile: { age: null, sex: '' }, everyGoal: false, deload: true, move: true, painEase: true, review: true, drills: true, autoAdjust: false };
const SPORTS = ['pool', 'boxing', 'run', 'cali'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function prefsNow() {
  const src = getState('prefs') || {};
  const p = Object.assign(JSON.parse(JSON.stringify(DEFAULT_PREFS)), src);
  if (src.planV !== 2) { p.plan = JSON.parse(JSON.stringify(DEFAULT_PREFS.plan)); p.sessions = 3; p.everyGoal = false; p.planV = 2; p.weekPlans = {}; }
  p.plan = Object.assign(JSON.parse(JSON.stringify(DEFAULT_PREFS.plan)), p.plan || {});
  p.profile = Object.assign({ age: null, sex: '' }, p.profile || {});
  p.weekPlans = p.weekPlans || {}; p.paused = p.paused || {}; p.checkins = p.checkins || {};
  delete p.days;
  return p;
}
const activeSports = (p, monYmd) => SPORTS.filter((s) => p.sports[s] && !(p.paused[s] && monYmd && p.paused[s] > monYmd));
/* Plan for one week: the minimum of each sport first, then fill up to the weekly total with the first sport that has a minimum (pool). */
function weekItems(p, monYmd) {
  if (p.weekPlans[monYmd]) return p.weekPlans[monYmd].filter((it) => p.sports[it.sport]);
  const act = activeSports(p, monYmd), count = {};
  act.forEach((s) => { count[s] = (p.plan[s] && p.plan[s].perWeek) || 0; });
  const filler = act.find((s) => s === 'pool') || act.find((s) => count[s] > 0) || act[0];
  let left = Math.max(0, (p.sessions || 3) - act.reduce((n, s) => n + count[s], 0));
  if (filler) count[filler] += left;
  const items = [], used = {};
  act.forEach((s) => {
    const days = (p.plan[s].days || []).filter((d) => !used[d]).slice(0, count[s]);
    [1, 3, 5, 6, 0, 2, 4].forEach((d) => { if (days.length < count[s] && days.indexOf(d) < 0 && !used[d]) days.push(d); });
    days.forEach((d) => { used[d] = true; items.push({ sport: s, day: d }); });
  });
  return items.sort((a, b) => a.day - b.day);
}
function weekTargetsOf(p, monYmd) {
  const items = weekItems(p, monYmd), min = {};
  items.forEach((it) => { min[it.sport] = (min[it.sport] || 0) + 1; });
  Object.keys(min).forEach((s) => { min[s] = Math.min(min[s], (p.plan[s] && p.plan[s].perWeek) || 0); if (!min[s]) delete min[s]; });
  return { total: items.length, min };
}
function weekMet(p, acts, mon) {
  const a = ymd(mon), b = ymd(addDays(mon, 6));
  const ss = acts.filter((x) => x.date >= a && x.date <= b);
  const done = {}; ss.forEach((x) => { done[x.sport] = (done[x.sport] || 0) + 1; });
  const t = weekTargetsOf(p, a);
  if (ss.length < t.total) return false;
  return !p.everyGoal || Object.keys(t.min).every((k) => (done[k] || 0) >= t.min[k]);
}

/* Cooper Institute VO2 max norms, as printed in Garmin's manuals: thresholds for the 40th, 60th, 80th and 95th percentile. */
const VO2_NORMS = {
  male: { 20: [41.7, 45.4, 51.1, 55.4], 30: [40.5, 44, 48.3, 54], 40: [38.5, 42.4, 46.4, 52.5], 50: [35.6, 39.2, 43.4, 48.9], 60: [32.3, 35.5, 39.5, 45.7], 70: [29.4, 32.3, 36.7, 42.1] },
  female: { 20: [36.1, 39.5, 43.9, 49.6], 30: [34.4, 37.8, 42.4, 47.4], 40: [33, 36.3, 39.7, 45.3], 50: [30.1, 33, 36.7, 41.1], 60: [27.5, 30, 33, 37.8], 70: [25.9, 28.1, 30.9, 36.7] }
};
function vo2Rating(vo2, age, sex) {
  if (!vo2 || !age || (sex !== 'male' && sex !== 'female')) return null;
  const band = Math.min(70, Math.max(20, Math.floor(age / 10) * 10)), t = VO2_NORMS[sex][band];
  const labels = ['poor (bottom 40%)', 'fair (40th to 60th percentile)', 'good (60th to 80th percentile)', 'excellent (80th to 95th percentile)', 'superior (top 5%)'];
  let i = 0; while (i < 4 && vo2 >= t[i]) i++;
  return { group: (sex === 'male' ? 'men ' : 'women ') + band + '–' + (band + 9), rating: labels[i], nextLevelAt: i < 4 ? t[i] : null };
}
const BACKFILL_DAYS = 140;
const props = () => PropertiesService.getScriptProperties();
const tz = () => Session.getScriptTimeZone() || 'Europe/Warsaw';
const ymd = (d) => Utilities.formatDate(d, tz(), 'yyyy-MM-dd');
const addDays = (d, n) => { const x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; };
const isoWeek = (d) => { const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); const k = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - k); const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1)); return Math.ceil(((t - y) / 864e5 + 1) / 7); };

/* ================= setup ================= */

function setup() {
  const ss = SpreadsheetApp.getActive();
  Object.keys(TABS).forEach((name) => {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) sh.appendRow(TABS[name]);
    sh.setFrozenRows(1);
    sh.getRange('A:B').setNumberFormat('@');
  });
  const first = ss.getSheetByName('Sheet1');
  if (first && first.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(first);
  const p = props();
  if (!p.getProperty('APP_TOKEN')) p.setProperty('APP_TOKEN', Utilities.getUuid().replace(/-/g, ''));
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('nightlySync').timeBased().everyDays(1).atHour(6).create();
  ScriptApp.newTrigger('weeklyReview').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(19).create();
  if (!getState('prefs')) setState('prefs', DEFAULT_PREFS);
  if (!getState('aiDrills')) setState('aiDrills', []);
  Logger.log('Your app token (paste it into the app): ' + p.getProperty('APP_TOKEN'));
  if (!p.getProperty('MISTRAL_KEY')) Logger.log('No MISTRAL_KEY yet: the app works, but Claude suggestions use simple rules until you add it.');
  if (!p.getProperty('INTERVALS_KEY')) Logger.log('Add INTERVALS_KEY in Script properties, then run setup() again to pull your Garmin data.');
  else { const r = syncNow(); Logger.log('First sync done: ' + r.wellness + ' days of wellness, ' + r.activities + ' activities.'); }
}

/* ================= intervals.icu sync ================= */

function nightlySync() { syncNow(); }

function icu(path) {
  const key = props().getProperty('INTERVALS_KEY');
  if (!key) throw new Error('INTERVALS_KEY is not set in Script properties.');
  const res = UrlFetchApp.fetch('https://intervals.icu/api/v1' + path, {
    headers: { Authorization: 'Basic ' + Utilities.base64Encode('API_KEY:' + key) },
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) throw new Error('intervals.icu answered ' + res.getResponseCode() + ' for ' + path + ': ' + res.getContentText().slice(0, 200));
  return JSON.parse(res.getContentText());
}

function sportOf(a) {
  const t = String(a.type || ''), n = String(a.name || '');
  if (/swim/i.test(t)) return 'pool';
  if (/box/i.test(n) || /box/i.test(t)) return 'boxing';
  if (/run/i.test(t)) return 'run';
  if (/strength|weight|calisthen/i.test(t) || /calisthen/i.test(n)) return 'cali';
  return 'other';
}

function swimStats(id) {
  try {
    const a = icu('/activity/' + id + '?intervals=true');
    const iv = (a.icu_intervals || []).filter((x) => x.distance > 0 && x.moving_time > 0 && String(x.type || 'WORK') !== 'RECOVERY');
    if (!iv.length) return { nonstop: '', fast100: '' };
    const nonstop = Math.round(Math.max.apply(null, iv.map((x) => x.distance)) / 25) * 25;
    const fast = iv.filter((x) => x.distance >= 100).map((x) => x.moving_time / x.distance * 100);
    return { nonstop, fast100: fast.length ? Math.round(Math.min.apply(null, fast)) : '' };
  } catch (e) {
    return { nonstop: '', fast100: '' };
  }
}

function syncNow() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const p = props();
    const first = !p.getProperty('LAST_SYNC');
    const oldest = ymd(addDays(new Date(), first ? -BACKFILL_DAYS : -5)), newest = ymd(new Date());
    const well = icu('/athlete/0/wellness?oldest=' + oldest + '&newest=' + newest);
    upsert('wellness', 'date', well.map((w) => ({
      date: w.id,
      rhr: w.restingHR ?? '',
      hrv: w.hrv ?? '',
      sleep: w.sleepSecs ? Math.round(w.sleepSecs / 360) / 10 : '',
      sleepScore: w.sleepScore ?? '',
      vo2: w.vo2max ?? '',
      ctl: w.ctl != null ? Math.round(w.ctl) : '',
      atl: w.atl != null ? Math.round(w.atl) : ''
    })));
    const acts = icu('/athlete/0/activities?oldest=' + oldest + '&newest=' + newest);
    const known = readObjects('activities').reduce((m, r) => { m[r.id] = r; return m; }, {});
    upsert('activities', 'id', acts.filter((a) => a.id && a.start_date_local).map((a) => {
      const sport = sportOf(a);
      const old = known[String(a.id)] || {};
      const swim = sport === 'pool' && old.nonstop === undefined ? swimStats(a.id) : { nonstop: old.nonstop ?? '', fast100: old.fast100 ?? '' };
      return {
        id: String(a.id), date: String(a.start_date_local).slice(0, 10), sport, name: a.name || '', type: a.type || '',
        min: a.moving_time ? Math.round(a.moving_time / 60) : '', dist: a.distance ? Math.round(a.distance) : '',
        hr: a.average_heartrate ? Math.round(a.average_heartrate) : '', load: a.icu_training_load != null ? Math.round(a.icu_training_load) : '',
        nonstop: swim.nonstop, fast100: swim.fast100
      };
    }));
    p.setProperty('LAST_SYNC', new Date().toISOString());
    return { ok: true, wellness: well.length, activities: acts.length };
  } finally {
    lock.releaseLock();
  }
}

/* ================= sheet helpers ================= */

function sheet(name) {
  const sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new Error('Tab "' + name + '" is missing. Run setup() once.');
  return sh;
}
function readObjects(name) {
  const sh = sheet(name), v = sh.getDataRange().getValues();
  const head = v.shift() || [];
  return v.filter((r) => r[0] !== '').map((r) => head.reduce((o, h, i) => {
    let x = r[i];
    if (x instanceof Date) x = ymd(x);
    o[h] = x;
    return o;
  }, {}));
}
function upsert(name, key, rows) {
  if (!rows.length) return;
  const sh = sheet(name), cols = TABS[name];
  const v = sh.getDataRange().getValues();
  const idx = {};
  for (let i = 1; i < v.length; i++) {
    let k = v[i][0];
    if (k instanceof Date) k = ymd(k);
    idx[String(k)] = i + 1;
  }
  const fresh = [];
  rows.forEach((r) => {
    const line = cols.map((c) => r[c] === undefined || r[c] === null ? '' : r[c]);
    const at = idx[String(r[key])];
    if (at) sh.getRange(at, 1, 1, cols.length).setValues([line]);
    else fresh.push(line);
  });
  if (fresh.length) sh.getRange(sh.getLastRow() + 1, 1, fresh.length, cols.length).setValues(fresh);
}
function getState(k) {
  const r = readObjects('state').find((x) => x.key === k);
  return r ? JSON.parse(r.json) : null;
}
function setState(k, value) { upsert('state', 'key', [{ key: k, json: JSON.stringify(value) }]); }
/* Watch activities plus sessions logged by hand (boxing), sorted by date. */
/* Everything before the "Ignore data before" date in Settings (the day the watch arrived) is left out. */
const dataFrom = () => { const p = getState('prefs') || {}; return /^\d{4}-\d{2}-\d{2}$/.test(p.dataFrom || '') ? p.dataFrom : ''; };
function readWellness() { const f = dataFrom(); return readObjects('wellness').filter((w) => !f || String(w.date) >= f); }
function readActs() {
  /* sport is worked out again on read, so older rows follow today's rules (boxing only by name or by hand) */
  const f = dataFrom();
  return readObjects('activities').filter((a) => !f || String(a.date) >= f).map((a) => Object.assign(a, { sport: a.type || a.name ? sportOf(a) : a.sport }));
}
function allActs(logs) {
  const acts = readActs();
  logs = logs || allLogs();
  Object.keys(logs).forEach((k) => { const l = logs[k]; if (l.session && !acts.some((a) => String(a.id) === String(l.session.id))) acts.push({ id: String(l.session.id), date: l.session.date, sport: l.session.sport, name: 'Logged by hand', min: l.session.min || '', dist: l.session.dist || '', hr: '', load: '' }); });
  return acts.filter((a) => a.sport && a.sport !== 'other').sort((a, b) => a.date < b.date ? -1 : 1);
}
function deleteLog(id) {
  if (!id) return { ok: false, error: 'No id.' };
  const sh = sheet('logs'), v = sh.getDataRange().getValues();
  for (let i = v.length - 1; i >= 1; i--) if (String(v[i][0]) === id) sh.deleteRow(i + 1);
  return { ok: true };
}
function allLogs() {
  return readObjects('logs').reduce((m, r) => { try { m[r.id] = JSON.parse(r.json); } catch (e) {} return m; }, {});
}

/* ================= web API ================= */

function out(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
function authed(token) { return token && token === props().getProperty('APP_TOKEN'); }

function doGet(e) {
  const q = (e && e.parameter) || {};
  if (!authed(q.token)) return out({ ok: false, error: 'Wrong or missing token.' });
  try {
    if (q.action === 'widget') return out(Object.assign({ ok: true }, widgetData()));
    return out(Object.assign({ ok: true }, allData()));
  } catch (err) {
    return out({ ok: false, error: String(err.message || err) });
  }
}

function doPost(e) {
  let body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { return out({ ok: false, error: 'Bad request.' }); }
  if (!authed(body.token)) return out({ ok: false, error: 'Wrong or missing token.' });
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (body.action === 'saveLog') return out(saveLog(body.session || {}, body.log || {}, body.context || {}));
    if (body.action === 'saveState') {
      ['prefs', 'goals', 'notes', 'aiDrills'].forEach((k) => { if (body[k] !== undefined) setState(k, body[k]); });
      return out({ ok: true });
    }
    if (body.action === 'deleteLog') return out(deleteLog(String(body.id || '')));
    if (body.action === 'sync') return out(syncNow());
    if (body.action === 'insights') {
      const last = getState('insights');
      if (last && Date.now() - new Date(last.generatedAt).getTime() < 3600e3) return out({ ok: true, insights: last, note: 'Refreshed less than an hour ago.' });
      if (!props().getProperty('MISTRAL_KEY')) return out({ ok: false, error: 'No MISTRAL_KEY in Script properties.' });
      try { return out({ ok: true, insights: weeklyReview(true) }); } catch (err) { return out({ ok: false, error: 'Mistral: ' + String(err.message || err).slice(0, 160) }); }
    }
    return out({ ok: false, error: 'Unknown action.' });
  } catch (err) {
    return out({ ok: false, error: String(err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

function allData() {
  return {
    wellness: readObjects('wellness'),
    activities: readActs(),
    logs: allLogs(),
    prefs: prefsNow(),
    aiDrills: getState('aiDrills') || [],
    goals: getState('goals'),
    notes: getState('notes') || [],
    insights: getState('insights'),
    lastSync: props().getProperty('LAST_SYNC') || null,
    ai: !!props().getProperty('MISTRAL_KEY')
  };
}

/* ================= logging + coach ================= */

function saveLog(session, log, context) {
  if (!session.id) return { ok: false, error: 'Missing session id.' };
  const prefs = prefsNow();
  const s = Object.assign({}, session, log);
  let advice = null, source = 'rules';
  if (prefs.drills !== false && props().getProperty('MISTRAL_KEY')) {
    try { advice = coachAI(s, context); source = 'mistral'; } catch (err) { advice = null; }
  }
  if (!advice) advice = coachRules(s);
  const entry = Object.assign({}, log, { logged: true, advice, adviceSource: source });
  if (session.manual) entry.session = session;
  upsert('logs', 'id', [{ id: String(session.id), date: session.date || ymd(new Date()), sport: session.sport || '', saved: new Date().toISOString(), json: JSON.stringify(entry) }]);
  if (advice.drill) {
    const lib = (getState('aiDrills') || []).filter((x) => !(x.sport === session.sport && String(x.name).toLowerCase() === advice.drill.name.toLowerCase()));
    lib.push(Object.assign({ sport: session.sport, date: session.date || ymd(new Date()), fromLog: String(session.id) }, advice.drill));
    setState('aiDrills', lib.slice(-20));
  }
  return { ok: true, advice, source };
}

function coachRules(s) {
  const pain = s.pain && s.pain !== 'no';
  if (s.sport === 'boxing') {
    const fb = String(s.feedback || '').trim();
    return {
      when: 'Before next class',
      technique: fb ? 'Your coach said "' + fb + '". Shadowbox 3 × 2 min at home and think only about that.' : 'Ask your coach for one thing to fix next class; it will show up here as homework.',
      intensity: pain ? 'You logged ' + (s.where || 'some') + ' pain, so your next 2 pool sessions are kick-heavy.' : s.feel <= 2 ? 'Rough session. Keep the next pool session easy and get to bed early.' : (s.rounds >= 4 ? 'A lot of sparring for one class. Keep the next day easy.' : 'Felt fine. The plan stays as it is.')
    };
  }
  const tried = String(s.tried || '').trim();
  return {
    when: 'Next pool session',
    technique: s.result === 'worked' ? (tried ? '"' + tried + '" worked. Keep it in the main set every time now.' : 'It worked. Next session keeps the same drills one more time.') : s.result === 'partly' ? (tried ? '"' + tried + '" partly worked. ' : '') + 'Do 2 more lengths of the first drill before the main set.' : 'Go back a step: slower, with 10 s more rest between lengths.',
    intensity: pain ? 'Pain logged, so next sessions swap pull-heavy drills for kicking.' : s.planned === 'no' ? 'Session cut short. Next time starts from the same main set.' : s.feel >= 4 ? 'Felt good: 2 more lengths in the main set next time.' : s.feel <= 2 ? 'Felt hard: 2 fewer lengths and 10 s more rest next time.' : 'About right. Same distance next time.'
  };
}

const COACH_SYSTEM = 'You are a calm, practical coach for an adult beginner. He swims alone in a 25 m pool and is building technique in blocks (breathing, body position, catch, distance). He boxes in classes with a human coach, so for boxing you only give homework and recovery advice, never contradict the coach. Write plain, friendly English, no jargon, no emoji. Each field is one or two short sentences with one concrete action. If pain is logged, ease off and say to see a physio if it lasts more than a week; never diagnose. Also suggest ONE drill that fits what he wrote (what he tried, what felt hard, what he noticed, his coach\'s feedback). For the pool: a well-known drill for adult beginners (for example side kick, catch-up, 6-1-6, fingertip drag, sculling, kick on your back, superman glide, single-arm freestyle). For boxing: homework he can do alone at home (shadowboxing with one focus, footwork, mirror work) that supports what his coach taught. If nothing fits, use null. Reply only with JSON: {"when": string, "technique": string, "intensity": string, "drill": {"name": short name, "how": one sentence on how to do it, "why": one sentence linking it to what he wrote, "equipment": [items he needs, e.g. "Kickboard", "Fins", "Pull buoy", or [] for none], "looksLike": the closest of "side", "back", "glide", "board", "drag", "catchup", "b3", "scull", "bob", "shadow", "footwork"} or null}.';

function coachAI(s, context) {
  const logs = allLogs();
  const recent = allActs(logs).filter((a) => a.sport === s.sport && logs[a.id] && String(a.id) !== String(s.id)).slice(-6).map((a) => {
    const l = logs[a.id];
    return { date: a.date, min: a.min, dist: a.dist, feel: l.feel, pain: l.pain, tried: l.tried, result: l.result, notes: l.notes, coachFeedback: l.feedback, rounds: l.rounds, drillSuggested: l.advice && l.advice.drill ? l.advice.drill.name : null };
  });
  const input = {
    thisSession: { sport: s.sport, date: s.date, min: s.min, distanceM: s.dist, avgHr: s.hr, feel1to5: s.feel, pain: s.pain, where: s.where, planned: s.planned, tried: s.tried, result: s.result, notes: s.notes, coachTaught: s.taught, coachFeedback: s.feedback, roundsSparred: s.rounds, longestNonStopM: s.nonstop },
    poolBlock: context.block || null,
    previousSessions: recent
  };
  const r = mistral(COACH_SYSTEM, JSON.stringify(input));
  if (!r.technique || !r.intensity) throw new Error('Incomplete answer');
  const LOOKS = ['side', 'back', 'glide', 'board', 'drag', 'catchup', 'b3', 'scull', 'bob', 'shadow', 'footwork'];
  const drill = r.drill && r.drill.name ? { name: String(r.drill.name).slice(0, 60), how: String(r.drill.how || '').slice(0, 300), why: String(r.drill.why || '').slice(0, 300), equipment: (Array.isArray(r.drill.equipment) ? r.drill.equipment : []).slice(0, 4).map((x) => String(x).slice(0, 30)), looksLike: LOOKS.indexOf(r.drill.looksLike) >= 0 ? r.drill.looksLike : null } : null;
  return { when: String(r.when || (s.sport === 'pool' ? 'Next pool session' : 'Before next class')).slice(0, 60), technique: String(r.technique).slice(0, 400), intensity: String(r.intensity).slice(0, 400), drill };
}

/** Run this from the editor to check your Mistral key. The result shows in the Execution log. */
function testMistral() {
  Logger.log(JSON.stringify(mistral('Reply only with JSON: {"ok": true}', 'Say ok.')));
}

function mistral(system, user) {
  const key = props().getProperty('MISTRAL_KEY');
  if (!key) throw new Error('MISTRAL_KEY is not set.');
  const res = UrlFetchApp.fetch('https://api.mistral.ai/v1/chat/completions', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + key },
    muteHttpExceptions: true,
    payload: JSON.stringify({
      model: props().getProperty('MISTRAL_MODEL') || 'mistral-small-latest',
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      response_format: { type: 'json_object' },
      temperature: 0.4,
      max_tokens: 900
    })
  });
  if (res.getResponseCode() !== 200) throw new Error('Mistral answered ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
  return JSON.parse(JSON.parse(res.getContentText()).choices[0].message.content);
}

/* ================= weekly review (Sunday 19:00) ================= */

function computeFacts() {
  const wellness = readWellness(), logs = allLogs(), acts = allActs(logs), p = prefsNow(), goals = getState('goals') || [];
  const today = new Date(), d = (n) => ymd(addDays(today, n));
  const num = (v) => v === '' || v == null || isNaN(Number(v)) ? null : Number(v);
  const avgOf = (k, a, b) => { const v = wellness.filter((w) => w.date >= a && w.date <= b).map((w) => num(w[k])).filter((x) => x != null); return v.length >= 3 ? Math.round(v.reduce((s, x) => s + x, 0) / v.length * 10) / 10 : null; };
  const metrics = {};
  ['rhr', 'hrv', 'sleep', 'vo2'].forEach((k) => {
    metrics[k] = { last7days: avgOf(k, d(-6), d(0)), previous8weeks: avgOf(k, d(-62), d(-7)), last4weeks: avgOf(k, d(-27), d(0)), sameWindow12weeksAgo: avgOf(k, d(-111), d(-84)) };
  });
  const loadWeeks = [];
  for (let w = 0; w < 8; w++) loadWeeks.push(acts.filter((a) => a.date >= d(-7 * w - 6) && a.date <= d(-7 * w)).reduce((s, a) => s + (num(a.load) || 0), 0));
  metrics.load = { last7days: loadWeeks[0], previous7weekAverage: Math.round(loadWeeks.slice(1).reduce((s, x) => s + x, 0) / 7) };
  const norms = { sleepGuideline: 'Adults are advised to sleep at least 7 hours.' };
  const vr = vo2Rating(metrics.vo2.last7days, p.profile.age, p.profile.sex);
  if (vr) norms.vo2 = Object.assign({ source: 'Cooper Institute norms' }, vr);
  const boxDays = {}; acts.filter((a) => a.sport === 'boxing').forEach((a) => { boxDays[ymd(addDays(new Date(a.date + 'T12:00:00'), 1))] = true; });
  const pair = (k) => { const after = [], other = []; wellness.forEach((w) => { const v = num(w[k]); if (v == null) return; (boxDays[w.date] ? after : other).push(v); }); const m = (x) => x.reduce((s, y) => s + y, 0) / x.length; return after.length >= 4 && other.length >= 8 ? { afterBoxingNights: Math.round(m(after) * 10) / 10, otherNights: Math.round(m(other) * 10) / 10, samples: after.length } : null; };
  const patterns = { sleepAfterBoxing: pair('sleep'), hrvAfterBoxing: pair('hrv') };
  const pools = acts.filter((a) => a.sport === 'pool');
  const best = (from, to, k, low) => { const v = pools.filter((a) => a.date >= from && a.date <= to).map((a) => num((logs[a.id] && logs[a.id][k]) || a[k])).filter((x) => x); return v.length ? (low ? Math.min.apply(null, v) : Math.max.apply(null, v)) : null; };
  const mon = addDays(today, -((today.getDay() + 6) % 7));
  let met = 0; for (let w = 1; w <= 8; w++) if (weekMet(p, acts, addDays(mon, -7 * w))) met++;
  const training = {
    plan: { sessionsPerWeek: p.sessions, anyMixCounts: !p.everyGoal, atLeast: activeSports(p, d(0)).reduce((o, s) => { if (p.plan[s].perWeek) o[s] = { perWeek: p.plan[s].perWeek, usualDays: p.plan[s].days.map((x) => DAYS[x]) }; return o; }, {}), paused: p.paused },
    weeksMetOfLast8: met,
    sessionsPerSportLast8Weeks: SPORTS.reduce((o, s) => { const n = acts.filter((a) => a.sport === s && a.date >= d(-56)).length; if (n) o[s] = n; return o; }, {}),
    pool: { longestNonStopM: { last2weeks: best(d(-13), d(0), 'nonstop'), fourWeeksAgo: best(d(-41), d(-28), 'nonstop'), eightWeeksAgo: best(d(-69), d(-56), 'nonstop'), allTime: best('2000-01-01', d(0), 'nonstop') }, best100mSeconds: { last4weeks: best(d(-27), d(0), 'fast100', true), before: best('2000-01-01', d(-28), 'fast100', true) } }
  };
  const recentNotes = acts.filter((a) => logs[a.id]).slice(-8).map((a) => { const l = logs[a.id]; return { date: a.date, sport: a.sport, feel: l.feel, pain: l.pain && l.pain !== 'no' ? l.where || 'yes' : null, tried: l.tried || null, result: l.result || null, notes: l.notes || null, coachTaught: l.taught || null, coachFeedback: l.feedback || null }; });
  return { today: d(0), profile: { age: p.profile.age || null, sex: p.profile.sex || null }, metrics, norms, patterns, training, recentNotes, goals: goals.map((g) => ({ id: g.id, name: g.name, target: g.target, by: g.by })) };
}

const REVIEW_SYSTEM = [
  'You write insights for a personal training app. The user is an adult beginner who swims alone (technique blocks) and boxes once a week with a coach.',
  'He can already see every current number in the app, so NEVER state a current value on its own ("your resting heart rate is 58" is useless).',
  'Every sentence must add at least one of: (a) a change against his own history, with size and timeframe, e.g. "4 bpm lower than 12 weeks ago"; (b) a comparison with typical values for his age and sex, ONLY from the norms provided, saying "roughly"; (c) a pattern linking training, sleep and recovery from the patterns provided; (d) one concrete thing to do.',
  'If a field has nothing that meets this bar, set it to null. Silence is better than filler. Use only numbers in the facts; never invent data. No medical claims. Plain, warm English, at most 25 words per sentence, no emoji.',
  'Reply only with JSON: {"weekLine": one sentence on the week against his plan, with the main reason, "wentWell": [0-3 sentences], "watchOut": [0-3 sentences], "changes": [0-3 sentences about next week], "metrics": {"rhr": string|null, "hrv": string|null, "sleep": string|null, "vo2": string|null, "load": string|null}, "consistency": string|null, "goalTips": {"<goal id>": string|null}}.'
].join(' ');

function weeklyReview(throwErrors) {
  const today = new Date(), mon = addDays(today, -((today.getDay() + 6) % 7));
  const reviewFrom = today.getDay() === 0 ? ymd(mon) : ymd(addDays(mon, -7)), reviewTo = today.getDay() === 0 ? ymd(today) : ymd(addDays(mon, -1));
  const logs = allLogs(), acts = allActs(logs);
  const week = acts.filter((x) => x.date >= reviewFrom && x.date <= reviewTo).map((a) => Object.assign({ date: a.date, sport: a.sport, min: a.min, distanceM: a.dist, avgHr: a.hr }, logs[a.id] ? { feel: logs[a.id].feel, pain: logs[a.id].pain, tried: logs[a.id].tried, result: logs[a.id].result, notes: logs[a.id].notes, coachFeedback: logs[a.id].feedback } : {}));
  const input = Object.assign({ reviewedWeek: { from: reviewFrom, to: reviewTo, sessions: week } }, computeFacts());
  let r;
  if (props().getProperty('MISTRAL_KEY')) {
    try { r = mistral(REVIEW_SYSTEM, JSON.stringify(input)); } catch (e) { if (throwErrors) throw e; Logger.log('Weekly review failed: ' + e.message); r = null; }
  }
  if (!r) return getState('insights');
  const insights = Object.assign({}, r, { weekFrom: reviewFrom, weekTo: reviewTo, generatedAt: new Date().toISOString() });
  setState('insights', insights);
  return insights;
}

/* ================= widget ================= */

function widgetData() {
  const acts = allActs(), p = prefsNow(), ins = getState('insights');
  const today = new Date(), t0 = ymd(today), mon = addDays(today, -((today.getDay() + 6) % 7));
  const weeks = [];
  for (let w = 7; w >= 1; w--) weeks.push(weekMet(p, acts, addDays(mon, -7 * w)));
  const thisWeek = acts.filter((x) => x.date >= ymd(mon) && x.date <= t0);
  const todayIdx = (today.getDay() + 6) % 7;
  const left = weekItems(p, ymd(mon)).filter((it) => it.day >= todayIdx && !thisWeek.some((x) => x.date === ymd(addDays(mon, it.day)) && x.sport === it.sport));
  let next = null;
  const n = left[0] || weekItems(p, ymd(addDays(mon, 7)))[0];
  if (n) { const off = left[0] ? n.day - todayIdx : 7 - todayIdx + n.day; next = { day: off === 0 ? 'Today' : off === 1 ? 'Tomorrow' : DAYS[n.day], sport: n.sport }; }
  const reminders = [];
  [0, 7].forEach((o) => weekItems(p, ymd(addDays(mon, o))).filter((it) => it.sport === 'boxing').forEach((it) => {
    const date = ymd(addDays(mon, o + it.day));
    if (date >= t0 && !acts.some((x) => x.sport === 'boxing' && x.date === date)) reminders.push({ date, sport: 'boxing', text: 'Boxing today? Log it while you remember: how it felt and what your coach said.' });
  }));
  return { week: isoWeek(today), done: thisWeek.length, target: weekTargetsOf(p, ymd(mon)).total, weeks, next, reminders, insight: ins && ins.weekLine ? ins.weekLine : null };
}
