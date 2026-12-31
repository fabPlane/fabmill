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

test("LPKF hardware still requires hardware opt-in", async () => {
  await expect(openConnection({ tcp: "localhost:2222", model: "S103" })).rejects.toThrow(/allowHardware/);
});

test("LPKF hardware requires an explicit model", async () => {
  await expect(openConnection({ tcp: "localhost:2222", driver: "lpkf", "allow-hardware": true })).rejects.toThrow(/--model/);
});

for (const [driver, model] of [["lpkf-smcu2", "S62"], ["lpkf", "S63"], ["lpkf", "S64"], ["lpkf", "S103"], ["lpkf", "S104"]] as const) {
  test(`${model} is simulator-only even with the hardware opt-in`, async () => {
    let connections = 0;
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: () => void connections++, data() {} } });
    try {
      await expect(openConnection({ tcp: `127.0.0.1:${server.port}`, driver, model, "allow-hardware": true }))
        .rejects.toThrow(/simulator-only/);
      expect(connections).toBe(0);
    } finally {
      server.stop(true);
    }
  });
}
