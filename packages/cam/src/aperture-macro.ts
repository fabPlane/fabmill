/**
 * Gerber aperture macros (%AM). A macro body is kept as parsed statements; instantiating it with
 * the %AD parameters evaluates the arithmetic ($n variables, + - x /, parentheses, unary minus,
 * $n= assignments) and yields concrete primitives in millimetres.
 */

/** A primitive with evaluated, unit-converted (mm) modifiers. Rotation is degrees CCW about the macro origin. */
export type MacroPrimitive =
  | { kind: "circle"; dark: boolean; diameter: number; x: number; y: number; rotation: number }
  | {
      kind: "vectorLine";
      dark: boolean;
      width: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      rotation: number;
    }
  | {
      kind: "centerLine";
      dark: boolean;
      width: number;
      height: number;
      x: number;
      y: number;
      rotation: number;
    }
  | { kind: "outline"; dark: boolean; points: { x: number; y: number }[]; rotation: number }
  | {
      kind: "polygon";
      dark: boolean;
      vertices: number;
      x: number;
      y: number;
      diameter: number;
      rotation: number;
    }
  | {
      kind: "thermal";
      x: number;
      y: number;
      outer: number;
      inner: number;
      gap: number;
      rotation: number;
    };

type Statement =
  | { kind: "assign"; variable: number; expr: string }
  | { kind: "primitive"; code: number; args: string[] };

export interface MacroTemplate {
  name: string;
  statements: Statement[];
}

/** Parse the body of an %AM block: `parts` are the `*`-separated pieces after `AM<name>`. */
export function parseMacro(name: string, parts: string[]): MacroTemplate {
  const statements: Statement[] = [];
  for (const raw of parts) {
    const part = raw.trim();
    if (part === "") continue;
    if (/^0(\s|,|$)/.test(part)) continue; // comment primitive
    const compact = part.replace(/\s+/g, "");
    const assign = /^\$(\d+)=(.*)$/.exec(compact);
    if (assign) {
      statements.push({ kind: "assign", variable: Number(assign[1]), expr: assign[2] ?? "0" });
      continue;
    }
    const [code, ...args] = compact.split(",");
    statements.push({ kind: "primitive", code: Number(code), args });
  }
  return { name, statements };
}

/** Evaluate a macro with the aperture parameters. `unitScale` converts file units to mm. */
export function instantiateMacro(
  template: MacroTemplate,
  params: number[],
  unitScale: number,
  warn: (msg: string) => void,
): MacroPrimitive[] {
  const vars = new Map<number, number>();
  params.forEach((v, i) => vars.set(i + 1, v));
  const out: MacroPrimitive[] = [];
  for (const st of template.statements) {
    if (st.kind === "assign") {
      vars.set(st.variable, evaluateExpression(st.expr, vars));
      continue;
    }
    const a = st.args.map((e) => evaluateExpression(e, vars));
    const n = (i: number): number => a[i] ?? 0;
    const L = (i: number): number => n(i) * unitScale;
    const dark = (i: number): boolean => {
      const e = n(i);
      if (e === 2) warn(`macro ${template.name}: exposure toggle (2) treated as on`);
      return e !== 0;
    };
    switch (st.code) {
      case 1:
        out.push({
          kind: "circle",
          dark: dark(0),
          diameter: L(1),
          x: L(2),
          y: L(3),
          rotation: n(4),
        });
        break;
      case 2:
      case 20:
        out.push({
          kind: "vectorLine",
          dark: dark(0),
          width: L(1),
          x1: L(2),
          y1: L(3),
          x2: L(4),
          y2: L(5),
          rotation: n(6),
        });
        break;
      case 21:
        out.push({
          kind: "centerLine",
          dark: dark(0),
          width: L(1),
          height: L(2),
          x: L(3),
          y: L(4),
          rotation: n(5),
        });
        break;
      case 22: // deprecated lower-left line: convert to centre form
        out.push({
          kind: "centerLine",
          dark: dark(0),
          width: L(1),
          height: L(2),
          x: L(3) + L(1) / 2,
          y: L(4) + L(2) / 2,
          rotation: n(5),
        });
        break;
      case 4: {
        const count = Math.round(n(1));
        const points: { x: number; y: number }[] = [];
        for (let i = 0; i <= count; i++) points.push({ x: L(2 + 2 * i), y: L(3 + 2 * i) });
        out.push({ kind: "outline", dark: dark(0), points, rotation: n(4 + 2 * count) });
        break;
      }
      case 5:
        out.push({
          kind: "polygon",
          dark: dark(0),
          vertices: Math.round(n(1)),
          x: L(2),
          y: L(3),
          diameter: L(4),
          rotation: n(5),
        });
        break;
      case 7:
        out.push({
          kind: "thermal",
          x: L(0),
          y: L(1),
          outer: L(2),
          inner: L(3),
          gap: L(4),
          rotation: n(5),
        });
        break;
      default:
        warn(`macro ${template.name}: unsupported primitive ${st.code} ignored`);
    }
  }
  return out;
}

/**
 * Evaluate a macro arithmetic expression. Grammar:
 *   expr := term (('+'|'-') term)* ; term := factor (('x'|'X'|'/') factor)* ;
 *   factor := ('+'|'-') factor | number | '$'n | '(' expr ')'
 * Undefined variables evaluate to 0, as the Gerber spec prescribes.
 */
export function evaluateExpression(src: string, vars: ReadonlyMap<number, number>): number {
  const s = src.replace(/\s+/g, "");
  let i = 0;
  const peek = (): string => s[i] ?? "";
  const expr = (): number => {
    let v = term();
    for (;;) {
      const c = peek();
      if (c === "+") {
        i++;
        v += term();
      } else if (c === "-") {
        i++;
        v -= term();
      } else return v;
    }
  };
  const term = (): number => {
    let v = factor();
    for (;;) {
      const c = peek();
      if (c === "x" || c === "X") {
        i++;
        v *= factor();
      } else if (c === "/") {
        i++;
        v /= factor();
      } else return v;
    }
  };
  const factor = (): number => {
    const c = peek();
    if (c === "-") {
      i++;
      return -factor();
    }
    if (c === "+") {
      i++;
      return factor();
    }
    if (c === "(") {
      i++;
      const v = expr();
      if (peek() === ")") i++;
      return v;
    }
    if (c === "$") {
      i++;
      const m = /^\d+/.exec(s.slice(i));
      if (!m) throw new Error(`bad variable in "${src}"`);
      i += m[0].length;
      return vars.get(Number(m[0])) ?? 0;
    }
    const m = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(i));
    if (!m) throw new Error(`bad expression "${src}" at ${i}`);
    i += m[0].length;
    return Number(m[0]);
  };
  if (s === "") return 0;
  const v = expr();
  if (i !== s.length) throw new Error(`trailing characters in expression "${src}"`);
  return v;
}
