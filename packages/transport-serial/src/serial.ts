/**
 * Serial transport behind a mockable port interface. The native `serialport` package is NOT a
 * dependency (native addons and Bun's `bun build --compile` don't mix, see fabDesk notes); a
 * caller can inject any SerialPortLike factory. Without one we try a dynamic import of
 * "serialport" and, if it is not installed or fails to load under Bun, throw
 * ToolError("unavailable"). Tests always inject a mock — no real port is ever opened in CI.
 */
import { BaseTransport, toBytes, ToolError } from "@fab-mill/core";

export interface SerialOptions {
  path: string;
  baudRate: number;
  dataBits?: 7 | 8;
  stopBits?: 1 | 2;
  parity?: "none" | "even" | "odd";
  /** Carvera resets its serial side by toggling DTR low→high on open (0.5 s each). */
  dtrResetOnOpen?: boolean;
}

/** The minimal surface we need from a serial port implementation. */
export interface SerialPortLike {
  open(): Promise<void>;
  close(): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  onData(listener: (chunk: Uint8Array) => void): void;
  onClose(listener: () => void): void;
  set?(signals: { dtr?: boolean; rts?: boolean }): Promise<void>;
}

export type SerialPortFactory = (opts: SerialOptions) => SerialPortLike | Promise<SerialPortLike>;

export class SerialTransport extends BaseTransport {
  readonly kind = "serial";
  readonly hardware = true;
  private port: SerialPortLike | null = null;

  constructor(
    readonly options: SerialOptions,
    private readonly factory: SerialPortFactory = loadNativeSerialPort,
    private readonly delay: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    super();
  }

  async open(): Promise<void> {
    if (this.opened) return;
    const port = await this.factory(this.options);
    port.onData((c) => this.emitData(c));
    port.onClose(() => {
      const was = this.opened;
      this.opened = false;
      if (was) this.emitClose();
    });
    await port.open();
    this.port = port;
    this.opened = true;
    if (this.options.dtrResetOnOpen && port.set) {
      await port.set({ dtr: false });
      await this.delay(500);
      await port.set({ dtr: true });
      await this.delay(500);
    }
  }

  async close(): Promise<void> {
    if (!this.port) return;
    const p = this.port;
    this.port = null;
    this.opened = false;
    await p.close();
    this.emitClose();
  }

  async write(data: Uint8Array | string): Promise<void> {
    this.assertOpen();
    await this.port!.write(toBytes(data));
  }

  async setSignals(signals: { dtr?: boolean; rts?: boolean }): Promise<void> {
    this.assertOpen();
    if (!this.port!.set) throw new ToolError("unavailable", "serial port does not support modem-control lines");
    await this.port!.set(signals);
  }
}

/**
 * Default factory: dynamic import of the optional native "serialport" package. Kept dynamic and
 * untyped so the repo builds without it.
 */
export const loadNativeSerialPort: SerialPortFactory = async (opts) => {
  let mod: unknown;
  try {
    const name = "serialport";
    mod = await import(/* @vite-ignore */ name);
  } catch (err) {
    throw new ToolError(
      "unavailable",
      `native serial support is not available (optional package "serialport" not installed or not loadable under Bun): ${String(err)}`,
    );
  }
  const SerialPort = (mod as { SerialPort?: new (o: Record<string, unknown>) => NativePort }).SerialPort;
  if (!SerialPort) throw new ToolError("unavailable", "serialport module has no SerialPort export");
  const native = new SerialPort({ path: opts.path, baudRate: opts.baudRate, autoOpen: false });
  return {
    open: () => new Promise<void>((res, rej) => native.open((e) => (e ? rej(e) : res()))),
    close: () => new Promise<void>((res) => native.close(() => res())),
    write: (d) => new Promise<void>((res, rej) => native.write(Buffer.from(d), (e) => (e ? rej(e) : res()))),
    onData: (l) => native.on("data", (b: Uint8Array) => l(new Uint8Array(b))),
    onClose: (l) => native.on("close", () => l()),
    set: (s) => new Promise<void>((res, rej) => native.set(s, (e) => (e ? rej(e) : res()))),
  };
};

interface NativePort {
  open(cb: (e?: Error | null) => void): void;
  close(cb: () => void): void;
  write(d: Uint8Array, cb: (e?: Error | null) => void): void;
  on(ev: string, cb: (...a: never[]) => void): void;
  set(s: { dtr?: boolean; rts?: boolean }, cb: (e?: Error | null) => void): void;
}

export function createSerialTransport(options: SerialOptions, factory?: SerialPortFactory): SerialTransport {
  return new SerialTransport(options, factory);
}

/** In-memory mock port for tests: records writes, lets the test inject inbound data. */
export class MockSerialPort implements SerialPortLike {
  readonly writes: Uint8Array[] = [];
  readonly signals: Array<{ dtr?: boolean; rts?: boolean }> = [];
  isOpen = false;
  private dataL: Array<(c: Uint8Array) => void> = [];
  private closeL: Array<() => void> = [];

  async open(): Promise<void> {
    this.isOpen = true;
  }
  async close(): Promise<void> {
    this.isOpen = false;
    for (const l of this.closeL) l();
  }
  async write(data: Uint8Array): Promise<void> {
    this.writes.push(data);
  }
  onData(l: (c: Uint8Array) => void): void {
    this.dataL.push(l);
  }
  onClose(l: () => void): void {
    this.closeL.push(l);
  }
  async set(s: { dtr?: boolean; rts?: boolean }): Promise<void> {
    this.signals.push(s);
  }
  inject(data: Uint8Array | string): void {
    const bytes = toBytes(data);
    for (const l of this.dataL) l(bytes);
  }
}
