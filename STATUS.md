# fab_mill — implementation status

What is real, what is a stub, and what is provisional. Confidence labels for the
LPKF dialect: **[C]** confirmed, **[I]** inferred, **[U]** unknown / provisional — verify on hardware.
"Real" means implemented and tested against the simulator. It does **not** mean verified on physical hardware: no
part of this repo has talked to a real machine yet.

## Packages

| Package | Part | State | Notes / confidence |
|---|---|---|---|
| `@fab-mill/protocol` | zod/v4 schemas (machine, job, events, bridge, errors) | **real** | Shared by every package. |
| `@fab-mill/core` | MachineDriver / Transport contracts, ToolError, units, CRCs, defineTool + ToolRegistry, JobRunner, EventBus, driver registry | **real** | CRC-16/XMODEM and CRC-32/ISO-HDLC are checked against the standard `"123456789"` check values. |
| | Safety: pre-flight soft-limit check, point checks, hardware opt-in | **real** | Checks G90/G91, G20/G21, G53, G10 L2 and arcs. After G10 L20 or probing an axis is marked "unknown" and not checked. |
| `@fab-mill/simulator` | Trapezoidal kinematics (2 ms tick, junction-deviation look-ahead), G0–G3 (I/J/K and R, helical Z), G4, G17–G19, G20/G21, G90/G91, G53, G54–G59, G10 L2/L20, G92, G28/G30, `$H`/G28.2, soft and hard limits, alarms | **real** | Rates, accelerations and spindle ramps in the presets are **estimates** (each preset lists its estimated fields). |
| | Spindle M3/M4/M5 with ramp (M3 waits for spin-up), overrides (M220/M223, Grbl 0x90–0x9D), aux outputs (M7/M8/M9, Carvera M801/M802, M821/M822, M851/M852) | **real** | |
| | ATC: M6 T (drop, pick, tool-setter calibration), G43/G43.1/G49, M490.1/M490.2 collet, M491, M493.2 | **real** | The rack, setter and tool lengths are simulated values. The real Carvera ATC script differs in detail. |
| | Warped 1.6 mm board (0.08 mm peak-to-peak), G38.2–G38.5 (+ Makera G38.6), G32 bilinear autolevel, M370/M374/M375 | **real** | The G32 parameter form `X Y A B I J H F` is our own, modelled on Carvera's M495 A/B/I/J/H. |
| | Text (Carvera/Smoothie), Grbl/grblHAL, Makera binary framing | **real** | Status line formats follow the Carvera status line and Grbl 1.1. Makera file upload (0xB0–0xB6) is **not** simulated; see below. |
| | LPKF SMCU4 dialect | **provisional** | Framing and CRC are [C]. The numbered S-series dialect is the default for SMCU4 models. |
| | Transports: VirtualTransport pair, TCP server (default port 2222), stdin REPL | **real** | |
| | Trace recorder, SVG render, summary.json, accelerated clock | **real** | A 14-minute job simulates in about 0.2–0.6 s. |
| `@fab-mill/cam` | RS-274X parser: FS, MO, AD (C/R/O/P), AM macros (primitives 0/1/4/5/7/20/21, expressions, variables), G01/G02/G03, G74/G75, G36/G37, D01/D02/D03, LP polarity, SR step-repeat | **real** | Not supported (each gives a warning): LM/LR/LS transforms, AB block apertures, moiré primitive 6, IPNEG, incremental coordinates. |
| | Excellon (METRIC/INCH, LZ/TZ, FMAT, tool table), PTH + NPTH merge with plating | **real** | G85 slots are milled linearly start → end in step-down passes (slot feed 60 mm/min, 0.45 mm/pass) with the drill of the slot width. Route mode (G00/G01/M15) is unsupported. |
| | Tool plan: rack-aware drill consolidation, manual tool-change fallback | **real** | Neighbouring sizes merge (larger bit, ≤ 0.2 mm oversize, smallest relative gap first) until the drills fit the ATC slots left after T1/T3; any overflow gets a tool number past the rack flagged `MANUAL` in the header. |
| | Clearance / DFM check | **real** | Segment-to-segment gap between copper islands (grid-bucketed) vs the isolation tool diameter; errors below ⌀, warnings below 1.25 × ⌀. Reported in CLI, summary.json and the web app. |
| | Isolation (union → offset, multi-pass), drills grouped by tool, outline offset with tabs, autolevel program, height-map helper | **real** | Uses `clipper-lib` (pure JS) for union and offset. |
| `@fab-mill/transport-serial` | VirtualTransport, TCP transport | **real** | |
| | Serial transport | **stub + mockable** | The native `serialport` package is **not** a dependency, because native addons don't fit Bun's single-binary build. The default factory loads it dynamically and throws `ToolError("unavailable")` when it is missing, which is the case in this repo. Inject any `SerialPortLike` to use a different backend. Tests use `MockSerialPort`. |
| `@fab-mill/driver-grbl` | Grbl 1.1 / grblHAL: banner, `$I`, `$$`, status parsing, ok/error/ALARM, character-counting (or ping-pong) streaming, real-time `? ! ~ ^X`, homing, jog (`$J=`), probing replies, tool change hook | **real** | Primary v1 target. Never run against real grblHAL hardware yet. |
| `@fab-mill/driver-carvera` | Makera frame codec, mode detection (`echo echo`), text and framed modes, status/halt parsing, line streaming, safety refusals | **real** (sim-tested) | File upload / `play` is not implemented: jobs are streamed line by line with ok flow control, which has not been verified against a real machine. QuickLZ compression is not implemented. |
| `@fab-mill/driver-lpkf` | SMCU4 telegram codec + CRC-32, F1/F2 slots, keep-alive, HPGL-style encoder, `E<n>;` errors | **real** codec / **provisional** dialect | See the LPKF section below. S62 uses provisional ASCII lines. |
| `@fab-mill/bridge` | Hono HTTP + SSE + MCP, sessions, defineTool tools (machine tools are `localOnly` + `destructiveHint`) | **real** | Default `127.0.0.1:4040`. Optional bearer token via `FAB_MILL_TOKEN`. |
| `@fab-mill/client` | Typed HTTP + SSE client | **real** | |
| `apps/cli` | `pcb`, `connect`, `status`, `home`, `jog`, `run` (G-code or Excellon), `bridge`, `sim …` | **real** | One-shot commands; a simulator connection lasts for one command. `pcb` takes `--drill` more than once (PTH + NPTH). `bridge` stays up until SIGINT/SIGTERM. |
| `@fab-mill/pipeline` | File detection (names + Gerber X2 attributes, .zip), CAM → stock placement → simulation | **real** | Shared by `fab-mill pcb` and the web app. |
| `apps/web` | `bun run app`: UI + CAM/simulation API + embedded bridge on `127.0.0.1:4320` | **real** | Viewer, timeline, summary, tool plan, findings, machine panel (simulator by default; TCP/serial only with `--allow-hardware`), G-code download. Tested through the API (Hono `app.request`) and a spawned `bun run app`; the UI was checked in headless Chrome (screenshots in `docs/`). |

## Web app fixes

- Boards are placed on the preset's virtual stock (`placeBoardOnStock`), so isolation depth stays on target and the
  autolevel range only reflects the modelled warp.
- Tool plan with drill-size consolidation and a manual-change fallback instead of `ALARM:70` when a job needs more
  tools than the rack holds.
- G85 routed slots are milled, recorded and drawn.
- `fab-mill bridge` and `bun run app` stay up until SIGINT/SIGTERM.
- `checkClearances` (cam) reports copper gaps narrower than the isolation tool.

Other changes: trace segments carry virtual timestamps and their program line (for the timeline); drill hits carry
their time and depth, and drill plunge statistics cover holes only.

## Findings while building

- **Makera CRC test vector.** A commonly quoted vector gives the "?" status request as
  `86 68 00 04 A1 3F 33 35 55 AA`. Recomputing CRC-16/XMODEM over `00 04 A1 3F` gives **0x3533**, so the correct frame
  is `86 68 00 04 A1 3F 35 33 55 AA`: the quoted CRC bytes are swapped. Its second vector (`version` → `CC A0`) is
  correct and confirms that the CRC is big-endian on the wire. Both vectors are pinned in tests (core, simulator and
  driver-carvera).
- **Example board size.** The A13 Edge.Cuts outline runs from X 50 to 110 and Y −82.3 to −50, so the board is
  **60.0 × 32.3 mm**. CAM moves the outline's lower-left corner to work (0,0).
- **Environment.** On the build machine, Homebrew `node` cannot start because `libsimdjson` is missing, so plain
  `bunx tsc` fails before it typechecks anything. Bun's own runtime works: `bunx --bun tsc --noEmit`, `bun run typecheck`,
  and bunfig `[run] bun = true` for `bun run` scripts.

## Simulator error/alarm extensions

Grbl 1.1 numbering is used wherever Grbl has an equivalent. Simulator-only alarms are `ALARM:70` (ATC: tool not in rack) and
`ALARM:71` (ATC: tool setter did not trigger). `ALARM:10` is the M112 e-stop. In Carvera dialects the alarm text carries the halt reason
(`ALARM:<halt> <text>`, plus `H:` in the status line).

## LPKF: what is provisional

Select `lpkf-s62`, `lpkf-s63`, `lpkf-s64`, `lpkf-s103` or `lpkf-s104` with
`--sim` or in the web machine panel with the LPKF driver. For example, run
`bun run apps/cli/src/index.ts connect --sim lpkf-s103`. The S62 simulator
uses provisional SMCU2 ASCII lines. The other four presets use numbered SMCU4
commands with reset, link sync, OS and RV21 identification. S63 and S64 share
an ID. S64 and S104 IDs remain provisional. See `packages/protocol/src/lpkf.ts`
for profile sources and `packages/driver-lpkf/test/models.test.ts` for a milling job.

The numbered dialect uses zero-based axes, positive-down depths, native AA arcs,
whole thousands of RPM and masked vacuum writes. Status bits, Z setup arguments,
tool selection and physical operation remain unverified. Programs must supply a
suitable work origin and tool offsets. Probing and autolevelling are unsupported.

**Simulator-only.** Every LPKF model refuses TCP and serial connections, even with
`--allow-hardware`. That includes a simulator served over TCP, which can't be told apart from
a machine. To lift this, remove `assertLpkfSimulatorOnly` once these are checked on a real
controller: motion and stop behaviour, controller identity (S63 and S64 share an ID),
cover-open and status replies, and a heartbeat that is required rather than optional.


A machine event, or a stop the controller does not confirm, blocks jobs, manual motion,
spindle start and raw commands until you reconnect. Status, stop, clear and spindle-off
stay available. A cancelled job whose stop is not confirmed is reported as failed.

### Legacy provisional SMCU4 defaults

| Item | Spec label | Implementation |
|---|---|---|
| Telegram layout `#` CRC F1 F2 FLAGS LEN PAYLOAD CR | [C] host→machine, [I] machine→host | Implemented as specified, both directions. |
| CRC-32/ISO-HDLC over F1..PAYLOAD | [C] | Implemented and checked against `CBF43926`. |
| F1/F2 slots 0–9, FLAGS 0x02 = ack | [I] | Implemented. Other flag bits are [U]. The simulator answers a bad CRC with FLAGS 0x04 + `E-2;` (our placeholder). |
| Payload commands separated by `;` | [C] | Implemented. |
| Keep-alive `!KA30000;` | [C] string, [I] meaning | Sent on a timer. |
| Handshake (`IN;` …) | [I]/[U] | `TODO(hardware-verify)`: provisional `IN;` + `!KA30000;`. |
| Reply format, status word `OS` | [U] | `TODO(hardware-verify)`: provisional `OS<bits>;` (busy/head-down/spindle/vacuum/alarm/homed). |
| Positions `!ON axis` | [I] | Provisional `ON<axis>,<steps>;`. |
| Units: steps per mm, speeds µm/s | [I] | 1000 steps/mm by default (configurable); `VS` in µm/s. |
| Vacuum = OUT_3 (`!WR 403,v`) | [C] | Implemented and tested end to end. |
| Spindle on/off and speed | [I] `!EM`, scaling ×1000 [C], command [U] | `TODO(hardware-verify)`: provisional `!SS <rpm×1000>;` + `!EM1;`/`!EM0;`. |
| Tool change | [U] | `TODO(hardware-verify)`: provisional `!TC;` + `!TL <n>;`. |
| Reset pulse (modem line 500 ms, wait 3000 ms) | [C] timing, [I] purpose | Documented only; needs a transport with `setSignals`. |
| Error code table `E<n>;` | [U] | Partial table; unknown codes are passed through. |
| G-code subset | n/a | G0/G1 (with Z mapped to `!ZP`/`PU` and `!ZA`/`PD`), G4, G10, G20/21, G90/91, M3/M5, M6, M7–M9 (vacuum). G38 probing, G32, G28/G30, G92 and G55+ are rejected before anything is sent, so the CAM drill job's surface probe has to be left out for LPKF. |


### Still needs hardware verification

1. Connect and handshake: first telegrams, the real `IN` reply, and any version/identification query.
2. 60 s idle: real keep-alive cadence, and whether the machine also sends keep-alives.
3. Reply telegram layout: F1/F2 semantics, the meaning of FLAGS bits 0x04/0x10/0x20, and NAK/retry behaviour on a bad CRC.
4. Status word (`OS`) bit layout and the `!ON` position reply format.
5. Home / reference (`!IS`), jog ±1 mm X/Y/Z: step resolution (`!RS`) and the real units of `PA`/`!ZA`/`VS`.
6. Vacuum on/off: confirm `!WR 403,1/0` and any acknowledgement.
7. Spindle at 2–3 speeds: the actual command (is it `!EM`?) and where the ×1000 scaling applies.
8. One tool change: magazine command, tool-change position (`!TC`), and the depth-sensor or limiter interaction.
9. A 10-hole drill job: head up/down (`PU`/`PD`) semantics, `!TD` drilling timing, and buffered `MS/ME/AC/AL` segments.
10. Abort: `!ST`/`!CB` behaviour and the error codes emitted.
11. The error-code table: map `E<n>` numbers to text (including timeout 173).
12. The baud rate / FTDI D2XX settings actually in use.
