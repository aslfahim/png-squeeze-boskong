[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze-boskong

Palette-first PNG optimiser for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100 in USDC).

## What it does

`main.ts` (Node 22, built-ins only) reads each `/input/<id>/image.png`
(1280×720 RGBA screenshot) and writes the smallest lossless PNG it can
to `/output/<id>/image.png`:

- **Palette first.** When an image has at most 256 distinct colours, it is
  encoded as a palette image (colour type 3, 1 byte per pixel, `tRNS` for
  transparency). Three deterministic palette orderings are tried —
  luminance order, a greedy nearest-neighbour walk in RGB space, and
  frequency order — because neighbouring palette indices that are close in
  colour keep filtered rows near zero.
- **Whole-plan filter search.** Instead of trusting a per-row heuristic,
  several whole-image filter plans (unfiltered, per-row minimum
  signed-byte sum, Sub, ...) are actually compressed and the smallest
  result wins. On flat screenshots the unfiltered plan wins big: long
  runs of identical palette indices compress far better than
  filter-scattered bytes.
- **Colour-type reduction.** Images with more than 256 colours fall back
  to the cheapest exact colour type: grey (type 0), grey+alpha (type 4),
  RGB (type 2), or RGBA (type 6).
- **zlib pick-smallest.** Each filtered stream is compressed at level 9
  under several strategies (default, filtered, Huffman-only for palettes)
  and the smallest stream wins.

Deterministic: no clock, no randomness, no environment-dependent
branching — two runs produce byte-identical outputs. The whole set of 8
images is processed well inside the 60 s wall budget.

## Licence

MIT — see `LICENSE` (SPDX-License-Identifier: MIT).
