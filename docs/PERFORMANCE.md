# Measuring LCP and CLS

The limits are in `docs/DESIGN.md`, rule 21: LCP at most 2.5 s and CLS at most
0.1, at the 75th percentile, mobile. This file says how they are measured
before launch. It is written before the measurement. Do not change it to make
a result pass.

## Conditions

| Item          | Value                                                                  |
| ------------- | ---------------------------------------------------------------------- |
| Tool          | Lighthouse 12.8.2, installed Chrome, headless                          |
| Throttling    | `--throttling-method=devtools`: the browser really slows down          |
| Network       | 562.5 ms added to each request, 1 474.56 kbit/s down, 675 kbit/s up    |
| CPU           | 4 times slower                                                         |
| Screen        | 412 x 823, pixel ratio 1.75 (Lighthouse mobile)                        |
| Cache         | empty for every run                                                    |
| Server        | `pnpm build` and `next start` on the same computer, production mode    |
| Data          | invented data in a local database, no connection outside this computer |
| Data volume   | 730 published tips with results over the last 12 months (2 a day)      |
| Other work    | no other build or test at the same time                                |
| Warm-up       | one request to each page before the first run, not counted             |
| Pages         | `/`, `/historie`, `/cenik`                                             |
| Runs          | 15 for each page, in turns                                             |
| When compared | builds take turns in blocks, so a busy moment hits all of them         |

The data volume is one year at 2 tips a day, the middle of the 1 to 3 a day in
`docs/SPEC.md`. The tips include wins, losses and returned tips. Every run and
every compared build uses the same data.

## Result

- Sort the 15 values of each metric. The 75th percentile is the 12th (nearest
  rank, `ceil(0.75 x n)`).
- Report, for LCP and for CLS, the 75th percentile, the median, the lowest and
  the highest value, and every single value.
- Report the LCP element of every run, and whether it is text or a table
  (`docs/DESIGN.md`, rule 22).
- Report the Lighthouse version, the Chrome version and the commit SHA of the
  measured build.
- Leave no run out. A run without a result is reported as failed and repeated
  once, and the report says so. If the repeated run fails too, the page does
  not pass.
- A page passes when its 75th percentile LCP is at most 2 500 ms and its 75th
  percentile CLS is at most 0.1.

Lighthouse's default, simulated throttling only helps to find causes. It does
not decide.

INP needs real interaction and is not measured here. It is measured on real
visits after launch.

A local measurement predicts what visitors will see. It does not replace
measuring real visits after launch.
