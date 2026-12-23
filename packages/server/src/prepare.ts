/**
 * Turns an upload into a checked G-code program: CAM for Gerber sets, then a full pre-flight
 * simulation for every job. This is seconds of pure CPU, so the server runs it in a child process
 * (`fab-mill __prepare`): the parent must stay free to feed the machine and to pause or stop it.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { collectBoardFiles, defaultJobName, runPcbPipeline, type RawFile } from "@fab-mill/pipeline";
import { runGcode, splitGcode, type JobSummary } from "@fab-mill/simulator";

export const PREPARE_COMMAND = "__prepare";
const GCODE_FILE = /\.(gcode|nc|ngc|cnc|tap)$/i;

export interface PreparedJob {
  ok: boolean;
  error?: string;
  name?: string;
  gcode?: string;
  lines?: number;
  estimateSeconds?: number;
  warnings: string[];
}

export const isGcodeFile = (name: string): boolean => GCODE_FILE.test(name);

/** Machine settings, resets and real-time controls do not belong in a job file; homing ($H) may. */
export function forbiddenLine(lines: readonly string[]): string | null {
  const i = lines.findIndex((l) => /^\s*\$(?!H\s*$)/i.test(l) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x80-\uffff?!~]/.test(l.replace(/\(.*?\)|;.*$/g, "")));
  return i < 0 ? null : `line ${i + 1} is a controller command, not G-code: ${JSON.stringify(lines[i]!.trim().slice(0, 40))}`;
}

function simulationProblem(s: JobSummary): string | undefined {
  if (s.ok) return undefined;
  const first = s.alarms[0]?.text ?? s.errors[0]?.text ?? `ended in state ${s.finalState}`;
  return `the pre-flight simulation failed: ${first}`;
}

export function prepareJob(files: RawFile[], preset: string): PreparedJob {
  const gcodeFiles = files.filter((f) => isGcodeFile(f.name));
  if (gcodeFiles.length > 0) {
    if (files.length > 1) return { ok: false, error: "send one G-code file per job", warnings: [] };
    const f = gcodeFiles[0]!;
    const lines = splitGcode(typeof f.data === "string" ? f.data : new TextDecoder().decode(f.data));
    if (lines.length === 0) return { ok: false, error: "the G-code file is empty", warnings: [] };
    const bad = forbiddenLine(lines);
    if (bad) return { ok: false, error: bad, warnings: [] };
    return finish(f.name.replace(GCODE_FILE, ""), lines, runGcode(lines, { preset }).summary, []);
  }
  const set = collectBoardFiles(files);
  if (!set.copper) return { ok: false, error: "no G-code file and no top copper Gerber (F_Cu / .gtl) in the upload", warnings: [] };
  const name = defaultJobName(set.copper.name);
  const r = runPcbPipeline({
    copper: set.copper.text,
    ...(set.edge ? { edge: set.edge.text } : {}),
    drills: set.drills,
    preset,
    name,
  });
  const gaps = r.summary.dfm?.violations ?? 0;
  return finish(name, r.cam.gcode, r.sim.summary, [
    ...set.notes,
    ...r.cam.warnings,
    ...r.placement.notes,
    ...(gaps ? [`${gaps} copper gap(s) are narrower than the isolation tool and will not be isolated`] : []),
  ]);
}

function finish(name: string, lines: string[], sim: JobSummary, warnings: string[]): PreparedJob {
  const problem = simulationProblem(sim);
  return {
    ok: !problem,
    ...(problem ? { error: problem } : {}),
    name,
    gcode: lines.join("\n") + "\n",
    lines: lines.length,
    estimateSeconds: Math.round(sim.time.totalS),
    warnings: [...new Set([...warnings, ...sim.warnings.map((w) => w.text)])].slice(0, 20),
  };
}

/** Child process side: read `<dir>/upload.json`, write `<dir>/prepared.json`. */
export async function runPrepareCommand(dir: string): Promise<void> {
  const upload = JSON.parse(await readFile(join(dir, "upload.json"), "utf8")) as { preset: string; files: { name: string; base64: string }[] };
  let result: PreparedJob;
  try {
    result = prepareJob(
      upload.files.map((f) => ({ name: f.name, data: new Uint8Array(Buffer.from(f.base64, "base64")) })),
      upload.preset,
    );
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e), warnings: [] };
  }
  await writeFile(join(dir, "prepared.json"), JSON.stringify(result), { mode: 0o600 });
}

/** How to start this same program again: a compiled binary runs itself, a bundle needs Bun. */
export function selfCommand(): string[] {
  const compiled = !/^bun(\.exe)?$/.test(process.execPath.split(/[\\/]/).pop() ?? "");
  return compiled ? [process.execPath] : [process.execPath, Bun.main];
}

export type Prepare = (dir: string, files: RawFile[], preset: string, signal: AbortSignal) => Promise<PreparedJob>;

/** Parent side: run the preparation in a child process, bounded in time. */
export function prepareInChild(command: string[] = selfCommand(), timeoutMs = 5 * 60_000): Prepare {
  return async (dir, files, preset, signal) => {
    const encoded = files.map((f) => ({ name: f.name, base64: Buffer.from(f.data as Uint8Array).toString("base64") }));
    await writeFile(join(dir, "upload.json"), JSON.stringify({ preset, files: encoded }), { mode: 0o600 });
    const child = Bun.spawn([...command, PREPARE_COMMAND, dir], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const kill = () => child.kill("SIGKILL");
    const timer = setTimeout(kill, timeoutMs);
    signal.addEventListener("abort", kill, { once: true });
    if (signal.aborted) kill();
    try {
      const code = await child.exited;
      if (signal.aborted) return { ok: false, error: "cancelled", warnings: [] };
      if (code !== 0) return { ok: false, error: "preparing the job crashed or took too long", warnings: [] };
      return JSON.parse(await readFile(join(dir, "prepared.json"), "utf8")) as PreparedJob;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
    }
  };
}
