/**
 * Machine panel: talks to the fab_mill bridge embedded in the web server (/bridge). Simulator
 * sessions by default; TCP / serial only appear when the server was started with
 * --allow-hardware, and even then each connect sends allowHardware: true explicitly.
 */
import type { MachineEvent, MachineStatus } from "@fab-mill/protocol";

interface ToolReply<T> {
  ok: boolean;
  result?: T;
  error?: { code: string; message: string };
}

export async function callTool<T = unknown>(name: string, input: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`/bridge/tools/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json()) as ToolReply<T>;
  if (!body.ok) throw new Error(body.error?.message ?? `${name} failed (${res.status})`);
  return body.result as T;
}

export interface MachinePanelDeps {
  root: HTMLElement;
  allowHardware: boolean;
  presetId: () => string;
  gcode: () => Promise<{ text: string; name: string } | null>;
  toast: (msg: string, kind?: "error" | "info") => void;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export class MachinePanel {
  private sessionId: string | null = null;
  private jobId: string | null = null;
  private es: EventSource | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private logLines: string[] = [];
  private el: Record<string, HTMLElement> = {};

  constructor(private d: MachinePanelDeps) {
    this.render();
    this.openEvents();
  }

  private $(id: string): HTMLElement {
    return this.el[id] ?? (this.el[id] = this.d.root.querySelector<HTMLElement>(`#${id}`)!);
  }

  private render(): void {
    const hw = this.d.allowHardware;
    this.d.root.innerHTML = `
      <div class="card">
        <h2>Connection <span class="pill info" id="mConnPill">bridge: embedded</span></h2>
        <div class="mrow">
          <label class="field"><span>Driver</span>
            <select id="mDriver"><option value="grbl">grbl / grblHAL</option><option value="carvera">carvera</option><option value="lpkf">lpkf (provisional)</option></select></label>
          <label class="field"><span>LPKF model</span>
            <select id="mModel"><option value="">preset / required on hardware</option><option>S62</option><option>S63</option><option>S64</option><option>S103</option><option>S104</option></select></label>
          <label class="field"><span>Transport</span>
            <select id="mTransport"><option value="simulator">Simulator (preset)</option>${hw ? '<option value="tcp">TCP (hardware)</option><option value="serial">Serial (hardware)</option>' : ""}</select></label>
        </div>
        <div class="mrow hidden" id="mHwRow">
          <label class="field"><span>Host / path</span><input id="mAddr" placeholder="192.168.1.50 or /dev/tty.usbserial" /></label>
          <label class="field"><span>Port / baud</span><input id="mPort" placeholder="2222 or 115200" /></label>
        </div>
        <div class="note ${hw ? "warn" : ""}" style="margin-top:8px">${hw ? "Hardware transports are enabled (--allow-hardware). Real machines move: check the work area first." : "Simulator only. Real hardware stays disabled unless the app is started with <code>--allow-hardware</code>."}</div>
        <div class="mrow" style="margin-top:10px">
          <button class="btn primary" id="mConnect">Connect</button>
          <button class="btn" id="mDisconnect" disabled>Disconnect</button>
          <button class="btn" id="mHome" disabled>⌂ Home</button>
          <button class="btn" id="mUnlock" disabled>Unlock</button>
        </div>
      </div>
      <div class="card">
        <h2>Status</h2>
        <div class="status-box">
          <div class="stat"><div class="k">State</div><div class="v state disconnected" id="mState">offline</div></div>
          <div class="stat"><div class="k">Tool</div><div class="v" id="mTool">—</div></div>
          <div class="stat"><div class="k">Spindle</div><div class="v" id="mRpm">—</div></div>
          <div class="stat"><div class="k">MPos X</div><div class="v" id="mX">—</div></div>
          <div class="stat"><div class="k">MPos Y</div><div class="v" id="mY">—</div></div>
          <div class="stat"><div class="k">MPos Z</div><div class="v" id="mZ">—</div></div>
        </div>
        <div class="muted mono" style="margin-top:6px;font-size:11px" id="mWpos"></div>
      </div>
      <div class="card">
        <h2>Jog</h2>
        <div style="display:flex;gap:14px;align-items:flex-start">
          <div class="jog">
            <span></span><button class="btn" data-jog="y+">Y+</button><span></span><span></span><button class="btn" data-jog="z+">Z+</button><span></span>
            <button class="btn" data-jog="x-">X−</button><span></span><button class="btn" data-jog="x+">X+</button><span></span><span></span><span></span>
            <span></span><button class="btn" data-jog="y-">Y−</button><span></span><span></span><button class="btn" data-jog="z-">Z−</button><span></span>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;flex:1">
            <label class="field"><span>Step (mm)</span><select id="mStep"><option>0.1</option><option selected>1</option><option>10</option><option>50</option></select></label>
            <label class="field"><span>Feed (mm/min)</span><select id="mFeed"><option>300</option><option selected>1000</option><option>3000</option></select></label>
          </div>
        </div>
      </div>
      <div class="card">
        <h2>Job</h2>
        <div class="mrow">
          <button class="btn primary" id="mRun" disabled>▶ Run job</button>
          <button class="btn" id="mHold" disabled>❚❚ Hold</button>
          <button class="btn" id="mResume" disabled>Resume</button>
          <button class="btn danger" id="mAbort" disabled>Abort</button>
        </div>
        <div class="bar" style="margin-top:10px"><i id="mProg" style="width:0%"></i></div>
        <div class="muted" style="font-size:11.5px;margin-top:4px" id="mJobText">No job running.</div>
      </div>
      <div class="card">
        <h2>Event stream (SSE) <button class="btn small" id="mClear" style="float:right">Clear</button></h2>
        <pre class="log" id="mLog"></pre>
      </div>`;
    this.el = {};
    this.$("mTransport").addEventListener("change", () => {
      this.$("mHwRow").classList.toggle("hidden", (this.$("mTransport") as HTMLSelectElement).value === "simulator");
    });
    this.$("mConnect").addEventListener("click", () => void this.connect());
    this.$("mDisconnect").addEventListener("click", () => void this.disconnect());
    this.$("mHome").addEventListener("click", () => void this.act("machine_home", "homing"));
    this.$("mUnlock").addEventListener("click", () => void this.act("machine_unlock", "unlock"));
    this.$("mRun").addEventListener("click", () => void this.runJob());
    this.$("mHold").addEventListener("click", () => void this.act("machine_feed_hold", "feed hold"));
    this.$("mResume").addEventListener("click", () => void this.act("machine_resume", "resume"));
    this.$("mAbort").addEventListener("click", () => void this.abort());
    this.$("mClear").addEventListener("click", () => {
      this.logLines = [];
      this.$("mLog").innerHTML = "";
    });
    for (const b of this.d.root.querySelectorAll<HTMLButtonElement>("[data-jog]")) {
      b.addEventListener("click", () => void this.jog(b.dataset.jog!));
    }
    this.setConnected(false);
  }

  get connected(): boolean {
    return this.sessionId !== null;
  }

  private setConnected(on: boolean): void {
    for (const id of ["mDisconnect", "mHome", "mUnlock", "mRun", "mHold", "mResume", "mAbort"]) {
      (this.$(id) as HTMLButtonElement).disabled = !on;
    }
    (this.$("mConnect") as HTMLButtonElement).disabled = on;
    for (const b of this.d.root.querySelectorAll<HTMLButtonElement>("[data-jog]")) b.disabled = !on;
    if (!on) {
      this.$("mState").textContent = "offline";
      this.$("mState").className = "v state disconnected";
    }
  }

  async connect(): Promise<void> {
    const driver = (this.$("mDriver") as HTMLSelectElement).value;
    const kind = (this.$("mTransport") as HTMLSelectElement).value;
    let transport: Record<string, unknown> = { kind: "simulator", preset: this.d.presetId() };
    if (kind === "tcp") transport = { kind: "tcp", host: (this.$("mAddr") as HTMLInputElement).value, port: Number((this.$("mPort") as HTMLInputElement).value || 2222) };
    if (kind === "serial") transport = { kind: "serial", path: (this.$("mAddr") as HTMLInputElement).value, baudRate: Number((this.$("mPort") as HTMLInputElement).value || 115200) };
    try {
      const model = (this.$("mModel") as HTMLSelectElement).value;
      const info = await callTool<{ sessionId: string; transport: string; model: string }>("machine_connect", {
        driver,
        transport,
        allowHardware: kind !== "simulator" && this.d.allowHardware,
        ...(driver === "lpkf" && model ? { model } : {}),
      });
      this.sessionId = info.sessionId;
      this.log("connected", `${info.sessionId} · ${info.model} via ${info.transport}`);
      this.$("mConnPill").textContent = info.transport;
      this.setConnected(true);
      await this.refresh();
      this.poll = setInterval(() => void this.refresh(), 700);
    } catch (e) {
      this.d.toast(`connect failed: ${(e as Error).message}`);
    }
  }

  async disconnect(): Promise<void> {
    if (!this.sessionId) return;
    const id = this.sessionId;
    this.sessionId = null;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.setConnected(false);
    this.$("mConnPill").textContent = "bridge: embedded";
    try {
      await callTool("machine_disconnect", { sessionId: id });
    } catch {
      /* already gone */
    }
  }

  private async act(tool: string, label: string): Promise<void> {
    if (!this.sessionId) return;
    try {
      this.log("action", label);
      await callTool(tool, { sessionId: this.sessionId });
      await this.refresh();
    } catch (e) {
      this.d.toast(`${label}: ${(e as Error).message}`);
    }
  }

  private async jog(dir: string): Promise<void> {
    if (!this.sessionId) return;
    const step = Number((this.$("mStep") as HTMLSelectElement).value);
    const feed = Number((this.$("mFeed") as HTMLSelectElement).value);
    const axis = dir[0]!;
    const sign = dir[1] === "+" ? 1 : -1;
    try {
      await callTool("machine_jog", { sessionId: this.sessionId, [axis]: sign * step, feed });
      await this.refresh();
    } catch (e) {
      this.d.toast(`jog: ${(e as Error).message}`);
    }
  }

  private async runJob(): Promise<void> {
    if (!this.sessionId) return;
    const g = await this.d.gcode();
    if (!g) return this.d.toast("run CAM first: there is no G-code to send", "info");
    try {
      const r = await callTool<{ jobId: string; lines: number }>("machine_run_gcode", { sessionId: this.sessionId, gcode: g.text, label: g.name });
      this.jobId = r.jobId;
      this.$("mJobText").textContent = `Job ${r.jobId}: ${r.lines} lines queued…`;
      this.log("job", `started ${r.jobId} (${r.lines} lines)`);
    } catch (e) {
      this.d.toast(`run: ${(e as Error).message}`);
    }
  }

  private async abort(): Promise<void> {
    if (!this.sessionId) return;
    try {
      await callTool("machine_abort", { sessionId: this.sessionId });
      this.log("action", "abort");
    } catch (e) {
      this.d.toast(`abort: ${(e as Error).message}`);
    }
  }

  async refresh(): Promise<void> {
    if (!this.sessionId) return;
    try {
      const s = await callTool<MachineStatus>("machine_status", { sessionId: this.sessionId });
      this.showStatus(s);
    } catch (e) {
      const msg = (e as Error).message;
      if (/unknown session|not found/i.test(msg)) {
        this.sessionId = null;
        this.setConnected(false);
      }
    }
  }

  private showStatus(s: MachineStatus): void {
    const st = this.$("mState");
    st.textContent = s.rawState ?? s.state;
    st.className = `v state ${s.state}`;
    this.$("mTool").textContent = s.tool !== undefined && s.tool > 0 ? `T${s.tool}` : "—";
    this.$("mRpm").textContent = s.spindleRpm ? `${Math.round(s.spindleRpm / 1000)}k` : "off";
    this.$("mX").textContent = s.mpos.x.toFixed(3);
    this.$("mY").textContent = s.mpos.y.toFixed(3);
    this.$("mZ").textContent = s.mpos.z.toFixed(3);
    this.$("mWpos").textContent = `WPos ${s.wpos.x.toFixed(3)}, ${s.wpos.y.toFixed(3)}, ${s.wpos.z.toFixed(3)} · F ${s.feed}${s.alarm ? ` · alarm ${s.alarm}` : ""}`;
  }

  private openEvents(): void {
    this.es?.close();
    const es = new EventSource("/bridge/events");
    this.es = es;
    const handle = (ev: MessageEvent<string>) => {
      let e: MachineEvent;
      try {
        e = JSON.parse(ev.data) as MachineEvent;
      } catch {
        return;
      }
      if (this.sessionId && "sessionId" in e && e.sessionId !== this.sessionId) return;
      switch (e.type) {
        case "machine.status":
          this.showStatus(e.status);
          this.log("status", `${e.status.state} X${e.status.mpos.x.toFixed(2)} Y${e.status.mpos.y.toFixed(2)} Z${e.status.mpos.z.toFixed(2)}`, true);
          break;
        case "machine.progress": {
          const pct = Math.round(e.fraction * 1000) / 10;
          (this.$("mProg") as HTMLElement).style.width = `${pct}%`;
          this.$("mJobText").textContent = `Job ${e.jobId}: ${pct}%${e.note ? ` · ${e.note}` : ""}`;
          this.log("progress", `${pct}%${e.note ? " " + e.note : ""}`, true);
          break;
        }
        case "machine.job":
          this.log("job", `${e.jobId} ${e.phase}${e.error ? `: ${e.error}` : ""}`);
          if (e.phase !== "started") {
            this.$("mJobText").textContent = `Job ${e.jobId} ${e.phase}${e.error ? `: ${e.error}` : ""}`;
            if (e.phase === "completed") (this.$("mProg") as HTMLElement).style.width = "100%";
          }
          break;
        case "machine.alarm":
          this.log("alarm", `${e.code} ${e.message}`);
          break;
        case "machine.message":
          this.log("message", `[${e.level}] ${e.text}`);
          break;
        case "machine.connected":
          this.log("connected", `${e.sessionId} (${e.driver})`);
          break;
        case "machine.disconnected":
          this.log("connected", `${e.sessionId} disconnected`);
          if (e.sessionId === this.sessionId) {
            this.sessionId = null;
            this.setConnected(false);
          }
          break;
      }
    };
    for (const t of ["machine.status", "machine.progress", "machine.job", "machine.alarm", "machine.message", "machine.connected", "machine.disconnected"]) {
      es.addEventListener(t, handle as EventListener);
    }
    es.onopen = () => this.log("connected", "event stream open (/bridge/events)");
  }

  private lastStatusLog = 0;

  private log(kind: string, text: string, throttle = false): void {
    if (throttle) {
      const now = performance.now();
      if (now - this.lastStatusLog < 250) return;
      this.lastStatusLog = now;
    }
    const t = new Date().toLocaleTimeString([], { hour12: false });
    this.logLines.push(`<span class="e-${kind}">${t} ${kind.padEnd(9)} ${esc(text)}</span>`);
    if (this.logLines.length > 300) this.logLines.splice(0, this.logLines.length - 300);
    const el = this.$("mLog");
    el.innerHTML = this.logLines.join("\n");
    el.scrollTop = el.scrollHeight;
  }
}
