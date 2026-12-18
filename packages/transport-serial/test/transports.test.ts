import { describe, expect, test } from "bun:test";
import { assertHardwareAllowed, ToolError } from "@fab-mill/core";
import { createSimulator, serveTcp } from "@fab-mill/simulator";
import { createSerialTransport, createTcpTransport, createVirtualPair, MockSerialPort, SerialTransport } from "../src";

describe("serial transport", () => {
  test("works against an injected mock port, with DTR reset", async () => {
    const mock = new MockSerialPort();
    const t = new SerialTransport({ path: "/dev/mock", baudRate: 115200, dtrResetOnOpen: true }, () => mock, async () => {});
    const got: string[] = [];
    t.onData((c) => got.push(new TextDecoder().decode(c)));
    await t.open();
    expect(mock.signals).toEqual([{ dtr: false }, { dtr: true }]);
    await t.write("?");
    mock.inject("<Idle>\n");
    expect(new TextDecoder().decode(mock.writes[0])).toBe("?");
    expect(got).toEqual(["<Idle>\n"]);
    expect(t.hardware).toBe(true);
    expect(() => assertHardwareAllowed(t, false)).toThrow(ToolError);
    await t.close();
    expect(mock.isOpen).toBe(false);
  });
  test("default factory reports unavailable when serialport is not installed", async () => {
    const t = createSerialTransport({ path: "/dev/null-not-a-port", baudRate: 115200 });
    const err = await t.open().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("unavailable");
  });
});

describe("tcp transport", () => {
  test("talks to the simulator TCP server", async () => {
    const sim = createSimulator({ preset: "fabmill-v1" });
    const server = serveTcp(sim, { port: 0, protocol: "grblhal" });
    const t = createTcpTransport({ host: "127.0.0.1", port: server.port, simulator: true });
    let text = "";
    t.onData((c) => (text += new TextDecoder().decode(c)));
    await t.open();
    expect(t.hardware).toBe(false);
    await t.write("$I\n");
    for (let i = 0; i < 50 && !text.includes("ok"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(text).toContain("GrblHAL");
    expect(text).toContain("[VER:");
    await t.close();
    server.stop();
    sim.stop();
  });
  test("connection refused → unavailable", async () => {
    const t = createTcpTransport({ host: "127.0.0.1", port: 1, connectTimeoutMs: 500 });
    const err = await t.open().catch((e: unknown) => e);
    expect((err as ToolError).code).toBe("unavailable");
  });
  test("virtual pair is re-exported", () => {
    const [a, b] = createVirtualPair();
    expect(a.peer).toBe(b);
  });
});
