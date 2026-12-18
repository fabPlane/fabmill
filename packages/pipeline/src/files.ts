/**
 * Recognise the files of a fabrication output set (dropped files, a folder or a .zip) and pick
 * what the PCB pipeline needs: the top copper Gerber, the board profile (Edge.Cuts) and every
 * Excellon drill file (plated and non-plated). File names are checked first (common layer-name
 * and extension conventions), then the Gerber X2 `TF.FileFunction` attribute and the content.
 */
import type { NamedExcellon } from "@fab-mill/cam";
import { unzip } from "./zip";

export type FileRole =
  | "copper-top"
  | "copper-bottom"
  | "copper-inner"
  | "edge"
  | "drill-pth"
  | "drill-npth"
  | "drill"
  | "job"
  | "other";

export interface ClassifiedFile {
  name: string;
  role: FileRole;
  /** Used by the pipeline. */
  used: boolean;
  bytes: number;
}

export interface BoardFileSet {
  copper?: { name: string; text: string };
  edge?: { name: string; text: string };
  drills: NamedExcellon[];
  files: ClassifiedFile[];
  /** Missing pieces and other notes for the user. */
  notes: string[];
}

export interface RawFile {
  name: string;
  data: Uint8Array | string;
}

const decoder = new TextDecoder();
const asText = (d: Uint8Array | string) => (typeof d === "string" ? d : decoder.decode(d));
const baseName = (n: string) => n.split(/[\\/]/).pop() ?? n;

export function classifyFile(name: string, text: string): FileRole {
  const n = baseName(name).toLowerCase();
  if (n.endsWith(".gbrjob")) return "job";
  if (/drl_map|drill_map/.test(n)) return "other";
  const head = text.slice(0, 4000);
  const isDrill = /^\s*M48\b/m.test(head.slice(0, 600)) || /\.(drl|xln|exc)$/.test(n);
  if (isDrill) {
    if (/(^|[^a-z])npth([^a-z]|$)|nonplated|non[-_]plated/.test(n) || /FileFunction,NonPlated/i.test(head))
      return "drill-npth";
    if (/(^|[^a-z])pth([^a-z]|$)/.test(n) || /FileFunction,Plated/i.test(head)) return "drill-pth";
    return "drill";
  }
  const ff = /TF\.FileFunction,([^*%]+)/i.exec(head)?.[1] ?? "";
  if (/edge[_.]?cuts|\.gm1$|\.gko$|\.gml$|outline|profile/.test(n) || /^Profile/i.test(ff)) return "edge";
  if (/(^|[^a-z])f[_.]cu|\.gtl$|top[_.]?copper|copper[_.]?top/.test(n) || /^Copper,L1,Top/i.test(ff))
    return "copper-top";
  if (/(^|[^a-z])b[_.]cu|\.gbl$/.test(n) || /^Copper,L\d+,Bot/i.test(ff)) return "copper-bottom";
  if (/in\d+[_.]cu|\.g\d+$/.test(n) || /^Copper,L\d+,Inr/i.test(ff)) return "copper-inner";
  return "other";
}

/** Expand .zip archives and classify everything. */
export function collectBoardFiles(raw: readonly RawFile[]): BoardFileSet {
  const flat: { name: string; text: string; bytes: number }[] = [];
  for (const f of raw) {
    if (/\.zip$/i.test(f.name) && typeof f.data !== "string") {
      for (const e of unzip(f.data)) {
        if (e.name.endsWith("/") || /(^|\/)(__MACOSX|\.)/.test(e.name)) continue;
        flat.push({ name: e.name, text: decoder.decode(e.data), bytes: e.data.length });
      }
    } else {
      const text = asText(f.data);
      flat.push({ name: f.name, text, bytes: typeof f.data === "string" ? text.length : f.data.length });
    }
  }
  const set: BoardFileSet = { drills: [], files: [], notes: [] };
  for (const f of flat) {
    const role = classifyFile(f.name, f.text);
    let used = false;
    if (role === "copper-top" && !set.copper) {
      set.copper = { name: baseName(f.name), text: f.text };
      used = true;
    } else if (role === "edge" && !set.edge) {
      set.edge = { name: baseName(f.name), text: f.text };
      used = true;
    } else if (role === "drill-pth" || role === "drill-npth" || role === "drill") {
      set.drills.push({ name: baseName(f.name), text: f.text });
      used = true;
    }
    set.files.push({ name: baseName(f.name), role, used, bytes: f.bytes });
  }
  // Plated files first, so PTH tool numbers stay stable.
  set.drills.sort((a, b) => Number(/npth/i.test(a.name ?? "")) - Number(/npth/i.test(b.name ?? "")));
  if (!set.copper) set.notes.push("no top copper Gerber (F_Cu / .gtl) found");
  if (!set.edge) set.notes.push("no board outline (Edge_Cuts / .gm1) found: the copper bounds are used and no cutout is milled");
  if (set.drills.length === 0) set.notes.push("no Excellon drill file found: no holes are drilled");
  return set;
}
