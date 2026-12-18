import { describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveName, buildManifest, hostTarget, sha256File } from "../../../scripts/build-release";
import { listSamples, resolveExamplesDir } from "../src/app";

const REPO = join(import.meta.dir, "../../..");

describe("examples folder", () => {
  test("defaults to the repo, env and option override it", () => {
    expect(resolveExamplesDir(undefined, {})).toBe(join(REPO, "examples"));
    expect(resolveExamplesDir(undefined, { FAB_MILL_EXAMPLES_DIR: "/x/ex" })).toBe("/x/ex");
    expect(resolveExamplesDir("/y/ex", { FAB_MILL_EXAMPLES_DIR: "/x/ex" })).toBe("/y/ex");
  });

  test("built-in samples resolve against a relocated examples folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fab-mill-ex-"));
    try {
      await cp(join(REPO, "examples/sample-board"), join(dir, "sample-board"), { recursive: true });
      const samples = await listSamples([], dir);
      expect(samples.map((s) => s.id)).toEqual(["sample-board"]);
      expect(samples[0]!.dir).toBe(join(dir, "sample-board"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("release manifest", () => {
  test("collects every archive with GitHub download URLs and hashes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fab-mill-rel-"));
    try {
      for (const [target, entry] of [
        [hostTarget(), "fab-mill"],
        ["portable", "fab-mill.js"],
      ] as const) {
        const pkg = join(dir, `pkg-${target}`);
        await mkdir(pkg);
        await writeFile(join(pkg, entry), "x");
        await writeFile(join(pkg, "addon.json"), JSON.stringify({ format: 1, version: "9.9.9", commit: "abc", target, entry }));
        const proc = Bun.spawn(["tar", "-czf", join(dir, archiveName(target)), "-C", pkg, entry, "addon.json"]);
        expect(await proc.exited).toBe(0);
      }
      const m = await buildManifest({ dir, tag: "v9.9.9" });
      expect(m.format).toBe(1);
      expect(m.version).toBe("9.9.9");
      expect(m.commit).toBe("abc");
      expect(Object.keys(m.artifacts).sort()).toEqual([hostTarget(), "portable"].sort());
      const p = m.artifacts.portable!;
      expect(p.filename).toBe("fab-mill-portable.tar.gz");
      expect(p.url).toBe("https://github.com/fabPlane/fab_mill/releases/download/v9.9.9/fab-mill-portable.tar.gz");
      expect(p.sha256).toBe(await sha256File(join(dir, p.filename)));
      expect(p.size).toBeGreaterThan(0);
      expect(p.entry).toBe("fab-mill.js");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
