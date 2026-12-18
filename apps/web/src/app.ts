/**
 * The fab_mill web app server: a Hono app serving the browser UI, the CAM/simulation API and the
 * fab_mill bridge (HTTP + SSE + MCP) embedded under /bridge, so the machine panel works out of the
 * box with one process.
 *
 *   GET  /                         UI (index.html, app.js, app.css)
 *   GET  /api/health               { ok, version, bridge, allowHardware }
 *   GET  /api/presets              machine presets (ATC slots, travel, stock)
 *   GET  /api/samples              bundled example boards (+ extra sample folders)
 *   POST /api/run                  multipart (files[], preset, options) or JSON { sample | dir, preset, options }
 *   GET  /api/runs/:id             run view model (JSON)
 *   GET  /api/runs/:id/trace.bin   executed moves, Float32 × 11 per segment
 *   GET  /api/runs/:id/job.gcode   generated G-code (download)
 *   GET  /api/runs/:id/trace.svg   simulator trace render
 *   *    /bridge/*                 the bridge (tools, events SSE, sessions, MCP)
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createBridge, isAllowedOrigin, isLoopbackAddress, type Bridge } from "@fab-mill/bridge";
import type { PcbCamOptionsInput } from "@fab-mill/cam";
import { collectBoardFiles, defaultJobName, runPcbPipeline, type RawFile } from "@fab-mill/pipeline";
import { listPresets } from "@fab-mill/simulator";
import { Hono, type Context } from "hono";
import { buildRunView, safeName, type RunView } from "./view";

export const WEB_VERSION = "0.1.0";

export interface WebAppOptions {
  /** Expose TCP/serial connections in the machine panel (default false: simulator only). */
  allowHardware?: boolean;
  /** Extra sample board folders shown next to the bundled examples. */
  sampleDirs?: string[];
  /** Bring your own bridge (tests); default: an embedded one. */
  bridge?: Bridge;
  /** Keep at most this many runs in memory (default 8). */
  maxRuns?: number;
  /** Pre-built client bundle (tests and release builds skip the runtime build). */
  client?: ClientAssets;
  /**
   * Folder holding the bundled example boards (`a13-2l/`, `sample-board/`). Default: the
   * FAB_MILL_EXAMPLES_DIR env var, then the repo's `examples/`.
   */
  examplesDir?: string;
}

export interface ClientAssets {
  html: string;
  js: string;
  css: string;
}

export interface WebEnv {
  Bindings: { remoteAddress?: string };
}

interface StoredRun {
  view: RunView;
  trace: Float32Array;
  gcode: string;
  svg: string;
}

export interface Sample {
  id: string;
  name: string;
  description: string;
  dir: string;
  files: string[];
}

const REPO_EXAMPLES = resolve(import.meta.dir, "../../../examples");
const BUILTIN_SAMPLES: Array<Omit<Sample, "files" | "dir"> & { folder: string }> = [
  {
    id: "a13-2l",
    name: "A13 2L",
    description: "2-layer USB hub / FFC board, 60 × 32.3 mm (top copper, outline, drills)",
    folder: "a13-2l",
  },
  {
    id: "sample-board",
    name: "Sample board",
    description: "Small synthetic test board",
    folder: "sample-board",
  },
];

/** Where the bundled example boards live: explicit option, FAB_MILL_EXAMPLES_DIR, else the repo. */
export function resolveExamplesDir(explicit?: string, env: Record<string, string | undefined> = process.env): string {
  return resolve(explicit ?? (env.FAB_MILL_EXAMPLES_DIR || REPO_EXAMPLES));
}

export interface WebApp {
  app: Hono<WebEnv>;
  bridge: Bridge;
  close(): Promise<void>;
}

const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

export async function listSamples(extraDirs: readonly string[] = [], examplesDir?: string): Promise<Sample[]> {
  const out: Sample[] = [];
  const root = resolveExamplesDir(examplesDir);
  const builtins = BUILTIN_SAMPLES.map(({ folder, ...s }) => ({ ...s, dir: join(root, folder) }));
  const extras = extraDirs.map((d) => {
    const dir = resolve(expandHome(d));
    return { id: safeName(basename(dir)).toLowerCase(), name: basename(dir), description: `local folder ${dir}`, dir };
  });
  for (const s of [...builtins, ...extras]) {
    try {
      const files = (await readdir(s.dir)).filter((f) => !f.startsWith(".")).sort();
      if (files.length) out.push({ ...s, files });
    } catch {
      /* missing folder: not offered */
    }
  }
  return out;
}

export async function readBoardFolder(dir: string): Promise<RawFile[]> {
  const root = resolve(expandHome(dir));
  const names = (await readdir(root)).filter((f) => !f.startsWith("."));
  const files: RawFile[] = [];
  for (const n of names) {
    const p = join(root, n);
    const st = await stat(p);
    if (!st.isFile() || st.size > 50 * 1024 * 1024) continue;
    if (!/\.(gbr|gtl|gbl|gm1|gko|gml|g\d|gt[ops]|gb[ops]|drl|xln|exc|txt|zip|gbrjob)$/i.test(n)) continue;
    files.push({ name: n, data: new Uint8Array(await readFile(p)) });
  }
  return files;
}

function peerIsLocal(c: Context<WebEnv>): boolean {
  const addr = (c.env as WebEnv["Bindings"] | undefined)?.remoteAddress;
  return addr === undefined || isLoopbackAddress(addr);
}

export function createWebApp(opts: WebAppOptions = {}): WebApp {
  const bridge = opts.bridge ?? createBridge({ token: null });
  const runs = new Map<string, StoredRun>();
  const maxRuns = opts.maxRuns ?? 8;
  let seq = 0;
  let clientPromise: Promise<ClientAssets> | null = opts.client ? Promise.resolve(opts.client) : null;
  const client = () => (clientPromise ??= buildClient());

  const app = new Hono<WebEnv>();
  app.use("*", async (c, next) => {
    if (!isAllowedOrigin(c.req.header("origin"))) {
      return c.json({ ok: false, error: { code: "precondition", message: "cross-origin request refused" } }, 403);
    }
    await next();
  });

  app.get("/", async (c) => c.html((await client()).html));
  app.get("/app.js", async (c) => {
    c.header("content-type", "text/javascript; charset=utf-8");
    return c.body((await client()).js);
  });
  app.get("/app.css", async (c) => {
    c.header("content-type", "text/css; charset=utf-8");
    return c.body((await client()).css);
  });

  app.get("/api/health", (c) =>
    c.json({ ok: true, name: "fab-mill-web", version: WEB_VERSION, bridge: "/bridge", allowHardware: opts.allowHardware ?? false }),
  );

  app.get("/api/presets", (c) =>
    c.json({
      presets: listPresets().map((p) => ({
        id: p.id,
        name: p.name,
        vendor: p.vendor,
        travel: p.travel,
        atcSlots: p.atc.enabled ? p.atc.slots.length : 0,
        stock: { width: p.stock.width, height: p.stock.height, warp: p.stock.warp },
        defaultDriver: p.id.startsWith("carvera") ? "carvera" : "grbl",
      })),
    }),
  );

  app.get("/api/samples", async (c) => c.json({ samples: await listSamples(opts.sampleDirs, opts.examplesDir) }));

  app.post("/api/run", async (c) => {
    let raw: RawFile[] = [];
    let preset = "fabmill-v1";
    let options: PcbCamOptionsInput = {};
    let label: string | undefined;
    try {
      const type = c.req.header("content-type") ?? "";
      if (type.includes("multipart/form-data")) {
        const form = await c.req.formData();
        preset = String(form.get("preset") ?? preset);
        const o = form.get("options");
        if (typeof o === "string" && o.trim()) options = JSON.parse(o) as PcbCamOptionsInput;
        for (const v of form.getAll("files")) {
          if (typeof v === "string") continue;
          raw.push({ name: v.name, data: new Uint8Array(await v.arrayBuffer()) });
        }
        const sampleId = form.get("sample");
        if (typeof sampleId === "string" && sampleId) {
          const s = (await listSamples(opts.sampleDirs, opts.examplesDir)).find((x) => x.id === sampleId);
          if (!s) return c.json({ ok: false, error: `unknown sample "${sampleId}"` }, 404);
          raw = await readBoardFolder(s.dir);
          label = s.name;
        }
      } else {
        const body = (await c.req.json().catch(() => ({}))) as {
          sample?: string;
          dir?: string;
          preset?: string;
          options?: PcbCamOptionsInput;
          files?: Array<{ name: string; text: string }>;
        };
        preset = body.preset ?? preset;
        options = body.options ?? {};
        if (body.sample) {
          const s = (await listSamples(opts.sampleDirs, opts.examplesDir)).find((x) => x.id === body.sample);
          if (!s) return c.json({ ok: false, error: `unknown sample "${body.sample}"` }, 404);
          raw = await readBoardFolder(s.dir);
          label = s.name;
        } else if (body.dir) {
          if (!peerIsLocal(c)) return c.json({ ok: false, error: "reading local folders is limited to local callers" }, 403);
          raw = await readBoardFolder(body.dir);
          label = basename(resolve(expandHome(body.dir)));
        } else if (body.files) {
          raw = body.files.map((f) => ({ name: f.name, data: f.text }));
        }
      }
      if (!listPresets().some((p) => p.id === preset)) {
        return c.json({ ok: false, error: `unknown preset "${preset}"` }, 400);
      }
      if (raw.length === 0) return c.json({ ok: false, error: "no files given" }, 400);
      const set = collectBoardFiles(raw);
      if (!set.copper) {
        return c.json({ ok: false, error: "no top copper Gerber (F_Cu / .gtl) in the upload", files: set.files }, 400);
      }
      const name = defaultJobName(set.copper.name) || label || "pcb";
      const result = runPcbPipeline({
        copper: set.copper.text,
        ...(set.edge ? { edge: set.edge.text } : {}),
        drills: set.drills,
        preset,
        name,
        cam: options,
      });
      const id = `r${Date.now().toString(36)}${(seq++).toString(36)}`;
      const { view, trace } = buildRunView(id, result, { files: set.files, notes: set.notes });
      runs.set(id, { view, trace, gcode: result.cam.gcode.join("\n") + "\n", svg: result.sim.svg });
      while (runs.size > maxRuns) runs.delete(runs.keys().next().value!);
      return c.json({ ok: true, run: view });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  const getRun = (c: Context<WebEnv>) => runs.get(c.req.param("id") ?? "");
  app.get("/api/runs/:id", (c) => {
    const r = getRun(c);
    return r ? c.json({ ok: true, run: r.view }) : c.json({ ok: false, error: "unknown run" }, 404);
  });
  app.get("/api/runs/:id/trace.bin", (c) => {
    const r = getRun(c);
    if (!r) return c.json({ ok: false, error: "unknown run" }, 404);
    return new Response(r.trace.buffer.slice(r.trace.byteOffset, r.trace.byteOffset + r.trace.byteLength) as ArrayBuffer, {
      headers: { "content-type": "application/octet-stream" },
    });
  });
  app.get("/api/runs/:id/job.gcode", (c) => {
    const r = getRun(c);
    if (!r) return c.json({ ok: false, error: "unknown run" }, 404);
    c.header("content-type", "text/x-gcode; charset=utf-8");
    if (c.req.query("inline") === undefined) c.header("content-disposition", `attachment; filename="${r.view.gcode.filename}"`);
    return c.body(r.gcode);
  });
  app.get("/api/runs/:id/trace.svg", (c) => {
    const r = getRun(c);
    if (!r) return c.json({ ok: false, error: "unknown run" }, 404);
    c.header("content-type", "image/svg+xml");
    return c.body(r.svg);
  });

  // The embedded bridge: same origin, so the browser talks to /bridge/tools/... and /bridge/events.
  app.all("/bridge/*", (c) => {
    const url = new URL(c.req.url);
    url.pathname = url.pathname.slice("/bridge".length) || "/";
    const req = new Request(url, c.req.raw);
    const remoteAddress = (c.env as WebEnv["Bindings"] | undefined)?.remoteAddress;
    return bridge.app.fetch(req, remoteAddress !== undefined ? { remoteAddress } : {});
  });

  return {
    app,
    bridge,
    async close() {
      await bridge.close();
    },
  };
}

export interface BuildClientOptions {
  /** Minify the JS (default false). */
  minify?: boolean;
  /** Inline a source map (default true). */
  sourcemap?: boolean;
}

/** Folder with the browser client sources (index.html, app.css, main.ts). */
export const CLIENT_SOURCE_DIR = join(import.meta.dir, "client");

/** Bundle the browser client (TypeScript → one ES module) with Bun.build. */
export async function buildClient(opts: BuildClientOptions = {}): Promise<ClientAssets> {
  const dir = CLIENT_SOURCE_DIR;
  const out = await Bun.build({
    entrypoints: [join(dir, "main.ts")],
    target: "browser",
    minify: opts.minify ?? false,
    sourcemap: (opts.sourcemap ?? true) ? "inline" : "none",
  });
  if (!out.success) throw new Error(`client build failed: ${out.logs.map((l) => String(l)).join("\n")}`);
  const js = await out.outputs[0]!.text();
  const [html, css] = await Promise.all([Bun.file(join(dir, "index.html")).text(), Bun.file(join(dir, "app.css")).text()]);
  return { html, js, css };
}

export interface StartWebOptions extends WebAppOptions {
  port?: number;
  hostname?: string;
}

export interface RunningWebApp {
  url: string;
  port: number;
  web: WebApp;
  stop(): Promise<void>;
}

export const DEFAULT_WEB_PORT = 4320;

export async function startWebApp(opts: StartWebOptions = {}): Promise<RunningWebApp> {
  // Build the client first so a broken bundle fails at startup, not on the first page load.
  const client = opts.client ?? (await buildClient());
  const web = createWebApp({ ...opts, client });
  const server = Bun.serve({
    hostname: opts.hostname ?? "127.0.0.1",
    port: opts.port ?? DEFAULT_WEB_PORT,
    idleTimeout: 0, // SSE streams stay open
    maxRequestBodySize: 256 * 1024 * 1024,
    fetch(req, srv) {
      const remoteAddress = srv.requestIP(req)?.address;
      return web.app.fetch(req, remoteAddress !== undefined ? { remoteAddress } : {});
    },
  });
  const host = (opts.hostname ?? "127.0.0.1").includes(":") ? `[${opts.hostname}]` : (opts.hostname ?? "127.0.0.1");
  let stopped = false;
  return {
    url: `http://${host}:${server.port}`,
    port: server.port ?? 0,
    web,
    async stop() {
      if (stopped) return;
      stopped = true;
      await web.close();
      await server.stop(true);
    },
  };
}
