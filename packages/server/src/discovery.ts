/**
 * Optional announcement on the local network (mDNS / DNS-SD, "Bonjour"), so fabDesk can list this
 * server without a typed address. It says only what is needed to show it: never the token.
 */
import { Bonjour } from "bonjour-service";
import { logger } from "@fab-mill/core";

/** Service type: `_fabmill._tcp.local`. */
export const DISCOVERY_TYPE = "fabmill";

export interface Announcement {
  id: string;
  name: string;
  version: string;
  port: number;
}

/** Start announcing; returns a function that says goodbye and stops. */
export function announce(a: Announcement): () => Promise<void> {
  let warned = false;
  const failed = (e: unknown) => {
    if (!warned) logger.warn("server: cannot announce on the local network", { message: e instanceof Error ? e.message : String(e) });
    warned = true;
  };
  const bonjour = new Bonjour({}, failed);
  try {
    // The id keeps two mills with the same name apart, so there is no name to probe for.
    bonjour.publish({
      name: `${a.name.slice(0, 40)} ${a.id.slice(0, 6)}`,
      type: DISCOVERY_TYPE,
      port: a.port,
      probe: false,
      disableIPv6: true,
      txt: { id: a.id, name: a.name, version: a.version },
    });
  } catch (e) {
    failed(e);
  }
  return () =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        bonjour.destroy();
        resolve();
      };
      const timer = setTimeout(done, 1000);
      bonjour.unpublishAll(done);
    });
}
