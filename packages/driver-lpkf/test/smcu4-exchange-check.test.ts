import { describe, expect, test } from "bun:test";
import { Smcu4ExchangeCheck, type ExchangeDirection } from "../src/smcu4-exchange-check";
import { encodeTelegram, type Smcu4Telegram } from "../src/telegram";

function feed(r: Smcu4ExchangeCheck, direction: ExchangeDirection, t: Smcu4Telegram): void {
  r.accept(direction, encodeTelegram(t));
}
const tx = (slot: number, id: string): Smcu4Telegram => ({ f1: slot, f2: 0, flags: 0, payload: `${id}OS;` });
const ack = (slot: number): Smcu4Telegram => ({ f1: 0, f2: slot, flags: 2, payload: "" });
const result = (slot: number, machineSlot: number, id: string): Smcu4Telegram =>
  ({ f1: machineSlot, f2: slot, flags: 0, payload: `${id}0;` });

function query(r: Smcu4ExchangeCheck, slot: number, machineSlot: number, id: string): void {
  feed(r, "H->M", tx(slot, id));
  feed(r, "M->H", ack(slot));
  feed(r, "M->H", result(slot, machineSlot, id));
}

describe("offline SMCU4 exchange check", () => {
  test("tracks independent command and delayed result acknowledgement slots", () => {
    const r = new Smcu4ExchangeCheck();
    feed(r, "H->M", { f1: 0, f2: 0, flags: 4, payload: "" });
    feed(r, "M->H", { f1: 0, f2: 0, flags: 5, payload: "" });
    for (let i = 0; i < 5; i++) query(r, (8 + i) % 10, (8 + i) % 10, ((254 + i) % 256).toString(16).toUpperCase().padStart(2, "0"));
    for (let i = 0; i < 5; i++) feed(r, "H->M", ack((8 + i) % 10));
    expect(r.finish()).toEqual({ frames: 22, commands: 5, transportAcks: 5, completions: 5, hostAcks: 5, controlFrames: 2, maxUnackedReplies: 5 });
  });
  test("an ACK alone cannot complete a command or permit the next one", () => {
    const r = new Smcu4ExchangeCheck();
    feed(r, "H->M", tx(0, "01"));
    feed(r, "M->H", ack(0));
    expect(() => feed(r, "H->M", tx(1, "02"))).toThrow(/previous command awaits completion/);
    expect(() => r.finish()).toThrow(/previous exchange error/);
  });
  test("wrong ID, bad slot and completion before ACK fail closed", () => {
    const early = new Smcu4ExchangeCheck();
    feed(early, "H->M", tx(0, "01"));
    expect(() => feed(early, "M->H", result(0, 2, "01"))).toThrow(/premature/);
    const stale = new Smcu4ExchangeCheck();
    feed(stale, "H->M", tx(0, "01"));
    feed(stale, "M->H", ack(0));
    expect(() => feed(stale, "M->H", result(0, 2, "02"))).toThrow(/unmatched/);
    const mismatch = new Smcu4ExchangeCheck();
    feed(mismatch, "H->M", tx(0, "01"));
    expect(() => feed(mismatch, "M->H", ack(1))).toThrow(/wrong command slot/);
  });
  test("duplicate result slot, orphan or truncated host ACK fail", () => {
    const reuse = new Smcu4ExchangeCheck();
    query(reuse, 0, 3, "01");
    expect(() => query(reuse, 1, 3, "02")).toThrow(/reused/);
    const orphan = new Smcu4ExchangeCheck();
    expect(() => feed(orphan, "H->M", ack(0))).toThrow(/orphan/);
    const truncated = new Smcu4ExchangeCheck();
    query(truncated, 0, 3, "01");
    expect(() => truncated.finish()).toThrow(/truncated host/);
  });
  test("corrupted and empty traces cannot be verified", () => {
    const r = new Smcu4ExchangeCheck();
    const raw = encodeTelegram(tx(0, "01"));
    expect(() => r.accept("H->M", raw.replace("01OS;", "01OT;"))).toThrow(/invalid crc/);
    expect(() => new Smcu4ExchangeCheck().finish()).toThrow(/no numbered exchanges/);
  });
});
