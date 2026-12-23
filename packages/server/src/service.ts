/**
 * Keep the job server running in the background, as the current user:
 *   macOS   ~/Library/LaunchAgents/com.fabplane.fab-mill.plist   (starts at login)
 *   Linux   ~/.config/systemd/user/fab-mill.service              (starts at boot when lingering is on)
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { selfCommand } from "./prepare";

export const LAUNCHD_LABEL = "com.fabplane.fab-mill";
export const SYSTEMD_UNIT = "fab-mill.service";

export interface ServiceSpec {
  command: string[];
  env: Record<string, string>;
  logFile: string;
}

/** The installed launcher when there is one, so an upgrade is picked up on the next restart. */
export function serviceCommand(env: Record<string, string | undefined> = process.env): string[] {
  return env.FAB_MILL_LAUNCHER && existsSync(env.FAB_MILL_LAUNCHER) ? [env.FAB_MILL_LAUNCHER] : selfCommand();
}

/** Services start with a bare environment; carry over only what the server needs. */
export function serviceEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "FAB_MILL_HOME", "FAB_MILL_STATE_DIR"]) if (env[k]) out[k] = env[k]!;
  return out;
}

const xml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function launchdPlist(s: ServiceSpec): string {
  const str = (v: string) => `<string>${xml(v)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(LAUNCHD_LABEL)}
  <key>ProgramArguments</key>
  <array>${s.command.map(str).join("")}</array>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(s.env)
    .map(([k, v]) => `<key>${xml(k)}</key>${str(v)}`)
    .join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key>${str(s.logFile)}
  <key>StandardErrorPath</key>${str(s.logFile)}
</dict>
</plist>
`;
}

/** systemd quoting: `%` starts a specifier and `$` a variable, so both are doubled. */
const sd = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

export function systemdUnit(s: ServiceSpec): string {
  return `[Unit]
Description=fab_mill job server
StartLimitIntervalSec=0

[Service]
ExecStart=${s.command.map((a) => sd(a).replace(/\$/g, "$$$$")).join(" ")}
${Object.entries(s.env)
  .map(([k, v]) => `Environment=${sd(`${k}=${v}`)}`)
  .join("\n")}
Restart=on-failure
RestartSec=10
TimeoutStopSec=30

[Install]
WantedBy=default.target
`;
}

async function run(cmd: string[]): Promise<{ code: number; text: string }> {
  try {
    const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, text: (out + err).trim() };
  } catch (e) {
    return { code: 127, text: e instanceof Error ? e.message : String(e) };
  }
}

async function must(cmd: string[]): Promise<void> {
  const r = await run(cmd);
  if (r.code !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.text}`);
}

const plistPath = () => join(homedir(), "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);
const unitPath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd/user", SYSTEMD_UNIT);
const guiDomain = () => `gui/${userInfo().uid}`;

async function assertSupported(): Promise<void> {
  if (process.platform === "darwin") return;
  if (process.platform === "linux") {
    const r = await run(["systemctl", "--user", "show-environment"]);
    if (r.code === 0) return;
    throw new Error(`no systemd user session here (${r.text || "systemctl failed"}). Run "fab-mill serve" under your own process manager instead`);
  }
  throw new Error('background service is supported on macOS and Linux; run "fab-mill serve" instead');
}

/** Install (or replace) and start the service. Returns things the user should know. */
export async function installService(s: ServiceSpec): Promise<string[]> {
  await assertSupported();
  if (process.platform === "darwin") {
    mkdirSync(dirname(plistPath()), { recursive: true });
    await run(["launchctl", "bootout", `${guiDomain()}/${LAUNCHD_LABEL}`]);
    writeFileSync(plistPath(), launchdPlist(s), { mode: 0o600 });
    // bootout returns before the old job is gone; bootstrap fails until it is.
    let r = await run(["launchctl", "bootstrap", guiDomain(), plistPath()]);
    for (let i = 0; r.code !== 0 && i < 20; i++) {
      await Bun.sleep(500);
      r = await run(["launchctl", "bootstrap", guiDomain(), plistPath()]);
    }
    if (r.code !== 0) throw new Error(`launchctl bootstrap failed: ${r.text}`);
    return ["The server starts when this user logs in. The Mac must stay awake while it is in use."];
  }
  mkdirSync(dirname(unitPath()), { recursive: true });
  writeFileSync(unitPath(), systemdUnit(s), { mode: 0o600 });
  await must(["systemctl", "--user", "daemon-reload"]);
  await must(["systemctl", "--user", "enable", SYSTEMD_UNIT]);
  await must(["systemctl", "--user", "restart", SYSTEMD_UNIT]);
  // Enabling can need admin rights even when it is already on, so ask for the result, not the exit code.
  await run(["loginctl", "enable-linger", userInfo().username]);
  const linger = await run(["loginctl", "show-user", userInfo().username, "--property=Linger", "--value"]);
  return linger.text === "yes"
    ? ["The server starts at boot."]
    : [`The server stops when this user logs out. To keep it running: sudo loginctl enable-linger ${userInfo().username}`];
}

export async function uninstallService(): Promise<void> {
  if (process.platform === "darwin") {
    await run(["launchctl", "bootout", `${guiDomain()}/${LAUNCHD_LABEL}`]);
    rmSync(plistPath(), { force: true });
    return;
  }
  await assertSupported();
  await run(["systemctl", "--user", "disable", "--now", SYSTEMD_UNIT]);
  rmSync(unitPath(), { force: true });
  await run(["systemctl", "--user", "daemon-reload"]);
}
