/**
 * fab_mill web app — browser entry. Loads a board (drop / pick files, folder, .zip, or a sample),
 * runs CAM + simulation on the server, and shows the toolpath viewer, playback timeline, summary,
 * tool plan, findings and the machine (bridge) panel.
 *
 * URL parameters (handy for links and automated screenshots):
 *   ?sample=<id> | ?dir=<local folder>   load and run right away
 *   &preset=<id>                         machine preset
 *   &tab=summary|tools|findings|machine  right-hand tab
 *   &t=<0..1>                            timeline position (fraction of the job)
 *   &connect=1 [&home=1] [&jog=x,y,z]    connect the machine panel to the simulator
 *   &finding=<n>                         focus the n-th clearance finding
 */
import type { RunView } from "../view";
import { MachinePanel } from "./machine";
import { LAYERS, toolColor, Viewer, type LayerId } from "./viewer";

const CATEGORY_NAMES = ["rapid", "cut", "plunge", "probe", "autolevel", "toolchange", "spindle", "dwell", "homing", "jog", "hold"];

interface Preset {
  id: string;
  name: string;
  atcSlots: number;
  travel: { x: number; y: number; z: number };
  stock: { width: number; height: number; warp: number };
}
interface Sample {
  id: string;
  name: string;
  description: string;
  files: string[];
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const params = new URLSearchParams(location.search);

const state = {
  presets: [] as Preset[],
  samples: [] as Sample[],
  files: [] as File[],
  source: null as null | { kind: "files" } | { kind: "sample"; id: string } | { kind: "dir"; dir: string },
  run: null as RunView | null,
  gcodeLines: null as string[] | null,
  playing: false,
  time: 0,
  allowHardware: false,
};

const viewer = new Viewer($<HTMLCanvasElement>("canvas"));
let machine: MachinePanel | null = null;

// ---------------------------------------------------------------- helpers

function toast(msg: string, kind: "error" | "info" = "error"): void {
  const t = $("toast");
  t.textContent = msg;
  t.className = `toast ${kind === "info" ? "info" : ""}`;
  clearTimeout((toast as unknown as { h?: number }).h);
  (toast as unknown as { h?: number }).h = window.setTimeout(() => t.classList.add("hidden"), 5000);
}

export function fmtDuration(s: number): string {
  if (!Number.isFinite(s)) return "—";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

function fmtLong(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h > 0 ? `${h} h ${m} min` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

const um = (mm: number | null | undefined) => (mm === null || mm === undefined ? "—" : `${(mm * 1000).toFixed(1)} µm`);
const mmf = (mm: number | null | undefined, d = 3) => (mm === null || mm === undefined ? "—" : `${mm.toFixed(d)} mm`);

function setBusy(on: boolean, text = "Running CAM + simulation…"): void {
  $("busy").classList.toggle("hidden", !on);
  $("busyText").textContent = text;
  $<HTMLButtonElement>("runBtn").disabled = on || !state.source;
}

// ---------------------------------------------------------------- inputs

async function init(): Promise<void> {
  const [health, presets, samples] = await Promise.all([
    fetch("/api/health").then((r) => r.json() as Promise<{ allowHardware: boolean }>),
    fetch("/api/presets").then((r) => r.json() as Promise<{ presets: Preset[] }>),
    fetch("/api/samples").then((r) => r.json() as Promise<{ samples: Sample[] }>),
  ]);
  state.allowHardware = health.allowHardware;
  state.presets = presets.presets;
  state.samples = samples.samples;
  const sel = $<HTMLSelectElement>("preset");
  sel.innerHTML = state.presets
    .map((p) => `<option value="${p.id}">${esc(p.id)} — ${p.atcSlots ? `${p.atcSlots}-slot ATC` : "manual tool change"}</option>`)
    .join("");
  sel.value = params.get("preset") ?? "fabmill-v1";
  sel.addEventListener("change", () => {
    if (state.source) void runCam();
  });
  renderSamples();
  renderLayers();
  machine = new MachinePanel({
    root: $("machineTab"),
    allowHardware: state.allowHardware,
    presetId: () => sel.value,
    gcode: async () => {
      if (!state.run) return null;
      const text = await fetch(`${state.run.gcode.url}?inline`).then((r) => r.text());
      return { text, name: state.run.gcode.filename };
    },
    toast,
  });
  bindInputs();
  bindTimeline();
  bindTabs();
  if (params.get("tab")) selectTab(params.get("tab")!);

  const sample = params.get("sample");
  const dir = params.get("dir");
  if (sample) state.source = { kind: "sample", id: sample };
  else if (dir) state.source = { kind: "dir", dir };
  if (state.source) {
    renderSamples();
    await runCam();
    await applyUrlActions();
  }
}

function renderSamples(): void {
  const el = $("samples");
  el.innerHTML = state.samples
    .map(
      (s) =>
        `<button class="sample ${state.source?.kind === "sample" && state.source.id === s.id ? "active" : ""}" data-id="${s.id}"><b>${esc(s.name)}</b><span>${esc(s.description)} · ${s.files.length} files</span></button>`,
    )
    .join("");
  for (const b of el.querySelectorAll<HTMLButtonElement>(".sample")) {
    b.addEventListener("click", () => {
      state.source = { kind: "sample", id: b.dataset.id! };
      state.files = [];
      renderSamples();
      void runCam();
    });
  }
}

function bindInputs(): void {
  const drop = $("drop");
  const fileInput = $<HTMLInputElement>("fileInput");
  const folderInput = $<HTMLInputElement>("folderInput");
  $("pickFiles").addEventListener("click", () => fileInput.click());
  $("pickFolder").addEventListener("click", () => folderInput.click());
  const take = (files: File[]) => {
    if (files.length === 0) return;
    state.files = files;
    state.source = { kind: "files" };
    renderSamples();
    void runCam();
  };
  fileInput.addEventListener("change", () => take([...(fileInput.files ?? [])]));
  folderInput.addEventListener("change", () => take([...(folderInput.files ?? [])]));
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    void filesFromDrop(e.dataTransfer).then(take);
  });
  // Dropping anywhere on the viewer works too.
  const v = $("viewer");
  v.addEventListener("dragover", (e) => e.preventDefault());
  v.addEventListener("drop", (e) => {
    e.preventDefault();
    void filesFromDrop(e.dataTransfer).then(take);
  });
  $("runBtn").addEventListener("click", () => void runCam());
  for (const id of ["optTool", "optDepth", "optPasses", "optOutline", "optTabs", "optAutolevel"]) {
    $(id).addEventListener("change", () => {
      if (state.source) void runCam();
    });
  }
  $("fitBtn").addEventListener("click", () => viewer.fit());
  $("resetBtn").addEventListener("click", () => viewer.reset());
  $("zoomInBtn").addEventListener("click", () => viewer.zoom(1.4));
  $("zoomOutBtn").addEventListener("click", () => viewer.zoom(1 / 1.4));
  viewer.onCursor = (x, y) => {
    $("cursorReadout").textContent = x === null || y === null ? "" : `X ${x.toFixed(3)}  Y ${y.toFixed(3)} mm (work)`;
  };
  window.addEventListener("keydown", (e) => {
    if ((e.target as HTMLElement).tagName === "INPUT" || (e.target as HTMLElement).tagName === "SELECT") return;
    if (e.key === " ") {
      e.preventDefault();
      togglePlay();
    } else if (e.key === "f" || e.key === "F") viewer.fit();
    else if (e.key === "0") viewer.reset();
    else if (e.key === "+" || e.key === "=") viewer.zoom(1.4);
    else if (e.key === "-") viewer.zoom(1 / 1.4);
  });
}

/** Files from a drop, walking dropped folders. */
async function filesFromDrop(dt: DataTransfer | null): Promise<File[]> {
  if (!dt) return [];
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (entries.length === 0) return [...dt.files];
  const out: File[] = [];
  const walk = async (e: FileSystemEntry): Promise<void> => {
    if (e.isFile) {
      out.push(await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej)));
    } else if (e.isDirectory) {
      const reader = (e as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (batch.length === 0) break;
        for (const c of batch) await walk(c);
      }
    }
  };
  for (const e of entries) await walk(e);
  return out;
}

function camOptions(): Record<string, unknown> {
  const num = (id: string) => Number($<HTMLInputElement>(id).value);
  return {
    isolation: { toolDiameter: num("optTool"), depth: num("optDepth"), passes: Math.round(num("optPasses")) },
    outline: { toolDiameter: num("optOutline"), ...($<HTMLInputElement>("optTabs").checked ? {} : { tabs: null }) },
    autolevel: { enabled: $<HTMLInputElement>("optAutolevel").checked },
  };
}

async function runCam(): Promise<void> {
  if (!state.source) return;
  const preset = $<HTMLSelectElement>("preset").value;
  setBusy(true);
  pause();
  try {
    let res: Response;
    if (state.source.kind === "files") {
      const form = new FormData();
      for (const f of state.files) form.append("files", f, f.webkitRelativePath || f.name);
      form.append("preset", preset);
      form.append("options", JSON.stringify(camOptions()));
      res = await fetch("/api/run", { method: "POST", body: form });
    } else {
      res = await fetch("/api/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...(state.source.kind === "sample" ? { sample: state.source.id } : { dir: state.source.dir }), preset, options: camOptions() }),
      });
    }
    const body = (await res.json()) as { ok: boolean; run?: RunView; error?: string; files?: RunView["files"] };
    if (!body.ok || !body.run) {
      if (body.files) renderFiles(body.files, []);
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    setBusy(true, "Loading toolpaths…");
    const [buf, gcode] = await Promise.all([
      fetch(body.run.trace.url).then((r) => r.arrayBuffer()),
      fetch(`${body.run.gcode.url}?inline`).then((r) => r.text()),
    ]);
    state.run = body.run;
    state.gcodeLines = gcode.split("\n");
    viewer.setRun(body.run, new Float32Array(buf));
    state.time = body.run.timeline.totalS;
    viewer.setTime(Infinity);
    renderRun();
  } catch (e) {
    toast(`CAM failed: ${(e as Error).message}`);
  } finally {
    setBusy(false);
  }
}

// ---------------------------------------------------------------- run rendering

function renderRun(): void {
  const r = state.run!;
  $("empty").classList.add("hidden");
  const s = r.summary.simulation;
  $("jobTitle").innerHTML = `${esc(r.name)} <span class="tag">${r.board.width.toFixed(1)} × ${r.board.height.toFixed(1)} mm · ${esc(r.preset.id)} · ${s.ok ? '<span class="pill ok">sim OK</span>' : '<span class="pill err">sim FAILED</span>'}</span>`;
  const dl = $<HTMLAnchorElement>("downloadBtn");
  dl.href = r.gcode.url;
  dl.download = r.gcode.filename;
  dl.setAttribute("aria-disabled", "false");
  dl.title = `${r.gcode.filename} · ${r.gcode.lines} lines`;
  $<HTMLButtonElement>("runBtn").disabled = false;
  renderFiles(r.files, r.notes);
  renderTools();
  renderLegend();
  renderSummary();
  renderToolPlan();
  renderFindings();
  renderTicks();
  updateTimeline();
}

function renderFiles(files: RunView["files"], notes: string[]): void {
  const roleName: Record<string, string> = {
    "copper-top": "top copper",
    "copper-bottom": "bottom copper",
    "copper-inner": "inner copper",
    edge: "outline",
    "drill-pth": "PTH drill",
    "drill-npth": "NPTH drill",
    drill: "drill",
    job: "job file",
    other: "ignored",
  };
  const sorted = [...files].sort((a, b) => Number(b.used) - Number(a.used) || a.name.localeCompare(b.name));
  $("fileList").innerHTML =
    sorted
      .map((f) => `<li class="${f.used ? "used" : "unused"}"><span class="name" title="${esc(f.name)}">${esc(f.name)}</span><span class="role ${f.role}">${roleName[f.role] ?? f.role}</span></li>`)
      .join("") + notes.map((n) => `<li class="unused"><span class="name">ℹ ${esc(n)}</span></li>`).join("");
}

function renderLayers(): void {
  const el = $("layers");
  el.innerHTML = LAYERS.map(
    (l) => `<label class="toggle"><input type="checkbox" data-layer="${l.id}" ${l.on ? "checked" : ""}/><span class="swatch" style="background:${l.color}"></span>${l.label}<span class="meta" data-count="${l.id}"></span></label>`,
  ).join("");
  for (const i of el.querySelectorAll<HTMLInputElement>("input[data-layer]")) {
    i.addEventListener("change", () => viewer.setLayer(i.dataset.layer as LayerId, i.checked));
  }
}

function renderTools(): void {
  const r = state.run!;
  const counts: Partial<Record<LayerId, string>> = {
    isolation: `${r.summary.cam.isolationPaths}`,
    drillsPth: `${r.drills.filter((d) => d.plated !== false).length}`,
    drillsNpth: `${r.drills.filter((d) => d.plated === false).length}`,
    slots: `${r.slots.length}`,
    tabs: `${r.tabs.length}`,
    autolevel: r.heightMap ? `${r.heightMap.nx}×${r.heightMap.ny}` : "off",
    dfm: r.dfm ? `${r.dfm.violations}` : "—",
    copper: `${r.copper.length}`,
  };
  for (const [k, v] of Object.entries(counts)) {
    const m = document.querySelector(`[data-count="${k}"]`);
    if (m) m.textContent = v;
  }
  $("toolToggles").innerHTML = r.tools
    .map(
      (t) =>
        `<label class="toggle"><input type="checkbox" data-tool="${t.number}" checked/><span class="swatch" style="background:${toolColor(r, t.number)}"></span>T${t.number} ${esc(t.name)}<span class="meta">${t.change === "manual" ? '<span class="pill manual">manual</span>' : `⌀${t.diameter}`}</span></label>`,
    )
    .join("");
  for (const i of $("toolToggles").querySelectorAll<HTMLInputElement>("input[data-tool]")) {
    i.addEventListener("change", () => viewer.setToolVisible(Number(i.dataset.tool), i.checked));
  }
}

function renderLegend(): void {
  const r = state.run!;
  const items: Array<[string, string]> = [
    ["#22d3ee", "isolation"],
    ["#facc15", "PTH"],
    ["#e2e8f0", "NPTH"],
    ["#f472b6", "G85 slots"],
    ["#fb923c", "outline"],
    ["#fde047", "tabs"],
    ["#a78bfa", "probe grid"],
    ["#f87171", "clearance"],
  ];
  $("legend").innerHTML = items.map(([c, l]) => `<span><i style="background:${c}"></i>${l}</span>`).join("") + `<span class="muted">· ${esc(r.name)}</span>`;
}

function stat(k: string, v: string, sub = "", cls = ""): string {
  return `<div class="stat ${cls}"><div class="k">${k}</div><div class="v">${v}</div>${sub ? `<div class="s">${sub}</div>` : ""}</div>`;
}

function renderSummary(): void {
  const r = state.run!;
  const s = r.summary.simulation;
  const tp = r.toolPlan;
  const d = r.depth;
  const pl = r.summary.placement;
  const iso = d.isolation;
  const isoOk = iso.minMm !== null && iso.maxMm !== null && Math.abs(iso.minMm - iso.targetMm) < 0.01 && Math.abs(iso.maxMm - iso.targetMm) < 0.01;
  const warnCount = s.warnings.reduce((n, w) => n + w.count, 0);
  const cats = Object.entries(s.time.byCategoryS).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0));
  const maxCat = Math.max(1, ...cats.map(([, v]) => v ?? 0));
  $("summaryTab").innerHTML = `
    <div class="stats">
      ${stat("Estimated job time", fmtLong(s.time.totalS), `${r.gcode.lines.toLocaleString()} G-code lines`)}
      ${stat("Board", `${r.board.width.toFixed(1)} × ${r.board.height.toFixed(1)}`, `mm · on ${pl.stock.width} × ${pl.stock.height} mm stock${pl.resized ? " (enlarged)" : ""}`)}
      ${stat("Tool changes", `${s.toolChanges.length}`, `${tp.atcTools} ATC + ${tp.manualTools} manual · rack ${tp.atcSlots ?? "∞"} slots`, tp.manualTools ? "warn" : "ok")}
      ${stat("Result", s.ok ? "OK" : "FAILED", `${s.errors.length} errors · ${s.alarms.length} alarms · ${warnCount} warnings`, s.ok && warnCount === 0 ? "ok" : s.ok ? "warn" : "err")}
    </div>
    <div class="card">
      <h2>Depths</h2>
      <table class="t">
        <tr><th>Operation</th><th class="num">Target</th><th class="num">Min</th><th class="num">Max</th></tr>
        <tr><td>Isolation (T1) ${isoOk ? '<span class="pill ok">on target</span>' : '<span class="pill warn">check</span>'}</td><td class="num">${um(iso.targetMm)}</td><td class="num">${um(iso.minMm)}</td><td class="num">${um(iso.maxMm)}</td></tr>
        <tr><td>Drills (plunge)</td><td class="num">${mmf(d.drill.targetMm, 2)}</td><td class="num">${mmf(d.drill.minMm)}</td><td class="num">${mmf(d.drill.maxMm)}</td></tr>
        <tr><td>G85 slots</td><td class="num">${mmf(d.slot.targetMm, 2)}</td><td class="num">—</td><td class="num">${mmf(d.slot.maxMm)}</td></tr>
        <tr><td>Outline cutout</td><td class="num">${mmf(d.outline.targetMm, 2)}</td><td class="num">${mmf(d.outline.minMm)}</td><td class="num">${mmf(d.outline.maxMm)}</td></tr>
        <tr><td>Autolevel Z range</td><td class="num">≤ ${um(d.autolevel.warpModelMm)}</td><td class="num">${mmf(d.autolevel.zMinMm)}</td><td class="num">${mmf(d.autolevel.zMaxMm)}</td></tr>
      </table>
      <div class="muted" style="font-size:11.5px;margin-top:6px">Isolation mean ${um(iso.meanMm)} · σ ${um(iso.stdMm)} · measured surface range ${um(d.autolevel.rangeMm)} on a ${um(d.autolevel.warpModelMm)} peak-to-peak warp model. Outline min/max spans its step-down passes.</div>
    </div>
    <div class="card">
      <h2>Time by activity</h2>
      ${cats.map(([k, v]) => `<div style="display:flex;justify-content:space-between;font-size:12px;margin-top:5px"><span>${k}</span><span class="mono">${fmtDuration(v ?? 0)}</span></div><div class="bar"><i style="width:${(((v ?? 0) / maxCat) * 100).toFixed(1)}%"></i></div>`).join("")}
    </div>
    <div class="card">
      <h2>Placement</h2>
      <div style="font-size:12px">Work origin <b class="mono">X ${pl.workOrigin.x} Y ${pl.workOrigin.y}</b> (machine) · stock ${pl.stock.width} × ${pl.stock.height} mm at (${pl.stock.origin.x}, ${pl.stock.origin.y}), warp ${pl.stock.warpMm} mm ${pl.fits ? '<span class="pill ok">fits</span>' : '<span class="pill err">does not fit</span>'}</div>
      ${pl.notes.map((n) => `<div class="note" style="margin-top:6px">${esc(n)}</div>`).join("")}
    </div>
    <div class="card">
      <h2>CAM</h2>
      <div style="font-size:12px;line-height:1.7">${r.summary.cam.copperPolygons} copper islands → ${r.summary.cam.isolationPaths} isolation paths (${r.summary.cam.isolationLengthMm.toFixed(0)} mm) ·
      ${r.summary.cam.drillHits} holes + ${r.summary.cam.slots} G85 slots · outline ${r.summary.cam.outlineLengthMm.toFixed(0)} mm per pass, ${r.tabs.length} tabs ·
      autolevel ${r.summary.cam.autolevel.nx}×${r.summary.cam.autolevel.ny} · CAM ${r.summary.cam.runtimeMs} ms</div>
    </div>`;
}

function renderToolPlan(): void {
  const r = state.run!;
  const tp = r.toolPlan;
  const rows = tp.entries
    .map((e) => {
      const src =
        e.sources && e.sources.length
          ? e.sources.map((s) => `⌀${s.diameter}${s.plated === false ? " NPTH" : s.plated ? " PTH" : ""} ×${s.holes + s.slots}`).join(", ")
          : e.purpose;
      return `<tr class="${e.change}"><td><span class="swatch" style="display:inline-block;background:${toolColor(r, e.tool)}"></span> T${e.tool}</td><td>${esc(e.name)}<div class="muted" style="font-size:11px">${esc(src)}${e.oversize ? ` · +${e.oversize} mm` : ""}</div></td><td class="num">${e.holes || ""}${e.slots ? ` +${e.slots}s` : ""}</td><td><span class="pill ${e.change}">${e.change === "manual" ? "MANUAL" : `ATC · slot ${e.tool}`}</span></td></tr>`;
    })
    .join("");
  $("toolsTab").innerHTML = `
    <div class="stats">
      ${stat("ATC rack", tp.atcSlots === null ? "none" : `${tp.atcSlots} slots`, esc(r.preset.name))}
      ${stat("Tools used", `${tp.entries.length}`, `${tp.atcTools} in rack · ${tp.manualTools} manual`, tp.fitsRack ? "ok" : "warn")}
      ${stat("Drill sizes", `${tp.drillSizes} → ${tp.entries.filter((e) => e.purpose === "drill").length}`, tp.consolidations.length ? "consolidated to fit the rack" : "one bit per size")}
      ${stat("Tool changes", `${tp.toolChanges}`, `${r.summary.simulation.manualToolChanges} operator changes in simulation`)}
    </div>
    ${tp.consolidations.length ? `<div class="note warn"><b>Consolidated drill sizes</b> (drilled with the larger bit):<br>${tp.consolidations.map(esc).join("<br>")}</div>` : ""}
    ${tp.manualTools ? `<div class="note warn">${tp.manualTools} tool(s) do not fit the rack: the job pauses for a manual tool change (flagged MANUAL in the program header).</div>` : '<div class="note">Every tool has an ATC slot: the job runs without operator tool changes.</div>'}
    <div class="card" style="padding:6px 8px">
      <table class="t"><tr><th>Tool</th><th>Bit / sources</th><th class="num">Holes</th><th>Change</th></tr>${rows}</table>
    </div>`;
}

function renderFindings(): void {
  const r = state.run!;
  const s = r.summary.simulation;
  const d = r.dfm;
  const camWarn = r.summary.cam.warnings;
  const total = (d?.violations ?? 0) + s.errors.length + s.alarms.length + s.warnings.length;
  $("findingsBadge").textContent = total ? String(total) : "";
  const hist = d
    ? `<div class="hist">${d.histogram
        .map((h) => {
          const max = Math.max(1, ...d.histogram.map((x) => x.count));
          return `<div title="${h.count} gaps < ${h.below} mm"><span>${h.count}</span><i class="${h.below > d.toolDiameter ? "w" : ""}" style="height:${(h.count / max) * 38 + 1}px"></i><span>&lt;${h.below}</span></div>`;
        })
        .join("")}</div>`
    : "";
  $("findingsTab").innerHTML = `
    <div class="card">
      <h2>Simulation</h2>
      ${s.errors.length + s.alarms.length + s.warnings.length === 0 ? '<div class="note">No errors, alarms or warnings from the simulated job.</div>' : ""}
      ${s.alarms.map((a) => `<div class="note err">ALARM ${a.code ?? ""}: ${esc(a.text)}</div>`).join("")}
      ${s.errors.map((e) => `<div class="note err">error ${e.code ?? ""}: ${esc(e.text)} ${e.line ? `<code>${esc(e.line)}</code>` : ""}</div>`).join("")}
      ${s.warnings.map((w) => `<div class="note warn">${esc(w.text)} ×${w.count}</div>`).join("")}
    </div>
    <div class="card">
      <h2>CAM notes</h2>
      ${camWarn.length ? camWarn.map((w) => `<div class="note ${w.startsWith("dfm") ? "err" : "warn"}" style="margin-top:5px">${esc(w)}</div>`).join("") : '<div class="note">None.</div>'}
    </div>
    ${
      d
        ? `<div class="card">
      <h2>Clearance / DFM</h2>
      <div class="stats">
        ${stat("Min copper gap", d.minClearance === null ? "—" : `${d.minClearance.toFixed(3)} mm`, `isolation tool ⌀${d.toolDiameter} mm`, d.violations ? "err" : "ok")}
        ${stat("Too narrow", `${d.violations}`, `gaps < ${d.errorBelow} mm (not isolated)`, d.violations ? "err" : "ok")}
      </div>
      <div class="muted" style="font-size:11.5px;margin-top:8px">${d.marginal} marginal gaps (< ${d.warnBelow} mm) · ${d.islands} copper islands checked in ${d.runtimeMs} ms. Gap histogram:</div>
      ${hist}
      <div class="findings" style="margin-top:8px" id="findingList">
        ${d.findings
          .slice(0, 150)
          .map((f, i) => `<div class="finding" data-i="${i}"><span class="pill ${f.severity === "error" ? "err" : "warn"}">${f.gap.toFixed(3)} mm</span>${f.severity === "error" ? "below tool ⌀" : "marginal"}<span class="loc">X ${f.at.x.toFixed(2)} Y ${f.at.y.toFixed(2)}</span></div>`)
          .join("")}
      </div>
    </div>`
        : ""
    }`;
  for (const el of document.querySelectorAll<HTMLElement>("#findingList .finding")) {
    el.addEventListener("click", () => selectFinding(Number(el.dataset.i)));
  }
}

function selectFinding(i: number): void {
  for (const el of document.querySelectorAll<HTMLElement>("#findingList .finding")) el.classList.toggle("selected", Number(el.dataset.i) === i);
  viewer.selectFinding(i);
}

// ---------------------------------------------------------------- timeline

function bindTimeline(): void {
  $("playBtn").addEventListener("click", togglePlay);
  const scrub = $<HTMLInputElement>("scrub");
  scrub.addEventListener("input", () => {
    if (!state.run) return;
    pause();
    state.time = (Number(scrub.value) / 10000) * state.run.timeline.totalS;
    viewer.setTime(Number(scrub.value) >= 10000 ? Infinity : state.time);
    updateTimeline();
  });
  let last = performance.now();
  const tick = (now: number) => {
    const dt = (now - last) / 1000;
    last = now;
    if (state.playing && state.run) {
      const speed = Number($<HTMLSelectElement>("speed").value);
      state.time = Math.min(state.run.timeline.totalS, state.time + dt * speed);
      viewer.setTime(state.time);
      if (state.time >= state.run.timeline.totalS) pause();
      updateTimeline();
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function togglePlay(): void {
  if (!state.run) return;
  if (state.playing) return pause();
  if (state.time >= state.run.timeline.totalS - 1e-6) state.time = 0;
  state.playing = true;
  $("playBtn").textContent = "❚❚";
}

function pause(): void {
  state.playing = false;
  $("playBtn").textContent = "▶";
}

function renderTicks(): void {
  const r = state.run!;
  const T = r.timeline.totalS || 1;
  const manual = new Set(r.tools.filter((t) => t.change === "manual").map((t) => t.number));
  $("ticks").innerHTML = r.timeline.toolChanges
    .map((c) => `<i class="${manual.has(c.to) ? "manual" : ""}" title="T${c.to} at ${fmtDuration(c.t)}" style="left:${((c.t / T) * 100).toFixed(2)}%;background:${toolColor(r, c.to)}"></i>`)
    .join("");
}

function updateTimeline(): void {
  const r = state.run;
  if (!r) return;
  const T = r.timeline.totalS;
  $<HTMLInputElement>("scrub").value = String(Math.round((Math.min(state.time, T) / (T || 1)) * 10000));
  $("tlTime").textContent = `${fmtDuration(state.time)} / ${fmtDuration(T)}`;
  const p = viewer.playhead();
  if (!p) return;
  const tool = r.tools.find((t) => t.number === p.tool);
  $("tlTool").innerHTML = tool ? `<span class="swatch" style="display:inline-block;background:${toolColor(r, tool.number)}"></span> T${tool.number} ${esc(tool.name)}` : p.tool > 0 ? `T${p.tool}` : "none";
  $("tlOp").textContent = `${CATEGORY_NAMES[p.category] ?? "?"}${p.cutting ? " · cutting" : ""}`;
  const off = r.workOffset;
  $("tlPos").textContent = `${(p.x + off.x).toFixed(3)} / ${(p.y + off.y).toFixed(3)} / ${p.z.toFixed(3)}`;
  $("tlWork").textContent = `${p.x.toFixed(3)} / ${p.y.toFixed(3)}`;
  const lines = state.gcodeLines;
  if (lines && p.line > 0) {
    const i = p.line - 1;
    const from = Math.max(0, i - 1);
    const block = lines
      .slice(from, i + 3)
      .map((l, k) => {
        const n = String(from + k + 1).padStart(6);
        return from + k === i ? `<span class="cur">${n}  ${esc(l)}</span>` : `${n}  ${esc(l)}`;
      })
      .join("\n");
    $("tlBlock").innerHTML = block;
  }
}

// ---------------------------------------------------------------- tabs & URL actions

function bindTabs(): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>("#tabs button")) {
    b.addEventListener("click", () => selectTab(b.dataset.tab!));
  }
}

function selectTab(tab: string): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>("#tabs button")) b.classList.toggle("active", b.dataset.tab === tab);
  for (const s of document.querySelectorAll<HTMLElement>(".tab-body")) s.classList.toggle("hidden", s.dataset.body !== tab);
}

async function applyUrlActions(): Promise<void> {
  const t = params.get("t");
  if (t !== null && state.run) {
    state.time = Math.min(1, Math.max(0, Number(t))) * state.run.timeline.totalS;
    viewer.setTime(Number(t) >= 1 ? Infinity : state.time);
    updateTimeline();
  }
  const f = params.get("finding");
  if (f !== null) {
    selectTab("findings");
    selectFinding(Number(f));
  }
  if (params.get("connect") === "1" && machine) {
    await machine.connect();
    if (params.get("home") === "1") (document.getElementById("mHome") as HTMLButtonElement).click();
    const jog = params.get("jog");
    if (jog) {
      await new Promise((r) => setTimeout(r, 400));
      const [x, y, z] = jog.split(",").map(Number);
      const { callTool } = await import("./machine");
      const sessionId = (machine as unknown as { sessionId: string }).sessionId;
      await callTool("machine_jog", { sessionId, feed: 3000, mode: "absolute", ...(x !== undefined && !Number.isNaN(x) ? { x } : {}), ...(y !== undefined && !Number.isNaN(y) ? { y } : {}), ...(z !== undefined && !Number.isNaN(z) ? { z } : {}) });
      await machine.refresh();
    }
    if (params.get("run") === "1") (document.getElementById("mRun") as HTMLButtonElement).click();
  }
  document.body.dataset.ready = "1";
}

void init().catch((e: unknown) => toast(`startup failed: ${(e as Error).message}`));
