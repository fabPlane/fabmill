/**
 * Regenerate the README images from the real pipeline:
 *   bun run docs:images
 * Runs `fab-mill pcb` on the sample board and on the A13 example board, then copies each
 * trace.svg / trace.png into docs/images/.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { pcbCommand } from "../apps/cli/src/pcb";

const jobs = [
  {
    out: "traces/sample-board",
    image: "docs/images/sample-pcb-trace",
    flags: {
      copper: "examples/sample-board/sample-F_Cu.gbr",
      edge: "examples/sample-board/sample-Edge_Cuts.gbr",
      drill: "examples/sample-board/sample.drl",
      name: "fab_mill sample board",
    },
  },
  {
    out: "traces/a13",
    image: "docs/images/a13-trace",
    flags: {
      copper: "examples/a13-2l/REVH_MAIN_A13_2L-F_Cu.gtl",
      edge: "examples/a13-2l/REVH_MAIN_A13_2L-Edge_Cuts.gm1",
      drill: "examples/a13-2l/REVH_MAIN_A13_2L.drl",
      name: "A13 2L",
    },
  },
];

mkdirSync("docs/images", { recursive: true });
for (const j of jobs) {
  const code = await pcbCommand({ ...j.flags, preset: "fabmill-v1", out: j.out, png: true });
  if (code !== 0) throw new Error(`pcb failed for ${j.flags.name}`);
  copyFileSync(`${j.out}/trace.svg`, `${j.image}.svg`);
  if (existsSync(`${j.out}/trace.png`)) copyFileSync(`${j.out}/trace.png`, `${j.image}.png`);
  console.log(`→ ${j.image}.svg${existsSync(`${j.out}/trace.png`) ? " + .png" : ""}\n`);
}
