/**
 * Transport: a byte stream to a machine. Drivers only ever see this interface, so the same driver
 * runs over USB serial, TCP or an in-memory pipe to the simulator.
 */
import { toBytes } from "./bytes";
import { ToolError } from "./errors";

export type DataListener = (chunk: Uint8Array) => void;

export interface Transport {
  /** "virtual" | "tcp" | "serial" | ... */
  readonly kind: string;
  /** True when this transport can reach physical hardware (needs explicit opt-in). */
  readonly hardware: boolean;
  readonly isOpen: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
  write(data: Uint8Array | string): Promise<void>;
  /** Subscribe to inbound bytes; returns an unsubscribe function. */
  onData(listener: DataListener): () => void;
  onClose(listener: () => void): () => void;
  /** Optional modem-control lines (serial only). */
  setSignals?(signals: { dtr?: boolean; rts?: boolean }): Promise<void>;
}

/** Shared listener plumbing for Transport implementations. */
export abstract class BaseTransport implements Transport {
  abstract readonly kind: string;
  abstract readonly hardware: boolean;
  protected opened = false;
  private dataListeners = new Set<DataListener>();
  private closeListeners = new Set<() => void>();

  get isOpen(): boolean {
    return this.opened;
  }

  abstract open(): Promise<void>;
  abstract close(): Promise<void>;
  abstract write(data: Uint8Array | string): Promise<void>;

  onData(listener: DataListener): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  protected emitData(chunk: Uint8Array): void {
    for (const l of [...this.dataListeners]) l(chunk);
  }

  protected emitClose(): void {
    for (const l of [...this.closeListeners]) l();
  }

  protected assertOpen(): void {
    if (!this.opened) throw new ToolError("precondition", `${this.kind} transport is not open`);
  }
}

/**
 * One end of an in-memory duplex pipe. Bytes written on one end are delivered asynchronously
 * (next microtask) to the other end, which mimics a real link closely enough for protocol tests.
 */
export class VirtualEndpoint extends BaseTransport {
  readonly kind = "virtual";
  readonly hardware = false;
  peer: VirtualEndpoint | null = null;
  /** Every byte this endpoint has written (handy for "nothing was sent" assertions). */
  readonly written: Uint8Array[] = [];

  constructor(readonly name: string) {
    super();
  }

  async open(): Promise<void> {
    this.opened = true;
  }

  async close(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    this.emitClose();
  }

  async write(data: Uint8Array | string): Promise<void> {
    this.assertOpen();
    const bytes = toBytes(data).slice();
    this.written.push(bytes);
    const peer = this.peer;
    if (!peer) return;
    queueMicrotask(() => peer.deliver(bytes));
  }

  /** Called by the peer: inbound bytes. */
  deliver(bytes: Uint8Array): void {
    this.emitData(bytes);
  }

  bytesWritten(): number {
    return this.written.reduce((n, b) => n + b.length, 0);
  }
}

/** Create a connected pair: [host side, machine side]. Both start open. */
export function createVirtualPair(): [VirtualEndpoint, VirtualEndpoint] {
  const a = new VirtualEndpoint("host");
  const b = new VirtualEndpoint("machine");
  a.peer = b;
  b.peer = a;
  void a.open();
  void b.open();
  return [a, b];
}
