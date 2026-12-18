// A file from any host in an editor tab: syntax highlighting, Ctrl/Cmd+S to
// save. A file that changed on the host since it was opened is not
// overwritten without asking.

import { div } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { theme, settings } from "herdr";
import { readFile, writeFile } from "./ops.js";
import { icon, iconButton, button, modal, hostIcon } from "./ui.js";
import { baseName, languageOf } from "./util.js";

export class EditorPage {
  constructor(view, props, cx) {
    this.host = props.host;
    this.path = props.path;
    this.state = null;
    this.original = null;
    this.dirty = false;
    this.status = "Loading…";
    this.error = null;
    this.saving = false;
    this.conflict = false;
    this.focus = cx.focus_handle();
    this.load(cx);
  }

  load(cx) {
    this.error = null;
    this.status = "Loading…";
    cx.spawn(async (cx) => {
      try {
        const text = await readFile(this.host, this.path);
        this.original = text;
        if (this.state) this.state.set_value(text);
        else {
          const t = theme();
          const s = settings() ?? {};
          this.state = EditorState.new({
            language: languageOf(this.path),
            value: text,
            font_family: s.font_family,
            tab_size: /\t/.test(text.slice(0, 4000)) ? 4 : 2,
            syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, boolean: t.ansi6 },
          });
          this.state.on("change", (_e, cx) => {
            const dirty = this.state.value() !== this.original;
            if (dirty !== this.dirty) {
              this.dirty = dirty;
              cx.notify();
            }
          });
          this.state.focus();
        }
        this.dirty = false;
        this.status = "Opened";
      } catch (e) {
        this.error = String(e?.message ?? e).replace(/^Error:\s*/, "");
        this.status = "Not opened";
      } finally {
        cx.notify();
      }
    });
  }

  save(cx, { force = false } = {}) {
    if (!this.state || this.saving) return;
    const text = this.state.value();
    this.saving = true;
    this.status = "Saving…";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await writeFile(this.host, this.path, text, force ? null : this.original);
        this.original = text;
        this.dirty = false;
        this.conflict = false;
        const d = new Date();
        this.status = `Saved ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
      } catch (e) {
        if (String(e?.message ?? e).includes("CHANGED")) {
          this.conflict = true;
          this.status = "Not saved";
        } else this.status = `Not saved: ${String(e?.message ?? e).replace(/^Error:\s*/, "")}`;
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  render(cx) {
    const t = theme();
    const s = settings() ?? {};
    const where = this.host?.kind === "local" ? "This computer" : this.host?.label;
    return v_flex()
      .id("remote-editor")
      .relative()
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.focus)
      .on_key_down((e, cx) => {
        const k = e.keystroke;
        if (k === "ctrl-s" || k === "cmd-s") {
          this.save(cx);
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .h(44)
          .flex_none()
          .px(12)
          .gap(10)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(icon("file-text", 16, t.accent))
          .child(div().flex_none().font_semibold().child(baseName(this.path)))
          .when(this.dirty, (el) => el.child(div().size(8).rounded(8).bg(t.working)))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(this.path))
          .child(h_flex().flex_none().gap(6).px(8).h(24).items_center().rounded(6).bg(t.raised).text_size(11.5).text_color(t.muted).child(icon(hostIcon(this.host), 12, t.muted)).child(where))
          .child(div().flex_none().text_size(11.5).text_color(this.status.startsWith("Not saved") ? t.blocked : t.dim).child(this.dirty && !this.saving ? "Modified" : this.status))
          .child(iconButton(t, "reload", "refresh", (_e, cx) => this.load(cx)))
          .child(button(t, "save", "Save", (_e, cx) => this.save(cx), { kind: this.dirty ? "primary" : "plain", iconName: "save", small: true, disabled: !this.state || this.saving })),
      )
      .child(
        this.error
          ? v_flex().p(24).gap(10).child(div().text_size(14).font_semibold().child("Can't open this file")).child(div().text_color(t.muted).child(this.error))
          : this.state
            ? Editor.new(this.state).font_family(s.font_family).text_size(s.font_size ?? 13).flex_1().min_h(0)
            : div().p(24).text_color(t.dim).child("Loading…"),
      )
      .when(this.conflict, (el) =>
        el.child(
          modal(
            t,
            "conflict",
            v_flex()
              .gap(12)
              .child(div().text_size(15).font_semibold().child("The file changed on " + where))
              .child(div().text_size(12.5).text_color(t.muted).child("Someone (maybe an agent) changed it after you opened it. Overwrite their change with yours, or reload theirs and lose your edits?"))
              .child(
                h_flex()
                  .justify_end()
                  .gap(8)
                  .child(button(t, "c-cancel", "Cancel", (_e, cx) => {
                    this.conflict = false;
                    cx.notify();
                  }))
                  .child(button(t, "c-reload", "Reload theirs", (_e, cx) => {
                    this.conflict = false;
                    this.load(cx);
                  }))
                  .child(button(t, "c-over", "Overwrite", (_e, cx) => {
                    this.conflict = false;
                    this.save(cx, { force: true });
                  }, { kind: "danger" })),
              ),
            (cx) => {
              this.conflict = false;
              cx.notify();
            },
          ),
        ),
      );
  }

  async close() {
    this.state?.release();
  }
}
