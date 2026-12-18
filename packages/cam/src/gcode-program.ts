/**
 * Minimal G-code program builder. Produces plain string lines with at most 4 decimals and keeps
 * the modal feed rate so F words are only written when they change.
 */

/** Format a number with at most `decimals` decimals and no trailing zeros. */
export function fmt(n: number, decimals = 4): string {
  const s = Number(n.toFixed(decimals)).toString();
  return s === "-0" ? "0" : s;
}

export interface Xyz {
  x?: number;
  y?: number;
  z?: number;
}

function axes(p: Xyz): string {
  let s = "";
  if (p.x !== undefined) s += ` X${fmt(p.x)}`;
  if (p.y !== undefined) s += ` Y${fmt(p.y)}`;
  if (p.z !== undefined) s += ` Z${fmt(p.z)}`;
  return s;
}

export class GcodeProgram {
  readonly lines: string[] = [];
  private feedRate: number | null = null;

  /** Append raw lines verbatim. */
  raw(...lines: string[]): this {
    this.lines.push(...lines);
    return this;
  }

  /** `(text)` comment; parentheses inside the text are replaced. */
  comment(text: string): this {
    this.lines.push(`(${text.replace(/[()]/g, "_")})`);
    return this;
  }

  rapid(p: Xyz): this {
    const a = axes(p);
    if (a !== "") this.lines.push(`G0${a}`);
    return this;
  }

  /** Linear feed move; F is emitted only when it differs from the modal feed. */
  feed(p: Xyz, feed?: number): this {
    const a = axes(p);
    if (a === "") return this;
    let f = "";
    if (feed !== undefined && feed !== this.feedRate) {
      f = ` F${fmt(feed)}`;
      this.feedRate = feed;
    }
    this.lines.push(`G1${a}${f}`);
    return this;
  }

  /** M6 T<n> followed by G43 H<n> (tool length offset). */
  toolChange(tool: number): this {
    this.lines.push(`M6 T${tool}`, `G43 H${tool}`);
    return this;
  }

  spindleOn(rpm: number): this {
    this.lines.push(`M3 S${fmt(rpm, 0)}`);
    return this;
  }

  spindleOff(): this {
    this.lines.push("M5");
    return this;
  }

  /** Probe toward Z (G38.2); resets the modal feed since the probe sets its own. */
  probeZ(z: number, feed: number): this {
    this.lines.push(`G38.2 Z${fmt(z)} F${fmt(feed)}`);
    this.feedRate = feed;
    return this;
  }

  /** Forget the modal feed (e.g. after inserting lines with their own F word). */
  resetFeed(): this {
    this.feedRate = null;
    return this;
  }

  toLines(): string[] {
    return this.lines.slice();
  }
}
