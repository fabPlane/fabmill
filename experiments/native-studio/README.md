# fabmill native CNC studio (experiment)

A macOS desktop frontend built in Blood v0.0.29 with the official GPU-backed
`pkg/ui` and native file dialogs (`ui.desktop`). The existing fabmill web app
remains unchanged for browser/remote use. **Not a replacement for the CAM engine
or real machine controller. This experiment is simulation-only.**

![Headless image from the actual native studio renderer, A13 sample](native-studio.png)

## Run on a Mac

1. Use the verified [Blood v0.0.29 compiler release](https://github.com/anomalyco/blood/releases/tag/v0.0.29)
   and source checkout at tag v0.0.29, commit
   `e81cbcb1b714fe58b5f7105029795fb684385674`. The official macOS arm64
   archive SHA-256 is `f9d08c66232ecf20ac9b57653e9556fd1f21e956e72cae2ba7cf829e303e7e86`.
   Set `FABMILL_BLOOD_RELEASE_DIR` to the extracted release and `FABMILL_BLOOD_SDK_DIR` to the checkout.
   The checked build script uses an isolated package copy and does not update
   any globally installed toolchain.
2. Start the existing fabmill server **without** `--allow-hardware`. From the
   repository root, after normal dependencies are installed:
   ```sh
   bun run app --port 4378 --host 127.0.0.1
   ```
   Or start the released fabmill executable with those arguments. The browser UI
   is at http://127.0.0.1:4378/ and stays usable independently.
3. From this experiment directory:
   ```sh
   ./build.sh check
   ./build.sh test
   ./build.sh build
   ./package-mac.sh
   open "fabmill Studio.app"
   ```
4. Choose a sample or native Gerber folder. The backend runs CAM and simulation,
   and the native client draws the actual binary trace. Scrub or Play to inspect
   it. On the Machine tab Connect, Home, and Run job to execute the very same
   generated program in a separate virtual CNC session.

For the screenshot, with the loopback server already running:
```sh
FABMILL_CAPTURE=1 ./fabmill-studio
```
This uses an actual offscreen Metal window and saves `native-studio.png` from
the public A13 fixture, without opening any machine connection.

## Architecture

```mermaid
flowchart LR
  N["Native Mac: Blood pkg/ui"] -->|"loopback HTTP JSON + binary trace"| B["Existing fabmill CAM and simulator server"]
  W["Existing browser UI / remote clients"] -->|"existing HTTP + SSE"| B
  B --> C["Shared Gerber / Excellon → CAM → G-code"]
  B --> S["Shared simulated CNC bridge"]
```

The native UI has its own playback/selection state, and creates its own simulator
session via existing bridge tools. Only the fixed loopback origin is used;
a transport other than simulator is explicitly rejected and no hardware
transport is exposed. The native client uses Blood HTTP in cleartext only to
the local server; TLS is disabled rather than enabling experimental TLS.
Do not expose this loopback server to the network for this experiment.
The existing production remote topology and permissions are unchanged.

## Evidence and limits

- Blood v0.0.29 check, build and five focused tests passed on arm64 macOS.
- Native A13 (60 × 32.3 mm): 5,445 executed segments, 5,363 G-code lines, 14:31
  simulated job, three clearance violations (0.100 / 0.122 / 0.149 mm) and 56
  marginal findings. Actual virtual CNC job completed, machine returned idle.
  Tool plan and findings shown in app; timeline progressed using the native controls.
- The native folder chooser loaded the repository sample board (40 × 25 mm,
  6:43 simulator time), and native Save G-code exported a 1,252-line file.
- Screenshot is of the app itself, rendered by the pinned GPU toolkit, not a mockup.
  The ~2.2 MB executable is a frontend only; existing Bun backend must run, so
  it is not an end-to-end memory or speed claim.
- Current native screen draws copper contours over a board fill, not filled
  copper islands; viewer only uses top copper like current CAM. Full editable
  CAM options, 3D material removal, live SSE event log, multi-machine job queue,
  support for other platforms, performance at high segment counts and
  native whole-backend port remain follow-up work.
- Synchronous bounded local HTTP requests and repainting many strokes are
  acceptable for the experiment, not yet optimized. The link stays loopback
  and no real machine is connected or validated. Treat DFM warnings separately
  from simulation status; never use this experiment to authorize manufacturing.
