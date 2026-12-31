import { expect, test } from "bun:test";
import { openConnection } from "../src/connect";

for (const model of ["s62", "s63", "s64", "s103", "s104"]) {
  test(`CLI selects ${model} from preset`, async () => {
    const c = await openConnection({ sim: "lpkf-" + model });
    try {
      expect(c.driver.info?.model).toBe("LPKF ProtoMat " + model.toUpperCase());
      expect(c.driver.info?.protocol).toBe(model === "s62" ? "lpkf-smcu2" : "lpkf-smcu4");
    } finally {
      await c.close();
    }
  });
}

test("observed mode still requires hardware opt-in", async () => {
  await expect(openConnection({ tcp: "localhost:2222", model: "S103", observed: true })).rejects.toThrow(/allowHardware/);
});
