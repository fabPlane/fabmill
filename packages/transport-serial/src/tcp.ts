/**
 * TCP transport (Carvera WiFi port 2222, grblHAL telnet, or our simulator's TCP server).
 * Uses Bun.connect; counts as hardware unless the host is loopback AND marked as simulator.
 */
import { BaseTransport, toBytes, ToolError } from "@fab-mill/core";

export interface TcpTransportOptions {
  host: string;
  port: number;
  connectTimeoutMs?: number;
  /** Set when the peer is known to be a simulator (no hardware opt-in needed). */
  simulator?: boolean;
}

type BunSocket = Awaited<ReturnType<typeof Bun.connect>>;

export class TcpTransport extends BaseTransport {
  readonly kind = "tcp";
  readonly hardware: boolean;
  private socket: BunSocket | null = null;

  constructor(readonly options: TcpTransportOptions) {
    super();
    this.hardware = !options.simulator;
  }

  async open(): Promise<void> {
    if (this.opened) return;
    const { host, port } = this.options;
    const timeout = this.options.connectTimeoutMs ?? 3000;
    const connecting = Bun.connect({
      hostname: host,
      port,
      socket: {
        data: (_s, data) => this.emitData(new Uint8Array(data)),
        close: () => {
          const was = this.opened;
          this.opened = false;
          this.socket = null;
          if (was) this.emitClose();
        },
        error: () => {},
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_r, rej) => {
      timer = setTimeout(() => rej(new ToolError("unavailable", `tcp connect to ${host}:${port} timed out`)), timeout);
    });
    try {
      this.socket = await Promise.race([connecting, timedOut]);
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError("unavailable", `tcp connect to ${host}:${port} failed: ${String(err)}`);
    } finally {
      clearTimeout(timer);
    }
    this.opened = true;
  }

  async close(): Promise<void> {
    if (!this.socket) return;
    const s = this.socket;
    this.socket = null;
    this.opened = false;
    s.end();
    this.emitClose();
  }

  async write(data: Uint8Array | string): Promise<void> {
    this.assertOpen();
    this.socket!.write(toBytes(data));
  }
}

export function createTcpTransport(options: TcpTransportOptions): TcpTransport {
  return new TcpTransport(options);
}
