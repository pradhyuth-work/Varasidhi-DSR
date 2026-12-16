/* Motion for elements the DSR app already has. Built from one shared source; see motion.css. */
const OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
function startMotion(cfg) {
  const noop = () => {
  };
  document.addEventListener("touchstart", noop, { passive: true });
  let frame = 0;
  const place = () => {
    frame = 0;
    (cfg.glides || []).forEach(({ group, on }) => {
      document.querySelectorAll(group).forEach((g) => {
        const a = g.querySelector(on);
        if (!a || !a.offsetWidth) return;
        // The group must be the reference box before measuring, or the offsets are relative to the panel around it.
        if (getComputedStyle(g).position === "static") g.style.position = "relative";
        const next = `${a.offsetLeft}px|${a.offsetTop}px|${a.offsetWidth}px|${a.offsetHeight}px`;
        if (g.dataset.glide === next) return;
        const [x, y, w, h] = next.split("|");
        g.style.setProperty("--gx", x);
        g.style.setProperty("--gy", y);
        g.style.setProperty("--gw", w);
        g.style.setProperty("--gh", h);
        g.dataset.glide = next;
      });
    });
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(place);
  };
  const glideWatch = new MutationObserver(schedule);
  glideWatch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-pressed", "class", "hidden"] });
  window.addEventListener("resize", schedule);
  document.fonts?.ready.then(schedule);
  schedule();
  const stopGlide = () => {
    glideWatch.disconnect();
    window.removeEventListener("resize", schedule);
    cancelAnimationFrame(frame);
  };
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return () => {
      stopGlide();
      document.removeEventListener("touchstart", noop);
    };
  }
  const magnet = (e) => cfg.magnetic ? e.target.closest?.(cfg.magnetic) : null;
  const pull = (b, e) => {
    const r = b.getBoundingClientRect();
    const part = (v) => Math.max(-1, Math.min(1, v));
    return `${(part((e.clientX - r.left - r.width / 2) / (r.width / 2)) * 6).toFixed(1)}px ${(part((e.clientY - r.top - r.height / 2) / (r.height / 2)) * 4).toFixed(1)}px`;
  };
  const held = /* @__PURE__ */ new WeakMap();
  const hold = (b, to) => {
    const next = b.animate([{ translate: to }], { duration: 160, easing: OUT, fill: "forwards" });
    held.get(b)?.cancel();
    held.set(b, next);
  };
  const onDown = (e) => {
    const b = magnet(e);
    if (!b || b.disabled || e.pointerType === "mouse") return;
    play(b, [{ translate: "0px 0px" }, { translate: pull(b, e), offset: 0.35 }, { translate: "0px 0px" }], 380);
  };
  const onMove = (e) => {
    const b = e.pointerType === "mouse" ? magnet(e) : null;
    if (b && !b.disabled) hold(b, pull(b, e));
  };
  const onOut = (e) => {
    const b = magnet(e);
    if (b && held.has(b) && !b.contains(e.relatedTarget)) hold(b, "0px 0px");
  };
  document.addEventListener("pointerdown", onDown, { passive: true });
  document.addEventListener("pointermove", onMove, { passive: true });
  document.addEventListener("pointerout", onOut, { passive: true });
  const play = (el, frames, duration, extra = {}) => el.animate(frames, { duration, easing: OUT, ...extra });
  let tapped = null;
  let tappedAt = 0;
  const onClick = (e) => {
    const b = e.target.closest?.("button");
    if (b) {
      tapped = b;
      tappedAt = Date.now();
    }
  };
  document.addEventListener("click", onClick, true);
  const confirmPulse = () => {
    if (!tapped || !tapped.isConnected || Date.now() - tappedAt > 8e3) return;
    play(tapped, [{ transform: "scale(1)", filter: "brightness(1)" }, { transform: "scale(1.04)", filter: "brightness(1.25)" }, { transform: "scale(1)", filter: "brightness(1)" }], 320);
    tapped = null;
  };
  const drawIcon = (root) => {
    root.querySelectorAll("svg path, svg polyline, svg circle").forEach((p) => {
      const n = p.getTotalLength?.();
      if (!n) return;
      play(p, [{ strokeDasharray: `${n}`, strokeDashoffset: `${n}` }, { strokeDasharray: `${n}`, strokeDashoffset: "0" }], 420, { delay: 80, fill: "backwards" });
    });
  };
  const message = (el) => {
    if (cfg.isError(el)) {
      play(el, [{ transform: "translateX(0)" }, { transform: "translateX(-7px)" }, { transform: "translateX(6px)" }, { transform: "translateX(-4px)" }, { transform: "translateX(2px)" }, { transform: "translateX(0)" }], 360);
      return;
    }
    play(el, [{ opacity: 0, transform: "translateY(6px) scale(.98)" }, { opacity: 1, transform: "none" }], 220);
    if (cfg.isSuccess(el)) {
      drawIcon(el);
      confirmPulse();
    }
  };
  const dialog = (el) => {
    const back = el.parentElement;
    if (back && getComputedStyle(back).position === "fixed" && back.offsetHeight >= window.innerHeight - 2) {
      play(back, [{ opacity: 0 }, { opacity: 1 }], 180, { easing: "ease-out" });
      const phone = window.matchMedia("(max-width: 639px)").matches;
      play(
        el,
        phone ? [{ transform: "translateY(100%)" }, { transform: "translateY(0)" }] : [{ opacity: 0, transform: "scale(.96)" }, { opacity: 1, transform: "scale(1)" }],
        phone ? 320 : 220,
        { easing: phone ? "cubic-bezier(0.32, 0.72, 0, 1)" : OUT }
      );
    } else popover(el);
  };
  const popover = (el) => {
    const above = !!el.style.bottom && !el.style.top;
    el.style.transformOrigin = above ? "bottom center" : "top center";
    play(el, [{ opacity: 0, transform: "scale(.95)" }, { opacity: 1, transform: "scale(1)" }], 160);
  };
  const menu = (el) => {
    play(el, [{ clipPath: "inset(0 0 100% 0)" }, { clipPath: "inset(0 0 0 0)" }], 240);
    el.querySelectorAll("button, a").forEach((item, i) => play(item, [{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], 200, { delay: Math.min(i, 8) * 25, fill: "backwards" }));
  };
  const expand = (el) => play(el, [{ clipPath: "inset(0 0 100% 0)", opacity: 0.4 }, { clipPath: "inset(0 0 0 0)", opacity: 1 }], 240);
  const toast = (el) => {
    if (!cfg.toast) return;
    play(el, [{ opacity: 0, transform: "translateY(100%)" }, { opacity: 1, transform: "none" }], 260);
    play(el, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(40%)" }], 220, { delay: cfg.toast.life - 230, fill: "forwards" });
    if (!el.classList.contains("error")) confirmPulse();
  };
  const each = (root, sel, fn) => {
    if (root.matches(sel)) fn(root);
    root.querySelectorAll(sel).forEach(fn);
  };
  const appeared = (el) => {
    if (el.closest(".invoice-sheet")) return;
    each(el, cfg.alerts, message);
    each(el, '[role="dialog"]', dialog);
    each(el, cfg.popovers, popover);
    each(el, cfg.menus, menu);
    each(el, cfg.expands, expand);
    if (cfg.toast) each(el, cfg.toast.selector, toast);
  };
  const observer = new MutationObserver((records) => {
    const swapped = /* @__PURE__ */ new Set();
    const figures = /* @__PURE__ */ new Set();
    for (const r of records) {
      const target = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (!target) continue;
      if (r.type === "attributes") {
        if (r.attributeName === "hidden") {
          if (cfg.loaders && r.oldValue === null && target.hidden && target.matches(cfg.loaders)) {
            for (let n = target.nextElementSibling; n; n = n.nextElementSibling) {
              if (!n.hidden) play(n, [{ opacity: 0, filter: "blur(4px)" }, { opacity: 1, filter: "blur(0px)" }], 280);
            }
          }
          if (r.oldValue !== null && !target.hidden) {
            appeared(target);
            const icon = target.querySelector(".status-icon.success");
            if (icon) drawIcon(icon);
          }
        } else if (cfg.navActive && target.matches(cfg.navActive)) {
          play(target, [{ clipPath: "inset(0 50% 0 50% round 14px)" }, { clipPath: "inset(0 0 0 0 round 14px)" }], 260);
        }
        continue;
      }
      const removedLoader = Array.from(r.removedNodes).some((n) => n.nodeType === 1 && /Loading…/.test(n.textContent || "") && (n.textContent || "").length < 90);
      r.addedNodes.forEach((n) => {
        if (n.nodeType !== 1) return;
        const el = n;
        appeared(el);
        if (removedLoader) play(el, [{ opacity: 0, filter: "blur(4px)" }, { opacity: 1, filter: "blur(0px)" }], 280);
        if (el.tagName === "svg" && target.closest("button")) play(el, [{ opacity: 0, filter: "blur(3px)", scale: "0.6" }, { opacity: 1, filter: "blur(0px)", scale: "1" }], 180);
      });
      const button = target.closest("button");
      if (button && (r.type === "characterData" || Array.from(r.addedNodes).some((n) => n.nodeType === 3))) swapped.add(button);
      const figure = cfg.figures ? target.closest(cfg.figures) : null;
      if (figure) figures.add(figure);
    }
    swapped.forEach((b) => play(b, [{ filter: "blur(2px)", opacity: 0.65 }, { filter: "blur(0px)", opacity: 1 }], 200, { easing: "ease" }));
    figures.forEach((f) => play(f, [{ opacity: 0, transform: "translateY(35%)", filter: "blur(2px)" }, { opacity: 1, transform: "none", filter: "blur(0px)" }], 280));
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ["hidden", "aria-current", "data-active"]
  });
  const onToggle = (e) => {
    const d = e.target;
    if (d.tagName !== "DETAILS" || !d.open) return;
    Array.from(d.children).forEach((c) => {
      if (c.tagName !== "SUMMARY") expand(c);
    });
  };
  document.addEventListener("toggle", onToggle, true);
  return () => {
    stopGlide();
    document.removeEventListener("pointerdown", onDown);
    document.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerout", onOut);
    observer.disconnect();
    document.removeEventListener("touchstart", noop);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("toggle", onToggle, true);
  };
}
{
  startMotion
};
startMotion({
  alerts: '.error-state',
  isError: () => true,
  isSuccess: () => false,
  popovers: '.combobox-panel, .rp-pop',
  menus: '[data-none]',
  expands: '.dash-detail',
  toast: { selector: '.toast', life: 4300 },
  glides: [{ group: '.view-switcher', on: '.view-button.active' }, { group: '.dash-seg', on: '.dash-seg-btn.active' }],
  magnetic: '.button-primary',
  loaders: '.report-status-msg[id$="-loading"]',
});
