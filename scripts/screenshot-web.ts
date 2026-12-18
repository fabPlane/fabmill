#!/usr/bin/env bun
/**
 * Capture PNG screenshots of the running web app with headless Chrome over the DevTools
 * protocol (no extra dependencies). Start the app first (`bun run app`), then:
 *
 *   bun run scripts/screenshot-web.ts --url http://127.0.0.1:4320 --dir <board folder> --out docs
 *
 * Shots: the toolpath viewer + summary (fabmill-v1), the tool plan, the clearance findings, a
 * mid-job playback frame, the lpkf-s63 run and the machine panel connected to the simulator.
 * Console errors and page exceptions fail the run.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    url: { type: "string", default: "http://127.0.0.1:4320" },
    dir: { type: "string" },
    sample: { type: "string" },
    out: { type: "string", default: "docs" },
    chrome: { type: "string", default: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
    width: { type: "string", default: "1680" },
    height: { type: "string", default: "1000" },
    only: { type: "string" },
  },
});

const source = values.dir ? `dir=${encodeURIComponent(values.dir)}` : `sample=${values.sample ?? "a13-2l"}`;
const base = values.url!;
interface Shot {
  file: string;
  query: string;
  /** JS evaluated after the page is ready. */
  eval?: string;
  waitMs?: number;
}
const SHOTS: Shot[] = [
  { file: "web-gui.png", query: `${source}&preset=fabmill-v1&tab=summary` },
  { file: "web-gui-toolplan.png", query: `${source}&preset=fabmill-v1&tab=tools` },
  { file: "web-gui-findings.png", query: `${source}&preset=fabmill-v1&finding=0` },
  { file: "web-gui-playback.png", query: `${source}&preset=fabmill-v1&tab=summary&t=0.93` },
  { file: "web-gui-lpkf.png", query: `${source}&preset=lpkf-s63&tab=tools` },
  { file: "web-gui-machine.png", query: `${source}&preset=fabmill-v1&tab=machine&connect=1&home=1&run=1&t=0.42`, waitMs: 2500 },
];

const port = 9300 + Math.floor(Math.random() * 500);
const profile = `/tmp/fab-mill-shot-${port}`;
const chrome = Bun.spawn(
  [
    values.chrome!,
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${values.width},${values.height}`,
    "about:blank",
  ],
  { stdout: "ignore", stderr: "ignore" },
);

async function waitFor<T>(fn: () => Promise<T | null>, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v !== null) return v;
    } catch {
      /* retry */
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(150);
  }
}

class Cdp {
  private id = 0;
  private pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  readonly problems: string[] = [];
  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: any };
      if (m.id !== undefined) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p?.rej(new Error(m.error.message));
        else p?.res(m.result);
      } else if (m.method === "Runtime.exceptionThrown") {
        this.problems.push(`exception: ${m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text}`);
      } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
        this.problems.push(`console.error: ${m.params.args.map((a: { value?: unknown; description?: string }) => a.value ?? a.description).join(" ")}`);
      }
    });
  }
  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise<T>((res, rej) => this.pending.set(id, { res: res as (v: unknown) => void, rej }));
  }
  async eval<T = unknown>(expr: string): Promise<T> {
    const r = await this.send<{ result: { value: T } }>("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    return r.result.value;
  }
}

try {
  const targets = await waitFor(
    async () => {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = (await r.json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
      return list.find((t) => t.type === "page") ?? null;
    },
    15000,
    "Chrome DevTools",
  );
  const ws = new WebSocket(targets.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  const cdp = new Cdp(ws);
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: Number(values.width),
    height: Number(values.height),
    deviceScaleFactor: 2,
    mobile: false,
  });
  mkdirSync(values.out!, { recursive: true });
  for (const shot of SHOTS) {
    if (values.only && !shot.file.includes(values.only)) continue;
    const url = `${base}/?${shot.query}`;
    await cdp.send("Page.navigate", { url });
    await waitFor(async () => ((await cdp.eval<string>("document.body && document.body.dataset.ready")) === "1" ? true : null), 120000, `${shot.file} ready`);
    if (shot.eval) await cdp.eval(shot.eval);
    await Bun.sleep(shot.waitMs ?? 700);
    const shotData = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const path = join(values.out!, shot.file);
    await Bun.write(path, Buffer.from(shotData.data, "base64"));
    console.log(`wrote ${path}`);
  }
  ws.close();
  if (cdp.problems.length) {
    console.error(`page problems:\n  ${cdp.problems.join("\n  ")}`);
    process.exitCode = 1;
  }
} finally {
  chrome.kill();
}
