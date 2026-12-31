/** Offline correlation of the CircuitPro PM 2.3 host exchange observed against an
 * emulated S63. This is deliberately not wired into LpkfDriver or a Transport.
 * Real controller replies and watchdog behaviour remain unverified. */
import type { Smcu4Telegram } from "./telegram";

export type ObservedReply =
  | { kind: "unrelated" }
  | { kind: "transport-ack" }
  | { kind: "completion"; result: string };

/** The command ID is distinct from the telegram's rolling 0–9 transmit slot. */
export function observedCommandId(t: Smcu4Telegram): string | undefined {
  if (t.flags !== 0 || !Number.isInteger(t.f1) || t.f1 < 0 || t.f1 > 9) return;
  return /^([0-9A-F]{2})[^;\s]+;$/.exec(t.payload)?.[1];
}

/** Classify a reply without interpreting its result or treating an empty ACK
 * as command completion. Only the matching numbered payload after the ACK is
 * eligible; the caller separately decides how to interpret that result. */
export function classifyObservedReply(
  request: Smcu4Telegram,
  reply: Smcu4Telegram,
  transportAckSeen: boolean,
): ObservedReply {
  const id = observedCommandId(request);
  if (!id || reply.f2 !== request.f1 || !Number.isInteger(reply.f1) || reply.f1 < 0 || reply.f1 > 9) {
    return { kind: "unrelated" };
  }
  if (reply.flags === 2 && reply.payload === "") return { kind: "transport-ack" };
  if (transportAckSeen && reply.flags === 0 && reply.payload.startsWith(id)) {
    const result = reply.payload.slice(id.length);
    if (/^[^;\r\n]+;$/.test(result)) return { kind: "completion", result: result.slice(0, -1) };
  }
  return { kind: "unrelated" };
}
