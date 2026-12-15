// =============================================================
//  "Стан, що триває"
//  Допоміжний клас: перетворює потік вимірювань (10 разів на секунду)
//  на події з початком і тривалістю.
//
//  Приклад: обличчя немає в кадрі. Якщо його немає 0,3 с — це шум
//  (людина моргнула, змінилось світло). Якщо 2+ секунди — це подія.
// =============================================================

class Condition {
  /**
   * @param {object} opts
   * @param {number} opts.delayMs   Скільки стан має тривати, щоб стати подією
   * @param {function} opts.onStart (info) — стан триває довше за delayMs
   * @param {function} opts.onEnd   (durationMs) — стан закінчився (лише якщо був onStart)
   */
  constructor({ delayMs, onStart, onEnd }) {
    this.delayMs = delayMs;
    this.onStart = onStart;
    this.onEnd = onEnd;
    this.since = null;   // коли стан почався
    this.fired = false;  // чи вже повідомили про початок
  }

  // Викликається на кожному вимірюванні: active = чи стан є зараз.
  update(active, info) {
    const now = Date.now();
    if (active) {
      if (this.since === null) this.since = now;
      if (!this.fired && now - this.since >= this.delayMs) {
        this.fired = true;
        this.onStart(info);
      }
    } else if (this.since !== null) {
      if (this.fired) this.onEnd(now - this.since);
      this.since = null;
      this.fired = false;
    }
  }

  // Чи триває стан прямо зараз (навіть якщо ще не став подією).
  get active() {
    return this.since !== null;
  }

  // Завершити стан примусово (наприклад, коли тест закінчився).
  reset() {
    this.update(false);
  }
}
