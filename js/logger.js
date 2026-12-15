// =============================================================
//  Журнал подій
//  Усі модулі (камера, браузер, згодом погляд і мікрофон)
//  записують сюди, що сталося і коли.
// =============================================================

const Logger = {
  events: [],
  startTime: null,
  listeners: [],

  start() {
    this.events = [];
    this.startTime = Date.now();
  },

  // Скільки мілісекунд минуло від початку тесту.
  elapsed() {
    return this.startTime ? Date.now() - this.startTime : 0;
  },

  /**
   * Записати подію.
   * @param {string} type      Короткий код події, напр. "TAB_HIDDEN"
   * @param {string} message   Зрозумілий текст для вчителя
   * @param {"info"|"warning"|"danger"} severity  Наскільки це підозріло
   * @param {object} extra     Додаткові дані (тривалість тощо)
   */
  log(type, message, severity = "info", extra = {}) {
    const event = {
      t: this.elapsed(),               // мс від початку тесту
      time: new Date().toISOString(),  // реальний час
      type,
      severity,
      message,
      ...extra,
    };
    this.events.push(event);
    this.listeners.forEach((fn) => fn(event));
    return event;
  },

  // Підписатися на нові події (наприклад, щоб показувати їх на екрані).
  onEvent(fn) {
    this.listeners.push(fn);
  },

  // Кількість подій певного типу.
  count(type) {
    return this.events.filter((e) => e.type === type).length;
  },

  // Сума поля durationMs для подій певного типу.
  totalDuration(type) {
    return this.events
      .filter((e) => e.type === type && e.durationMs)
      .reduce((sum, e) => sum + e.durationMs, 0);
  },
};

// Перетворити мілісекунди на "хв:сек".
function formatTime(ms) {
  const total = Math.floor(ms / 1000);
  const m = String(Math.floor(total / 60)).padStart(2, "0");
  const s = String(total % 60).padStart(2, "0");
  return `${m}:${s}`;
}

// Перетворити мілісекунди на "3,2 с".
function formatSeconds(ms) {
  return (ms / 1000).toFixed(1).replace(".", ",") + " с";
}
