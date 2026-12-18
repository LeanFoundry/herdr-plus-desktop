// Port forwarding, like Termius: a list of saved rules, each with an on/off
// switch. A rule that is on runs as a herdr-core terminal (`hc run --bg`) with
// ssh inside a small retry loop, so it keeps running when the window closes
// and comes back after the network drops. ssh's LocalCommand prints a marker
// once the forward is up, which is how the list knows it's connected.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import { hc, theme, run, terminals, exec, checking } from "herdr";
import net from "net";
import { LOCAL, loadHosts, sshOptions, canSsh } from "./hosts.js";
import { listeningPorts } from "./ops.js";
import { icon, iconButton, button, toggle, field, segmented, modal, hostIcon, dot, inputBox } from "./ui.js";

// Ports from here up are usually the OS's ephemeral range: helpers, not apps.
const EPHEMERAL = 32768;
import { shortId, windowsHere, psEncode, psq } from "./util.js";

const STORE = "remote.tunnels.v1";

export function loadRules() {
  try {
    const rules = JSON.parse(localStorage.getItem(STORE) ?? "[]");
    return Array.isArray(rules) ? rules : [];
  } catch {
    return [];
  }
}

export function saveRules(rules) {
  localStorage.setItem(STORE, JSON.stringify(rules));
}

// Reconnects ssh until stopped; a stop signal takes ssh down with it, so a
// stopped tunnel never leaves the port held by an orphan.
const WRAPPER = [
  'c=""',
  'trap \'[ -n "$c" ] && kill "$c" 2>/dev/null; exit 0\' TERM HUP INT',
  "while :; do",
  '  echo "herdr-tunnel: connecting"',
  '  ssh "$@" & c=$!',
  '  wait "$c"; s=$?; c=""',
  '  echo "herdr-tunnel: down $s"',
  "  sleep 3",
  "done",
].join("\n");

const terminalName = (rule) => `rt-${rule.id}`;

/** The live core terminal running this rule, if any. */
export function liveTerminal(rule) {
  const name = terminalName(rule);
  return terminals().find((t) => t.name === name && t.state !== "finished" && !t.exit_code && t.reason !== "exited") ?? null;
}

function forwardSpec(rule) {
  const bind = rule.shareLan ? "0.0.0.0" : "127.0.0.1";
  if (rule.type === "D") return ["-D", `${bind}:${rule.bindPort}`];
  if (rule.type === "R") return ["-R", `${rule.shareLan ? "0.0.0.0" : "127.0.0.1"}:${rule.bindPort}:${rule.destHost || "127.0.0.1"}:${rule.destPort}`];
  return ["-L", `${bind}:${rule.bindPort}:${rule.destHost || "127.0.0.1"}:${rule.destPort}`];
}

function sshArgv(rule) {
  const { args, dest } = sshOptions(rule.host);
  return [
    "-N",
    ...args.filter((a, i) => !(String(a).startsWith("Control") || String(args[i + 1] ?? "").startsWith("Control"))),
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "PermitLocalCommand=yes",
    "-o", "LocalCommand=echo herdr-tunnel: up",
    ...forwardSpec(rule),
    dest,
  ];
}

/** Starts a rule's terminal. Resolves with an error text, or null. */
export async function startTunnel(rule) {
  if (!canSsh(rule.host)) return `${rule.host?.label ?? "This host"} can't be reached with ssh from here`;
  const ssh = sshArgv(rule);
  const argv = windowsHere()
    ? ["powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", psEncode(`$a = @(${ssh.map(psq).join(",")}); while ($true) { 'herdr-tunnel: connecting'; & ssh @a; "herdr-tunnel: down $LASTEXITCODE"; Start-Sleep -Seconds 3 }`)]
    : ["sh", "-c", WRAPPER, "herdr-tunnel", ...ssh];
  const r = await hc(["run", "--bg", "--json", "--no-parent", "--name", terminalName(rule), "--label", "herdr.remote=tunnel", "--", ...argv]).catch((e) => ({ code: 1, stderr: String(e) }));
  if (r.code !== 0) {
    const text = (r.stderr || r.stdout || "").trim();
    return /already|in use|unique/i.test(text) ? null : text || "Couldn't start it";
  }
  return null;
}

export async function stopTunnel(rule) {
  const name = terminalName(rule);
  for (const t of terminals().filter((t) => t.name === name)) {
    await hc(["kill", t.address]).catch(() => {});
    await hc(["rm", t.address]).catch(() => {});
  }
}

let ensuring = false;
/** Starts every rule that's on but not running (after a reboot, say). */
export async function ensureTunnels() {
  if (ensuring || checking()) return;
  ensuring = true;
  try {
    for (const rule of loadRules()) if (rule.enabled && !liveTerminal(rule)) await startTunnel(rule);
  } finally {
    ensuring = false;
  }
}

/** True when something on this computer already listens on the port. */
async function portBusy(port) {
  try {
    const sock = await net.connect("127.0.0.1", Number(port));
    sock.close();
    return true;
  } catch {
    return false;
  }
}

async function freePort(start) {
  for (let p = Number(start) || 8080; p < (Number(start) || 8080) + 50; p++) if (!(await portBusy(p))) return p;
  return Number(start);
}

const TYPES = [
  { value: "L", label: "Local", about: "Open a port of the server on this computer: localhost:PORT here goes to HOST:PORT as the server sees it." },
  { value: "R", label: "Remote", about: "Share a port of this computer with the server: the server's localhost:PORT comes back here." },
  { value: "D", label: "Dynamic (SOCKS)", about: "A SOCKS proxy on this computer that sends traffic out through the server." },
];

export class TunnelsPage {
  constructor(view, cx) {
    this.view = view;
    this.rules = loadRules();
    this.hosts = [LOCAL];
    this.status = {}; // id -> { phase: "up" | "connecting" | "retrying", error }
    this.form = null;
    this.detect = null;
    this.notice = null;
    this.inputs = {
      label: InputState.new({ placeholder: "e.g. web app" }),
      bind: InputState.new({ placeholder: "8080" }),
      destHost: InputState.new({ placeholder: "localhost" }),
      destPort: InputState.new({ placeholder: "3000" }),
      portFilter: InputState.new({ placeholder: "Filter by port or program" }),
    };
    this.inputs.portFilter.on("change", (_e, cx) => cx.notify());
    cx.spawn(async (cx) => {
      this.hosts = (await loadHosts()).filter((h) => h.kind !== "local");
      await ensureTunnels();
      await this.poll();
      cx.notify();
    });
    let ticks = 0;
    cx.timer.every(2000, (cx) => {
      if (this.polling) return;
      cx.spawn(async (cx) => {
        // Every 20 s, restart switched-on tunnels whose job has gone away.
        if (++ticks % 10 === 0) await ensureTunnels();
        await this.poll();
        cx.notify();
      });
    });
  }

  async poll() {
    this.polling = true;
    try {
      this.rules = loadRules();
      const next = {};
      for (const rule of this.rules) {
        const live = liveTerminal(rule);
        if (!live) {
          next[rule.id] = rule.enabled ? { phase: "connecting" } : null;
          continue;
        }
        const r = await hc(["read", live.address, "--lines", "8"]).catch(() => null);
        const lines = (r?.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
        let phase = "connecting";
        let error = null;
        for (const line of lines) {
          if (line === "herdr-tunnel: up") phase = "up";
          else if (line.startsWith("herdr-tunnel: down")) phase = "retrying";
          else if (line === "herdr-tunnel: connecting") phase = phase === "retrying" ? "retrying" : "connecting";
          else error = line;
        }
        const last = lines[lines.length - 1] ?? "";
        if (last === "herdr-tunnel: up") error = null;
        next[rule.id] = { phase, error: phase === "up" ? null : error, address: live.address };
      }
      this.status = next;
    } finally {
      this.polling = false;
    }
  }

  setEnabled(rule, on, cx) {
    rule.enabled = on;
    saveRules(this.rules);
    this.status[rule.id] = on ? { phase: "connecting" } : null;
    cx.notify();
    cx.spawn(async (cx) => {
      if (on) {
        if (rule.type !== "R" && (await portBusy(rule.bindPort))) {
          this.say(`Port ${rule.bindPort} is already used on this computer. Edit the rule to pick another.`, true, cx);
          rule.enabled = false;
          saveRules(this.rules);
          this.status[rule.id] = null;
          return cx.notify();
        }
        const err = await startTunnel(rule);
        if (err) {
          this.say(err, true, cx);
          rule.enabled = false;
          saveRules(this.rules);
        }
      } else await stopTunnel(rule);
      await cx.sleep(600);
      await this.poll();
      cx.notify();
    });
  }

  say(text, error, cx) {
    this.notice = { text, error, at: Date.now() };
    cx.notify();
    cx.timer.after(5000, (cx) => {
      if (this.notice && Date.now() - this.notice.at >= 4900) this.notice = null;
      cx.notify();
    });
  }

  openForm(rule, cx, preset = null) {
    const r = rule ?? { id: null, type: "L", host: preset?.host ?? this.hosts.find((h) => canSsh(h)) ?? null, bindPort: preset?.bindPort ?? "", destHost: "localhost", destPort: preset?.destPort ?? "", label: preset?.label ?? "", shareLan: false };
    this.form = { ...r, error: null };
    this.inputs.label.set_value(r.label ?? "");
    this.inputs.bind.set_value(r.bindPort ? String(r.bindPort) : "");
    this.inputs.destHost.set_value(r.destHost ?? "localhost");
    this.inputs.destPort.set_value(r.destPort ? String(r.destPort) : "");
    this.detect = null;
    cx.notify();
    if (!rule && !preset) this.inputs.destPort.focus();
  }

  saveForm(cx) {
    const f = this.form;
    const bindPort = Number(this.inputs.bind.value().trim());
    const destPort = Number(this.inputs.destPort.value().trim() || (f.type === "D" ? 0 : bindPort));
    const destHost = this.inputs.destHost.value().trim() || "localhost";
    const label = this.inputs.label.value().trim();
    if (!f.host) return this.formError("Pick a server", cx);
    if (!(bindPort > 0 && bindPort < 65536)) return this.formError(f.type === "R" ? "Enter the server port" : "Enter the port on this computer", cx);
    if (f.type !== "D" && !(destPort > 0 && destPort < 65536)) return this.formError("Enter the destination port", cx);
    const rule = {
      id: f.id ?? shortId(),
      type: f.type,
      host: f.host,
      bindPort,
      destHost,
      destPort: f.type === "D" ? null : destPort,
      label: label || (f.type === "D" ? `SOCKS via ${f.host.label}` : f.type === "R" ? `${f.host.label} ← localhost:${destPort}` : `${f.host.label}:${destPort}`),
      shareLan: !!f.shareLan,
      enabled: true,
    };
    const old = this.rules.find((r) => r.id === rule.id);
    this.form = null;
    cx.spawn(async (cx) => {
      if (old) await stopTunnel(old);
      this.rules = old ? this.rules.map((r) => (r.id === rule.id ? rule : r)) : [...this.rules, rule];
      saveRules(this.rules);
      this.setEnabled(rule, true, cx);
    });
    cx.notify();
  }

  formError(text, cx) {
    this.form.error = text;
    cx.notify();
  }

  remove(rule, cx) {
    this.rules = this.rules.filter((r) => r.id !== rule.id);
    saveRules(this.rules);
    cx.spawn(async (cx) => {
      await stopTunnel(rule);
      cx.notify();
    });
    cx.notify();
  }

  detectPorts(host, cx) {
    this.detect = { host, loading: true, ports: [], error: null, showAll: false };
    this.inputs.portFilter.set_value("");
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.detect.ports = (await listeningPorts(host)).filter((p) => p.port !== 22);
      } catch (e) {
        this.detect.error = String(e?.message ?? e);
      } finally {
        this.detect.loading = false;
        cx.notify();
      }
    });
  }

  /** Ports matching the filter; high ports only on request or when searched. */
  visiblePorts(d) {
    const q = this.inputs.portFilter.value().trim().toLowerCase();
    if (q) return d.ports.filter((p) => String(p.port).includes(q) || (p.program ?? "").toLowerCase().includes(q));
    return d.showAll ? d.ports : d.ports.filter((p) => p.port < EPHEMERAL);
  }

  hiddenPorts(d) {
    return this.inputs.portFilter.value().trim() ? 0 : d.ports.length - this.visiblePorts(d).length;
  }

  forwardDetected(host, p, cx) {
    cx.spawn(async (cx) => {
      const bindPort = await freePort(p.port);
      const dest = p.address === "*" || p.address === "0.0.0.0" || p.address === "::" ? "localhost" : p.address === "::1" ? "localhost" : p.address;
      const rule = { id: shortId(), type: "L", host, bindPort, destHost: dest, destPort: p.port, label: `${p.program ? p.program + " · " : ""}${host.label}:${p.port}`, shareLan: false, enabled: true };
      this.rules = [...this.rules, rule];
      saveRules(this.rules);
      this.detect = null;
      this.setEnabled(rule, true, cx);
      if (bindPort !== p.port) this.say(`Port ${p.port} is busy here, so it's on localhost:${bindPort}`, false, cx);
    });
  }

  // ---- render -------------------------------------------------------------------

  render(cx) {
    const t = theme();
    return v_flex()
      .id("remote-tunnels")
      .relative()
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .child(
        h_flex()
          .h(56)
          .flex_none()
          .px(18)
          .gap(10)
          .items_center()
          .child(icon("link", 18, t.accent))
          .child(div().text_size(15).font_semibold().child("Port forwarding"))
          .child(div().text_size(12).text_color(t.dim).child("Reach a server's ports from this computer. Tunnels keep running when the window closes."))
          .child(div().flex_1())
          .child(button(t, "open-sftp", "SFTP", () => run("tab.new", { mod: "remote", name: "SFTP", props: { view: "files" } }), { kind: "ghost", iconName: "swap", small: true }))
          .child(button(t, "new-rule", "New forwarding", (_e, cx) => this.openForm(null, cx), { kind: "primary", iconName: "plus", small: true })),
      )
      .child(
        v_flex()
          .id("rules")
          .flex_1()
          .min_h(0)
          .px(18)
          .pb(18)
          .gap(10)
          .overflow_y_scrollbar()
          .when(!this.rules.length, (el) => el.child(this.empty(t)))
          .children(this.rules.map((rule) => this.card(t, rule)))
          .child(this.detectSection(t)),
      )
      .when(!!this.notice, (el) =>
        el.child(
          h_flex()
            .absolute()
            .bottom(16)
            .left(16)
            .right(16)
            .justify_center()
            .child(div().px(14).py(8).rounded(9).bg(this.notice.error ? t.blocked : t.raised).text_color(this.notice.error ? t.solid_foreground : t.foreground).text_size(12.5).shadow_lg().child(this.notice.text)),
        ),
      )
      .when(!!this.form, (el) => el.child(this.formView(t)));
  }

  empty(t) {
    return v_flex()
      .p(22)
      .gap(8)
      .rounded(12)
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .child(div().text_size(14).font_semibold().child("No tunnels yet"))
      .child(div().text_size(12.5).text_color(t.muted).child("Running a dev server on a machine? Find it below and click Forward: it opens on localhost here, ready for your browser."));
  }

  card(t, rule) {
    const st = this.status[rule.id];
    const live = !!st?.address;
    const phase = !rule.enabled ? "off" : st?.phase ?? "connecting";
    const color = phase === "up" ? t.done : phase === "off" ? t.dim : phase === "retrying" ? t.blocked : t.working;
    const word = { up: "Connected", off: "Off", retrying: "Reconnecting", connecting: "Connecting" }[phase];
    const typeWord = { L: "Local", R: "Remote", D: "SOCKS" }[rule.type];
    const route =
      rule.type === "D" ? `localhost:${rule.bindPort} → SOCKS via ${rule.host.label}`
      : rule.type === "R" ? `${rule.host.label} localhost:${rule.bindPort} → this computer ${rule.destHost}:${rule.destPort}`
      : `localhost:${rule.bindPort} → ${rule.destHost}:${rule.destPort} on ${rule.host.label}`;
    return h_flex()
      .id(`rule-${rule.id}`)
      .flex_none()
      .p(14)
      .gap(14)
      .items_center()
      .rounded(12)
      .border_1()
      .border_color(phase === "up" ? t.done + "55" : t.border)
      .bg(t.surface)
      .child(h_flex().size(38).flex_none().items_center().justify_center().rounded(10).bg(color + "22").child(icon(rule.type === "D" ? "globe" : hostIcon(rule.host), 18, color)))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(4)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(div().min_w(0).truncate().font_semibold().child(rule.label))
              .child(div().px(6).py(1).rounded(5).bg(t.raised).text_size(11).text_color(t.muted).child(typeWord)),
          )
          .child(div().min_w(0).truncate().text_size(12).text_color(t.muted).child(route))
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(dot(color, 7))
              .child(div().text_size(11.5).text_color(color).child(word))
              .when(!!st?.error && phase !== "up", (el) => el.child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`· ${st.error}`))),
          ),
      )
      .when(rule.type === "L" && phase === "up", (el) => el.child(button(t, `open-${rule.id}`, "Open", () => exec(windowsHere() ? "cmd" : "sh", windowsHere() ? ["/c", "start", "", `http://localhost:${rule.bindPort}`] : ["-c", 'command -v xdg-open >/dev/null && exec xdg-open "$1" || exec open "$1"', "sh", `http://localhost:${rule.bindPort}`]).catch(() => {}), { kind: "ghost", iconName: "external", small: true })))
      .when(rule.type !== "R" && phase === "up", (el) => el.child(iconButton(t, `copy-${rule.id}`, "copy", (_e, cx) => cx.write_to_clipboard(`localhost:${rule.bindPort}`))))
      .child(iconButton(t, `edit-${rule.id}`, "pencil", (_e, cx) => this.openForm(rule, cx)))
      .child(iconButton(t, `del-${rule.id}`, "trash", (_e, cx) => this.remove(rule, cx)))
      .child(toggle(t, `sw-${rule.id}`, !!rule.enabled, (_e, cx) => this.setEnabled(rule, !rule.enabled, cx), { busy: rule.enabled && phase !== "up" && live }));
  }

  detectSection(t) {
    const d = this.detect;
    const hosts = this.hosts.filter(canSsh);
    return v_flex()
      .mt(8)
      .p(16)
      .gap(12)
      .rounded(12)
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(icon("radar", 16, t.accent))
          .child(div().font_semibold().child("Find ports on a server"))
          .child(div().text_size(12).text_color(t.dim).child("See what's listening and forward it with one click")),
      )
      .child(
        h_flex()
          .flex_wrap()
          .gap(8)
          .children(
            hosts.map((h) =>
              h_flex()
                .id(`scan-${h.id}`)
                .h(30)
                .px(10)
                .gap(7)
                .items_center()
                .rounded(8)
                .border_1()
                .border_color(d?.host?.id === h.id ? t.accent : t.border)
                .bg(d?.host?.id === h.id ? t.accent + "1a" : t.raised)
                .cursor_pointer()
                .hover((s) => s.border_color(t.accent))
                .on_click((_e, cx) => this.detectPorts(h, cx))
                .child(icon("server", 14, t.muted))
                .child(div().text_size(12.5).child(h.label)),
            ),
          )
          .when(!hosts.length, (el) => el.child(div().text_size(12.5).text_color(t.dim).child("No servers yet: add one to ~/.ssh/config or with Add machine."))),
      )
      .when(!!d, (el) =>
        el.child(
          v_flex()
            .gap(4)
            .when(d.loading, (el) => el.child(div().text_size(12.5).text_color(t.dim).child(`Looking at ${d.host.label}…`)))
            .when(!!d.error, (el) => el.child(div().text_size(12.5).text_color(t.blocked).child(d.error)))
            .when(!d.loading && !d.error && !d.ports.length, (el) => el.child(div().text_size(12.5).text_color(t.dim).child("Nothing is listening there (besides ssh).")))
            .when(!d.loading && d.ports.length > 8, (el) =>
              el.child(div().w(260).mb(4).child(inputBox(t, this.inputs.portFilter, { h: 30 }))),
            )
            .children(
              this.visiblePorts(d).map((p) => {
                const forwarded = this.rules.find((r) => r.type === "L" && r.host.id === d.host.id && r.destPort === p.port);
                return h_flex()
                  .id(`port-${p.port}`)
                  .h(36)
                  .px(10)
                  .gap(10)
                  .items_center()
                  .rounded(8)
                  .hover((s) => s.bg(t.hover))
                  .child(div().w(64).flex_none().font_semibold().child(String(p.port)))
                  .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(`${p.program ?? "unknown program"} · listening on ${p.address}`))
                  .child(
                    forwarded
                      ? div().text_size(12).text_color(t.done).child(`on localhost:${forwarded.bindPort}`)
                      : button(t, `fwd-${p.port}`, "Forward", (_e, cx) => this.forwardDetected(d.host, p, cx), { kind: "primary", small: true, iconName: "arrow-right" }),
                  );
              }),
            )
            .when(!d.loading && this.hiddenPorts(d) > 0, (el) =>
              el.child(
                div()
                  .id("ports-more")
                  .px(10)
                  .py(6)
                  .text_size(12.5)
                  .text_color(t.accent)
                  .cursor_pointer()
                  .on_click((_e, cx) => {
                    d.showAll = true;
                    cx.notify();
                  })
                  .child(`Show ${this.hiddenPorts(d)} more (high ports, usually internal helpers)`),
              ),
            ),
        ),
      );
  }

  formView(t) {
    const f = this.form;
    const about = TYPES.find((x) => x.value === f.type)?.about;
    const hosts = this.hosts.filter(canSsh);
    const card = v_flex()
      .gap(14)
      .child(div().text_size(15).font_semibold().child(f.id ? "Edit forwarding" : "New forwarding"))
      .child(segmented(t, "ftype", TYPES, f.type, (v, cx) => {
        f.type = v;
        cx.notify();
      }))
      .child(div().text_size(12).text_color(t.dim).child(about))
      .child(
        v_flex()
          .gap(5)
          .child(div().text_size(12).font_medium().text_color(t.muted).child("Server"))
          .child(
            h_flex()
              .flex_wrap()
              .gap(6)
              .children(
                hosts.map((h) =>
                  h_flex()
                    .id(`fh-${h.id}`)
                    .h(30)
                    .px(10)
                    .gap(7)
                    .items_center()
                    .rounded(8)
                    .border_1()
                    .border_color(f.host?.id === h.id ? t.accent : t.border)
                    .bg(f.host?.id === h.id ? t.accent + "22" : t.raised)
                    .cursor_pointer()
                    .on_click((_e, cx) => {
                      f.host = h;
                      cx.notify();
                    })
                    .child(icon("server", 14, f.host?.id === h.id ? t.accent : t.muted))
                    .child(div().text_size(12.5).child(h.label)),
                ),
              )
              .when(!hosts.length, (el) => el.child(div().text_size(12.5).text_color(t.dim).child("No servers yet: add one to ~/.ssh/config or with Add machine."))),
          ),
      )
      .child(
        h_flex()
          .gap(10)
          .child(field(t, f.type === "R" ? "Port on the server" : "Port on this computer", this.inputs.bind, { width: 150 }))
          .when(f.type !== "D", (el) => el.child(field(t, f.type === "R" ? "Host here" : "Host (as the server sees it)", this.inputs.destHost)))
          .when(f.type !== "D", (el) => el.child(field(t, "Port", this.inputs.destPort, { width: 100 }))),
      )
      .child(field(t, "Name (optional)", this.inputs.label))
      .child(
        h_flex()
          .id("lan")
          .gap(8)
          .items_center()
          .cursor_pointer()
          .on_click((_e, cx) => {
            f.shareLan = !f.shareLan;
            cx.notify();
          })
          .child(toggle(t, "lan-sw", !!f.shareLan, (_e, cx) => {
            f.shareLan = !f.shareLan;
            cx.notify();
          }))
          .child(div().text_size(12.5).text_color(t.muted).child("Let other devices on the network use it (binds 0.0.0.0)")),
      )
      .when(!!f.error, (el) => el.child(div().text_size(12.5).text_color(t.blocked).child(f.error)))
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .child(button(t, "f-cancel", "Cancel", (_e, cx) => {
            this.form = null;
            cx.notify();
          }))
          .child(button(t, "f-save", f.id ? "Save and restart" : "Start forwarding", (_e, cx) => this.saveForm(cx), { kind: "primary" })),
      );
    return modal(t, "rule-form", card, (cx) => {
      this.form = null;
      cx.notify();
    }, 560);
  }

  async close() {}
}
