[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/raz-indri/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/raz-indri/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# Squeeze — smallest lossless PNG

A lossless PNG re-encoder for the [make.fun "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127). `main.ts` (Node 22, stdlib only) decodes each 1280×720 RGBA screenshot and rewrites it in as few bytes as it can: colour-type reduction (palette / grey / grey+alpha / RGB / RGBA, incl. tRNS), per-row filter search scored by real deflate cost, and zlib level 9 across strategies — deterministic, no clock, no network.

Practice score 706,396 on the kit's practice set (house baseline fixed-paeth: 420,399).
