[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/h05meigames2/png-squeeze-27nov26/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/h05meigames2/png-squeeze-27nov26/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

# png-squeeze-27nov26

Entry for the make.fun bounty [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/c/png-squeeze-01-run-20261127).

One program, `main.ts` (Node 22, stdlib only), answers all 8 screenshots of a set in one run: it decodes each stored RGBA PNG, picks the smallest lossless colour type (palette ≤ 256 colours, grey, grey+alpha, RGB, RGBA, or grey/RGB with a tRNS key for a single transparent value), screens every per-row filter choice (fixed filters, minimum-sum, fewest-distinct-pairs, and brute force weighed by real deflate cost), and writes the winner with a custom optimal-parsing DEFLATE encoder (hash-chain match search, shortest-path parse over the length-symbol ranges, three cost passes, per-block dynamic Huffman, falling back to zlib level 9 whenever it is smaller). Deterministic: two runs write byte-identical outputs, well inside the 60-second wall.

Local practice-set score (kit scorer, grade-local driver process): **714,545 / 1,000,000**, all 8 instances exact.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png` (creating the directory), 1280×720, bit depth 8, non-interlaced, chunks IHDR / PLTE / tRNS / IDAT / IEND only.
