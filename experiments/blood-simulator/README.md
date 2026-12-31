# Blood stage 3: batched move decoder and offline simulator fast path

**Experimental, offline only. No hardware, USB, serial, transport, production or UI changes.** Stacked on the DFM experiment (#11) and initial core port (#9).

## Motivation and implementation

Stage 2's [profile](../blood-cam/profile-summary.json) showed the existing simulator's pumpInterpreter in approximately 30%, 42%, and 34% of sampled stacks on A13, DCDCv9-4 and DigiRadio (inclusive samples, not exclusive CPU). Most G-code lines are explicit G0/G1 moves, currently traversing nested generators and repeatedly scanning parsed words.

- Native Blood decoder accepts a narrow grammar of explicit upper-case G0/G1 lines with unique decimal X/Y/Z/F words, returning bounded fixed-size records or fallback tags. One versioned FSIM stdin/stdout batch per job, no device or file paths.
- Offline-only instance-level interpreter override uses a single flat generator for matching moves, retaining existing coordinate transforms, motion blocks, limit checks, queue/replanning, virtual clock, probe, ATC, errors and traces. Everything else uses the original interpreter. It depends on current private fields and refuses unexpected line alignment; **do not wire this into the live app**.
- fast-ts uses the identical fast path with TS decoding as the experimental control; fast-blood uses the native decoder. Physics/planning and geometry still run in TypeScript. Actual unmodified runPcbPipeline is the baseline, and experimental full-pipeline orchestration changes only simulated execution.

## Correctness

All 63 measured runs (7 trials × 3 boards × 3 modes) match exact SHA-256 of G-code, job JSON, summary (excluding runtime), SVG and raw simulation segments; no simulator alarms/errors on these board jobs.

| Board | Lines | Verified eligible | Fallback |
|---|---:|---:|---:|
| A13 | 5,363 | 5,336 | 27 |
| DCDCv9-4 | 30,092 | 30,024 | 68 |
| DigiRadio | 62,494 | 62,437 | 57 |
| Total | 97,949 | 97,797 | 152 |

Native/TS decoder bytes and original parser float bits checked on every eligible line. Four native tests; 15 synthetic simulator programs cover relative/absolute coordinates, inches, WCS/G92, arcs, modal/unsupported commands, zero-length moves, comments, alarm lockout/clearing, homing, malformed commands and signed zero, with identical summary/segments/SVG. 10,000 generated numeric lines matched bits; three malformed worker frames rejected. Experiment TS typecheck passes. Sampled offline parity is not physical safety validation.

## Measured results — Jan 1, 2027 ICT

Apple M2 Max 96 GiB, arm64 macOS 27.2.1 (26B131). Blood 0.0.23 d1b78d0b; Bun 1.4.0 34cbb9a40. Seven interleaved fresh-process trials per implementation, warm-up before measuring, one top copper job per trial. Whole process wall/CPU includes CAM, simulator, summary/trace rendering, startup, hashing and child. RAM is independently sampled sum of process tree RSS (shared pages may be double counted). All individual trials/ranges, file hashes and exact output hashes in [results.json](results.json).

| Board | Whole wall: baseline → TS fast → Blood fast | CPU: baseline → TS fast → Blood fast | Tree RSS: baseline → TS fast → Blood fast |
|---|---:|---:|---:|
| A13 | 302 → 278 → **274 ms** (−9.2%) | .74 → .72 → .71 s (−4.1%) | 170.8 → 157.4 → 165.2 MiB |
| DCDCv9-4 | 1,069 → 873 → **864 ms** (−19.2%) | 2.05 → 1.72 → 1.69 s (−17.6%) | 269.3 → 258.0 → 273.2 MiB |
| DigiRadio | 1,359 → 1,144 → **1,133 ms** (−16.6%) | 2.39 → 2.06 → 1.99 s (−16.7%) | 343.9 → 325.9 → 331.9 MiB |

Simulator execution alone: 139 → 105 ms, 659 → 443 ms, 657 → 420 ms respectively (excludes decode). Native decode including IPC/validation: 5.3/9.6/16.3 ms. Native binary 202,562 bytes (198 KiB), **additional** to existing Bun, child RSS 0.72/3.23/6.11 MiB. Most speedup comes from flattening the interpreter; native decoding adds only ~1–1.5% wall improvement over TS fast. RAM varies, and native mode uses more than TS fast. These are whole-job results, not full app or renderer measurements.

## Reproduce

Use [official Blood 0.0.23](https://github.com/anomalyco/blood/releases/tag/v0.0.23) and matching Bun on macOS. Public A13 runs from repo; for larger optional fixtures set CORPUS to public board exports, source commits and KiCad 10.0.4 commands in [stage 2](../blood-cam/README.md). No external board files committed.

```sh
BLOOD=/path/to/blood BLOOD_STD_STORE=/path/to/std-store ./experiments/blood-simulator/run.sh
CORPUS=/path/to/public-corpus BLOOD=/path/to/blood BLOOD_STD_STORE=/path/to/std-store ./experiments/blood-simulator/run.sh
```

OUT selects results directory, TRIALS defaults to 7. Runs native tests, typecheck, synthetic parity, numeric decoder parity then full-job hash checks and macOS time -l / libproc process tree sampling. Warm-up avoids first-run native code-signature verification cost.

## FabDesk recommendation

Keep existing managed local add-on/web UI, remote API separate (see [integration plan](../blood-cam/INTEGRATION.md)). Don't ship a second helper for marginal incremental decode gains. A lower-risk TS optimization can be evaluated separately after replacing the private-field override with a public internal API and additional regression tests. Next native candidate: move decoded planning, virtual clock and trace aggregation together behind one batch boundary; Clipper geometry is the other large hotspot. Validate exact jobs, conservative limit/alarm semantics and existing packaging/launch/health/shutdown contract before any migration; measure full managed-addon startup, process-tree RSS, warm throughput and package size. Standalone BloodNative UI is a separate experiment and needs renderer profiling.
