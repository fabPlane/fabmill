/**
 * stdin REPL: type G-code or console commands, see the machine's replies. Real-time commands:
 * "?" status, "!" hold, "~" resume, "^X" or "reset" for soft reset, "quit" to exit.
 */
import { createInterface } from "node:readline";
import type { Simulator, SimProtocol } from "./simulator";

export async function runRepl(sim: Simulator, protocol: SimProtocol = "grblhal"): Promise<void> {
  const decoder = new TextDecoder();
  const session = sim.createSession(protocol === "makera" ? "text" : protocol, (d) => {
    process.stdout.write(typeof d === "string" ? d : decoder.decode(d));
  });
  session.start();
  const rl = createInterface({ input: process.stdin, terminal: false, prompt: "sim> " });
  rl.prompt();
  for await (const raw of rl) {
    const line = raw.trim();
    if (line === "quit" || line === "exit") break;
    if (line === "?" || line === "!" || line === "~") session.receive(new TextEncoder().encode(line));
    else if (line === "^X" || line === "reset") session.receive(new Uint8Array([0x18]));
    else session.receive(new TextEncoder().encode(line + "\n"));
    await new Promise((r) => setTimeout(r, 20));
    rl.prompt();
  }
  rl.close();
  sim.stop();
}
