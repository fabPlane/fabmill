/** Small byte helpers shared by transports, framings and line splitters. */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toBytes(data: Uint8Array | string): Uint8Array {
  return typeof data === "string" ? enc.encode(data) : data;
}

export function bytesToString(data: Uint8Array): string {
  return dec.decode(data);
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function hex(data: Uint8Array): string {
  return Array.from(data, (b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
}

/**
 * Accumulates text and yields complete lines (split on \n, \r stripped). Used by every text
 * protocol on both the host and simulator side.
 */
export class LineSplitter {
  private buf = "";

  push(chunk: Uint8Array | string): string[] {
    this.buf += typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
    const out: string[] = [];
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      out.push(this.buf.slice(0, idx).replace(/\r$/, ""));
      this.buf = this.buf.slice(idx + 1);
    }
    return out;
  }

  get pending(): string {
    return this.buf;
  }

  reset(): void {
    this.buf = "";
  }
}
