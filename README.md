# StormApp: Target Board (prototype)

A one-page web app that ranks today's chase targets.

## What it does
- Loads the SPC Day 1 categorical and tornado-probability outlooks.
- Lays a grid (0.5° or wider) over the Slight-or-higher area, or Marginal if that's all there is.
- Pulls the next 15 hours of HRRR at every grid point through Open-Meteo: CAPE, CIN, 2 m dewpoint, and 10 m, 850 mb and 500 mb winds.
- Scores each point from 0 to 10. Half the score comes from SPC (risk category, tornado percentage, hatching) and half from the environment (CAPE × deep shear × low-level shear × moisture × cap). Being inside an active tornado watch adds 0.5.
- Picks the top 5 points that are at least 120 km apart, names the nearest town, and explains each score in plain English, including a Bunkers-style storm motion.
- Map layers: radar (NEXRAD composite via IEM), SPC outlook, tornado probabilities, watches, tornado and severe thunderstorm warnings, and storm reports from the last 6 hours.
- Refresh times: radar, warnings and reports every 2 minutes; watches and MDs every 10 minutes; checks for a new outlook every 15 minutes; re-ranks every hour or when you tap the button.

## Known limits (next steps)
- The shear numbers are proxies built from 10 m, 850 mb and 500 mb winds. Real 0–1 km and 0–6 km shear, SRH and STP need a model-data backend (HRRR GRIB from NOAA on AWS).
- Day 1 only for now.
- No push alerts yet.
- The radar is a composite mosaic, not single-site Level II velocity.
- Base map: Esri dark gray canvas.

## How rankings stay fast
A GitHub Actions job (`.github/workflows/rank-targets.yml`) runs `scripts/build-targets.mjs` every 15 minutes. It ranks the targets and saves them to `data/targets.json`, and the page loads that file right away. The page only scans the HRRR itself when that file is more than 40 minutes old or out of date with the SPC outlook, or when you tap Re-rank. The ranking code lives in `rank-core.js` and is shared by the page and the job. To pause the job, open the repo's Actions tab, pick "Rank targets", and choose Disable workflow.

## Running it
Open `index.html` in Chrome or Safari. Everything runs in the browser, and every data source is free with no key.
