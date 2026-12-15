// =============================================================
//  Аналіз звуку: детекція голосу (етап 3)
//
//  Звук НЕ записується і не розпізнається (ми не знаємо, ЩО сказано).
//  20 разів на секунду рахуємо лише рівні гучності за частотами:
//
//    1. Скільки енергії в діапазоні людського голосу (300–3400 Гц)?
//    2. Чи це помітно гучніше за фоновий шум кімнати?
//    3. Чи більша частина енергії в діапазоні мови 85–4000 Гц
//       (а не гул електромережі чи дзвін)?
//    4. Мова переривчаста — тому дивимось на останню секунду цілком.
//
//  А ще поєднуємо звук із камерою: якщо голос чути, а рот учня
//  не рухається — ймовірно, говорить хтось інший.
// =============================================================

const AudioMonitor = {
  available: false,
  running: false,
  ctx: null,
  analyser: null,
  freqData: null,
  track: null,
  noiseFloorDb: null,
  timer: null,
  frames: [],       // останні заміри за 1 с: { t, voice }
  cond: null,
  last: null,       // останній замір (для інтерфейсу)
  speaking: false,
  stats: null,      // лічильники під час поточного епізоду голосу
  onStatus: () => {},   // ({ speaking, level }) — level 0..1 для індикатора

  // Підключитися до мікрофона з потоку камери.
  init(stream) {
    const track = stream.getAudioTracks()[0];
    if (!track) return false;

    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    const source = this.ctx.createMediaStreamSource(stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;             // ~23 Гц на одну "смужку" частот
    this.analyser.smoothingTimeConstant = 0.3;
    source.connect(this.analyser);            // НЕ підключаємо до динаміків
    this.freqData = new Float32Array(this.analyser.frequencyBinCount);

    this.track = track;
    track.addEventListener("ended", () => Logger.log("MIC_LOST", "Мікрофон вимкнувся", "danger"));
    track.addEventListener("mute", () => Logger.log("MIC_MUTED", "Мікрофон перестав передавати звук", "danger"));
    track.addEventListener("unmute", () => Logger.log("MIC_RESTORED", "Мікрофон знову працює", "info"));

    this.available = true;
    return true;
  },

  // Браузер дозволяє звук лише після натискання кнопки — тому окремий виклик.
  resume() {
    if (this.ctx && this.ctx.state === "suspended") return this.ctx.resume();
  },

  // ---------- Один замір ----------
  sample() {
    this.analyser.getFloatFrequencyData(this.freqData); // рівні в дБ для кожної смужки
    const binHz = this.ctx.sampleRate / this.analyser.fftSize;
    const [lo, hi] = CONFIG.VOICE_BAND_HZ;     // де голос найпомітніший (форманти)
    const [rlo, rhi] = CONFIG.VOICE_RANGE_HZ;  // увесь діапазон мови

    let band = 0;
    let range = 0;
    let total = 0;
    for (let i = 1; i < this.freqData.length; i++) {
      const power = Math.pow(10, this.freqData[i] / 10); // дБ → потужність
      total += power;
      const f = i * binHz;
      if (f >= lo && f <= hi) band += power;
      if (f >= rlo && f <= rhi) range += power;
    }
    return {
      bandDb: 10 * Math.log10(band + 1e-15),  // гучність у діапазоні голосу
      ratio: range / (total + 1e-15),         // частка енергії в діапазоні мови
    };
  },

  isVoice(s) {
    return s.bandDb > this.noiseFloorDb + CONFIG.VOICE_MARGIN_DB && s.ratio > CONFIG.VOICE_BAND_RATIO;
  },

  // ---------- Калібрування: фоновий шум кімнати ----------
  async measureNoise(ms) {
    await this.resume();
    const values = [];
    const end = performance.now() + ms;
    while (performance.now() < end) {
      values.push(this.sample().bandDb);
      await wait(50);
    }
    values.sort((a, b) => a - b);
    // Медіана — стійка до випадкового стуку чи кашлю.
    this.noiseFloorDb = Math.max(values[Math.floor(values.length / 2)], -85);
    return this.noiseFloorDb;
  },

  // ---------- Нагляд під час тесту ----------
  start() {
    if (!this.available) return;
    if (this.noiseFloorDb === null) this.noiseFloorDb = -70; // якщо калібрування не було
    this.running = true;
    this.frames = [];
    this.stats = { ticks: 0, faceTicks: 0, mouthTicks: 0 };

    this.cond = new Condition({
      delayMs: CONFIG.VOICE_MS,
      onStart: () => Logger.log("VOICE", "Чути голос або розмову", "warning"),
      onEnd: (d) => this.logVoiceEnd(d),
    });

    this.timer = setInterval(() => this.tick(), 50);
  },

  stop() {
    this.running = false;
    clearInterval(this.timer);
    if (this.cond) this.cond.reset();
    if (this.ctx) this.ctx.close();
  },

  tick() {
    const now = Date.now();
    const s = this.sample();
    const voice = this.isVoice(s);
    this.last = s;

    // Фоновий шум потроху підлаштовується (наприклад, увімкнули вентилятор).
    // Вниз — швидко, вгору — дуже повільно, щоб не "звикнути" до розмови.
    if (!voice) {
      const rate = s.bandDb < this.noiseFloorDb ? 0.05 : 0.002;
      this.noiseFloorDb = Math.max(this.noiseFloorDb + (s.bandDb - this.noiseFloorDb) * rate, -85);
    }

    // Частка "голосових" замірів за останню секунду.
    this.frames.push({ t: now, voice });
    while (this.frames.length && now - this.frames[0].t > 1000) this.frames.shift();
    const activity = this.frames.filter((f) => f.voice).length / this.frames.length;
    this.speaking = activity >= CONFIG.VOICE_ACTIVITY;

    // Поки чути голос — рахуємо, як часто рухався рот учня.
    if (this.speaking) {
      this.stats.ticks++;
      const mouth = FaceMonitor.mouthMoving();
      if (mouth !== null) {
        this.stats.faceTicks++;
        if (mouth) this.stats.mouthTicks++;
      }
    }

    this.cond.update(this.speaking);
    if (!this.cond.active) this.stats = { ticks: 0, faceTicks: 0, mouthTicks: 0 };

    const level = Math.max(0, Math.min(1, (s.bandDb - this.noiseFloorDb) / 30));
    this.onStatus({ speaking: this.speaking, level });
  },

  // Голос стих — записуємо, скільки тривав і хто, ймовірно, говорив.
  logVoiceEnd(d) {
    const { faceTicks, mouthTicks } = this.stats;
    const dur = formatSeconds(d);

    // Обличчя було видно менше половини часу — визначити не можемо.
    if (faceTicks < this.stats.ticks * 0.5 || faceTicks === 0) {
      Logger.log("VOICE_END", `Голос стих (тривав ${dur}) · обличчя не було видно — хто говорив, невідомо`,
        "warning", { durationMs: d, speaker: "unknown" });
      return;
    }

    const share = mouthTicks / faceTicks;
    if (share >= CONFIG.MOUTH_SHARE) {
      Logger.log("VOICE_END", `Голос стих (тривав ${dur}) · рот учня рухався — ймовірно, говорив сам учень`,
        "warning", { durationMs: d, speaker: "student", mouthShare: +share.toFixed(2) });
    } else {
      Logger.log("VOICE_END", `Голос стих (тривав ${dur}) · рот учня не рухався — ймовірно, говорила інша людина`,
        "danger", { durationMs: d, speaker: "other", mouthShare: +share.toFixed(2) });
    }
  },
};
