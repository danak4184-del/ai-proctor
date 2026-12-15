// =============================================================
//  Камера і мікрофон
//  Вмикаємо обидва пристрої одним запитом дозволу і стежимо,
//  щоб вони не вимкнулись під час тесту.
//  Аналіз зображення — у face-monitor.js, аналіз звуку — в audio-monitor.js.
// =============================================================

const Camera = {
  stream: null,
  videoEl: null,
  hasMic: false,
  onStatus: () => {},   // викликається з true/false, коли камера працює/ні

  // Запитати дозвіл і ввімкнути камеру (і мікрофон). Повертає назву камери.
  async start(videoEl) {
    this.videoEl = videoEl;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Цей браузер не підтримує доступ до камери. Спробуйте Chrome або Edge.");
    }

    const video = { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" };
    const audio = CONFIG.AUDIO_ANALYSIS
      ? {
          echoCancellation: true,
          noiseSuppression: true,  // браузер приглушує рівний шум (вентилятор тощо)
          autoGainControl: false,  // без автопідсилення — рівні гучності чесні
        }
      : false;

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ video, audio });
    } catch (err) {
      // Мікрофона немає взагалі — пробуємо лише камеру (подія буде в журналі).
      if (audio && (err.name === "NotFoundError" || err.name === "OverconstrainedError")) {
        try {
          this.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
        } catch (err2) {
          throw this.explain(err2);
        }
      } else {
        throw this.explain(err);
      }
    }

    videoEl.srcObject = this.stream;
    this.hasMic = this.stream.getAudioTracks().length > 0;

    const track = this.stream.getVideoTracks()[0];

    // Камеру вимкнули (від'єднали, заборонили доступ у налаштуваннях тощо).
    track.addEventListener("ended", () => {
      Logger.log("CAMERA_LOST", "Камера вимкнулась", "danger");
      this.onStatus(false);
    });

    // Камера тимчасово не передає зображення (напр. її зайняла інша програма).
    track.addEventListener("mute", () => {
      Logger.log("CAMERA_MUTED", "Камера перестала передавати зображення", "danger");
      this.onStatus(false);
    });
    track.addEventListener("unmute", () => {
      Logger.log("CAMERA_RESTORED", "Камера знову працює", "info");
      this.onStatus(true);
    });

    this.onStatus(true);
    return track.label;
  },

  // Зрозуміле пояснення помилки доступу.
  explain(err) {
    if (err.name === "NotAllowedError") {
      return new Error("Ви не дозволили доступ до камери й мікрофона. Без них тест пройти не можна.");
    }
    if (err.name === "NotFoundError") {
      return new Error("Камеру не знайдено. Підключіть камеру і спробуйте ще раз.");
    }
    return new Error("Не вдалося ввімкнути камеру: " + err.message);
  },

  stop() {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.videoEl) this.videoEl.srcObject = null;
  },
};
