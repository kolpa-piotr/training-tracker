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
const DEFAULT_PREFS = { sports: { pool: true, boxing: true, run: false, cali: false }, metrics: { rhr: true, hrv: true, sleep: true, vo2: true, load: true }, sessions: 3, everyGoal: true, deload: true, move: true, painEase: true, review: true, drills: true, autoAdjust: false, days: [false, true, true, false, true, true, false] };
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
  if (/^(Workout|HighIntensityIntervalTraining|Cardio|Hiit)$/i.test(t)) return 'boxing';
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
      ['prefs', 'goals', 'notes'].forEach((k) => { if (body[k] !== undefined) setState(k, body[k]); });
      return out({ ok: true });
    }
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
    activities: readObjects('activities'),
    logs: allLogs(),
    prefs: getState('prefs') || DEFAULT_PREFS,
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
  const prefs = getState('prefs') || DEFAULT_PREFS;
  const s = Object.assign({}, session, log);
  let advice = null, source = 'rules';
  if (prefs.drills !== false && props().getProperty('MISTRAL_KEY')) {
    try { advice = coachAI(s, context); source = 'mistral'; } catch (err) { advice = null; }
  }
  if (!advice) advice = coachRules(s);
  const entry = Object.assign({}, log, { logged: true, advice, adviceSource: source });
  if (session.manual) entry.session = session;
  upsert('logs', 'id', [{ id: String(session.id), date: session.date || ymd(new Date()), sport: session.sport || '', saved: new Date().toISOString(), json: JSON.stringify(entry) }]);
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

const COACH_SYSTEM = 'You are a calm, practical coach for an adult beginner. He swims alone in a 25 m pool and is building technique in blocks (breathing, body position, catch, distance). He boxes in classes with a human coach, so for boxing you only give homework and recovery advice, never contradict the coach. Write plain, friendly English, no jargon, no emoji. Each field is one or two short sentences with one concrete action. If pain is logged, ease off and say to see a physio if it lasts more than a week; never diagnose. Reply only with JSON: {"when": string, "technique": string, "intensity": string}.';

function coachAI(s, context) {
  const logs = allLogs();
  const recent = readObjects('activities').filter((a) => a.sport === s.sport && logs[a.id]).slice(-6).map((a) => {
    const l = logs[a.id];
    return { date: a.date, min: a.min, dist: a.dist, feel: l.feel, pain: l.pain, tried: l.tried, result: l.result, coachFeedback: l.feedback, rounds: l.rounds };
  });
  const input = {
    thisSession: { sport: s.sport, date: s.date, min: s.min, distanceM: s.dist, avgHr: s.hr, feel1to5: s.feel, pain: s.pain, where: s.where, planned: s.planned, tried: s.tried, result: s.result, coachTaught: s.taught, coachFeedback: s.feedback, roundsSparred: s.rounds, longestNonStopM: s.nonstop },
    poolBlock: context.block || null,
    previousSessions: recent
  };
  const r = mistral(COACH_SYSTEM, JSON.stringify(input));
  if (!r.technique || !r.intensity) throw new Error('Incomplete answer');
  return { when: String(r.when || (s.sport === 'pool' ? 'Next pool session' : 'Before next class')).slice(0, 60), technique: String(r.technique).slice(0, 400), intensity: String(r.intensity).slice(0, 400) };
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

const REVIEW_SYSTEM = 'You write the weekly review in a personal training app for an adult beginner who swims alone (technique blocks) and boxes with a coach. Use only the numbers given; never invent data. Plain, warm, specific English, short sentences, no emoji. Reply only with JSON: {"weekLine": one sentence on how this week went, "wentWell": [1-3 short sentences], "watchOut": [1-3 short sentences], "changes": [1-3 short sentences about next week], "metrics": {"rhr": one sentence, "hrv": one sentence, "sleep": one sentence, "vo2": one sentence, "load": one sentence}, "consistency": one or two sentences about which training days he keeps or skips, "goalTips": {"<goal id>": one sentence each}}. Omit a metric sentence if there is no data for it.';

function weeklyReview(throwErrors) {
  const wellness = readObjects('wellness'), acts = readObjects('activities'), logs = allLogs();
  const prefs = getState('prefs') || DEFAULT_PREFS, goals = getState('goals') || [];
  const today = new Date(), mon = addDays(today, -((today.getDay() + 6) % 7));
  const weeks = [];
  for (let w = 11; w >= 0; w--) {
    const a = ymd(addDays(mon, -7 * w)), b = ymd(addDays(mon, -7 * w + 6));
    const ws = wellness.filter((x) => x.date >= a && x.date <= b), as = acts.filter((x) => x.date >= a && x.date <= b);
    const avg = (k) => { const v = ws.map((x) => x[k]).filter((x) => x !== ''); return v.length ? Math.round(v.reduce((s, x) => s + Number(x), 0) / v.length * 10) / 10 : null; };
    weeks.push({ weekOf: a, rhr: avg('rhr'), hrv: avg('hrv'), sleepH: avg('sleep'), vo2: avg('vo2'), load: as.reduce((s, x) => s + (Number(x.load) || 0), 0), sessions: as.length, pool: as.filter((x) => x.sport === 'pool').length, boxing: as.filter((x) => x.sport === 'boxing').length });
  }
  const lastA = ymd(addDays(mon, -7)), lastB = ymd(addDays(mon, -1));
  const reviewFrom = today.getDay() === 0 ? ymd(mon) : lastA, reviewTo = today.getDay() === 0 ? ymd(today) : lastB;
  const week = acts.filter((x) => x.date >= reviewFrom && x.date <= reviewTo).map((a) => Object.assign({ date: a.date, sport: a.sport, min: a.min, distanceM: a.dist, avgHr: a.hr, longestNonStopM: a.nonstop }, logs[a.id] ? { feel: logs[a.id].feel, pain: logs[a.id].pain, where: logs[a.id].where, tried: logs[a.id].tried, result: logs[a.id].result, coachFeedback: logs[a.id].feedback } : {}));
  const days = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ day: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][d], sessionsLast12Weeks: acts.filter((a) => a.date >= weeks[0].weekOf && (new Date(a.date + 'T12:00:00').getDay() + 6) % 7 === d).length }));
  const input = { reviewedWeek: { from: reviewFrom, to: reviewTo, sessions: week }, weeklyTrend12: weeks, trainingDaysPlanned: prefs.days, weeklyTarget: prefs.sessions, weekdayAttendance: days, goals: goals.map((g) => ({ id: g.id, name: g.name, target: g.target, by: g.by })) };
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
  const acts = readObjects('activities'), prefs = getState('prefs') || DEFAULT_PREFS, ins = getState('insights');
  const today = new Date(), mon = addDays(today, -((today.getDay() + 6) % 7));
  const counted = ['pool', 'boxing', 'run', 'cali'].filter((s) => prefs.sports[s]);
  const met = (a) => {
    const ss = acts.filter((x) => x.date >= ymd(a) && x.date <= ymd(addDays(a, 6)));
    const done = {}; ss.forEach((x) => { done[x.sport] = true; });
    return ss.length >= prefs.sessions && (!prefs.everyGoal || counted.filter((s) => s === 'pool' || s === 'boxing').every((s) => done[s]));
  };
  const weeks = [];
  for (let w = 7; w >= 1; w--) weeks.push(met(addDays(mon, -7 * w)));
  const done = acts.filter((x) => x.date >= ymd(mon) && x.date <= ymd(today)).length;
  const order = counted, tdays = prefs.days.map((on, i) => on ? i : -1).filter((i) => i >= 0);
  let next = null;
  const todayIdx = (today.getDay() + 6) % 7;
  for (let k = 0; k < 14 && !next; k++) {
    const di = (todayIdx + k) % 7, pos = tdays.indexOf(di);
    if (pos < 0 || !order.length) continue;
    const d = addDays(today, k);
    if (k === 0 && acts.some((x) => x.date === ymd(d))) continue;
    next = { day: k === 0 ? 'Today' : k === 1 ? 'Tomorrow' : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][di], sport: order[pos % order.length] };
  }
  return { week: isoWeek(today), done, target: prefs.sessions, weeks, next, insight: ins && ins.weekLine ? ins.weekLine : null };
}
