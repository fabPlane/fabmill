# fabmill architecture

[Back to README](../README.md) · [Developer guide](developer-guide.md) · [Implementation status](../STATUS.md)

fabmill separates the board preparation and simulation pipeline from machine control. It is a TypeScript/Bun workspace, designed so the browser, CLI, remote job server and agent integrations share the same geometry and protocol contracts. Not every simulated feature has been qualified on physical equipment.

![System architecture showing independent board preparation and machine-control paths, shared driver interface and optional hardware boundary](images/architecture.svg)

## 1. Board preparation and preview

`@fab-mill/pipeline` detects the supported top-copper, outline and drill files, including ZIP input. It calls `@fab-mill/cam` to generate isolation paths, drill and slot operations, tool assignments, cutouts and G-code. The pipeline places the board on the selected preset's virtual stock and calls `runGcode` directly in `@fab-mill/simulator`. This is a simulation pass, not USB/serial traffic. The resulting trace, summary, tooling and clearance findings are consumed by the web UI, CLI or job preparation step.

The browser keeps run summaries and traces in memory. Its timeline renders executed simulator motion, while CAM findings separately describe gaps that the selected tool cannot isolate. A simulated `OK` does not mean a board passes electrical testing or that all clearance checks passed. The current file selection is single-sided copper; it does not implement automatic double-sided or multilayer manufacturing.

## 2. Machine control and jobs

There are two distinct paths:

- **Local bridge / CLI.** The web app embeds `@fab-mill/bridge` under `/bridge`; the standalone bridge exposes local HTTP, SSE and MCP, with typed tools shared through `@fab-mill/core`. The CLI can also instantiate drivers directly. The bridge owns a session manager, job runner and event bus. Controllers implement `MachineDriver` and receive a `Transport` for byte I/O, independent of their UI. A simulator transport connects to an emulated firmware protocol; TCP/serial are explicit opt-in alternatives and physical compatibility remains unverified.
- **Remote job server.** `@fab-mill/server` exposes its own authenticated HTTP API, durable job queue and optional local discovery/pairing. It uses the shared preparation pipeline (or directly simulates a G-code upload), then its simulator-only machine session. Jobs survive client disconnects; interrupted jobs are never automatically restarted on reconnection. See [job server](job-server.md) for pairing and permissions. The local bridge and remote job server have different authority boundaries; the remote server does not expose arbitrary controller commands or hardware access.

## 3. Package map

| Package / entry | Responsibility |
| :--- | :--- |
| [`apps/web`](../apps/web) | Local Hono server, browser UI, CAM run API and embedded bridge |
| [`apps/cli`](../apps/cli) | CLI commands, direct driver use and simulator workflows |
| [`packages/pipeline`](../packages/pipeline) | File intake, CAM and stock placement, direct simulation |
| [`packages/cam`](../packages/cam) | Gerber/Excellon parsing, geometry offsets, isolation/drill/outline, clearance checks, G-code generation |
| [`packages/simulator`](../packages/simulator) | Machine presets, kinematics, virtual firmware protocol sessions, trace and summary |
| [`packages/server`](../packages/server) | Remote job lifecycle, simulator-only execution, pairing and authenticated job API |
| [`packages/bridge`](../packages/bridge) | Local HTTP/SSE/MCP tool interface, sessions and job orchestration |
| [`packages/client`](../packages/client) | Typed client for the local bridge |
| [`packages/core`](../packages/core) | Driver and transport contracts, job runner, events, CRC, static safety preflight and tools |
| [`packages/protocol`](../packages/protocol) | Shared schemas for machine and job data, errors, events and tool API |
| [`packages/driver-grbl`](../packages/driver-grbl), [`driver-carvera`](../packages/driver-carvera), [`driver-lpkf`](../packages/driver-lpkf) | Controller-specific protocol translators behind the driver contract |
| [`packages/transport-serial`](../packages/transport-serial) | Virtual, TCP and pluggable serial I/O implementation |

## 4. Verification boundaries

- Current development tests exercise the direct CAM/simulator pipeline and the driver paths against virtual protocols. Simulator geometry is not physical evidence.
- All hardware-facing paths have to be explicitly enabled; serial support requires an appropriate backend. The existing LPKF SMCU4 live dialect is provisional. The new S63 offline classification and replay modules validate captured exchanges but are **not connected to the live driver**. See [virtual protocol evidence](lpkf-s63-virtual-evidence.md).
- `MachineDriver` is the integration seam for a real controller; keep CAM, simulation, job scheduling and the UI independent of proprietary protocol specifics. Consult [adding a driver](developer-guide.md#adding-a-driver) for the contract and tests.
- Prior to machine qualification, confirm motion direction, units, travel constraints, tool calibration, probing, aborts, guard/E-stop behavior and actual cutting/electrical results. No claim of physical validation is implied by passing software tests.

## 5. Run locally

```sh
bun install
bun run app           # browser on loopback, simulator only by default
bun run pcb:example   # generate CAM and simulate via CLI
bun test
bun run typecheck
```

The SVG is editable source in [`docs/images/architecture.svg`](images/architecture.svg). The detailed commands and developer API examples remain in the [developer guide](developer-guide.md).
