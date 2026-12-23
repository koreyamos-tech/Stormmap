# Past years study (Dec 23, 2026)

What would have picked better chase spots? 1,538 days with a severe risk (Jan 2021 to Dec 21, 2026), 125,687 spots on the app's own grid. Each spot has
what that morning's 12Z HRRR forecast said (NOAA's archive), SPC's 1300Z outlook, and the storm reports that followed within 25 miles.
Every formula was fitted on five years and scored on the sixth, for each year in turn.

| #1 pick of the day | Severe within 25 mi | Tornado within 50 mi | Tornado within 25 mi |
|---|---|---|---|
| Random spot in the risk area | 20.5% | 6.9% | 2.5% |
| Old formula | 33.7% | 15.3% | 6.2% |
| Same ingredients, better weights | 36.9% | 15.2% | 6.5% |
| Plus spin, cloud base, moisture, lapse rate | 36.9% | 17.4% | 7.4% |
| Plus the HRRR's simulated storms, all fields | 40.7% | 18.5% | 8.0% |
| **In the app: SPC risk, SPC tornado odds, environment, simulated rotation** | **38.9%** | **18.7%** | **8.8%** |

- Gain over the old formula, last row: +5.2 points severe (95% range +2.4 to +8.0), +3.3 tornado within 50 mi (+1.6 to +5.1), +2.5 tornado within 25 mi (+1.2 to +3.9).
  Severe rose in all six years. Several mixes were tried; this one was picked for being the smallest that kept the gain.
- Simulated storms = strongest updraft rotation (2-5 km and 0-3 km) and strongest echo within about 25 miles, from 14Z to 06Z.
- Decision trees did no better than a simple weighted formula.
- Tornado odds from the formula matched what happened (said 7.1%, got 7.1%; said 24.5%, got 23.9%).
- The live correction learned from 9 days made no measurable difference on these years.
- Limits: the live board also uses later model runs and tornado watches, which this doesn't have. Storm reports miss some storms.

`collect.py` gathers the spots, `analysis/` has the comparisons. The spots are on the scratch branch `study-files`.
