// =============================================================
//  Шкала часу для підсумку: коли і що відбувалося під час тесту.
//  Кожен рядок — група сигналів, кожна смужка — епізод
//  (ширина = тривалість). Наведіть мишку на смужку — побачите деталі.
// =============================================================

// Кольори — перші 5 кольорів перевіреної палітри для дальтоніків
// (розрізняються і при порушеннях кольорового зору). Назви рядків
// підписані текстом, тож колір — не єдиний спосіб їх розрізнити.
const TIMELINE_ROWS = [
  { group: "browser", label: "Браузер", color: "#2a78d6" },
  { group: "gaze",    label: "Погляд",  color: "#eb6834" },
  { group: "face",    label: "Обличчя", color: "#1baf7a" },
  { group: "voice",   label: "Голос",   color: "#eda100" },
  { group: "combo",   label: "Збіги",   color: "#e87ba4" },
];

function renderTimeline(container, episodes, durationMs) {
  const NS = "http://www.w3.org/2000/svg";
  const W = 600;
  const LABEL_W = 72;
  const PAD_R = 12;
  const ROW_H = 28;
  const TOP = 4;
  const AXIS_H = 22;
  const H = TOP + ROW_H * TIMELINE_ROWS.length + AXIS_H;
  const plotW = W - LABEL_W - PAD_R;
  const dur = Math.max(durationMs, 1000);
  const x = (t) => LABEL_W + Math.max(0, Math.min(1, t / dur)) * plotW;

  container.innerHTML = "";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Шкала часу подій під час тесту");

  const el = (tag, attrs, parent = svg) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    parent.append(node);
    return node;
  };

  // --- Вісь часу: "круглий" крок, не більше ~6 позначок ---
  const steps = [10, 15, 30, 60, 120, 300, 600, 900, 1800].map((s) => s * 1000);
  const step = steps.find((s) => dur / s <= 6) || 3600000;
  const axisY = TOP + ROW_H * TIMELINE_ROWS.length;
  for (let t = 0; t <= dur; t += step) {
    el("line", { x1: x(t), x2: x(t), y1: TOP, y2: axisY, class: "tl-grid" });
    const label = el("text", { x: x(t), y: axisY + 15, class: "tl-tick", "text-anchor": t === 0 ? "start" : "middle" });
    label.textContent = formatTime(t);
  }

  // --- Рядки ---
  TIMELINE_ROWS.forEach((row, r) => {
    const cy = TOP + r * ROW_H + ROW_H / 2;
    const name = el("text", { x: 0, y: cy + 4, class: "tl-label" });
    name.textContent = row.label;
    el("rect", { x: LABEL_W, y: cy - 1, width: plotW, height: 2, rx: 1, class: "tl-track" });

    episodes
      .filter((e) => e.group === row.group)
      .forEach((e) => {
        const x0 = x(e.start);
        const w = Math.max(8, x(e.end) - x0); // миттєві події — мінімум 8 px
        el("rect", { x: Math.min(x0, LABEL_W + plotW - w), y: cy - 6, width: w, height: 12, rx: 4, fill: row.color });
        // Невидима ширша зона для наведення мишки.
        const hit = el("rect", {
          x: Math.min(x0, LABEL_W + plotW - w) - 3, y: cy - ROW_H / 2, width: w + 6, height: ROW_H,
          fill: "transparent", class: "tl-hit",
        });
        hit.addEventListener("mouseenter", (ev) => showTip(ev, e));
        hit.addEventListener("mousemove", (ev) => moveTip(ev));
        hit.addEventListener("mouseleave", hideTip);
      });
  });

  container.append(svg);

  // --- Підказка при наведенні ---
  const tip = document.createElement("div");
  tip.className = "tl-tip";
  tip.hidden = true;
  container.append(tip);

  function showTip(ev, e) {
    const range = e.end - e.start >= 1000 ? `${formatTime(e.start)}–${formatTime(e.end)}` : formatTime(e.start);
    tip.innerHTML = "";
    const b = document.createElement("b");
    b.textContent = e.label;
    const meta = document.createElement("span");
    meta.textContent = `${range} · ${Math.round(e.points)} б.`;
    tip.append(b, meta);
    tip.hidden = false;
    moveTip(ev);
  }
  function moveTip(ev) {
    const box = container.getBoundingClientRect();
    const left = Math.min(ev.clientX - box.left + 12, box.width - tip.offsetWidth - 4);
    tip.style.left = Math.max(0, left) + "px";
    tip.style.top = ev.clientY - box.top + 14 + "px";
  }
  function hideTip() {
    tip.hidden = true;
  }
}
