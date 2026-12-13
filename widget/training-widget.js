// Training tracker widget for Scriptable (iPhone).
// 1. Paste your web app URL and token below (the same ones you put in the app).
// 2. Add a Scriptable widget to your home screen, long-press it -> Edit Widget -> Script: this one.
// Works as small or medium widget.

const API_URL = 'PASTE_YOUR_WEB_APP_URL_HERE';
const TOKEN = 'PASTE_YOUR_TOKEN_HERE';
const APP_URL = 'https://kolpa-piotr.github.io/training-tracker/';
// Reminder to log boxing on class days, if you haven't yet. Change the time to just after your class ends.
const REMIND_AT = '21:30';

const BG = new Color('#CBC8D1'), INK = new Color('#1C1B20'), MUTE = new Color('#45424D');
const fm = FileManager.local();
const cachePath = fm.joinPath(fm.documentsDirectory(), 'training-widget.json');

async function load() {
  try {
    const req = new Request(API_URL + '?action=widget&token=' + encodeURIComponent(TOKEN));
    req.timeoutInterval = 15;
    const d = await req.loadJSON();
    if (!d.ok) throw new Error(d.error || 'Error');
    fm.writeString(cachePath, JSON.stringify(d));
    return d;
  } catch (e) {
    if (fm.fileExists(cachePath)) return JSON.parse(fm.readString(cachePath));
    return null;
  }
}

function label(stack, text, size = 10, color = MUTE) {
  const t = stack.addText(text.toUpperCase());
  t.font = Font.boldMonospacedSystemFont(size);
  t.textColor = color;
  return t;
}
function square(stack, filled, size) {
  const s = stack.addStack();
  s.size = new Size(size, size);
  s.borderWidth = 1.5;
  s.borderColor = INK;
  if (filled) s.backgroundColor = INK;
}
const sportName = (s) => ({ pool: 'Pool', boxing: 'Boxing', run: 'Run', cali: 'Calisthenics' }[s] || s);

// Scriptable can schedule phone notifications (they also show on your watch). Every time the widget refreshes it
// replaces the reminders with fresh ones, so a class you already logged gets no reminder.
async function scheduleReminders(d) {
  try {
    const old = await Notification.allPending();
    for (const n of old) if (n.threadIdentifier === 'training-tracker') n.remove();
    const [hh, mm] = REMIND_AT.split(':').map(Number);
    for (const r of (d && d.reminders) || []) {
      const [y, m, day] = r.date.split('-').map(Number), at = new Date(y, m - 1, day, hh, mm);
      if (at <= new Date()) continue;
      const n = new Notification();
      n.identifier = 'tt-' + r.sport + '-' + r.date;
      n.threadIdentifier = 'training-tracker';
      n.title = 'Log your boxing';
      n.body = r.text;
      n.openURL = APP_URL + '#log';
      n.setTriggerDate(at);
      await n.schedule();
    }
  } catch (e) { /* notifications are a bonus; the widget still works without them */ }
}

const d = await load();
await scheduleReminders(d);
const w = new ListWidget();
w.backgroundColor = BG;
w.url = APP_URL;
w.setPadding(14, 14, 14, 14);
w.refreshAfterDate = new Date(Date.now() + 30 * 60 * 1000);
const family = config.widgetFamily || 'medium';

if (!d) {
  label(w, 'Training', 12, INK);
  w.addSpacer(6);
  const t = w.addText('No data yet. Check the URL and token at the top of the script.');
  t.font = Font.systemFont(12); t.textColor = INK;
} else if (family === 'small') {
  const top = w.addStack();
  label(top, 'Wk ' + d.week, 11, INK); top.addSpacer(); label(top, d.done + '/' + d.target, 11, INK);
  w.addSpacer(10);
  const dots = w.addStack(); dots.spacing = 4;
  for (let i = 0; i < Math.max(d.target, d.done); i++) square(dots, i < d.done, 14);
  w.addSpacer();
  label(w, 'Next', 10);
  const n = w.addText(d.next ? (d.next.day + ' · ' + sportName(d.next.sport)).toUpperCase() : 'REST');
  n.font = Font.heavySystemFont(18); n.textColor = INK; n.minimumScaleFactor = 0.6; n.lineLimit = 2;
} else {
  const row = w.addStack(); row.layoutHorizontally();
  const left = row.addStack(); left.layoutVertically();
  label(left, 'Last 8 weeks', 10, INK);
  left.addSpacer(6);
  const g = left.addStack(); g.spacing = 3;
  d.weeks.forEach((ok) => square(g, ok, 10));
  square(g, d.done >= d.target, 10);
  left.addSpacer();
  const big = left.addText(d.done + '/' + d.target);
  big.font = Font.heavySystemFont(30); big.textColor = INK;
  label(left, 'this week', 9);
  row.addSpacer(14);
  const line = row.addStack(); line.size = new Size(1.5, 120); line.backgroundColor = INK;
  row.addSpacer(12);
  const right = row.addStack(); right.layoutVertically();
  label(right, 'Next', 10);
  const n = right.addText(d.next ? d.next.day + ' · ' + sportName(d.next.sport) : 'Rest');
  n.font = Font.boldSystemFont(15); n.textColor = INK;
  right.addSpacer();
  if (d.insight) {
    const i = right.addText('✦ ' + d.insight);
    i.font = Font.systemFont(12); i.textColor = INK; i.lineLimit = 4; i.minimumScaleFactor = 0.8;
  }
}

if (config.runsInWidget) Script.setWidget(w);
else if (family === 'small') await w.presentSmall();
else await w.presentMedium();
Script.complete();
