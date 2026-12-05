# Measuring LCP

The limit is in `docs/DESIGN.md`, rule 21: LCP at most 2.5 s at the 75th
percentile, mobile. This file says how it is measured before launch. It is
written before the measurement. Do not change it to make a result pass.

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
| Other work    | no other build or test at the same time                                |
| Warm-up       | one request to each page before the first run, not counted             |
| Pages         | `/`, `/historie`, `/cenik`                                             |
| Runs          | 15 for each page, in turns                                             |
| When compared | builds take turns in blocks, so a busy moment hits all of them         |

## Result

- Sort the 15 values. The 75th percentile is the 12th (nearest rank,
  `ceil(0.75 x n)`).
- Report the 75th percentile, the median, the lowest and the highest value,
  and every single value. Also the largest layout shift.
- Leave no run out. A run without a result is reported as failed and repeated
  once, and the report says so.
- A page passes when its 75th percentile is at most 2 500 ms.

Lighthouse's default, simulated throttling only helps to find causes. It does
not decide.

A local measurement predicts what visitors will see. It does not replace
measuring real visits after launch.
