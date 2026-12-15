// =============================================================
//  Покращений аналіз через OpenAI (етап 4.5)
//
//  Після тесту журнал подій (ЛИШЕ текст: без імені, відео і звуку)
//  надсилається на наш сервер (server.py або cloud/worker.js), а той — до GPT-6 Luna.
//  ШІ дивиться на події разом і дає "другу думку": оцінку 0–100 і пояснення.
//
//  Ключ OpenAI зберігається лише на сервері (файл .env або секрети Cloudflare) — у браузер він не потрапляє.
//  Увімкнути чи вимкнути аналіз може вчитель в адмінці (admin.html).
// =============================================================

const AiAnalysis = {
  enabled: false,
  model: "",

  // Дізнатися в сервера, чи увімкнено ШІ. Якщо сервер звичайний
  // (python3 -m http.server) — відповіді немає, і ШІ просто вимкнено.
  async init() {
    if (!CONFIG.AI_ANALYSIS) return false;
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      if (!res.ok) return false;
      const data = await res.json();
      this.enabled = !!data.aiEnabled;
      this.model = data.model || "";
    } catch {
      this.enabled = false;
    }
    return this.enabled;
  },

  // Підготувати дані для ШІ: тільки потрібні поля, без імені учня.
  buildPayload(events, risk) {
    const KEEP = ["type", "severity", "message", "speaker", "mouthShare", "direction", "headTurned", "awayType"];
    const cleanEvents = events.map((e) => {
      const out = { t: +(e.t / 1000).toFixed(1) };      // секунди від початку тесту
      for (const k of KEEP) if (e[k] !== undefined) out[k] = e[k];
      if (e.durationMs) out.durationSec = +(e.durationMs / 1000).toFixed(1);
      if (e.type === "EXAM_START") out.message = "Тест розпочато";   // прибираємо ім'я
      return out;
    });

    return {
      durationSec: Math.round(Logger.elapsed() / 1000),
      systemScore: {
        score: risk.score,
        level: risk.level,
        breakdown: risk.breakdown.map((b) => ({
          label: b.label, count: b.count, seconds: Math.round(b.ms / 1000), points: Math.round(b.points),
        })),
      },
      events: cleanEvents.slice(-CONFIG.AI_MAX_EVENTS),
    };
  },

  // Надіслати журнал і отримати висновок ШІ.
  async analyze(events, risk) {
    const res = await fetch("/api/ai/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(this.buildPayload(events, risk)),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Помилка сервера ${res.status}`);
    return data; // { verdict: {...}, usage: {...} }
  },
};
