# Blood compute fork, stage 2: native PCB clearance kernel

**Offline experiment only. No physical machine, device access, serial, USB, network or production integration.** This continues [PR #9](https://github.com/fabPlane/fabmill/pull/9), the G-code analysis and CRC prototype. It profiles the complete actual PCB job, ports a measured hotspot, and compares a real hybrid job (Bun handling all remaining work + Blood native clearance) rather than extrapolating from a small kernel.

## Profile first

Bun 1.4.0 CPU profiler (`bun --cpu-prof ... profile.ts`) on public A13, DCDCv9-4 and DigiRadio; complete pipeline includes Gerber parsing, Clipper geometry, toolpath/clearance, warped-board simulation, summaries and SVG. On the Mac M2 Max (arm64, 96 GiB RAM, macOS 27.2.1), sampled leaf-time shares and profiled medians:

| Board / top copper | G-code lines | Full wall | CAM | Sim execution | DFM | Clipper leaf sample share | `segSegClosest` + `checkClearances` leaf share |
|---|---:|---:|---:|---:|---:|---:|---:|
| A13 | 5,363 | 161 ms | 76 ms | 81 ms | 45 ms | 18.5% | 16.2% |
| DCDCv9-4 | 30,092 | 1,039 ms | 345 ms | 670 ms | 22 ms | 24.2% | 1.5% |
| DigiRadio | 62,494 | 1,192 ms | 536 ms | 619 ms | 48 ms | 35.9% | 2.4% |

Profiles included 10 runs A13 and 3 each larger. These percentages are **sampled leaf time only** (not full exclusive CPU accounting); interpreter/native and GC samples may be unattributed. Full measured profile source and summary in `profile.ts` / `profile-summary.json`. Clipper integer polygon boolean/offset operations and simulator state/tick/planner dominate larger jobs. DFM is an independently useful, pure batch kernel, particularly for tight or long traces (A13), feasible without rewriting physical machine state. Clipper is a much larger next target; replacing its geometric semantics requires exact fixtures and cannot be inferred from this DFM experiment. `stepMove`/planner are plausible pure kernels but a native process call per tick would be counterproductive; port them alongside the simulator state machine.

## What actually changed

- Blood 0.0.23 native `check_clearances` reproduces `packages/cam/src/dfm.ts` semantics: uniform cell bucketing, closest points, per-island minima, board+hole filtering, warnings/errors, stable finding ordering, clipping to max findings and histogram. It uses numeric tuple keys, vectors for insertion order, precomputed bboxes and compact structs; this compares implementations as well as runtimes. Like the existing function, it assumes disjoint copper polygons and uses endpoint projections (not a general intersecting-segment proof). Extreme input limits are intentionally conservative; no live safety gating changed.
- Bounded binary request and JSON response checked by a TypeScript adapter; no files or device path in the frame, worker receives standard input only. [Integration design](INTEGRATION.md) describes existing managed FabDesk add-on seam and safe future packaging. Actual native worker file is a temporary artifact, not committed.
- `hybrid.ts` invokes existing production CAM with `dfm:false`, then computes the same DFM report via one native process invocation and continues with the existing simulation/summary/rendering procedures. Baseline is unmodified `runPcbPipeline`. Hybrid is an experimental copy of current orchestration, **not** wired into the production API or machine control. Scope includes all remaining TS CPU/RAM in full-job benchmark.

## Correctness

Exact deep equality (excluding runtime) for all DFM fields and full job SHA-256 for G-code, SVG, normalized JSON job/summary, and raw simulation trace segments on all three boards. A13: 60 copper polygons, 59 findings; DCDCv9-4: 134 polygons, 98 findings; DigiRadio: 486 polygons, 231 findings. All full-job test runs had no simulator alarms or errors. This does not imply DFM findings are manufacturable; A13 has 3 clearance violations, DCDC has 74 and DigiRadio 124, preserved. 62 synthetic threshold, empty, negative coordinate, hole, board-crop, max-findings, seeded layout cases passed exact report equality; seven malformed frame cases reject nonzero/no result. Native tests include known gap, board crop, cap, endpoint distance, and malformed frame. This is sampled output parity, not exhaustive geometry verification.

## Measured results — Jan 1 2027 ICT

Seven interleaved fresh-process trials per implementation, one warm-up before sampling. Kernel uses the same FCAM frame, 30 full clearance calculations per trial (decode once; byte-identical report shape), and full job uses one normal PCB job per fresh process. CPU is user+system, including the reaped native child for hybrid. Kernel RAM is `/usr/bin/time -l` max RSS; full-job RAM is the independently sampled sum for the process tree.

### Whole clearance kernel, 30 passes per process

| Board | Wall, Bun → Blood | CPU, Bun → Blood | Peak RSS, Bun → Blood |
|---|---:|---:|---:|
| A13 | 1.340 → 0.199 s (6.73×) | 1.69 → 0.19 s (**89% less**) | 81.19 → 6.50 MiB (**92% less**) |
| DCDCv9-4 | 0.797 → 0.131 s (6.08×) | 1.03 → 0.12 s (**88% less**) | 97.81 → 8.84 MiB (**91% less**) |
| DigiRadio | 1.486 → 0.255 s (5.83×) | 1.89 → 0.24 s (**87% less**) | 170.39 → 10.83 MiB (**94% less**) |

Scoped standalone CLI binaries: compiled Bun 63,539,104 bytes (60.60 MiB) versus Blood 268,850 bytes (263 KiB), ~236× smaller. Both include their own runtime/decoding/DFM; not a comparison of complete app binaries or system libraries. The first invocation after native build can have OS code-signature verification overhead, so warm-up is separate from normal measurements.

### Full PCB job (one job / process; existing Bun app + Blood worker)

| Board | Elapsed process wall | Total CPU | Sampled aggregate peak RSS | In-job DFM time |
|---|---:|---:|---:|---:|
| A13 | 321 → 283 ms (**11.8% less**) | 0.78 → 0.71 s (9% less) | 164.8 → 159.8 MiB (3.0% less) | 49 → 12 ms |
| DCDCv9-4 | 1,105 → 1,094 ms (1.0% less) | 2.09 → 2.09 s (unchanged) | 273.2 → 261.4 MiB (4.3% less) | 29 → 11 ms |
| DigiRadio | 1,399 → 1,374 ms (1.8% less) | 2.44 → 2.39 s (2% less) | 329.2 → 329.1 MiB (unchanged) | 54 → 16 ms |

Combined 97,949 G-code lines across the three jobs; the native child was observed on every full hybrid run. Median sampled child peak 4.67/6.06/8.41 MiB respectively. Absolute CPU includes multiple threads, so it may exceed elapsed time. Hashing output and language startup included in process wall and CPU; in-job timings exclude subsequent hashing. Exact matched output on every trial. The smaller DFM worker **does not make the whole Bun app 90% lighter**: peak memory is mostly still in CAM/simulation/trace structures, and wins on larger jobs are modest and within observed run-to-run variation on some metrics. This result justifies investigating Clipper geometry and batched simulator state before replacing the complete runtime.

## Reproduce

The public A13 board in this repository runs with no new fixture. Use trusted official [Blood 0.0.23](https://github.com/anomalyco/blood/releases/tag/v0.0.23), native compiler `d1b78d0b` and [Blood status](https://blood-lang.org/changelog) (pre-alpha), Bun 1.4.0 `34cbb9a40`. The official compiler archive SHA-256 is `f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355`. On macOS:

```sh
BLOOD=/path/to/blood BLOOD_STD_STORE=/path/to/std-store ./experiments/blood-cam/run.sh
```

No fresh compiler download, no production API call. Optional `OUT`, `TRIALS`, `KERNEL_REPS`, `JOB_REPS` set benchmark paths/counts. For optional larger boards set `CORPUS=/path/to/public-corpus` with B02/B16 `artwork/input-F_Cu.gbr`, `input-Edge_Cuts.gbr`, `input-PTH.drl`, `input-NPTH.drl`. They are external public inputs and **not** copied into this repo:

- B02 DCDCv9-4: [Rootthecause/DCDC](https://github.com/Rootthecause/DCDC/tree/2b7c0f10aae6355a32ebf0392665351eb6bd5704), `kicad/DCDCv9-4.kicad_pcb`, 4 layers.
- B16 DigiRadio: [manvalan/DigiRadio](https://github.com/manvalan/DigiRadio/tree/4a3d3986fc58063c7e0c3142121258e7f62eb42a), `Hardware-v2/kicad/digiradio-batch2.kicad_pcb`, 6 layers.

Existing corpus used KiCad 10.0.4, no-X2/no-netlist Gerber mm precision 6/non-Protel extension and absolute decimal mm Excellon split plated/nonplated. Input names are normalized (`input-*`). To replicate from own public checkout, copy selected PCB to `input.kicad_pcb`, then use commands on a new `artwork/` directory; only top copper is benchmarked, no claim of full multilayer fabrication capability:

```sh
kicad-cli pcb export gerbers --output artwork/ --layers F.Cu,Edge.Cuts \
 --no-x2 --no-netlist --precision 6 --no-protel-ext input.kicad_pcb
kicad-cli pcb export drill --output artwork/ --drill-origin absolute \
 --excellon-units mm --excellon-zeros-format decimal --excellon-separate-th input.kicad_pcb
```

Public file hashes from measured fixture and all individual trial values are in `results.json`. Export timestamps may vary, resulting geometry should be rechecked. Kernel run compiles identical scoped input-decoding/DFM CLI baseline (Bun embedded runtime) and native Blood. Full job runs existing Bun source + worker, including bridge-free actual production pipeline. Mac `/usr/bin/time -l` reports CPU user+sys and resource peak; Python independently samples aggregate process tree RSS each ~1ms via `libproc` `PROC_PIDTASKINFO`, excluding the measurement wrapper, so both Bun parent and child are counted. Sampled RSS is an approximate sum including shared pages counted per process, not unique memory. It can miss short peaks; report direct time RSS as additional reference. Numeric JSON and output hashes checked on every measured trial. No physical machine or whole app memory/speed conclusion.
