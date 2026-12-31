# fab_mill

**Mill your own PCBs, from Gerbers to finished copper, with control software you can read, test and extend.**

fab_mill is a TypeScript/Bun toolkit for desktop CNC PCB milling. It takes Gerber + Excellon files, generates
isolation, drill and outline toolpaths, auto-levels against the warp of a real board, and drives the machine through a
common driver interface. Every byte it would send to a machine can first be sent to a physics-level simulator, which
draws you a picture of the result.

![Simulated isolation, drill and outline job on the sample board](docs/images/sample-pcb-trace.svg)

<sub>This is a real simulator trace, not a mock-up. It is `examples/sample-board` run through `fab-mill pcb` with the
`fabmill-v1` preset: isolation passes (blue), drill hits (red), board outline with tabs (amber), the probed autolevel
grid (heat map) and rapids (dashed). Regenerate it with `bun run docs:images`.</sub>

## Install

```sh
curl -fsSL https://github.com/fabPlane/fabmill/releases/latest/download/install.sh | sh
fab-mill                             # → http://127.0.0.1:4320
fab-mill --version
```

The installer picks the native build for macOS (Apple silicon) or Linux (x64, arm64), checks it against the
release's `SHA256SUMS`, unpacks it to `~/.fab-mill/versions/<version>` and writes a `fab-mill` launcher to
`~/.local/bin`. Other platforms get the portable build, which needs [Bun](https://bun.sh). Pin a version with
`FAB_MILL_VERSION=v0.1.1`, or change the paths with `FAB_MILL_HOME` and `FAB_MILL_BIN_DIR`. Re-run it to upgrade.
You can also download an archive from [Releases](https://github.com/fabPlane/fabmill/releases), extract it and run
`./fab-mill`.

## Job server

```sh
fab-mill service install --name "Workshop mill"
```

runs fab_mill in the background as a kind of print server: fabDesk on another computer sends it jobs and watches them over
the network. It drives the simulator only for now. To have OpenClaw set it up, run
`openclaw skills install git:fabPlane/fabmill`. See [docs/job-server.md](docs/job-server.md).

## Web app

```sh
bun install
bun run app                          # → http://127.0.0.1:4320  (PORT=… or --port … to change)
bun run app --samples ~/boards/my-board   # add a local board folder to the sample list
```

One command starts the local web app: the UI, the CAM + simulation API and the fab_mill bridge (HTTP + SSE + MCP)
embedded under `/bridge`. It stays up until Ctrl+C / SIGTERM.

![fab_mill web app with an example board loaded](docs/web-gui.png)

- **Board input.** Drop Gerber + drill files, a whole folder or a `.zip` onto the page (or use *Choose files* /
  *Choose folder*), or click a sample. Files are recognised by name and Gerber attributes: top copper, Edge.Cuts, PTH and
  NPTH drills (merged into one job); other layers are listed as ignored. Pick the machine preset (`fabmill-v1`,
  `carvera-c1`, `lpkf-s63`) and the main CAM settings; changes re-run CAM + simulation.
- **Toolpath viewer.** Zoom (wheel, +/−), pan (drag), *Fit* / *Reset*. Layers: virtual stock, board outline, copper,
  isolation paths, PTH and NPTH drills, routed G85 slots, outline cutout, tabs, autolevel probe grid (coloured by
  height), rapids, clearance findings and the tool head; each tool can be hidden too. Everything drawn is the
  simulator's executed trace, not the CAM's intent.
- **Timeline.** Play/pause (space), scrub, speed 1×–3000×; shows the active tool, operation, machine X/Y/Z, work X/Y and
  the G-code block being executed. Tool changes are ticks on the scrubber (manual changes in amber).
- **Summary / Tool plan / Findings.** Estimated job time, board and stock size, depth statistics (isolation
  target/min/max, drill, slot and cutout depth, autolevel Z range vs the warp model), time by activity, the tool plan
  against the ATC rack (ATC slot vs consolidated vs manual), simulation errors/alarms/warnings, CAM notes and the
  clearance/DFM findings (click one to zoom to it).
- **Machine panel.** Connect a simulator session through the embedded bridge (grbl, carvera or lpkf driver), home, jog
  X/Y/Z with a step size, live status, run the generated job, hold/resume/abort, and a live SSE event log. TCP / serial
  hardware connections only appear when the app is started with `--allow-hardware`.
- **⤓ G-code** downloads the generated `.gcode`.

URL parameters make views linkable: `?sample=a13-2l`, `?dir=<local folder>`, `&preset=lpkf-s63`,
`&tab=tools|findings|machine`, `&t=0.5` (timeline position), `&finding=0`, `&connect=1&home=1&run=1`.
`bun run scripts/screenshot-web.ts --dir <board folder> --out docs` drives headless Chrome over the DevTools protocol to
capture the screenshots below.

| Tool plan (10-slot rack) | Clearance findings |
|---|---|
| ![](docs/web-gui-toolplan.png) | ![](docs/web-gui-findings.png) |
| **Playback at 93 % (drilling)** | **Machine panel running the job on the simulator** |
| ![](docs/web-gui-playback.png) | ![](docs/web-gui-machine.png) |

The same board on `lpkf-s63` (15-slot rack): [docs/web-gui-lpkf.png](docs/web-gui-lpkf.png).

## Features

- **Gerber → G-code CAM.** An RS-274X parser (apertures, aperture macros, regions, arcs, polarity, step-repeat) and an
  Excellon parser (metric + inch, LZ/TZ). Multi-pass isolation with polygon union and offset, drills grouped by tool,
  G85 routed slots milled linearly in step-down passes, PTH + NPTH files merged, and an outline cut with holding tabs.
- **Tool plan for the machine's rack.** Drill sizes are consolidated (neighbouring sizes, larger bit, ≤ 0.2 mm
  oversize) to fit the ATC rack; anything that still doesn't fit becomes a manual tool change (flagged `MANUAL` in the
  program header, the simulator pauses for the operator) instead of an `ALARM:70`.
- **Clearance / DFM check.** Copper gaps narrower than the isolation tool are reported with location and size (they
  cannot be isolated), in the CLI, `summary.json` and the web app.
- **Board placement.** The board is placed on the preset's virtual stock (centred when the default origin would hang
  over the edge; the stock grows when the board is bigger), so probing and depth accounting see copper, not the bed.
- **Autolevel.** A probe-grid program (`G32`) and bilinear height-map compensation, tested against a simulated warped
  1.6 mm board with 80 µm of bow.
- **A simulator that behaves like a machine.** Trapezoidal acceleration with junction-deviation look-ahead, soft and hard
  limits, alarms, homing, spindle spin-up, feed hold, an ATC with tool-setter TLO, probing, and Grbl/grblHAL,
  Carvera text/binary and LPKF SMCU4 wire protocols. It runs at 1000× real time and writes an SVG trace and a JSON summary.
- **Drivers behind one interface.** Grbl/grblHAL (the primary target), Makera Carvera (text and framed binary), and LPKF
  ProtoMat S-series (SMCU4 framing is real; the command dialect is provisional).
- **Safe by default.** Programs are checked against soft limits *before* the first byte is sent. Real hardware needs an
  explicit `--allow-hardware`. Every long operation accepts an `AbortSignal`. Errors are structured `ToolError`s.
- **Agent-ready bridge.** A local HTTP + SSE + MCP server (Hono). Every tool is defined once with zod (`defineTool`) and
  exposed to REST, MCP and the typed `@fab-mill/client` from that one definition.
- **Independent implementation.** No vendor code, binaries or firmware. Vendor dialects are written from public
  interface behaviour and are marked provisional where unverified.

## Quick start

```sh
bun install
bun test                       # whole workspace, simulator-only, no hardware
bun run typecheck              # = bunx --bun tsc --noEmit

# The core pipeline: the real 2-layer board in examples/a13-2l → CAM → G-code → simulator → SVG + summary
bun run apps/cli/src/index.ts pcb \
  --copper examples/a13-2l/REVH_MAIN_A13_2L-F_Cu.gtl \
  --edge   examples/a13-2l/REVH_MAIN_A13_2L-Edge_Cuts.gm1 \
  --drill  examples/a13-2l/REVH_MAIN_A13_2L.drl \
  --preset fabmill-v1 --out traces/a13
# (shortcut: bun run pcb:example)
```

This writes `traces/a13/job.gcode`, `trace.svg` and `summary.json` (add `--png` for a PNG as well) and prints a
summary like this (abridged):

```
fab_mill pcb — REVH_MAIN_A13_2L
  board        60.00 × 32.30 mm (Gerber offset 50, -82.3 → work 0,0)
  CAM          60 copper polygons → 100 isolation paths (1469 mm), 8 drill hits in 1 tool(s) [T2 ⌀0.3×8], outline 188 mm/pass, 5363 G-code lines (63 ms)
  simulator    fabmill-v1, warped stock (0.08 mm peak-to-peak), 143 ms real time
  result       OK (final state Idle, 5363/5363 lines)
  bounds check cuts within board ± 0.5 mm tool radius: yes
  sim time     14 min 32 s total
  tool changes 3  (T1 TLO 1.234, T2 TLO 2.871, T3 TLO 0.652)
  tool         T1 isolation V-bit 0.2mm ⌀0.2 · 1469 mm cut · depth 50.1 µm mean [49.4…50.2] σ 0.1 µm · surface varied 22 µm
  autolevel    7×5 grid (9.67 × 7.58 mm), measured surface range 21 µm, compensation on
  errors       0
  alarms       0
```

Here is that trace, rendered by the same code:

![Simulated trace of the A13 2-layer board](docs/images/a13-trace.svg)

## Architecture

```
            ┌───────────────┐     ┌──────────────────┐      ┌────────────────────┐
 Gerber ──▶ │ @fab-mill/cam │──▶  │ Job / G-code     │──┬─▶ │ @fab-mill/simulator│──▶ trace.svg
 Excellon   └───────────────┘     │ (@fab-mill/      │  │   │  (virtual machine) │    summary.json
                                  │   protocol)      │  │   └─────────▲──────────┘
                                  └──────────────────┘  │             │ virtual / TCP transport
   apps/cli ───────────┐                                │             │
   fabDesk / agents ─▶ @fab-mill/bridge ─▶ @fab-mill/core (DriverRegistry, JobRunner, safety, EventBus)
   @fab-mill/client ◀─ HTTP + SSE + MCP        │
                                               ▼
                         driver-grbl · driver-carvera · driver-lpkf   (MachineDriver)
                                               │
                                               ▼
                         @fab-mill/transport-serial (virtual · TCP · serial)  ──▶  real machine
```

| Package | Role |
|---|---|
| `@fab-mill/protocol` | zod/v4 schemas shared by everything: machine info/status, jobs, events, bridge API |
| `@fab-mill/core` | `MachineDriver`/`Transport` contracts, `ToolError`, CRCs, G-code analysis, soft-limit preflight, `defineTool`, `JobRunner`, `EventBus` |
| `@fab-mill/simulator` | Virtual machine + protocol sessions, TCP server, REPL, trace/SVG/summary |
| `@fab-mill/transport-serial` | Virtual, TCP and serial transports (native serial is pluggable, see STATUS.md) |
| `@fab-mill/driver-grbl` | Grbl 1.1 / grblHAL |
| `@fab-mill/driver-carvera` | Makera Carvera (text + framed binary) |
| `@fab-mill/driver-lpkf` | LPKF ProtoMat S62, S63, S64, S103 and S104 ([provisional protocols](STATUS.md#lpkf-what-is-provisional)) |
| `@fab-mill/cam` | Gerber/Excellon parsing, toolpaths, G85 slots, tool plan, clearance check, autolevel, G-code emission |
| `@fab-mill/pipeline` | Board file detection (+ .zip), CAM → stock placement → simulation, shared by the CLI and web app |
| `@fab-mill/bridge` | Local HTTP/SSE/MCP server |
| `@fab-mill/client` | Typed client for the bridge |
| `apps/cli` | `fab-mill` command line |
| `apps/web` | Local web app (`bun run app`): UI, CAM/simulation API, embedded bridge |

See [STATUS.md](STATUS.md) for what is real, stubbed or provisional.

## The driver interface

```ts
export interface MachineDriver {
  readonly id: string;
  readonly transport: Transport;
  readonly info: MachineInfo | null;
  connect(opts?: { signal?: AbortSignal }): Promise<MachineInfo>;
  disconnect(): Promise<void>;
  capabilities(): Capabilities;
  status(): Promise<MachineStatus>;
  home(): Promise<void>;
  unlock(): Promise<void>;
  jog(req: JogRequest): Promise<void>;
  setWorkOrigin(axes: Partial<Vec3>): Promise<void>;
  toolChange(tool: number): Promise<void>;
  spindle(rpm: number): Promise<void>;
  setOutput(name: OutputName, on: boolean): Promise<void>;
  sendCommand(line: string): Promise<string[]>;
  runProgram(lines: string[], opts?: RunOptions): Promise<JobResult>; // soft-limit preflight, AbortSignal, progress
  runJob(job: Job, opts?: RunOptions): Promise<JobResult>;
  feedHold(): Promise<void>;
  resume(): Promise<void>;
  abort(): Promise<void>;
  onEvent(listener: (e: DriverEvent) => void): () => void;
}
```

Drivers only see a `Transport` (bytes in, bytes out), so the same driver runs against the simulator, a TCP socket or a
serial port.

## Adding a driver

1. **Create the package.** Make `packages/driver-<name>/` with a `package.json` (`"name": "@fab-mill/driver-<name>"`,
   `"main": "src/index.ts"`, dependencies `@fab-mill/core` and `@fab-mill/protocol` as `workspace:*`). Run `bun install`.
2. **Implement `MachineDriver`.** Extending `BaseDriver` from `@fab-mill/core` gives you events, info caching and
   `runJob` (through `jobToGcode`). In `runProgram`, call `assertProgramWithinLimits(lines, caps)` before sending
   anything, check `throwIfAborted(opts.signal)` between lines, and throw `ToolError`s with a code.
3. **Export a factory.**
   ```ts
   export const myDriver: DriverFactory<MyOptions> = {
     id: "my", name: "My controller", description: "…", protocols: ["my-wire"],
     provisional: true, // if any of the protocol is unverified
     create: (transport, options) => new MyDriver(transport, options ?? {}),
   };
   ```
4. **Teach the simulator your wire protocol** if it doesn't speak it yet. Add a session class in
   `packages/simulator/src/protocols/` (see `grbl.ts`) and register it in `SIM_PROTOCOLS`.
5. **Write an end-to-end test** against `createSimulator({ preset }).connect("<protocol>")`. At minimum it should cover
   connect, home, a short program, a soft-limit rejection and an abort.
6. **Register it** in `apps/cli/src/registry.ts` and `packages/bridge/src/registry.ts`. Then
   `fab-mill connect --driver my` and the bridge's `connect` tool can use it.
7. **Document it** in `STATUS.md`, labelling every protocol fact [C]onfirmed, [I]nferred or [U]nknown.

## Running things

### Simulator

```sh
bun run sim:sample                                          # simulate examples/sample-pcb-job.gcode → traces/sample
bun run packages/simulator/src/cli.ts run job.gcode --preset carvera-c1 --out traces/job
bun run packages/simulator/src/cli.ts repl --protocol grblhal   # type G-code, `?` for status
bun run packages/simulator/src/cli.ts serve --port 2222 --protocol makera   # TCP like a real Carvera
bun run packages/simulator/src/cli.ts presets                   # fabmill-v1, carvera-c1, lpkf-s63
```

In code:

```ts
import { createSimulator, runGcode } from "@fab-mill/simulator";
const sim = createSimulator({ preset: "fabmill-v1" });
const { transport } = sim.connect("grblhal");        // hand this to any driver
const result = runGcode(lines, { preset: "fabmill-v1" }); // or run a program directly → { summary, svg }
```

### CLI

```sh
alias fab-mill="bun run apps/cli/src/index.ts"
fab-mill pcb --copper F_Cu.gtl --edge Edge_Cuts.gm1 --drill board-PTH.drl --drill board-NPTH.drl --out traces/board --png
fab-mill drivers
fab-mill status --driver grbl                     # uses the built-in simulator by default
fab-mill run examples/sample-pcb-job.gcode --driver grbl --out traces/run
fab-mill run examples/sample-board/sample.drl --driver carvera --protocol makera   # Excellon → drill job
fab-mill status --driver grbl --serial /dev/tty.usbmodem1 --allow-hardware   # real machine (needs a serial backend)
```

### Bridge

```sh
bun run bridge                        # HTTP + SSE + MCP on http://127.0.0.1:4040 (runs until Ctrl+C / SIGTERM)
bun run apps/cli/src/index.ts bridge --stdio     # MCP over stdio for agent hosts
```

```ts
import { createClient } from "@fab-mill/client";
const fab = createClient({ baseUrl: "http://127.0.0.1:4040" });
```

The bridge binds to `127.0.0.1` by default. Machine-moving tools are marked `localOnly`, and the bridge refuses them
from non-loopback callers.

## Release artifacts

`bun run build:release` packages the web app (UI + API + embedded bridge) into self-contained
archives under `dist/release/` and smoke-tests each one (extract to a temp dir, start on a random
port from an unrelated working directory, check `/` and `/bridge/health`, stop with SIGTERM):

- `fab-mill-<os>-<arch>.tar.gz`: a `bun build --compile` executable for the host platform
- `fab-mill-portable.tar.gz`: one bundled `fab-mill.js`, run with `bun fab-mill.js --port <port> --host 127.0.0.1`

Each archive holds its entry, the example boards and an `addon.json` (version, target, entry,
sha256, run command). The browser client is bundled at build time and embedded in the entry, so
nothing is read from the repo at runtime. `bun scripts/build-release.ts manifest --dir <dir> --tag <tag>`
writes the combined `manifest.json`. Pushing a `v*` tag runs `.github/workflows/release.yml`,
which builds `darwin-arm64`, `linux-x64`, `linux-arm64` and `portable` on GitHub-hosted runners and
publishes them with `manifest.json`, `SHA256SUMS` and `install.sh` as a GitHub Release.

To cut a release, tag `main` and push the tag. The archives take their version from the tag:

```sh
git tag -a v0.1.1 -m "fab_mill v0.1.1" && git push origin v0.1.1
```

A second workflow runs on pull requests and `main` (`.github/workflows/ci.yml`): typecheck, tests, building and
smoke-testing the archives, and installing them with `install.sh`.

## Repository layout

```
apps/cli/                 fab-mill command line
apps/web/                 local web app (src/app.ts server, src/client/ browser UI)
packages/*                workspace packages (above)
examples/a13-2l/     real 2-layer board (Gerber + Excellon), the CORE end-to-end fixture
examples/sample-board/    small hand-written board used for docs and tests
docs/                     images and screenshots
hardware/                 fabPlane mill v1 BOM
scripts/                  render-docs-images.ts, screenshot-web.ts
```

## Safety note

A mill can hurt you. The simulator and the soft-limit preflight catch a lot, but they don't replace E-stop wiring,
hold-downs and attention. Drivers marked *provisional* have never talked to real hardware.

## Trademarks

LPKF, ProtoMat, Makera, Carvera, Grbl and other names are trademarks of their owners and are used only to describe
compatibility. fab_mill is not affiliated with or endorsed by any of them.

## License

MIT. See [LICENSE](LICENSE).
