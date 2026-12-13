# Training tracker

A personal training app for pool swimming (planned technique sessions) and boxing (logged after class), fed by a Garmin watch.

- `index.html` – the app (hosted on GitHub Pages). Without a connection it runs on random demo data.
- `backend/Code.gs` – Google Apps Script back end: pulls Garmin data from intervals.icu every morning into a Google Sheet, stores logs, goals and settings, asks Mistral for coach suggestions and a Sunday review.
- `widget/training-widget.js` – iPhone home screen widget for the Scriptable app.

No personal data or keys live in this repo. Data stays in your own Google Sheet; keys live in Apps Script's Script properties.
