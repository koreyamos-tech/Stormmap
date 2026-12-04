# Stormmap data

Saved by the background job (`scripts/build-targets.mjs` on `main`), several times an hour:

- `data/targets.json`, `data/targets-day2.json`, `data/targets-day3.json`: ranked chase targets for today, tomorrow and day 3
- `data/scorecard.json`: frozen target picks checked against NWS storm reports
- `data/couplets.json`: every velocity couplet the app flagged, checked against NWS tornado reports

Kept off `main` so frequent saves don't rebuild the website.
