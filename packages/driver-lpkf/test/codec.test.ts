import { describe, expect, test } from "bun:test";
import { crc32IsoHdlc, ToolError } from "@fab-mill/core";
import {
  AA,
  GcodeTranslator,
  PA,
  TelegramStreamDecoder,
  WR,
  decodeTelegram,
  encodeTelegram,
  keepAlive,
  packCommands,
  provisionalSmcu4Dialect,
  smcu2Placeholder,
  smcu4Error,
} from "../src/index";

describe("SMCU4 telegram codec", () => {
  test("CRC-32/ISO-HDLC check value", () => {
    expect(crc32IsoHdlc("123456789")).toBe(0xcbf43926);
  });

  test("encode → decode round trip", () => {
    const t = { f1: 7, f2: 3, flags: 0x02, payload: "IN;!KA30000;PA 1000,2000;" };
    const text = encodeTelegram(t);
    expect(text).toMatch(/^#[0-9A-F]{8}070302[0-9A-F]{2}IN;/);
    expect(text.endsWith("\r")).toBe(true);
    const d = decodeTelegram(text);
    expect(d).toEqual({ ok: true, telegram: t });
    // CRC covers F1..PAYLOAD as ASCII
    expect(text.slice(1, 9)).toBe(crc32IsoHdlc(text.slice(9, -1)).toString(16).toUpperCase().padStart(8, "0"));
  });

  test("corrupted CRC and bad length are rejected", () => {
    const text = encodeTelegram({ f1: 1, f2: 0, flags: 0, payload: "OS;" });
    expect(decodeTelegram(text.replace("OS;", "OT;"))).toMatchObject({ ok: false, error: "crc" });
    expect(decodeTelegram(text.replace("03OS;", "04OS;"))).toMatchObject({ ok: false, error: "format" });
    expect(() => encodeTelegram({ f1: 0, f2: 0, flags: 0, payload: "x".repeat(256) })).toThrow();
  });

  test("stream decoder splits on CR and tolerates noise", () => {
    const a = encodeTelegram({ f1: 1, f2: 0, flags: 2, payload: "OS33;" });
    const b = encodeTelegram({ f1: 2, f2: 1, flags: 2, payload: "" });
    const d = new TelegramStreamDecoder();
    const out = [...d.push("\n junk" + a.slice(0, 10)), ...d.push(a.slice(10) + b)];
    expect(out.map((r) => r.ok && r.telegram.payload)).toEqual(["OS33;", ""]);
  });

  test("packCommands keeps payloads ≤ 255 chars", () => {
    const cmds = Array.from({ length: 100 }, (_, i) => PA(i * 1000, i * 2000));
    const payloads = packCommands(cmds);
    expect(payloads.length).toBeGreaterThan(1);
    expect(payloads.every((p) => p.length <= 255)).toBe(true);
    expect(payloads.join("")).toBe(cmds.map((c) => c + ";").join(""));
  });
});

describe("commands, errors, dialect", () => {
  test("encoder", () => {
    expect(keepAlive()).toBe("!KA30000");
    expect(WR(403, 1)).toBe("!WR 403,1");
    expect(AA(1000, 2000, -90)).toBe("AA 1000,2000,-90");
    expect(provisionalSmcu4Dialect.spindle(30000)).toEqual(["!SS 30000000", "!EM1"]);
    expect(provisionalSmcu4Dialect.toolChange(3)).toEqual(["!TC", "!TL 3"]);
  });

  test("reply parsing and error mapping", () => {
    expect(provisionalSmcu4Dialect.parseReply("OS33;ON1,-1500;E-2;RD403,1;")).toEqual([
      { kind: "status", word: 33 },
      { kind: "position", axis: 1, steps: -1500 },
      { kind: "error", code: -2 },
      { kind: "port", port: 403, value: 1 },
    ]);
    const e = smcu4Error(173);
    expect(e.code).toBe("unavailable");
    expect(e.details).toEqual({ lpkfError: 173 });
    expect(smcu4Error(1).message).toMatch(/\[U\]/);
  });

  test("translator: G-code subset", () => {
    const tr = new GcodeTranslator({
      dialect: provisionalSmcu4Dialect,
      stepsPerMm: 1000,
      origin: { x: 10, y: 20, z: -5 },
      pos: { x: 0, y: 0, z: 0 },
    });
    const cmds = (l: string) => tr.translate(l).flatMap((s) => (s.kind === "cmd" ? [s.command] : [`<${s.kind}>`]));
    expect(cmds("G0 X1 Y2")).toEqual(["PA 11000,22000"]);
    expect(cmds("G1 Z-0.5 F60")).toEqual(["VS 1000", "!VZ 1000,3", "!ZA -5500,3", "PD"]);
    expect(cmds("G1 X2")).toEqual(["PA 12000,22000"]);
    expect(cmds("G0 Z1")).toEqual(["!ZP -4000,3", "PU"]);
    expect(cmds("M801")).toEqual(["!WR 403,1"]);
    expect(cmds("M6 T2")).toEqual(["!TC", "!TL 2", "<sync>"]);
    tr.resync({ x: 12, y: 22, z: -4 });
    expect(cmds("G2 X3 Y2 I0.5 J0 F120")[0]).toBe("VS 2000");
    expect(cmds("G10 L2 P1 X0 Y0 Z0")).toEqual([]);
    expect(tr.origin).toEqual({ x: 0, y: 0, z: 0 });
    expect(() => tr.translate("G38.2 Z-5 F60")).toThrow(ToolError);
    expect(() => tr.translate("G32 X0 Y0")).toThrow(/auto-levelling/);
    expect(cmds("$H")).toEqual(["!IS 0", "<sync>"]);
  });

  test("SMCU2 placeholder throws unavailable", () => {
    expect(() => smcu2Placeholder()).toThrow(/SMCU2 not implemented/);
  });
});
