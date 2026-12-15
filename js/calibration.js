// =============================================================
//  Калібрування погляду
//
//  Кожна людина сидить по-своєму: різна відстань до екрана, висота
//  камери, розмір монітора. Тому перед тестом учень дивиться на
//  5 точок (центр і 4 кути екрана). Так система дізнається:
//    - як виглядає погляд "у центр" саме для цього учня;
//    - які кути погляду ще означають "на екрані" (рамка екрана);
//    - де для цієї камери "ліво" і "низ".
// =============================================================

const Calibration = {
  POINTS: [
    { id: "center", x: 0.5, y: 0.5 },
    { id: "tl", x: 0, y: 0 },   // верхній лівий кут
    { id: "tr", x: 1, y: 0 },   // верхній правий
    { id: "br", x: 1, y: 1 },   // нижній правий
    { id: "bl", x: 0, y: 1 },   // нижній лівий
  ],
  SETTLE_MS: 900,    // час, щоб перевести погляд на точку
  COLLECT_MS: 1200,  // скільки збираємо вимірювання на точці
  MIN_SAMPLES: 5,

  /**
   * Провести калібрування.
   * @returns {Promise<object>} результат (див. build)
   */
  async run(video, dotEl, msgEl) {
    const results = {};
    dotEl.hidden = false;
    msgEl.hidden = false;

    for (const p of this.POINTS) {
      dotEl.style.left = `calc(40px + (100% - 80px) * ${p.x})`;
      dotEl.style.top = `calc(40px + (100% - 80px) * ${p.y})`;

      let samples = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        msgEl.textContent = "Дивіться на синю точку";
        dotEl.classList.remove("collecting");
        await wait(this.SETTLE_MS);
        dotEl.classList.add("collecting");
        samples = await this.collect(video, this.COLLECT_MS);
        if (samples.length >= this.MIN_SAMPLES) break;
        msgEl.textContent = "Обличчя не видно — сядьте прямо перед камерою";
        await wait(1500);
      }
      results[p.id] = samples.length >= this.MIN_SAMPLES ? medianPoint(samples) : null;
    }

    dotEl.hidden = true;
    msgEl.hidden = true;
    dotEl.classList.remove("collecting");
    return this.build(results);
  },

  // Збирати вимірювання протягом durationMs.
  collect(video, durationMs) {
    return new Promise((resolve) => {
      const samples = [];
      const end = performance.now() + durationMs;
      const step = () => {
        try {
          const m = FaceMonitor.measure(video);
          if (m && m.faces >= 1) samples.push({ gx: m.gx, gy: m.gy, yaw: m.head.yaw });
        } catch (e) {
          console.error(e);
        }
        if (performance.now() < end) requestAnimationFrame(step);
        else resolve(samples);
      };
      requestAnimationFrame(step);
    });
  },

  // Перетворити виміри на "рамку екрана".
  build(r) {
    const MIN = CONFIG.MIN_BOX_DEG;
    const corners = ["tl", "tr", "br", "bl"].filter((k) => r[k]);

    if (!r.center || corners.length < 2) {
      return {
        ok: false,
        center: r.center || { gx: 0, gy: 0, yaw: 0 },
        box: { minX: -20, maxX: 20, minY: -15, maxY: 20 },
        signX: 1,
        signY: 1,
        points: r,
      };
    }

    const c = r.center;
    const dx = corners.map((k) => r[k].gx - c.gx);
    const dy = corners.map((k) => r[k].gy - c.gy);

    // Де "ліво": якщо на лівих кутах значення більші, ніж на правих — знак +.
    const mean = (keys, f) => {
      const vals = keys.filter((k) => r[k]).map((k) => r[k][f]);
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    const leftX = mean(["tl", "bl"], "gx");
    const rightX = mean(["tr", "br"], "gx");
    const topY = mean(["tl", "tr"], "gy");
    const bottomY = mean(["bl", "br"], "gy");

    return {
      ok: true,
      center: c,
      box: {
        minX: Math.min(-MIN, ...dx),
        maxX: Math.max(MIN, ...dx),
        minY: Math.min(-MIN, ...dy),
        maxY: Math.max(MIN, ...dy),
      },
      signX: leftX !== null && rightX !== null && leftX < rightX ? -1 : 1,
      signY: topY !== null && bottomY !== null && bottomY < topY ? -1 : 1,
      points: r,
    };
  },
};

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Медіана по кожній координаті — стійка до випадкових "стрибків".
function medianPoint(samples) {
  return {
    gx: median(samples.map((s) => s.gx)),
    gy: median(samples.map((s) => s.gy)),
    yaw: median(samples.map((s) => s.yaw)),
  };
}
