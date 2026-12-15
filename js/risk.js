// =============================================================
//  Ризик-бал (етап 4)
//
//  Перетворює журнал подій на одне зрозуміле число 0–100 і пояснення:
//    1. Події → "епізоди" (що сталося, коли почалось, скільки тривало).
//    2. Кожен епізод дає бали: за сам факт + за тривалість (CONFIG.RISK_RULES).
//    3. Збіг сигналів із різних груп (напр. погляд убік + чужий голос
//       протягом 10 с) дає додаткові бали.
//    4. Сума балів → шкала 0–100 за формулою 100·(1 − e^(−сума/60)).
//       Так перші порушення важать багато, а шкала ніколи не перевищує 100.
//
//  Ризик-бал НЕ є вироком. Це підказка вчителю, куди подивитись.
// =============================================================

const Risk = {
  // Перетворити журнал на список епізодів.
  episodes(events) {
    const out = [];
    const add = (cat, start, end, extra = {}) => {
      const rule = CONFIG.RISK_RULES[cat];
      const sec = Math.max(0, (end - start) / 1000);
      const points = rule.base + (rule.perSec || 0) * sec;
      out.push({ cat, label: rule.label, group: rule.group, start, end, points, ...extra });
    };

    for (const e of events) {
      const d = e.durationMs || 0;
      switch (e.type) {
        // Події з тривалістю: беремо подію-завершення, у ній є durationMs.
        case "RETURNED":
          add(e.awayType === "tab" ? "TAB" : "APP", e.t - d, e.t);
          break;
        case "GAZE_RETURNED":
          add("GAZE", e.t - d, e.t);
          break;
        case "FACE_RETURNED":
          add("NO_FACE", e.t - d, e.t);
          break;
        case "SINGLE_FACE":
          add("MULTI_FACE", e.t - d, e.t);
          break;
        case "DIFFERENT_PERSON_END":
          add("OTHER_PERSON", e.t - d, e.t);
          break;
        case "VOICE_END":
          add(e.speaker === "student" ? "VOICE_STUDENT" : e.speaker === "other" ? "VOICE_OTHER" : "VOICE_UNKNOWN",
            e.t - d, e.t);
          break;
        // Миттєві події.
        case "FULLSCREEN_EXIT":
          add("FULLSCREEN", e.t, e.t);
          break;
        case "PAGE_LEAVE_ATTEMPT":
          add("LEAVE", e.t, e.t);
          break;
        case "CAMERA_LOST":
        case "CAMERA_MUTED":
        case "MIC_LOST":
        case "MIC_MUTED":
          add("DEVICE", e.t, e.t);
          break;
      }
    }

    // Епізоди, що ще тривають (тест іде) — враховуємо до поточного моменту.
    const now = Logger.elapsed();
    const open = {
      TAB_HIDDEN: "TAB", WINDOW_BLUR: "APP", GAZE_AWAY: "GAZE",
      NO_FACE: "NO_FACE", MULTIPLE_FACES: "MULTI_FACE", VOICE: "VOICE_UNKNOWN",
      DIFFERENT_PERSON: "OTHER_PERSON",
    };
    const closing = {
      TAB_HIDDEN: "RETURNED", WINDOW_BLUR: "RETURNED", GAZE_AWAY: "GAZE_RETURNED",
      NO_FACE: "FACE_RETURNED", MULTIPLE_FACES: "SINGLE_FACE", VOICE: "VOICE_END",
      DIFFERENT_PERSON: "DIFFERENT_PERSON_END",
    };
    for (const type of Object.keys(open)) {
      const lastStart = events.filter((e) => e.type === type).pop();
      if (!lastStart) continue;
      const closed = events.some((e) => e.type === closing[type] && e.t >= lastStart.t);
      if (!closed) {
        // Відлік тривалості — від справжнього початку стану (подія пишеться із затримкою).
        const delay = { GAZE_AWAY: CONFIG.LOOK_AWAY_MS, NO_FACE: CONFIG.NO_FACE_MS,
          MULTIPLE_FACES: CONFIG.MULTI_FACE_MS, VOICE: CONFIG.VOICE_MS,
          DIFFERENT_PERSON: CONFIG.IDENTITY_RECHECK_MS * CONFIG.IDENTITY_MISMATCHES }[type] || CONFIG.AWAY_IGNORE_MS;
        add(open[type], lastStart.t - delay, now, { ongoing: true });
      }
    }

    out.sort((a, b) => a.start - b.start);
    return out;
  },

  // Збіги: епізоди з різних груп, що перетинаються або близькі в часі.
  combos(eps) {
    const win = CONFIG.RISK_COMBO_WINDOW_MS;
    const out = [];
    for (let i = 0; i < eps.length; i++) {
      for (let j = i + 1; j < eps.length; j++) {
        const a = eps[i];
        const b = eps[j];
        if (a.group === b.group) continue;              // той самий тип сигналу — не збіг

        const laterStart = Math.max(a.start, b.start);
        const earlierEnd = Math.min(a.end, b.end);
        // > 0 — проміжок між епізодами; ≤ 0 — вони перетинаються.
        if (laterStart - earlierEnd > win) continue;

        out.push({
          cat: "COMBO",
          label: `${CONFIG.RISK_RULES.COMBO.label}: ${a.label.toLowerCase()} + ${b.label.toLowerCase()}`,
          group: "combo",
          // Перетин епізодів, або проміжок між ними, якщо не перетинаються.
          start: Math.min(laterStart, earlierEnd),
          end: Math.max(laterStart, earlierEnd),
          points: CONFIG.RISK_RULES.COMBO.base,
        });
      }
    }
    return out;
  },

  // Головний розрахунок.
  compute(events) {
    const base = this.episodes(events);
    const all = [...base, ...this.combos(base)].sort((a, b) => a.start - b.start);
    const raw = all.reduce((s, e) => s + e.points, 0);
    const score = Math.round(100 * (1 - Math.exp(-raw / CONFIG.RISK_SCALE)));
    const level = score >= CONFIG.RISK_HIGH ? "high" : score >= CONFIG.RISK_MEDIUM ? "medium" : "low";

    // Розбивка за категоріями — для таблиці "звідки бали".
    const byCat = {};
    for (const e of all) {
      const key = e.cat;
      byCat[key] = byCat[key] || { cat: key, label: CONFIG.RISK_RULES[key].label, count: 0, ms: 0, points: 0 };
      byCat[key].count++;
      byCat[key].ms += e.end - e.start;
      byCat[key].points += e.points;
    }
    const breakdown = Object.values(byCat).sort((a, b) => b.points - a.points);

    return { score, level, raw: +raw.toFixed(1), episodes: all, breakdown, moments: this.moments(all) };
  },

  /**
   * Найпідозріліші моменти: епізоди, ближчі ніж 30 с один до одного,
   * об'єднуються в "момент". Повертаємо 3 моменти з найбільшою сумою балів —
   * саме їх вчителю варто переглянути першими.
   */
  moments(eps) {
    const GAP = 30000;
    const clusters = [];
    for (const e of eps) {
      const c = clusters[clusters.length - 1];
      if (c && e.start <= c.end + GAP) {
        c.end = Math.max(c.end, e.end);
        c.points += e.points;
        c.items.add(e.cat === "COMBO" ? CONFIG.RISK_RULES.COMBO.label : e.label);
      } else {
        clusters.push({ start: e.start, end: e.end, points: e.points, items: new Set([e.cat === "COMBO" ? CONFIG.RISK_RULES.COMBO.label : e.label]) });
      }
    }
    return clusters
      .sort((a, b) => b.points - a.points)
      .slice(0, 3)
      .map((c) => ({ start: Math.max(0, c.start), end: c.end, points: Math.round(c.points), items: [...c.items] }));
  },

  LEVELS: {
    low:    { label: "Низький ризик", icon: "✓", hint: "Серйозних ознак списування не виявлено." },
    medium: { label: "Середній ризик", icon: "!", hint: "Є підозрілі моменти — варто їх переглянути." },
    high:   { label: "Високий ризик", icon: "!!", hint: "Багато або серйозні ознаки списування. Перегляньте моменти нижче." },
  },
};
