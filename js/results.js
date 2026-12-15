// =============================================================
//  Надсилання результату вчителю
//
//  Після тесту на наш сервер іде короткий підсумок: ім'я, посилання на форму,
//  тривалість, ризик-бал, перелік порушень, фото учня (і фото іншої людини, якщо з'явилась).
//  Відео, звук і повний журнал НЕ надсилаються.
//  Вчитель бачить історію здач в адмінці (admin.html).
//
//  Якщо сервер звичайний (python3 -m http.server), надсилання просто вимкнене.
// =============================================================

const Results = {
  enabled: false,
  id: null,      // номер результату: за ним сервер відкидає дублі й дописує оцінку ШІ

  init(settings) {
    this.enabled = !!settings.saveResults;
    return this.enabled;
  },

  buildPayload(studentName, formUrl, risk) {
    this.id = this.id || crypto.randomUUID();
    return {
      id: this.id,
      student: studentName,
      form: formUrl === CONFIG.DEMO_FORM ? "demo" : formUrl,
      durationSec: Math.round(Logger.elapsed() / 1000),
      score: risk.score,
      identity: Identity.summary(),
      photo: CONFIG.STUDENT_PHOTO ? Identity.photo : null,
      otherPhoto: CONFIG.STUDENT_PHOTO ? Identity.otherPhoto : null,
      reasons: risk.breakdown.map((b) => ({ label: b.label, count: b.count })),
    };
  },

  // Надіслати підсумок. Якщо зв'язок обірвався — ще дві спроби з паузою.
  async send(payload) {
    for (let attempt = 1; ; attempt++) {
      let error;
      try {
        const res = await fetch("/api/results", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          keepalive: true,   // запит завершиться, навіть якщо учень одразу закриє вкладку
        });
        if (res.ok) return;
        const data = await res.json().catch(() => ({}));
        error = new Error(data.error || `Помилка сервера ${res.status}`);
        if (res.status < 500) throw Object.assign(error, { final: true }); // повтор не допоможе
      } catch (e) {
        if (e.final) throw e;
        error = error || new Error("немає зв'язку із сервером");
      }
      if (attempt === 3) throw error;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  },
};
