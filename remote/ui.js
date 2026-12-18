// Shared look: buttons, chips, toggles, dialogs and menus drawn with the
// theme's colors, so the mod follows light and dark themes.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input } from "gpui-base";
import { ICON } from "./util.js";

export const icon = (name, size, color) => svg(ICON(name)).size(size).flex_none().text_color(color);

/** A square icon button. `active` keeps it highlighted. */
export function iconButton(t, id, name, onClick, { disabled = false, active = false, size = 28 } = {}) {
  return h_flex()
    .id(id)
    .size(size)
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(7)
    .when(active, (el) => el.bg(t.selected))
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((e, cx) => onClick(e, cx)))
    .child(icon(name, 15, disabled ? t.dim : active ? t.foreground : t.muted));
}

/** A text button. kind: "primary" | "plain" | "danger" | "ghost". */
export function button(t, id, label, onClick, { kind = "plain", iconName = null, disabled = false, small = false } = {}) {
  const colors = {
    primary: [t.solid, t.solid_foreground, t.solid],
    danger: [t.blocked, t.solid_foreground, t.blocked],
    plain: [t.raised, t.foreground, t.input],
    ghost: [null, t.muted, null],
  }[kind];
  const [bg, fg, border] = colors;
  return h_flex()
    .id(id)
    .h(small ? 26 : 32)
    .px(small ? 10 : 14)
    .gap(6)
    .flex_none()
    .items_center()
    .rounded(8)
    .text_size(small ? 12 : 12.5)
    .font_medium()
    .when(!!bg, (el) => el.bg(bg))
    .when(!!border, (el) => el.border_1().border_color(border))
    .text_color(fg)
    .when(disabled, (el) => el.opacity(0.45))
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => (kind === "ghost" ? s.bg(t.hover) : s.opacity(0.88))).on_click((e, cx) => onClick(e, cx)))
    .when(!!iconName, (el) => el.child(icon(iconName, 14, fg)))
    .child(label);
}

export function dot(color, size = 8) {
  return div().size(size).flex_none().rounded(size).bg(color);
}

/** A pill switch. */
export function toggle(t, id, on, onClick, { busy = false } = {}) {
  return h_flex()
    .id(id)
    .w(36)
    .h(20)
    .flex_none()
    .p(2)
    .rounded(20)
    .cursor_pointer()
    .bg(on ? (busy ? t.working : t.done) : t.input)
    .when(on, (el) => el.justify_end())
    .on_click((e, cx) => {
      cx.stop_propagation();
      onClick(e, cx);
    })
    .child(div().size(16).rounded(16).bg(on ? "#ffffff" : t.muted));
}

/** An Input in a visible frame. */
export function inputBox(t, state, { h = 30, size = 12.5, id = null } = {}) {
  return h_flex()
    .when(!!id, (el) => el.id(id))
    .h(h)
    .px(8)
    .items_center()
    .rounded(7)
    .bg(t.background)
    .border_1()
    .border_color(t.input)
    .child(Input.new(state).flex_1().text_size(size));
}

/** A labelled form field around an Input. */
export function field(t, label, state, { hint = null, width = null } = {}) {
  return v_flex()
    .gap(5)
    .when(width !== null, (el) => el.w(width).flex_none())
    .when(width === null, (el) => el.flex_1().min_w(0))
    .child(div().text_size(12).font_medium().text_color(t.muted).child(label))
    .child(inputBox(t, state, { h: 34, size: 13 }))
    .when(!!hint, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(hint)));
}

/** A segmented choice: options = [{ value, label }]. */
export function segmented(t, id, options, value, onPick) {
  return h_flex()
    .p(3)
    .gap(3)
    .rounded(9)
    .bg(t.input)
    .children(
      options.map((o) =>
        h_flex()
          .id(`${id}-${o.value}`)
          .flex_1()
          .h(28)
          .px(10)
          .items_center()
          .justify_center()
          .rounded(7)
          .text_size(12.5)
          .cursor_pointer()
          .when(o.value === value, (el) => el.bg(t.raised).text_color(t.foreground).font_medium())
          .when(o.value !== value, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
          .on_click((e, cx) => onPick(o.value, cx))
          .child(o.label),
      ),
    );
}

/** A dimmed layer with a centered card. `onClose` runs on a click beside the card. */
export function modal(t, id, card, onClose, width = 440) {
  return div()
    .id(id)
    .absolute()
    .top(0)
    .left(0)
    .size_full()
    .bg("#00000066")
    .flex()
    .items_center()
    .justify_center()
    // Presses stop here so nothing under the dialog reacts to them.
    .on_mouse_down("left", (_e, cx) => {
      cx.stop_propagation();
      onClose(cx);
    })
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
    .child(
      v_flex()
        .id(`${id}-card`)
        .w(width)
        .max_w("92%")
        .p(18)
        .gap(14)
        .rounded(12)
        .bg(t.popover)
        .border_1()
        .border_color(t.border)
        .shadow_lg()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(card),
    );
}

/** A context menu at (x, y) inside the view. items: [{ label, icon, run, danger, separator }]. */
export function menu(t, id, x, y, items, onClose) {
  return v_flex()
    .id(id)
    .absolute()
    .left(x)
    .top(y)
    .w(220)
    .p(5)
    .gap(1)
    .rounded(10)
    .bg(t.popover)
    .border_1()
    .border_color(t.border)
    .shadow_lg()
    .text_size(12.5)
    .on_mouse_down_out((_e, cx) => onClose(cx))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
    .children(
      items.map((item, i) =>
        item.separator
          ? div().h(1).my(4).mx(4).bg(t.border)
          : h_flex()
              .id(`${id}-${i}`)
              .h(28)
              .px(8)
              .gap(9)
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(item.danger ? t.blocked : t.foreground)
              .hover((s) => s.bg(t.hover))
              .on_click((e, cx) => {
                onClose(cx);
                item.run(e, cx);
              })
              .child(icon(item.icon ?? "chevron-right", 14, item.danger ? t.blocked : t.muted))
              .child(div().flex_1().min_w(0).truncate().child(item.label))
              .when(!!item.hint, (el) => el.child(div().text_size(11).text_color(t.dim).child(item.hint))),
        ),
    );
}

export function hostIcon(host) {
  return host?.kind === "local" ? "monitor" : "server";
}

export function hostDot(t, host) {
  if (!host || host.kind !== "machine") return null;
  const state = host.state ?? "";
  return dot(state === "connected" ? t.done : state === "connecting" ? t.working : t.dim, 7);
}
