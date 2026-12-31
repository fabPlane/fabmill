import { expect, test } from "bun:test";
import { LPKF_MODELS } from "@fab-mill/protocol";
import { createSimulator, decodeSmcu4, encodeSmcu4, LpkfSession } from "../src";

const bytes = (s: string) => new TextEncoder().encode(s);

for (const model of ["S63", "S64", "S103", "S104"] as const) {
  test(`${model} provisional and numbered wire replies and limits`, () => {
    const profile = LPKF_MODELS[model];
    const sim = createSimulator({ preset: "lpkf-" + model.toLowerCase() });
    const output: string[] = [];
    const session = sim.createSession("lpkf-smcu4", data => output.push(String(data)));
    if (!(session instanceof LpkfSession)) throw new Error("wrong session");
    const exchange = (flags: number, payload = "", f1 = 3) => {
      session.receive(bytes(encodeSmcu4({ f1, f2: 0, flags, payload })));
      return output.splice(0).map(raw => decodeSmcu4(raw.trim()));
    };
    try {
      expect(exchange(0, "IN;OS;")).toMatchObject([{ flags: 2, payload: "OS0;" }]);
      expect(exchange(0, `!TL ${profile.slots + 1};`)).toMatchObject([{ payload: "E1;" }]);
      expect(exchange(4)).toMatchObject([{ flags: 5, payload: "" }]);
      expect(exchange(16, "", 6)).toMatchObject([{ flags: 2, f2: 6, payload: "" }]);
      expect(exchange(0, "AC!RV21;")).toMatchObject([
        { flags: 2, f2: 3, payload: "" }, { flags: 0, f2: 3, payload: `AC${profile.rv21DeviceId};` },
      ]);
      for (const invalid of [`!RM${profile.maxRpm / 1000 + 1}`, `!TC${profile.slots + 1}`, "!TC0",
        "PA-1,0", "PA0,305001", `!ZA${profile.travel.z * 1000 + 1},2`, "!ON3"]) {
        expect(exchange(0, `01${invalid};`)).toMatchObject([{ flags: 2 }, { payload: "01E1;" }]);
      }
      session.emitEvent(7);
      expect(decodeSmcu4(output.pop()!.trim())).toMatchObject({ flags: 128, payload: "E7;" });
      expect(exchange(0, "AB!WR0,8,8;")).toMatchObject([{ flags: 2 }, { payload: "ABE0;" }]);
      expect(session.portValue(0)).toBe(8);
      expect(exchange(2)).toEqual([]);
    } finally {
      sim.stop();
    }
  });
}

test("S62 accepts fragmented ASCII and rejects out-of-range commands", () => {
  const sim = createSimulator({ preset: "lpkf-s62" });
  const output: string[] = [];
  const session = sim.createSession("lpkf-smcu2", data => output.push(String(data).trim()));
  try {
    session.receive(bytes("IN;OI;OS;!R"));
    session.receive(bytes("M63;!TC11;!ZA35001,2;PA229001,0;\r\n"));
    expect(output).toEqual(["E0;", "S62;", "OS0;", "E1;", "E1;", "E1;", "E1;"]);
  } finally {
    sim.stop();
  }
});
