/**
 * Local TCP server for the simulator (default port 2222, like Carvera's WiFi port), so external
 * senders and our TCP transport can talk to it. Binds 127.0.0.1 by default.
 */
import type { Simulator, SimProtocol } from "./simulator";
import type { ProtocolSession } from "./protocols/session";

export interface TcpServerOptions {
  port?: number;
  hostname?: string;
  protocol: SimProtocol;
}

export interface RunningServer {
  port: number;
  hostname: string;
  stop(): void;
}

export function serveTcp(sim: Simulator, opts: TcpServerOptions): RunningServer {
  const hostname = opts.hostname ?? "127.0.0.1";
  const server = Bun.listen<{ session?: ProtocolSession }>({
    hostname,
    port: opts.port ?? 2222,
    socket: {
      open(socket) {
        const session = sim.createSession(opts.protocol, (d) => {
          socket.write(d);
        });
        socket.data = { session };
        session.start();
      },
      data(socket, data) {
        socket.data.session?.receive(new Uint8Array(data));
      },
      close(socket) {
        const s = socket.data.session;
        if (s) {
          s.dispose();
          sim.sessions.delete(s);
        }
      },
      error() {},
    },
  });
  return { port: server.port, hostname, stop: () => server.stop(true) };
}
