# fabmill

**Plan, simulate and inspect PCB milling before cutting copper.**

An open-source CAM studio and machine-control toolkit for desktop CNC PCB mills, built by [fabPlane](https://fabplane.com/). Drop in your Gerbers and drill files, generate toolpaths, find manufacturability problems, and watch the job on a virtual mill before committing to a physical run.

[Get started](#get-started) · [Features](#features) · [Machine support](#machine-support) · [Architecture](docs/architecture.md) · [Developer guide](docs/developer-guide.md)

![fabmill PCB mill studio showing executed isolation paths, probe grid, drill hits, outline and job summary](docs/web-gui.png)

*Actual fabmill screenshot: the bundled A13 board, 60 × 32.3 mm. The simulator estimates a 14 min 32 s job with three tool changes. The separate CAM findings identify three copper gaps narrower than the selected tool.*

## Get started

**Try it without a mill.** The app runs locally with its built-in simulator, so you can explore an included board or import your own design.

Install a [release](https://github.com/fabPlane/fabmill/releases):

```sh
curl -fsSL https://github.com/fabPlane/fabmill/releases/latest/download/install.sh | sh
fab-mill
```

Open **http://127.0.0.1:4320** in your browser. The installer selects a native build for macOS (Apple silicon) or Linux (x64 or arm64), or a portable build requiring [Bun](https://bun.sh). Archives are checked against release checksums.

Prefer working from source?

```sh
git clone https://github.com/fabPlane/fabmill.git
cd fabmill
bun install
bun run app
```

Choose the **A13 2L** sample or drop your Gerber and Excellon files, select a machine preset, then run CAM + simulation.

## Features

### Generate and inspect PCB toolpaths

Generate multi-pass copper isolation, drilled holes, selected routed slots and outline cutouts with holding tabs. Adjust tool diameter, cut depth, pass count, and autolevel settings, then rerun the calculation. Download the generated G-code for inspection.

The viewer shows the simulator's executed paths, not just the intended toolpath. Scrub the timeline to inspect the active tool, operation, machine coordinates and G-code block.

![fabmill timeline showing the tool head during simulated outline cutting](docs/web-gui-playback.png)

### Find issues before you cut

A successful simulated run does not mean a board is electrically manufacturable. The clearance check flags copper gaps smaller than the tool, so you can locate the problem and revise the design or machining settings. Review the simulated cutting depths, tool changes and estimated operation times.

![fabmill clearance findings zoomed to a 0.100 mm copper gap against a 0.2 mm tool](docs/web-gui-findings.png)

### Plan your tooling and run the virtual machine

See which bits fit the preset's automatic tool changer and which require a manual change. Connect to a simulated controller, watch its status, home and jog, and run, pause, resume or abort a job. The browser shows the simulator's position and live progress.

| Machine-aware tool plan | Live simulator control |
| :--- | :--- |
| ![Automatic tool changer assignments for the sample board](docs/web-gui-toolplan.png) | ![Simulated mill running a job, with machine status and controls visible](docs/web-gui-machine.png) |

### Use fabmill from the command line, fabDesk or an agent

- **CLI:** convert supported Gerbers and drills to G-code and simulator artifacts, without opening a browser.
- **Job server:** queue and watch simulated jobs from fabDesk on another computer. Jobs are prepared and simulated before execution, with explicit handling of interrupted jobs. [Set up the job server](docs/job-server.md).
- **Agent integration:** reuse the local HTTP, SSE and MCP bridge and typed client to inspect and control simulator sessions via structured tools.

```sh
fab-mill service install --name "Workshop mill"
```

The remote job server is simulator-only today. Real machines require a separately qualified driver, an appropriate serial/TCP backend, and physical safety checks.

## Machine support

| Controller / preset | Current state |
| :--- | :--- |
| fabPlane mill v1 / Grbl / grblHAL | Primary target, simulator-tested driver and preset |
| Makera Carvera | Simulator-tested text and framed-binary driver; hardware compatibility unverified |
| LPKF ProtoMat S-series (SMCU4) | Provisional driver; CircuitPro host framing and numbered reply sequence verified offline against a virtual S63. Not a physical-machine qualification. |

See [implementation status](STATUS.md) and [S63 protocol evidence](docs/lpkf-s63-virtual-evidence.md) for confirmed capabilities, assumptions and missing physical validation. The current CAM flow uses top copper, board outline and PTH/NPTH drill inputs; bottom and inner copper layers are not automatically processed as a multilayer board. Plating and lamination are not implemented.

## Architecture

The same CAM pipeline powers the browser, CLI and job server. Controller-specific drivers sit behind a shared `MachineDriver` and transport interface, with simulation isolated from optional hardware access.

[![fabmill architecture: file preparation and simulation, then driver and transport boundaries](docs/images/architecture.svg)](docs/architecture.md)

[Read the architecture guide](docs/architecture.md) for system boundaries, package relationships and where to add new drivers. See the [developer guide](docs/developer-guide.md) for CLI examples, API usage, tests and release builds.

## Development

```sh
bun install
bun test
bun run typecheck
bun run pcb:example
```

The example command creates `traces/a13/job.gcode`, `summary.json` and `trace.svg`. All current tests use simulation, virtual transport or local test servers; hardware is not required.

[![Rendered simulator trace for the included example board](docs/images/a13-trace.svg)](docs/developer-guide.md#quick-start)

## Safety and license

fabmill remains a development-stage project. Real-hardware connections are disabled by default in the web app and a simulator result is not proof of electrical continuity, mechanical accuracy, or safe machine operation. Verify workholding, travel limits, spindle/tool settings and E-stop hardware independently. Do not use provisional drivers on physical equipment without qualification.

MIT licensed. [License](LICENSE). Product names are used to identify intended compatibility; fabmill is not affiliated with or endorsed by their owners.
