# Stormline: notes for Claude

Korey's severe-weather web app. Live at https://koreyamos-tech.github.io/Stormmap/ (GitHub Pages from `main`).
Four pages: **Basic** (plain-language storm info for anyone at home), **Advanced** (targets, radar tools and couplets for
chasers), **Photo** (photo targets and sunset scores) and **About**. Korey mostly works from his phone: he describes what he
wants, reviews screenshots, and says "merge it".

## How we work
- Branch from `main`, open a PR with a plain-language description (what changed, why, how it was tested), then wait.
  Merge (squash) only when Korey says so. Pushing straight to `main` is blocked.
- After merging, check that "pages build and deployment" succeeded (and "Deploy alerts server" if `worker/`, `scan-core.js`,
  `l3-core.js` or `sea-next.js` changed).
- Commit as `koreyamos-tech <koreyamos-tech@users.noreply.github.com>`.
- Bump `VERSION` in `sw.js` with every change to the page or app files.
- For a look or layout change, send screenshots (phone width, 390 px). For a "what would you suggest" question, mock it up
  first and build only once he says yes.
- Never edit files on the `data` branch by hand. The workflow writes them. The one exception is `data/photos.json`, which is
  maintained by Korey's scheduled photo task.

## Map of the repo
- `index.html`: the whole app in one file (inline CSS and JS). The current design is `body.v2`. The page view is on `body`
  as `view-home`, `view-pro`, `view-photo` or `view-about`.
- `scan-core.js`: the storm-timer engine (radar along the storm's path, arrival and pass times, confidence, windows). Shared
  by the app, `scripts/timers.mjs` and the alerts server, so keep it UMD and dependency-free.
- `rank-core.js` (target ranking), `l3-core.js` (single-radar Level III decoding), `bzip.js`.
- `sea-next.js`: storm timers for spots radar can't reach, shared by the app and the alerts server.
- `relief.js`: draws the storm behind the top of Basic.
- `land.js`: is this point on land?
- `sw.js`: service worker. The page is network-first; app files are cached and refreshed in the background, so the first
  load after an update can pair a new `index.html` with an old `scan-core.js`. Guard any new `ScanCore.*` call the page
  makes with a fallback.
- `worker/`: Cloudflare alerts server (push alerts, lock-screen countdowns). It reads `data/learn.json` every 30 minutes.
- `scripts/build-targets.mjs`: the main job, run by `.github/workflows/rank-targets.yml` every 15 minutes. Since Dec 18, 2026
  GitHub starts scheduled runs only every 4–6 hours, so each run's last step starts the next one (stop it by setting the
  repository variable `RANK_CHAIN` to `off`). It runs
  rankings, scorecard, couplets, timers, arrivals, learn and the rest, then commits results to the `data` branch.
- `data/` on `main`: static files only (`towns.json`, `nexrad.json`, `reviews.json`).

## The `data` branch
`report.json` (yesterday's storm report and report card), `scorecard.json`, `timers.json` (graded storm timers, last 30
days, newest 400), `learn.json` (everything the app has learned, plus plain-language notes), `targets*.json`,
`couplets*.json`, `arrivals.json` (people's "rain started" and "wind hit" taps), `photos.json`, `alerts.json`,
`timer-study.json` (one row per graded timer with its storm path, 30 days, for `fitEdge`) and more.

## Self-learning (`scripts/learn.mjs`)
Every run re-fits small corrections from graded data: ranking weights, tornado odds, couplet chances, timer arrival and
pass factors (with a split by measured closing speed), timer confidence (a logistic model, `conf2`), arrival windows, the
wind lead from people's taps, target peak timing, chaser crowds, and storms that slide past (`fitEdge`: lowers confidence
for storms only headed for the edge of a spot, never raises it; needs 150 timers with a path, 40 of each kind, 3 storm days). Each one switches on only if it beats the current
behavior on held-back data (cross-validation), with a margin so it doesn't flicker. The notes in `learn.json` are shown on
Advanced. It only tunes existing dials; new kinds of patterns need a human-led analysis.

### Picks and couplets: what the data says (Dec 23, 2026 review)
- **Picks learn from very little:** `learn-grid.json` had 8 saved mornings, 4 with severe weather. A morning is saved between 13Z and
  17Z from the 13Z outlook; until Dec 23 one issued before 12:50Z was skipped (Dec 14 and 15 lost, recovered from
  `data/learn-backfill.json`).
- The environment score uses CAPE, CIN, dewpoint and 10 m to 850/500 mb shear. Low-level spin (helicity), cloud base, lapse rates and
  column moisture are saved each morning since Dec 23 (`profileExtras`, `learn-grid.json x`) and compared in `fitExtras`. In the past-years study they added little.
- **The pick formula (Dec 23, 2026):** today's targets use `PAST` / `pastScore` in `rank-core.js`: SPC risk level, SPC tornado odds, the environment score and
  the HRRR's simulated low-level rotation (0-3 km updraft helicity, strongest within ~25 mi over the next 17 hours of the storm day; overnight, 13Z to 05Z from a long run). Fitted on 1,538 risk days
  since 2021 (branch `past-years-study`, `study/README.md`). On held-out years the #1 pick had a tornado within 25 mi on 8.8% of days (old 6.2%) and severe
  weather on 38.9% (old 33.7%). Its tornado odds matched what happened; the old formula's were about half, so they are raised 1.6x where it is still used.
- `scripts/storms.py` (Python, eccodes) writes `data/storms.json` from NOAA's HRRR archive when a new run is out; the page reads it for "Fresh rescan". If it
  is missing or 7+ hours old, and for tomorrow and Day 3, the old half-SPC, half-environment formula is used (`f: 1` instead of `2` in saved data).
- Changing how `storms.py` measures rotation means refitting: the study read the same file for every past day (`study/uh_all.py`).
- Learned corrections to picks and tornado odds only use mornings made with the new formula, and need 10 of them with severe weather: replayed on past
  years, the correction learned from 9 mornings made no difference.
- **Couplets:** looks don't predict tornadoes, lasting does. Of 4,762 finds, 90% were outside warnings and 4 of those matched a
  tornado; most were seen on one scan. `cplSolid` (index.html) decides what is shown up front: in a warning, or 2+ scans with a raw chance of 12%+,
  or 4+ scans. It lists 19% and caught the same 49 tornado reports as the full list. Everything is still logged and learned from.
- **Where a couplet is:** a track's `place` is where it was *first* seen (the report shows first seen and peak). `live` and `recent` name the
  current spot (since Dec 23; before that Buna's rotation was labeled Pearland, 100 miles back). `recent` also keeps every tracked couplet in a
  warning or over 15%, not just the newest 15, because the flags and couplet push alerts read it.

### Never recommend a place nobody can stand (Dec 24, 2026)
- `land.js` (`Land.at`, `Land.near`, lower 48, about 2-mile boxes, shared by the page and the job) keeps picks out of the water: targets (`computeTargets onLand`), the wildcard, the sunset
  "better within reach", and photo spots. The Photo list leaves out supercells more than about 15 miles from land and says how many. Korey found a storm in the Atlantic ranked best for photos,
  with a "spot" beside it at sea. Advanced still lists every supercell, since it ranks weather.

## Storm timers and the safety grade (important context)
- The report card has a **Chase** grade (targets) and a **Safety** grade (`scripts/scorecard.mjs`), split evenly between
  **Storm timers** (how precise the arrival was, 20 pts) and **Warned in time** (of storms that came, the share that arrived no
  sooner than 2 min before the countdown ended, 20 pts; added Dec 16, 2026). Warned in time measures what the app already does
  well; it doesn't make timers better. Say so if Korey asks why the grade rose. It is close to automatic: for about 3 in 4
  timers the window starts within a minute, so the countdown is already at zero (Dec 19 review). A day needs 10+ graded timers
  for a Safety grade (old days graded on fewer show "not graded"), and days with timers get a report card even with no
  target board.
- **Push alerts** (alerts server) time storms from storm-tracking motion only (no earlier radar picture), corrected by
  `learn.json timer.arrive`. Until Dec 19, 2026 that correction never filled (it was fit on method-1 timers only, which the
  grader doesn't make), so storms came at about 0.6 of the alert's time. It is now fit on every graded timer against
  `trackArrive` (saved since Dec 19; worked back from the measured speed for older ones).
- Arrival alerts check up to 120 spots a run (`worker/src/index.js pickSpots`), nearest storm first, sent in batches of 40. It was
  4 a run until Dec 23, 2026, a leftover from Cloudflare's free plan; the server is on Workers Paid.
- **"High" confidence** (a single time, no early edge) also needs 3+ storm days on held-back timers and at most 5% of storms
  beating the countdown by 2+ min (`conf2.highOk`). On Dec 22, 2026 it switched on from that one day's timers and 21 of 99 high
  calls were beaten, against 0 of 286 shown as windows.
- **Learning forgets on busy days:** timer learning reads `timers.json done` (newest 400). Dec 22 alone filled it, so arrival
  factors, windows and confidence were all fit on one day. A compact multi-day history for learning is an open follow-up.
- `report.json` covers the newest *verified* storm day (6 AM to 6 AM Central, first report 7 AM), so overnight it is a day
  behind. `next` holds report counts since then (`scorecard.mjs sinceReport`) and shows at the top of "Latest storm report".
- Windows: early edge from the earliest 10% of past arrivals (15% before Dec 19). Don't start a window at "now" for far-off
  calls: the countdown runs to the window's early edge, so Basic would say "Head inside now" for a storm hours away (caught in
  the Dec 19 bug check). Calls 30+ min out do come early more often; fixing that needs a countdown/wording mock-up first. No-shows that slid past within 5 mi get a shadow check against the radar's own scans (`l3Check`, `summary.noshowL3`).
- Each day's timer grade is added up as timers close (`timers.json` → `days`, `truth.mjs` addTally), because `done` keeps only
  the newest 400 and busy days make 300–500. A day is never re-graded on fewer timers than it had. Grades for Dec 5, 6, 11, 12
  and 13 were given before this fix and rest on a few leftover timers.
- **Real arrival time** (`scripts/truth.mjs`): the radar's own scans (`l3Arrive`) when read, otherwise the mosaic arrival
  minus the learned mosaic delay (about 3.4 min by Dec 19; 0–7 min storm to storm). The 5-minute national mosaic runs behind the radars. Until Dec 8, 2026,
  timers were tuned to it, so storms beat the countdown in 45 of 52 checked cases (median 3.8 min). Learning, grading and
  timer stats all use `truth()`.
- **Confidence**: "high" must land within 10 minutes at least 85% of the time on held-back timers (checked on 10 or more),
  or the line rises toward 0.95. Medium and low calls are shown as **windows** (countdown to the early edge), saved as
  `win` and graded on the window shown. A narrow window earns more than a wide one; single times use the old scale.
- Replaying Dec 6, the windows meant no storm arrived before the countdown ended (56 of 184 before the change), but honest
  windows are about 19 minutes wide, so the precision-based grade stays low.
- Open follow-ups:
  - No-shows (storms that never came) are about 22% of timers since Dec 8 and the biggest fixable loss. The Dec 15 review
    found no rule that flags them ahead of time (best: lead 19+ min caught 52 but dropped about 125 storms that came). Two-thirds
    slid past within 5 mi.
  - Shadow study since Dec 16, 2026: each timer saves `path` (where across the 5-lane strip the storm's front is; `ctr` =
    middle lane). `timers.json` `summary.path` compares no-shows for center vs edge-only. If edge-only storms are the no-shows,
    those timers could say "may pass just north of you" instead of counting down. `learn.mjs fitEdge` tests this on every run
    and switches on by itself (lower confidence, wider window, "could slide just past") once it wins on held-back storm days.
    New wording or a different countdown for those storms is a design change: mock it up for Korey first.
  - Narrower windows don't help the grade: tested Dec 16, best widths (medium 15, low 20 min) gave 24 vs 22.

## Basic page design
- Order (search is behind the place name at the top right): current conditions strip (`nowStripHTML`: radar over the spot first, then the model) → status card and timers → map → your spot (Home / Current location, home and watched places) →
  12-hour ribbon → What to expect → **What to wear** → storm cards → Right now → Next 12 hours → Forecast in words → Tomorrow hour by hour → The week ahead → Next three days →
  Storm alerts → Get ready → Learn more → How has the app done?
- Tap-to-expand cards use `foldCard(id, title, summary, inner, defaultOpen)`. Open/closed state is per device
  (`tb-folds`). Safety content (warnings, status card, ribbon, What to expect, nearest storm, next three days) never folds.
  A warning at a watched place opens its fold.
- Color: temperatures use `tempCol()` (the `TEMP_C` scale). Weather icons get `k-<name>` classes from `ico()`. Each card
  heading has its own `--hc` accent. The page background follows the sky via `setSky()` (`body[data-sky]`: day, cloud,
  rain, dusk, night, storm, watch, severe, warn). Warnings stay red and orange and must always stand out. Keep color CSS
  scoped to Basic (`#home`, card IDs or `body.view-home`).
- Forecast data: Open-Meteo (hourly forecast issued every 3 hours, cached on the device; bump `HR_VER` when the fields
  change) and the NWS written forecast from `api.weather.gov`.
- Wording: plain language, no jargon on Basic, honest about uncertainty, never overstate.

## Storm Relief design (Dec 23, 2026)
- Korey picked this from four mock-ups. The top of Basic is the storm itself: live radar (or the satellite picture offshore) drawn as a lit landscape behind one giant headline and one
  giant number. `relief.js` is the painter (no fetching; colors come only from the data, the added grain is only in the light). In `index.html`: `reliefLoad` (what to draw, how far out:
  75, 150 or 300 miles, the closest with real rain in it), `reliefPlace` (lines it up with the card and keeps the number on the first screen), `heroShape`. Styles are the last block, "Storm Relief".
- It never decides anything. If any radar tile is missing, no picture is drawn (a hole would look clear). The same if the mosaic is over 12 minutes old or a refresh fails (`reliefClear`).
  The countdown and the "what to do" line always come first: the picture gets the height left on the first screen, or is left out (short phones, a phone on its side). Words over it have a dark backing.
- Nothing within 300 miles: no picture, and the temperature is the big number.
- `ansHTML` makes the kicker the giant line when it names the event (`HEAD_K`, "Storm on the way"), otherwise the main line ("Take shelter now"). `wrn` cards (NWS warnings) get a solid color action box.
- The tabs sit inside `header`, so don't give `header` a `z-index` (the velocity map painted over them).
- Order on the card: headline, picture, number, what to do, details, timers. Tabs are at the bottom on phones. Search opens from the place name at the top right. Font: Saira Extra Condensed and Saira Semi Condensed.
- Color still means danger. The active tab takes the card's color; blue is only for things you tap.

## Full-screen radar (Advanced, Dec 23, 2026)
- Opened by "Full-screen radar" on the Advanced map (`frOpen`, everything is `FR`/`fr*` in index.html). Rain N0B, Velocity N0G, Debris N0C, straight
  from the radar's Level III files. Its map is made on open and removed on close (phone memory). Older scans download only when the loop is played or dragged.
- `FrView` extends `L3View`: sharp while paused, a lighter kept picture per scan while playing, and it follows a pinch.
- The debris view blanks CC where rain is under 15 dBZ. "Possible tornado debris" needs CC under 0.90, 30+ dBZ and rotation (`frSpin`) of 40+ kt
  (30+ if CC is under 0.80), checked on Rolling Fork, MS (KDGX, Mar 25, 2023, 00:04-01:54Z): six scans in a row, no false ones. One tornado, so say "possible".
- The rest of the app is covered while it's open, so a warning at the home or current spot shows on it too (`frWarns`).

## Offshore storm picture (Dec 23, 2026)
- Korey works on a deepwater Gulf platform. No land radar helps there: at 217 miles the lowest beam is 33,600 ft up. NOAA's own satellite rain product
  was retired in Nov 2026, so the app makes its own: `scripts/sea.py` (each ~4 min pass, beside the rest of the job) reads GOES-19 cloud tops, two water
  vapor bands and lightning, and `scripts/sea_core.py` + `sea-model.npz` turn them into `data/gulf.json` (0-15 per 0.04 degree box: 5+ rain, 10+ strong, 13+ intense).
- Fitted on 510 scenes near the coast where radar sees too (branch `past-years-study`, `study/sea/`), tested on dates it hadn't seen, over water: within
  10 miles it found 75% of rain and 70% of strong-storm area (lightning alone 37%), 85-89% of what it showed was right. Storms over 200 sq mi: 87-97% shown
  as strong. Under 60 sq mi: more than half
  don't show at all. Under a strong storm the page says "no rain showing" 18% of the time (26% on ordinary days), mostly low storms without lightning. The tap wording (`seaSay`) follows those numbers. Change `sea_core.py` and the model must be refitted.
- The page shows it only past radar's reach (215-240 km from the nearest radar), hatched, on the main maps and the full-screen radar ("Satellite"), and never
  calls it radar. Older than 40 minutes it disappears and says so. Satellite pictures come every 5 minutes; the file keeps
  one per 10-minute slot for the loop. The page downloads it only when the view or home spot is in the box.
- Not covered: when a coastal radar is down, its area shows neither radar nor satellite (the mask uses the fixed radar list).

## Offshore timers (Dec 23, 2026)
- Until this, Basic at a deepwater spot ran the radar timers, which could say "No storms headed for your spot" where no radar can see. Past 215 km (135 mi) from every radar
  the status card, timers, ribbon and alerts now run on the satellite (`seaOnly`, `seaStatus` in index.html). From 130 to 215 km (water only) radar's timers go first, and the satellite takes
  over when lightning is within 10 miles, or radar shows nothing or can't be read.
- **"Here" means lightning within 10 miles**, seen directly by the satellite. The all clear is 30 minutes without any. `scripts/sea.py coming()` writes `data/gulf-next.json` each pass:
  minutes since the last flash, the chance of lightning within 10 miles by 10 to 90 minutes, the chance it's gone by then, and the chance of a strong storm (35+ dBZ within 5 miles).
  `sea-next.js` (shared with the alerts server, UMD, no dependencies) turns that into windows and words.
- Fitted on 90 four-hour stretches (branch `past-years-study`, `study/sea/seq.py`, `seqfl.py`, `next.py`), tested on storm days it hadn't seen: chances matched what happened; storms that
  came landed in the window about 2 in 3 times, 12-15% earlier. **More than half of lightning arrivals came when the 1-hour chance was still under 20%**: storms build fast out there, and the page says so.
  A replay of the live job over 100 minutes of Dec 23's storms: of spots given 50-70%, 77% got lightning within the hour; 70%+, 96%; under 5%, almost none; 76% of arrivals inside the window. One storm system, so don't quote it as the record.
- What was tried first: moving storms along their track like the radar timers do. Lightning timed that way came 2 in 3 times but flagged only about 10% of arrivals; strong storms from
  the satellite picture landed within 10 minutes 17% of the time (35% even using radar's own picture). That's why it's chances and windows, not one time.
- Changing `track`, `next_feats` or `picture` in `sea_core.py` means refitting `sea-next.npz`. Offshore timers aren't graded.
- **Never count unseen minutes as quiet.** `SeaNext.look` calls the all clear only when the file itself shows 30 quiet minutes, chances never drop as a file ages, and lost lightning files
  don't count as quiet (`lost` in `sea.py`). A review found the first version doing all three. After an all clear, lightning is back within the hour about 1 time in 5, and the page says so.
- Alerts (`seaAlerts` in `worker/src/index.js`): a heads-up at a 30-minute chance of 50%+, one when lightning is within 10 miles, one all clear, and one if the data stops mid-storm. About 5 in 6 storms
  first reach the phone as "Lightning within 10 miles". They follow the Storm countdowns switch and quiet hours, and skip the 3-per-12-hours cap. A new storm always gets its own alert.

## Testing
- The cloud workspace usually can't reach weather APIs or CDNs. Test the page in headless Chromium (Playwright is
  preinstalled) with routes that mock `api.open-meteo.com` and `api.weather.gov`, and that serve Leaflet and topojson from
  npm. Use a 390 px viewport, and a scale of 2 for screenshots Korey will see.
- Scripts: `node --check` each changed file. Run `updateLearn` and `updateScorecard` (offline `getJSON`) against a copy of
  the `data` branch (`git archive origin/data data | tar -x -C <dir>`) and read the notes and report lines.
- `updateTimers` needs live radar, so check the first workflow run after merging instead.
- Claude Code on Korey's own computer can reach the live APIs. Use it when a change needs testing against real weather.

## Scheduled tasks on Korey's account
- Storm photos: 7 AM and 6 PM Central. Adds credited photos of the previous storm day to `data/photos.json` on the
  `data` branch. Accuracy over quantity, never re-hosts images.
- No-show timer review: one time, Dec 15, 2026, analysis only.
