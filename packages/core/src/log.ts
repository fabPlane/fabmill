/** Tiny stderr logger (stdout stays free for CLI output / stdio MCP). Level via FAB_MILL_LOG. */

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const env = (typeof process !== "undefined" ? process.env.FAB_MILL_LOG : undefined) ?? "warn";
  return ORDER[(env as Level) in ORDER ? (env as Level) : "warn"];
}

function emit(level: Level, msg: string, data?: unknown): void {
  if (ORDER[level] < threshold()) return;
  const line = `[fab-mill] ${level} ${msg}${data === undefined ? "" : " " + JSON.stringify(data)}`;
  process.stderr.write(line + "\n");
}

export const logger = {
  debug: (msg: string, data?: unknown) => emit("debug", msg, data),
  info: (msg: string, data?: unknown) => emit("info", msg, data),
  warn: (msg: string, data?: unknown) => emit("warn", msg, data),
  error: (msg: string, data?: unknown) => emit("error", msg, data),
};
