# Training tracker

A personal training app for pool swimming (planned technique sessions) and boxing (logged after class), fed by a Garmin watch.

- `index.html` – the app (hosted on GitHub Pages). Without a connection it runs on random demo data.
- `backend/Code.gs` – Google Apps Script back end: pulls Garmin data from intervals.icu every morning into a Google Sheet, stores logs, goals and settings, asks Mistral for coach suggestions and a Sunday review.
- `widget/training-widget.js` – iPhone home screen widget for the Scriptable app.

No personal data or keys live in this repo. Data stays in your own Google Sheet; keys live in Apps Script's Script properties.

## Updating the back end

After pulling a new `backend/Code.gs`: paste it over the old code in Apps Script, save, then Deploy → Manage deployments → pencil → Version: New version → Deploy. The web app URL stays the same.

## How the plan works

- 3 sessions a week (Settings), any mix. Minimums per sport (pool 1×, boxing 1× on Tuesday) shape the plan, but 3 swims is a met week too unless "Strict" is on.
- Swims come from the watch. Boxing is logged by hand on the Log screen (pick the date).
- Plan rows swipe left to move or skip a session for that week only. "+ Add a session" adds one.
- If a sport is skipped twice in a row and nothing for a week, the Overview asks whether you're still doing it.

## Gestures

Swipe a row left for Edit / Delete / Move / Skip · swipe left or right to switch tabs · swipe right to go back · pull down to sync.

## Watch

The Forerunner 165 can't load structured pool swim workouts, so each pool session has "Add to calendar": the calendar alert (which the watch shows) carries the whole session. The Scriptable widget also schedules a "log your boxing" notification at 21:30 on class days you haven't logged (change `REMIND_AT` in the script).
