// =============================================================
//  Чи та сама людина складає тест
//
//  MediaPipe (face-monitor.js) знаходить обличчя, але не розрізняє людей.
//  Тут працює друга модель — face-api: вона перетворює обличчя на 128 чисел
//  ("відбиток"). У тієї самої людини відбитки схожі, у різних — далекі.
//
//    1. Після калібрування: фото учня і еталонний відбиток (enroll).
//    2. Під час тесту: кожні кілька секунд порівнюємо обличчя з еталоном (check).
//    3. Кілька незбігів поспіль → подія "інша людина" і її фото.
//
//  Відбитки рахуються і живуть лише у браузері учня. Вчителю йдуть тільки
//  фото на початку тесту і, якщо людина змінилась, фото іншої людини.
//
//  Близнюків і дуже схожих родичів модель може не розрізнити, а різке світло
//  чи маска можуть дати хибну тривогу — тому вчитель має дивитися на фото.
// =============================================================

const FACE_API_BASE = "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15";
// Контрольна сума: браузер не запустить файл, якщо його хтось підмінив.
const FACE_API_HASH = "sha256-AWD3rzqMeM7ORcfsx2U4O610vs/UOLt4fN1iey1vLPY=";

const Identity = {
  ready: false,
  running: false,
  reference: null,     // еталонний відбиток учня
  photo: null,         // фото учня на початку (data:image/jpeg;base64,...)
  otherPhoto: null,    // фото іншої людини, якщо з'явилась
  checks: 0,
  matched: 0,
  lastDistance: null,  // для налагодження

  onStatus: () => {},  // (true — та сама людина, false — інша)

  wasOther: false,     // чи з'являлась інша людина хоч раз

  _neutral: null,      // поворот голови на фото
  _busy: false,
  _lastCheck: 0,
  _mismatches: [],     // час незбігів поспіль (у мс від початку тесту)
  _matchesInRow: 0,
  _otherSince: null,   // відколи перед камерою інша людина

  // ---------- Завантаження моделі ----------
  async load() {
    await new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = `${FACE_API_BASE}/dist/face-api.js`;
      s.integrity = FACE_API_HASH;
      s.crossOrigin = "anonymous";
      s.onload = resolve;
      s.onerror = () => reject(new Error("не вдалося завантажити face-api"));
      document.head.append(s);
    });
    await faceapi.tf.ready();
    await faceapi.nets.faceRecognitionNet.loadFromUri(`${FACE_API_BASE}/model`);
    // Перший запуск повільний (готується відеокарта) — робимо його зараз, а не під час тесту.
    const blank = document.createElement("canvas");
    blank.width = blank.height = 150;
    blank.getContext("2d").fillRect(0, 0, 150, 150);
    await this.describe(blank);
    const t = performance.now();
    await this.describe(blank);
    // Без відеокарти порівняння може тривати секунди і "підвішувати" тест — тоді краще без нього.
    if (performance.now() - t > 1000) throw new Error("комп'ютер заповільний для порівняння облич");
    this.ready = true;
  },

  // ---------- Обличчя → 128 чисел ----------

  // Вирізати обличчя так, як звикла модель: 150×150, очі на одній лінії.
  align(source, lm, vw, vh) {
    const center = (ids) => ({
      x: ids.reduce((s, i) => s + lm[i].x, 0) / ids.length * vw,
      y: ids.reduce((s, i) => s + lm[i].y, 0) / ids.length * vh,
    });
    const eyeR = center([33, 133, 159, 145]);
    const eyeL = center([362, 263, 386, 374]);
    const mouth = center([61, 291, 0, 17]);
    const eyes = { x: (eyeR.x + eyeL.x) / 2, y: (eyeR.y + eyeL.y) / 2 };

    const size = Math.hypot(mouth.x - eyes.x, mouth.y - eyes.y) / 0.45;
    const mid = { x: (eyeR.x + eyeL.x + mouth.x) / 3, y: (eyeR.y + eyeL.y + mouth.y) / 3 };
    const roll = Math.atan2(eyeL.y - eyeR.y, eyeL.x - eyeR.x);

    const c = document.createElement("canvas");
    c.width = c.height = 150;
    const ctx = c.getContext("2d");
    ctx.translate(75, 150 * 0.43);
    ctx.scale(150 / size, 150 / size);
    ctx.rotate(-roll);
    ctx.drawImage(source, -mid.x, -mid.y, vw, vh);
    return c;
  },

  describe(canvas) {
    return faceapi.nets.faceRecognitionNet.computeFaceDescriptor(canvas);
  },

  // Відстань між відбитками: 0 — однакові, більше — різніші люди.
  distance(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) ** 2;
    return Math.sqrt(sum);
  },

  // ---------- Фото ----------

  // Квадратне фото: обличчя і плечі. Без координат обличчя (lm) — середина кадру.
  // Розмір обмежено, щоб звіт із двома фото поміщався в один запит (64 КБ).
  snapshot(video, lm) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw) return null;
    let side = Math.min(vw, vh);
    let cx = vw / 2;
    let cy = vh / 2;
    if (lm) {
      const ys = lm.map((p) => p.y * vh);
      const xs = lm.map((p) => p.x * vw);
      const faceH = Math.max(...ys) - Math.min(...ys);
      side = Math.min(side, faceH * 2);
      cx = (Math.max(...xs) + Math.min(...xs)) / 2;
      cy = (Math.max(...ys) + Math.min(...ys)) / 2;
    }
    const x = clamp(cx - side / 2, 0, vw - side);
    const y = clamp(cy - side / 2, 0, vh - side);

    const c = document.createElement("canvas");
    c.width = c.height = CONFIG.PHOTO_SIZE;
    c.getContext("2d").drawImage(video, x, y, side, side, 0, 0, c.width, c.height);
    for (const quality of [0.85, 0.7, 0.5, 0.3]) {
      const url = c.toDataURL("image/jpeg", quality);
      if (url.length <= 24000) return url;
    }
    return null;
  },

  // ---------- Після калібрування: фото і еталон ----------
  async enroll(video, msgEl) {
    const prints = [];
    const ASK = "Дивіться прямо в камеру — запам'ятовуємо ваше обличчя";
    msgEl.hidden = false;
    msgEl.textContent = ASK;
    await wait(1000);

    const end = Date.now() + 15000;
    while (prints.length < 5 && Date.now() < end) {
      try {
        const m = FaceMonitor.measure(video);
        if (m && m.faces === 1 && Math.abs(m.head.yaw) <= CONFIG.IDENTITY_MAX_TURN_DEG) {
          msgEl.textContent = ASK;
          if (prints.length < 3) {
            this._neutral = { yaw: m.head.yaw, pitch: m.head.pitch };
            this.photo = this.snapshot(video, m.lm);
          }
          const size = [video.videoWidth, video.videoHeight];
          prints.push(this.ready ? await this.describe(this.align(video, m.lm, ...size)) : null);
        } else if (m) {
          msgEl.textContent = m.faces === 0 ? "Обличчя не видно — сядьте прямо перед камерою"
            : m.faces > 1 ? "У кадрі має бути лише одна людина" : ASK;
        }
      } catch (e) {
        console.error("Помилка знімка обличчя", e);
      }
      await wait(250);
    }

    if (!this.photo) this.photo = this.snapshot(video, null);   // хоча б загальний кадр
    if (this.ready && prints.length === 5) {
      // Середнє п'яти відбитків стійкіше за один випадковий кадр.
      this.reference = prints[0].map((_, i) => prints.reduce((s, p) => s + p[i], 0) / prints.length);
    }
    msgEl.hidden = true;
    return !!this.reference;
  },

  // ---------- Під час тесту ----------
  start() {
    this.running = !!this.reference;
  },

  // Викликається на кожному вимірюванні FaceMonitor (10 разів на секунду),
  // але порівнює лише раз на кілька секунд.
  check(video, m) {
    if (!this.running || this._busy) return;
    if (m.faces === 0) {
      this._lastCheck = 0;   // обличчя з'явиться знову — перевіримо одразу: саме тоді можлива підміна
      return;
    }
    const turned = Math.abs(m.head.yaw - this._neutral.yaw) > CONFIG.IDENTITY_MAX_TURN_DEG
      || Math.abs(m.head.pitch - this._neutral.pitch) > CONFIG.IDENTITY_MAX_TURN_DEG;
    if (m.faces !== 1 || turned) return;

    const doubt = this._otherSince === null ? this._mismatches.length > 0 : this._matchesInRow > 0;
    const now = Date.now();
    if (now - this._lastCheck < (doubt ? CONFIG.IDENTITY_RECHECK_MS : CONFIG.IDENTITY_CHECK_MS)) return;
    this._lastCheck = now;
    this._busy = true;

    const face = this.align(video, m.lm, video.videoWidth, video.videoHeight);
    // Фото — з того самого кадру, який порівнюємо.
    const photo = doubt && !this.otherPhoto ? this.snapshot(video, m.lm) : null;
    this.describe(face)
      .then((print) => this.running && this.judge(this.distance(print, this.reference), photo))
      .catch((e) => console.error("Помилка порівняння облич", e))
      .finally(() => { this._busy = false; });
  },

  judge(distance, photo) {
    this.lastDistance = distance;
    this.checks += 1;

    if (distance <= CONFIG.IDENTITY_MAX_DISTANCE) {
      this.matched += 1;
      this._mismatches = [];
      if (this._otherSince === null) return;
      this._matchesInRow += 1;
      if (this._matchesInRow >= CONFIG.IDENTITY_MATCHES_BACK) this.endOther("Перед камерою знову той самий учень");
      return;
    }

    this._matchesInRow = 0;
    if (this._otherSince !== null) return;
    this._mismatches.push(Logger.elapsed());
    if (this._mismatches.length >= CONFIG.IDENTITY_MISMATCHES) {
      this._otherSince = this._mismatches[0];
      this.otherPhoto = this.otherPhoto || photo;
      this.wasOther = true;
      Logger.log("DIFFERENT_PERSON", "Перед камерою інша людина, а не та, що проходила калібрування", "danger");
      this.onStatus(false);
    }
  },

  endOther(text) {
    const duration = Logger.elapsed() - this._otherSince;
    this._otherSince = null;
    this._mismatches = [];
    this._matchesInRow = 0;
    Logger.log("DIFFERENT_PERSON_END", `${text} (інша людина була ${formatSeconds(duration)})`, "info", { durationMs: duration });
    this.onStatus(true);
  },

  stop() {
    if (this.running && this._otherSince !== null) this.endOther("Тест завершила інша людина");
    this.running = false;
  },

  // Підсумок для вчителя: same — та сама людина, other — з'являлась інша, unknown — не вдалося перевірити.
  summary() {
    const status = this.wasOther ? "other" : this.checks >= 3 ? "same" : "unknown";
    return { status, checks: this.checks, matched: this.matched };
  },
};
