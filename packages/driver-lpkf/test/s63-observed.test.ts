import { createVirtualPair } from "@fab-mill/core";
import { Smcu4Link, createSmcu4ObservedDialect } from "../src";

import { describe, expect, test } from "bun:test";
import { classifyObservedReply, observedCommandId } from "../src/s63-observed";
import { decodeTelegram, encodeTelegram, TelegramStreamDecoder, type Smcu4Telegram } from "../src/telegram";

// Synthetic non-machine test values; reset/control frames were observed from
// the CircuitPro PM 2.3 host using the virtual S63 (not physical hardware).
const request: Smcu4Telegram = { f1: 9, f2: 0, flags: 0, payload: "FFOS;" };
const ack: Smcu4Telegram = { f1: 3, f2: 9, flags: 2, payload: "" };
const response: Smcu4Telegram = { f1: 4, f2: 9, flags: 0, payload: "FF0;" };

describe("observed S63 host exchange (offline)", () => {
  test("observed initial control frames round-trip byte for byte", () => {
    for (const raw of ["#C70125DF00000400\r", "#1B64DF5C06001000\r"]) {
      const result = decodeTelegram(raw);
      expect(result.ok).toBe(true);
      if (result.ok) expect(encodeTelegram(result.telegram)).toBe(raw);
    }
  });
  test("transport ACK is not a completion; matching numbered data is", () => {
    expect(classifyObservedReply(request, ack, false)).toEqual({ kind: "transport-ack" });
    expect(classifyObservedReply(request, response, false)).toEqual({ kind: "unrelated" });
    expect(classifyObservedReply(request, response, true)).toEqual({ kind: "completion", result: "0" });
    expect(classifyObservedReply(request, { ...response, payload: "FFE9;" }, true))
      .toEqual({ kind: "completion", result: "E9" });
  });
  test("slot and command identifier roll independently; stale/wrong replies are ignored", () => {
    const next = { ...request, f1: 0, payload: "00OS;" };
    expect(observedCommandId(request)).toBe("FF");
    expect(observedCommandId(next)).toBe("00");
    expect(classifyObservedReply(next, response, true)).toEqual({ kind: "unrelated" });
    expect(classifyObservedReply(next, { ...response, f2: 0 }, true)).toEqual({ kind: "unrelated" });
    expect(classifyObservedReply(next, { ...response, f2: 0, payload: "000;" }, true))
      .toEqual({ kind: "completion", result: "0" });
  });
  test("malformed commands, multi-token or nonempty ACKs are not accepted", () => {
    for (const payload of ["OS;", "ffOS;", "FFOS;OS;", "FFOS", "FF OS;"]) {
      expect(observedCommandId({ ...request, payload })).toBeUndefined();
    }
    expect(classifyObservedReply(request, { ...ack, payload: "FFE0;" }, true)).toEqual({ kind: "unrelated" });
    expect(classifyObservedReply(request, { ...response, payload: "FFE0;FF0;" }, true)).toEqual({ kind: "unrelated" });
    expect(classifyObservedReply(request, { ...response, f1: 10 }, true)).toEqual({ kind: "unrelated" });
  });
  test("fragmented ACK/completion decode and corrupted reply stays rejected", () => {
    const a = encodeTelegram(ack);
    const b = encodeTelegram(response);
    const decoder = new TelegramStreamDecoder();
    expect(decoder.push(a.slice(0, 9))).toEqual([]);
    expect(decoder.push(a.slice(9) + b)).toEqual([
      { ok: true, telegram: ack }, { ok: true, telegram: response },
    ]);
    expect(decodeTelegram(b.replace("FF0;", "FF1;"))).toMatchObject({ ok: false, error: "crc" });
  });
});

test("live link requires matching ACK and completion across unsolicited traffic", async () => {
  const [host, peer] = createVirtualPair();
  const link = new Smcu4Link(host, createSmcu4ObservedDialect("S63"), 200);
  link.start();
  const events: string[] = [];
  link.onUnsolicited(t => { if (t.flags === 128) events.push(t.payload); });
  const reply = (flags: number, payload = "", f2 = 0) =>
    peer.write(encodeTelegram({ f1: 1, f2, flags, payload }));
  try {
    let done = false;
    const pending = link.request("OS;").then(r => { done = true; return r; });
    await reply(0, "011;");
    await reply(2, "", 7);
    await reply(0, "012;");
    await reply(2);
    await reply(0x48);
    expect(link.lastHeartbeatAt).toBeNull();
    await reply(8);
    await reply(128, "E9;");
    await reply(0, "FF1;");
    await Bun.sleep(1);
    expect(done).toBe(false);
    expect(events).toEqual(["E9;"]);
    expect(link.lastHeartbeatAt).toBeGreaterThan(0);
    await reply(0, "013;");
    expect((await pending).tokens).toEqual([{ kind: "status", word: 3 }]);
  } finally {
    link.stop();
    await host.close();
    await peer.close();
  }
});
