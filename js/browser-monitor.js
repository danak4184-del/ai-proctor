// =============================================================
//  Нагляд за браузером
//  - чи учень не перейшов на іншу вкладку або програму;
//  - чи не вийшов з повноекранного режиму.
//
//  Важливо: Google Form відкрита всередині <iframe> з іншого сайту,
//  тому що саме учень робить усередині форми, ми не бачимо (і не маємо
//  бачити). Ми стежимо лише за самим вікном тесту.
// =============================================================

const BrowserMonitor = {
  running: false,
  timer: null,

  // Стан "учень поза вікном тесту"
  awayStart: null,     // коли пішов (Date.now()), або null
  awayLogged: false,   // чи вже записали подію про відлучення
  awayReason: null,

  // Колбеки для оновлення інтерфейсу
  onFocusStatus: () => {},       // (true/false)
  onFullscreenStatus: () => {},  // (true/false)

  start() {
    this.running = true;

    // --- Вкладка / вікно ---
    // Перевіряємо регулярно: подія blur не спрацьовує, якщо учень
    // спершу клацнув у форму (фокус уже в iframe), а потім пішов з вікна.
    // document.hasFocus() коректно враховує фокус усередині iframe.
    this.timer = setInterval(() => this.checkFocus(), CONFIG.FOCUS_CHECK_INTERVAL_MS);
    this._onVis = () => this.checkFocus();
    document.addEventListener("visibilitychange", this._onVis);
    window.addEventListener("blur", this._onVis);
    window.addEventListener("focus", this._onVis);

    // --- Повноекранний режим ---
    this._onFs = () => this.handleFullscreenChange();
    document.addEventListener("fullscreenchange", this._onFs);
    document.addEventListener("webkitfullscreenchange", this._onFs);

    // --- Спроба закрити / оновити сторінку ---
    this._onUnload = (e) => {
      Logger.log("PAGE_LEAVE_ATTEMPT", "Спроба закрити або оновити сторінку тесту", "danger");
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", this._onUnload);

    this.onFocusStatus(true); // тест стартує з натискання кнопки — вікно активне
    this.checkFocus();
  },

  stop() {
    this.running = false;
    clearInterval(this.timer);
    document.removeEventListener("visibilitychange", this._onVis);
    window.removeEventListener("blur", this._onVis);
    window.removeEventListener("focus", this._onVis);
    document.removeEventListener("fullscreenchange", this._onFs);
    document.removeEventListener("webkitfullscreenchange", this._onFs);
    window.removeEventListener("beforeunload", this._onUnload);
    // Якщо тест закінчився, поки учень був поза вікном — закриваємо подію.
    if (this.awayStart) this.markBack();
  },

  // ---------- Фокус ----------
  checkFocus() {
    if (!this.running) return;

    const hidden = document.hidden;
    const focused = document.hasFocus();
    const away = hidden || !focused;

    if (away && !this.awayStart) {
      // Щойно пішов
      this.awayStart = Date.now();
      this.awayLogged = false;
      this.awayReason = hidden ? "tab" : "app";
    }

    if (away && this.awayStart) {
      // Якщо вкладку сховали вже після втрати фокусу — уточнюємо причину
      if (hidden) this.awayReason = "tab";

      // Записуємо, лише якщо відлучення триває довше за поріг
      if (!this.awayLogged && Date.now() - this.awayStart >= CONFIG.AWAY_IGNORE_MS) {
        this.awayLogged = true;
        if (this.awayReason === "tab") {
          Logger.log("TAB_HIDDEN", "Учень перейшов на іншу вкладку або згорнув вікно", "danger");
        } else {
          Logger.log("WINDOW_BLUR", "Учень перейшов в іншу програму або вікно", "warning");
        }
        this.onFocusStatus(false);
      }
    }

    if (!away && this.awayStart) {
      this.markBack();
    }
  },

  markBack() {
    const duration = Date.now() - this.awayStart;
    if (this.awayLogged) {
      Logger.log(
        "RETURNED",
        `Повернувся до тесту (був відсутній ${formatSeconds(duration)})`,
        "info",
        { durationMs: duration, awayType: this.awayReason }
      );
    }
    this.awayStart = null;
    this.awayLogged = false;
    this.awayReason = null;
    this.onFocusStatus(true);
  },

  // ---------- Повноекранний режим ----------
  isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  },

  async enterFullscreen() {
    const el = document.documentElement;
    try {
      if (el.requestFullscreen) {
        // Деякі браузери не відповідають зовсім — чекаємо не довше 2 секунд.
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2000));
        await Promise.race([el.requestFullscreen(), timeout]);
      } else if (el.webkitRequestFullscreen) {
        el.webkitRequestFullscreen();
      } else {
        throw new Error("not supported");
      }
      return true;
    } catch (e) {
      return false;
    }
  },

  handleFullscreenChange() {
    if (!this.running) return;
    const fs = this.isFullscreen();
    if (fs) {
      Logger.log("FULLSCREEN_ENTER", "Повноекранний режим увімкнено", "info");
    } else {
      Logger.log("FULLSCREEN_EXIT", "Учень вийшов з повноекранного режиму", "danger");
    }
    this.onFullscreenStatus(fs);
  },
};
