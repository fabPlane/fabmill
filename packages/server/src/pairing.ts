/**
 * Connecting without copying the link: fabDesk asks, shows a short code, and someone on this
 * computer approves that code (`fab-mill pair <code>`). Only then does the asker get the token.
 *
 * The code is no secret; it says which request is meant. The request id is the secret: it is given
 * only to the asker and is the only way to collect the token.
 */
import { randomInt } from "node:crypto";
import { ToolError } from "@fab-mill/core";
import { newToken } from "./config";

export const PAIRING_TTL_MS = 10 * 60_000;
const MAX_REQUESTS = 5;

export interface PairingRequest {
  id: string;
  code: string;
  client: string;
  state: "pending" | "approved" | "denied";
  expires: number;
  /** The token that was approved for this client; a later one needs a new approval. */
  token?: string;
}

export class PairingRequests {
  private readonly requests = new Map<string, PairingRequest>();

  constructor(private readonly now: () => number = Date.now) {}

  ask(client: string): PairingRequest {
    this.expire();
    if (this.requests.size >= MAX_REQUESTS) throw new ToolError("precondition", "too many connection requests are waiting; try again in a few minutes");
    let code: string;
    do code = String(randomInt(1_000_000)).padStart(6, "0");
    while ([...this.requests.values()].some((r) => r.code === code));
    // Shown in a terminal and to an agent, so keep it to plain words.
    const name = client.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 40) || "unnamed computer";
    const request: PairingRequest = { id: newToken(), code, client: name, state: "pending", expires: this.now() + PAIRING_TTL_MS };
    this.requests.set(request.id, request);
    return request;
  }

  /** `token` is the current one: an approval ends when `fab-mill link --reset` replaces it. */
  get(id: string, token: string): PairingRequest {
    this.expire();
    const r = this.requests.get(id);
    if (r?.token && r.token !== token) this.requests.delete(id);
    if (!r || !this.requests.has(id)) throw new ToolError("not_found", "this connection request has expired; ask again");
    return r;
  }

  pending(): PairingRequest[] {
    this.expire();
    return [...this.requests.values()].filter((r) => r.state === "pending");
  }

  decide(code: string, state: "approved" | "denied", token: string): PairingRequest {
    const r = this.pending().find((p) => p.code === code);
    if (!r) throw new ToolError("not_found", `no connection request with code ${code} is waiting`);
    r.state = state;
    if (state === "approved") r.token = token;
    return r;
  }

  private expire(): void {
    for (const [id, r] of this.requests) if (r.expires <= this.now()) this.requests.delete(id);
  }
}
