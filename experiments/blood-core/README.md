# Experimental Blood native fabmill core

**Research only. No controller connection, USB, serial or network traffic. No change to the production app or its safety logic.**

This is an isolated native rewrite of two compute-heavy pieces of the fabmill core (not the prior visual mock-up):

- The G-code word tokenizer and modal static envelope analysis in [`packages/core/src/gcode.ts`](../../packages/core/src/gcode.ts): comments, original numeric spelling, system commands, absolute/relative modes, inch/mm conversion, work offsets, unknown axes, sync commands and conservative XY arc envelopes.
- Both table-driven CRC routines in [`packages/core/src/crc.ts`](../../packages/core/src/crc.ts), CRC-16/XMODEM and CRC-32/ISO-HDLC. These are used by controller framing code.

[The actual TypeScript baseline](reference.ts) imports those unchanged functions. [Native Blood source](native/src/) is an experimental fork in this directory, not wired into any live driver or application dependency. It accepts ASCII G-code in the CLI; the production JS parser's broader Unicode whitespace behavior and all extreme/malformed input behavior are not established. Native float parse failures are returned as errors. The parser keeps the original input in the caller rather than returning the redundant `raw` field. Native bounds use a scaled Euclidean norm and are compared numerically, not claimed bit-identical for every possible arc.

The static analyzer is not a full G-code interpreter or a proof that a program is safe. The experiment deliberately does not replace any hardware gating. Gerber/CAM, polygon offset/union, simulation motion and trace renderer, web/desktop UI, bridge, server, hardware drivers and deployment are not ported.

## Results, Jan 1 2027 ICT

- Reference commit: `9d94c66c235d8598ecad4d1781564c302e2df395`.
- Apple M2 Max, arm64, 96 GiB RAM, macOS 27.2.1 (26B131); Bun 1.4.0 (`34cbb9a40`) and [Blood](https://blood-lang.org/changelog) 0.0.23 (`d1b78d0b`). The official macOS compiler archive checked against its release checksum (`f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355`). No global compiler installation.
- Current fabmill produced the A13 public board's 5,363-line, 104,726-byte G-code through `bun run pcb:example`. Each trial ran this same workload 500 times (2,681,500 lines; analyzer repeats complete program), with seven interleaved fresh subprocesses per implementation per mode, one untimed warm-up each. CPU = process user + system seconds, wall = Python monotonic clock from launch to exit, peak RSS = macOS `/usr/bin/time -l` (bytes converted to MiB). These are workstation-specific medians and include startup/teardown, input file loading and summary output. No whole-app speedup is inferred.

| Kernel (500 A13 passes) | Wall, Bun → Blood | CPU, Bun → Blood | Peak RSS, Bun → Blood |
| --- | ---: | ---: | ---: |
| Static G-code envelope analysis | 1.201 s → 0.315 s (3.8×) | 1.55 s → 0.30 s (**81% less**) | 62.34 → 2.20 MiB (**96.5% less**) |
| G-code tokenizer | 0.724 s → 0.254 s (2.9×) | 0.90 s → 0.24 s (**73% less**) | 46.64 → 2.20 MiB (95.3% less) |
| Combined CRC16 + CRC32 on strings | 1.207 s → 0.092 s (13.1×) | 1.40 s → 0.08 s (94.3% less) | 58.19 → 2.17 MiB (96.3% less) |
| Combined CRC16 + CRC32, byte baseline | 0.998 s → 0.094 s (10.6×) | 1.16 s → 0.08 s (93.1% less) | 48.47 → 2.17 MiB (95.5% less) |

The byte baseline pre-encodes lines once, so the win is not solely avoiding two `TextEncoder` calls per line. It still uses Bun's existing CRC loops rather than a tuned alternative TS or native library. The comparison includes language/runtime and implementation decisions; it is not a universal language benchmark.

Standalone benchmark executable sizes (both build the same scoped CLI, not the fabmill app):

- Bun compiled: **63,539,104 bytes (60.60 MiB)**, including the embedded runtime and ad-hoc signature.
- Blood compiled: **302,035 bytes (295 KiB)**, ~210× smaller / 99.52% less. System library dependencies are not counted for either executable.

The static analysis avoids ~2.5 ms CPU per A13 analysis on this benchmark. That is promising for repeated jobs/batch processing, but a single board's full CAM and simulator costs may dwarf it. Follow up by profiling real end-to-end jobs, then porting the largest demonstrated hotspot through a native library seam before considering an app rewrite. Blood is currently [pre-alpha](https://blood-lang.org/changelog) with breaking changes before 1.0; do not enable it in production automatically.

## Correctness checks

- Exact per-line words (letter, numeric spelling and IEEE-754 bits), comments, system commands, CRC16 and CRC32; aggregate summaries agree. Static analyzer move counts and axis ranges match to `rel_tol=1e-12`, `abs_tol=1e-10` including unknown axis order.
- Four files: public A13 generated board (5,363 lines), public sample job (1,252), lexical edge cases (17), analyzer edge cases (22), plus 30 seeded programs × 102 lines (3,060). Total **9,714 lines** across 34 programs for both verification modes, including arc, probe, positioning and unknown-offset cases. This tests equivalence only on the measured finite ASCII domain, not exhaustively.
- Four native tests pass, including standard CRC check vectors and non-default offset/start coordinates. Native typecheck passes. The complete run.sh entrypoint was also smoke-tested with two repetitions and one trial; all parity programs passed again.
- [Raw result metrics](results.json) retain all seven trials, ranges, input hashes and verified summary values. No raw board data beyond the public repository examples/synthetic fixtures is included.

## Reproduce

Use a trusted compiler installation from the official [Blood releases](https://github.com/anomalyco/blood/releases/tag/v0.0.23). No downloads or installation scripts are run by the benchmark. On macOS:

```sh
BLOOD=/path/to/blood \
BLOOD_STD_STORE=/path/to/std-store \
./experiments/blood-core/run.sh
```

`BLOOD_STD_STORE` is unnecessary if Blood is installed with its store normally. The script uses pinned repo dependencies, generates the A13 fixture, tests Blood, release-compiles isolated core CLIs, and runs the Python comparison. `OUT`, `REPS`, and `TRIALS` are optional environment overrides. Artifacts go to a fresh temporary directory by default; no binary is committed. For Linux, adapt the timing tool and units in `benchmark.py` (macOS time -l reports RSS in bytes; GNU time uses KiB).
