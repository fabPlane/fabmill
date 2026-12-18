/** Driver registry: drivers register a factory; the bridge and CLI look them up by id. */
import { ToolError } from "./errors";
import type { MachineDriver } from "./driver";
import type { Transport } from "./transport";

export interface DriverFactory<Options = Record<string, unknown>> {
  id: string;
  name: string;
  description: string;
  /** Wire protocols this driver speaks ("grbl", "makera", "text", "lpkf-smcu4"). */
  protocols: string[];
  /** True when parts of the protocol are provisional (unverified against hardware). */
  provisional?: boolean;
  create(transport: Transport, options?: Options): MachineDriver;
}

export class DriverRegistry {
  private factories = new Map<string, DriverFactory<never>>();

  register<O>(factory: DriverFactory<O>): this {
    if (this.factories.has(factory.id)) {
      throw new ToolError("invalid_args", `driver "${factory.id}" already registered`);
    }
    this.factories.set(factory.id, factory as DriverFactory<never>);
    return this;
  }

  get(id: string): DriverFactory<Record<string, unknown>> {
    const f = this.factories.get(id);
    if (!f) throw new ToolError("not_found", `unknown driver "${id}" (have: ${this.ids().join(", ")})`);
    return f as unknown as DriverFactory<Record<string, unknown>>;
  }

  has(id: string): boolean {
    return this.factories.has(id);
  }

  ids(): string[] {
    return [...this.factories.keys()];
  }

  list(): Array<Omit<DriverFactory, "create">> {
    return [...this.factories.values()].map(({ create: _c, ...rest }) => rest);
  }
}
