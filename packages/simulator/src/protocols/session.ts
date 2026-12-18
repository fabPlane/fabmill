/**
 * Base for protocol front-ends: owns the byte sink, subscribes to machine events and kicks the
 * host clock whenever input arrives.
 */
import type { SimulatorHost } from "../host";
import type { MachineListener, VirtualMachine } from "../machine";

export type ByteSink = (data: Uint8Array | string) => void;

export abstract class ProtocolSession {
  private unsubscribe: () => void;
  /** Statistics useful in tests (overflows, bad frames, ...). */
  readonly stats = { linesIn: 0, bytesIn: 0, rxOverflows: 0, badFrames: 0, badCrc: 0 };

  constructor(
    readonly machine: VirtualMachine,
    readonly host: SimulatorHost,
    protected readonly send: ByteSink,
  ) {
    this.unsubscribe = machine.on(this.listener());
  }

  protected abstract listener(): MachineListener;

  /** Feed raw bytes from the link. */
  abstract receive(data: Uint8Array): void;

  /** Called once after the link opens (welcome banners). */
  start(): void {}

  dispose(): void {
    this.unsubscribe();
  }

  protected kick(): void {
    this.host.kick();
  }
}

export const f3 = (n: number) => (Math.abs(n) < 5e-4 ? 0 : n).toFixed(3);
export const f4 = (n: number) => (Math.abs(n) < 5e-5 ? 0 : n).toFixed(4);
