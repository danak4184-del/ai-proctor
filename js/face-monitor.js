// =============================================================
//  Аналіз обличчя і погляду (етап 2)
//
//  Модель MediaPipe Face Landmarker знаходить на кадрі до 478 точок
//  обличчя (очі, зіниці, ніс, підборіддя...) і 52 коефіцієнти міміки.
//  З них ми рахуємо:
//    - скільки облич у кадрі;
//    - поворот голови (вліво/вправо, вгору/вниз);
//    - поворот очей (куди зміщені зіниці);
//    - загальний напрямок погляду = голова + очі (у градусах).
//
//  Усе рахується у браузері учня. Кадри нікуди не відправляються.
// =============================================================

const MP_BASE = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
const FACE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

// Номери потрібних точок у моделі MediaPipe.
// "Праве"/"ліве" — з погляду учня. На кадрі камери права сторона учня — зліва.
const LM = {
  NOSE_TIP: 1,
  CHEEK_RIGHT: 234,   // край обличчя (права щока учня)
  CHEEK_LEFT: 454,    // край обличчя (ліва щока учня)
  CHIN: 152,
  EYE_R_OUTER: 33, EYE_R_INNER: 133,   // куточки правого ока
  EYE_L_INNER: 362, EYE_L_OUTER: 263,  // куточки лівого ока
  IRIS_A: 468, IRIS_B: 473,            // центри двох зіниць
};

const RAD = 180 / Math.PI;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Коефіцієнти перерахунку у приблизні градуси (підібрані наближено;
// калібрування під кожного учня компенсує неточність).
const EYE_X_DEG = 150;   // зміщення зіниці на 0,2 ширини ока ≈ 30°
const EYE_Y_DEG = 30;    // коефіцієнт міміки "погляд вниз" 1,0 ≈ 30°
const PITCH_DEG = 150;   // зміна пропорції ніс/підборіддя → градуси
const PITCH_NEUTRAL = 0.45;

/**
 * Поворот голови з геометрії точок.
 * yaw > 0  — голова повернута вліво (від учня)
 * pitch > 0 — голова нахилена вниз
 */
function headAngles(lm) {
  const nose = lm[LM.NOSE_TIP];
  const r = lm[LM.CHEEK_RIGHT];
  const l = lm[LM.CHEEK_LEFT];

  // Наскільки кінчик носа зміщений від середини обличчя (по горизонталі).
  const width = Math.abs(l.x - r.x) || 1e-6;
  const yawRatio = (nose.x - (r.x + l.x) / 2) / width;
  const yaw = Math.asin(clamp(yawRatio * 2, -1, 1)) * RAD;

  // Де кінчик носа між лінією очей і підборіддям (по вертикалі).
  const eyesY = (lm[LM.EYE_R_OUTER].y + lm[LM.EYE_L_OUTER].y) / 2;
  const chinY = lm[LM.CHIN].y;
  const pitchRatio = (nose.y - eyesY) / ((chinY - eyesY) || 1e-6);
  const pitch = (pitchRatio - PITCH_NEUTRAL) * PITCH_DEG;

  return { yaw, pitch };
}

/**
 * Поворот очей.
 * x — з положення зіниці між куточками ока (геометрія, без двозначностей);
 * y — з коефіцієнтів міміки eyeLookDown / eyeLookUp (вертикаль по точках
 *     ненадійна, бо повіки рухаються разом з очима).
 * x > 0 — очі дивляться вліво (від учня), y > 0 — вниз.
 */
function eyeAngles(lm, bs) {
  const eyes = [
    { a: lm[LM.EYE_R_OUTER], b: lm[LM.EYE_R_INNER] },
    { a: lm[LM.EYE_L_INNER], b: lm[LM.EYE_L_OUTER] },
  ];
  let sum = 0;
  let n = 0;
  for (const iris of [lm[LM.IRIS_A], lm[LM.IRIS_B]]) {
    if (!iris) continue;
    // Беремо око, до центру якого ця зіниця ближча.
    const eye = eyes.reduce((best, e) =>
      Math.abs(iris.x - (e.a.x + e.b.x) / 2) < Math.abs(iris.x - (best.a.x + best.b.x) / 2) ? e : best
    );
    const left = Math.min(eye.a.x, eye.b.x);
    const right = Math.max(eye.a.x, eye.b.x);
    sum += (iris.x - left) / ((right - left) || 1e-6) - 0.5;
    n++;
  }
  const x = n ? (sum / n) * EYE_X_DEG : 0;

  const down = ((bs.eyeLookDownLeft || 0) + (bs.eyeLookDownRight || 0)) / 2;
  const up = ((bs.eyeLookUpLeft || 0) + (bs.eyeLookUpRight || 0)) / 2;
  const y = (down - up) * EYE_Y_DEG;

  return { x, y };
}

const FaceMonitor = {
  landmarker: null,
  ready: false,
  running: false,
  video: null,
  canvas: null,
  debugEl: null,
  calib: null,
  cond: null,
  rafId: null,
  lastTick: 0,
  _lastTs: 0,
  onMeasure: () => {},  // (вимірювання) — для перевірки особи (js/identity.js)
  onStatus: () => {},   // ({ face: "ok"|"none"|"many", gaze: "ok"|"away"|null })

  // ---------- Завантаження моделі ----------
  async load() {
    const { FaceLandmarker, FilesetResolver } = await import(`${MP_BASE}/vision_bundle.mjs`);
    const fileset = await FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
    this.landmarker = await FaceLandmarker.createFromOptions(fileset, {
      // CPU, а не GPU: на тестах версія для відеокарти знаходила лише одне
      // обличчя з двох (друга людина в кадрі лишалась непоміченою).
      // Швидкість на CPU достатня: ~13 мс на кадр.
      baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: "CPU" },
      runningMode: "VIDEO",
      numFaces: 2,                 // 2 — щоб помічати другу людину в кадрі
      outputFaceBlendshapes: true, // коефіцієнти міміки (потрібні для погляду вгору/вниз)
    });
    this.ready = true;
  },

  // ---------- Одне вимірювання ----------
  // Повертає null (кадр ще не готовий), { faces: 0 } або повний результат.
  measure(video) {
    if (!this.ready || video.readyState < 2 || !video.videoWidth) return null;

    let ts = performance.now();
    if (ts <= this._lastTs) ts = this._lastTs + 1; // час кадрів має зростати
    this._lastTs = ts;

    const res = this.landmarker.detectForVideo(video, ts);
    const faces = res.faceLandmarks.length;
    if (faces === 0) return { faces: 0 };

    // Головне обличчя — найбільше (найближче до камери).
    let main = 0;
    let best = -1;
    res.faceLandmarks.forEach((lm, i) => {
      const w = Math.abs(lm[LM.CHEEK_LEFT].x - lm[LM.CHEEK_RIGHT].x);
      if (w > best) { best = w; main = i; }
    });

    const lm = res.faceLandmarks[main];
    const bs = {};
    (res.faceBlendshapes[main]?.categories || []).forEach((c) => (bs[c.categoryName] = c.score));

    const head = headAngles(lm);
    const eyes = eyeAngles(lm, bs);

    return {
      faces,
      lm,
      head,
      eyes,
      gx: head.yaw + eyes.x,    // загальний погляд по горизонталі, °
      gy: head.pitch + eyes.y,  // загальний погляд по вертикалі, °
      mouth: bs.jawOpen || 0,   // наскільки відкритий рот (0..1)
    };
  },

  // ---------- Рух губ (для етапу 3) ----------
  // Історія розкриття рота за останню секунду.
  mouthHist: [],

  rememberMouth(m) {
    const now = Date.now();
    if (m.faces > 0) this.mouthHist.push({ t: now, v: m.mouth });
    while (this.mouthHist.length && now - this.mouthHist[0].t > 1000) this.mouthHist.shift();
  },

  /**
   * Чи рухаються губи учня зараз.
   * true/false, або null — якщо обличчя не видно (визначити неможливо).
   * Коли людина говорить, рот постійно відкривається і закривається —
   * тому дивимось на розмах змін за секунду, а не на саме значення.
   */
  mouthMoving() {
    if (!this.running) return null;
    const recent = this.mouthHist.filter((h) => Date.now() - h.t < 1000);
    if (recent.length < 3) return null;
    const vals = recent.map((h) => h.v);
    return Math.max(...vals) - Math.min(...vals) > CONFIG.MOUTH_MOVE_RANGE;
  },

  // ---------- Нагляд під час тесту ----------
  start(video, calib, { canvas, debugEl } = {}) {
    this.video = video;
    this.calib = calib;
    this.canvas = canvas || null;
    this.debugEl = debugEl || null;
    this.running = true;

    this.cond = {
      noFace: new Condition({
        delayMs: CONFIG.NO_FACE_MS,
        onStart: () => Logger.log("NO_FACE", "Обличчя не видно в кадрі", "danger"),
        onEnd: (d) => Logger.log("FACE_RETURNED", `Обличчя знову в кадрі (не було ${formatSeconds(d)})`, "info", { durationMs: d }),
      }),
      multiFace: new Condition({
        delayMs: CONFIG.MULTI_FACE_MS,
        onStart: (info) => Logger.log("MULTIPLE_FACES", `У кадрі кілька облич (${info.faces})`, "danger"),
        onEnd: (d) => Logger.log("SINGLE_FACE", `У кадрі знову одне обличчя (було ${formatSeconds(d)})`, "info", { durationMs: d }),
      }),
      gaze: new Condition({
        delayMs: CONFIG.LOOK_AWAY_MS,
        onStart: (info) =>
          Logger.log(
            "GAZE_AWAY",
            `Погляд поза екраном: ${info.dir}${info.headTurned ? " (голова повернута)" : ""}`,
            "warning",
            { direction: info.dir, headTurned: info.headTurned }
          ),
        onEnd: (d) => Logger.log("GAZE_RETURNED", `Погляд повернувся на екран (через ${formatSeconds(d)})`, "info", { durationMs: d }),
      }),
    };

    const loop = (now) => {
      if (!this.running) return;
      if (now - this.lastTick >= 1000 / CONFIG.ANALYSIS_FPS) {
        this.lastTick = now;
        this.tick();
      }
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  },

  stop() {
    this.running = false;
    cancelAnimationFrame(this.rafId);
    if (this.cond) Object.values(this.cond).forEach((c) => c.reset());
    if (this.canvas) this.canvas.getContext("2d").clearRect(0, 0, this.canvas.width, this.canvas.height);
  },

  tick() {
    let m;
    try {
      m = this.measure(this.video);
    } catch (e) {
      console.error("Помилка аналізу кадру", e);
      return;
    }
    if (!m) return;

    this.rememberMouth(m);
    this.onMeasure(m);
    const g = m.faces > 0 ? this.gazeState(m) : null;

    this.cond.noFace.update(m.faces === 0);
    this.cond.multiFace.update(m.faces >= 2, { faces: m.faces });
    this.cond.gaze.update(!!(g && g.away), g);

    this.onStatus({
      face: m.faces === 0 ? "none" : m.faces >= 2 ? "many" : "ok",
      gaze: g ? (g.away ? "away" : "ok") : null,
    });

    this.draw(m, g);
  },

  /**
   * Чи дивиться учень поза екран.
   * Калібрування дало "рамку екрана": діапазон погляду, коли учень дивився
   * на кути екрана. Усе, що за рамкою (+ запас) — погляд поза екраном.
   */
  gazeState(m) {
    const c = this.calib;
    const margin = CONFIG.GAZE_MARGIN_DEG;
    const dx = m.gx - c.center.gx;
    const dy = m.gy - c.center.gy;

    // Напрямки з урахуванням того, що калібрування визначило, де "ліво" і "низ".
    const posX = c.signX > 0 ? "вліво" : "вправо";
    const negX = c.signX > 0 ? "вправо" : "вліво";
    const posY = c.signY > 0 ? "вниз" : "вгору";
    const negY = c.signY > 0 ? "вгору" : "вниз";

    let h = null;
    let v = null;
    if (dx > c.box.maxX + margin) h = posX;
    else if (dx < c.box.minX - margin) h = negX;
    if (dy > c.box.maxY + margin) v = posY;
    else if (dy < c.box.minY - margin) v = negY;

    const headTurned = Math.abs(m.head.yaw - c.center.yaw) > CONFIG.HEAD_TURN_DEG;

    return { away: !!(h || v), dir: [v, h].filter(Boolean).join("-"), headTurned, dx, dy };
  },

  // ---------- Візуалізація (для налаштування і демонстрації) ----------
  draw(m, g) {
    if (this.debugEl) {
      if (m.faces === 0) {
        this.debugEl.textContent = "Обличчя не знайдено";
      } else {
        const f = (v) => (v >= 0 ? "+" : "") + v.toFixed(0) + "°";
        this.debugEl.textContent =
          `Голова ${f(m.head.yaw)} / ${f(m.head.pitch)} · Очі ${f(m.eyes.x)} / ${f(m.eyes.y)}\n` +
          `Від центру: ${f(g.dx)} / ${f(g.dy)} · облич: ${m.faces}\n` +
          `Рот: ${m.mouth.toFixed(2)}${this.mouthMoving() ? " (рухається)" : ""}`;
      }
    }

    const cv = this.canvas;
    if (!cv) return;
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (cv.width !== vw || cv.height !== vh) {
      cv.width = vw;
      cv.height = vh;
    }
    const ctx = cv.getContext("2d");
    ctx.clearRect(0, 0, vw, vh);
    if (!m.lm) return;

    const dot = (p, color, r) => {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(p.x * vw, p.y * vh, r, 0, Math.PI * 2);
      ctx.fill();
    };
    const color = g && g.away ? "#ffb020" : "#3ddc84";
    [LM.EYE_R_OUTER, LM.EYE_R_INNER, LM.EYE_L_INNER, LM.EYE_L_OUTER, LM.CHIN, LM.CHEEK_LEFT, LM.CHEEK_RIGHT]
      .forEach((i) => dot(m.lm[i], "rgba(255,255,255,.7)", 3));
    dot(m.lm[LM.NOSE_TIP], color, 5);
    [LM.IRIS_A, LM.IRIS_B].forEach((i) => m.lm[i] && dot(m.lm[i], color, 5));
  },
};
