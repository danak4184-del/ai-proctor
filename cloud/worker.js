// =============================================================
//  Хмарний сервер AI Proctor (Cloudflare Workers)
//
//  Робить те саме, що server.py, але в інтернеті:
//    1. Посередник до OpenAI: ключ лежить у секретах Cloudflare, не в браузері.
//    2. Облік токенів і вартості.
//    3. Адмінка з паролем і перемикачем ШІ.
//    4. Історія здач: хто, який тест, коли і з яким ризик-балом.
//  Файли сайту (index.html, js, css) Cloudflare віддає сам, без цього коду.
//
//  В інтернеті сторінку може відкрити будь-хто, тому тут є обмеження LIMITS,
//  яких немає в server.py (він доступний лише на одному комп'ютері).
//
//  УВАГА: PRICES і SYSTEM_PROMPT мають збігатися з server.py. Міняєте там — міняйте й тут.
// =============================================================

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const LIMITS = {
  // Запитів до ШІ з однієї IP-адреси за годину. Увесь клас у школі часто має
  // ОДНУ адресу, тому число з запасом на два класи.
  AI_PER_IP: { max: 60, windowMs: HOUR },
  // Запитів до ШІ за добу від усіх разом.
  AI_PER_DAY: 300,
  // Скільки доларів за добу можна витратити. Далі ШІ зупиняється до завтра.
  AI_USD_PER_DAY: 0.5,
  // Найбільший розмір журналу подій (байтів).
  AI_BODY_BYTES: 150_000,
  // Збережених результатів: з однієї мережі за годину і від усіх за добу.
  RESULTS_PER_IP: { max: 100, windowMs: HOUR },
  RESULTS_TOTAL: { max: 1000, windowMs: DAY },
  // Найбільший розмір результату (байтів) і одного фото в ньому (символів).
  RESULT_BODY_BYTES: 70_000,
  PHOTO_CHARS: 24_000,
  // Невдалих спроб пароля з однієї адреси за 15 хвилин.
  LOGIN_PER_IP: { max: 10, windowMs: HOUR / 4 },
  // Коротший пароль адмінки в інтернеті не приймаємо.
  MIN_PASSWORD: 12,
};

// Через скільки днів результати учнів видаляються самі (так само в server.py і в згоді в index.html).
const RESULTS_KEEP_DAYS = 180;
// Скільки останніх здач показувати в адмінці.
const RESULTS_SHOWN = 500;

// Ціни OpenAI у доларах за 1 мільйон токенів.
const PRICES = {
  "gpt-6-luna": { input: 0.10, cached: 0.01, output: 0.50 },
  "gpt-6-sol": { input: 1.00, cached: 0.20, output: 5.00 },
};

const SYSTEM_PROMPT = `Ти — помічник вчителя в системі нагляду за онлайн-тестуванням (шкільний проєкт).
Тобі дають ЛИШЕ текстовий журнал подій, які зафіксувала автоматична система
(камера + MediaPipe, мікрофон, контроль вкладок). Відео і звуку ти не бачиш.

Завдання: оцінити, наскільки ймовірно, що учень списував, і пояснити це вчителю.
Враховуй контекст, якого не бачить проста формула балів:
- короткий погляд убік чи вниз — нормально (людина думає або пише на чернетці);
- учень, що читає питання вголос (speaker = student), — слабка ознака;
- чужий голос (speaker = other), друга людина в кадрі, інша вкладка — сильні ознаки;
- інша людина замість учня (DIFFERENT_PERSON) — дуже сильна ознака, але вчитель має звірити фото: система може помилитися;
- збіг сигналів у часі (напр. погляд униз + чужий голос) — підозріліше, ніж окремо;
- технічні збої (калібрування не вдалося, немає мікрофона) знижують надійність висновку.

Ніколи не стверджуй напевно, що учень списав: остаточне рішення приймає вчитель.
Відповідай українською, коротко і простими словами.

Поверни ЛИШЕ JSON такого вигляду:
{
  "score": число 0-100 (твоя оцінка ризику),
  "level": "low" | "medium" | "high",
  "summary": "2-3 речення висновку для вчителя",
  "reasons": ["що найбільше вплинуло на оцінку", "..."],
  "falsePositives": ["які події, ймовірно, не є списуванням і чому", "..."],
  "check": ["що вчителю варто перевірити або спитати в учня", "..."]
}`;

// ---------- Допоміжне ----------

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// Час за Києвом у вигляді 2026-12-15T14:30:00.
function kyivTime(ms = Date.now()) {
  return new Date(ms).toLocaleString("sv-SE", { timeZone: "Europe/Kyiv" }).replace(" ", "T");
}

function costUsd(model, input, cached, output) {
  const p = PRICES[model] || PRICES["gpt-6-luna"];
  const fresh = Math.max(0, input - cached);
  return (fresh * p.input + cached * p.cached + output * p.output) / 1_000_000;
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

// Прочитати JSON-об'єкт не більший за limit байтів. null — дані некоректні.
async function readBody(request, limit) {
  if (Number(request.headers.get("Content-Length") || 0) > limit) return null;
  const bytes = await request.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > limit) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(bytes));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

// Порівняння паролів через хеші однакової довжини: час не підказує, скільки літер вгадано.
async function samePassword(a, b) {
  const hash = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ---------- Результати учнів ----------

const cleanText = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

// Перевірити результат зі сторінки учня. Беремо лише відомі поля; null — дані некоректні.
// (Журнал формує браузер учня, тож довіряти цим даним повністю не можна.)
function cleanResult(body) {
  if (!/^[0-9a-f-]{36}$/.test(body.id)) return null;
  const student = cleanText(body.student, 100);
  if (!student || !Number.isFinite(body.score) || body.score < 0 || body.score > 100) return null;

  let form = "demo";
  if (body.form !== "demo") {
    try {
      const u = new URL(body.form);
      if (!/^https?:$/.test(u.protocol)) return null;
      form = u.origin + u.pathname;   // без параметрів: у них буває ім'я чи пошта
    } catch {
      return null;
    }
    if (form.length > 500) return null;
  }
  const reasons = (Array.isArray(body.reasons) ? body.reasons : []).slice(0, 12)
    .map((r) => ({ label: cleanText(r?.label, 60), count: Math.max(1, Math.round(Number(r?.count)) || 1) }))
    .filter((r) => r.label);
  return {
    id: body.id,
    student,
    form,
    durationSec: Math.min(86400, Math.max(0, Math.round(Number(body.durationSec)) || 0)),
    score: Math.round(body.score),
    reasons,
    identity: cleanIdentity(body.identity),
  };
}

const count = (v) => Math.min(100_000, Math.max(0, Math.round(Number(v)) || 0));

// Чи та сама людина складала тест: same / other / unknown.
function cleanIdentity(v) {
  const status = ["same", "other"].includes(v?.status) ? v.status : "unknown";
  return { status, checks: count(v?.checks), matched: count(v?.matched) };
}

// Фото приймаємо лише як невеликий JPEG; інше відкидаємо, а результат зберігаємо без фото.
function cleanPhoto(v) {
  return typeof v === "string" && v.length <= LIMITS.PHOTO_CHARS
    && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(v) ? v : null;
}

const GOOGLE_FORM = /^https:\/\/(docs\.google\.com\/forms\/d\/(e\/)?[\w-]+\/viewform|forms\.gle\/[\w-]+)$/;

// Дізнатися назву Google Form з її публічної сторінки. "" — не вдалося.
async function fetchFormTitle(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return "";
    const m = (await res.text()).match(/<meta property="og:title" content="([^"]*)"/);
    if (!m) return "";
    const named = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
    const text = m[1].replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, e) => {
      if (e[0] !== "#") return named[e] ?? all;
      const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    });
    return cleanText(text, 150);
  } catch {
    return "";
  }
}

const EMPTY_DAY = { requests: 0, errors: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 };

// ---------- Сховище і логіка API ----------
// Один об'єкт на весь сайт: тому лічильники точні, навіть коли
// багато учнів завершують тест одночасно.

export class Store {
  constructor(state, env) {
    this.db = state.storage;
    this.env = env;
    this.model = env.OPENAI_MODEL || "gpt-6-luna";
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const route = `${request.method} ${path}`;

    // Лише JSON: форма з чужого сайту так не вміє (захист від CSRF).
    if (request.method === "POST") {
      const type = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      if (type !== "application/json") return json(415, { error: "Очікую Content-Type: application/json" });
    }

    if (route === "GET /api/settings") {
      return json(200, { aiEnabled: (await this.aiEnabled()) && !!this.env.OPENAI_API_KEY, model: this.model, saveResults: true });
    }
    if (route === "POST /api/ai/analyze") return this.analyze(request);
    if (route === "POST /api/results") return this.saveResult(request);

    const admin = {
      "GET /api/admin/usage": async () => json(200, await this.usageReport()),
      "POST /api/admin/settings": () => this.saveSettings(request),
      "GET /api/admin/results": () => this.listResults(),
      "GET /api/admin/photo": () => this.getPhoto(request),
      "POST /api/admin/results/delete": () => this.deleteResults(request),
    }[route];
    if (admin) return (await this.checkAdmin(request)) || admin();
    return json(404, { error: "Немає такої адреси" });
  }

  // За замовчуванням ШІ вимкнено: вчитель вмикає його в адмінці свідомо.
  async aiEnabled() {
    return (await this.db.get("aiEnabled")) === true;
  }

  // ---------- Обмеження за IP-адресою ----------
  // Адреси зберігаються тимчасово (щонайбільше близько двох годин), потім alarm() їх видаляє.

  async ipCount(kind, ip) {
    const rec = await this.db.get(`ip:${kind}:${ip}`);
    return rec && rec.until > Date.now() ? rec.count : 0;
  }

  async ipAdd(kind, ip, windowMs) {
    const key = `ip:${kind}:${ip}`;
    const now = Date.now();
    let rec = await this.db.get(key);
    if (!rec || rec.until <= now) {
      rec = { count: 0, until: now + windowMs };
      // alarm() прибере застарілі адреси, навіть якщо сайтом більше ніхто не користується.
      const next = await this.db.getAlarm();
      if (next === null || next > now + HOUR) await this.db.setAlarm(now + HOUR);
    }
    rec.count += 1;
    await this.db.put(key, rec);
  }

  // Прибирання: застарілі IP-адреси і результати, старші за RESULTS_KEEP_DAYS.
  async alarm() {
    const now = Date.now();
    const oldest = kyivTime(now - RESULTS_KEEP_DAYS * DAY);
    const results = await this.db.list({ prefix: "res:" });
    let kept = 0;
    for (const [key, r] of results) {
      if (r.time < oldest) await this.deleteResult(r.id);
      else kept += 1;
    }
    const all = await this.db.list({ prefix: "ip:" });
    let left = 0;
    for (const [key, rec] of all) {
      if (rec.until <= now) await this.db.delete(key);
      else left += 1;
    }
    if (left) await this.db.setAlarm(now + HOUR);
    else if (kept) await this.db.setAlarm(now + DAY);
  }

  // ---------- Адмінка ----------

  // Повертає відповідь з відмовою або null, якщо пароль правильний.
  async checkAdmin(request) {
    const expected = this.env.ADMIN_PASSWORD || "";
    if (expected.length < LIMITS.MIN_PASSWORD) {
      return json(503, { error: `Адмінку не налаштовано: додайте в Cloudflare секрет ADMIN_PASSWORD (щонайменше ${LIMITS.MIN_PASSWORD} символів)` });
    }
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if ((await this.ipCount("login", ip)) >= LIMITS.LOGIN_PER_IP.max) {
      return json(429, { error: "Забагато невдалих спроб. Зачекайте 15 хвилин." });
    }
    if (await samePassword(request.headers.get("X-Admin-Password") || "", expected)) return null;
    await this.ipAdd("login", ip, LIMITS.LOGIN_PER_IP.windowMs);
    return json(401, { error: "Невірний пароль" });
  }

  async saveSettings(request) {
    const body = await readBody(request, 10_000);
    if (!body || typeof body.aiEnabled !== "boolean") {
      return json(400, { error: 'Очікую {"aiEnabled": true/false}' });
    }
    await this.db.put("aiEnabled", body.aiEnabled);
    return json(200, { aiEnabled: body.aiEnabled });
  }

  async usageReport() {
    const days = [...(await this.db.list({ prefix: "day:" }))]
      .map(([key, d]) => ({ day: key.slice(4), ...d }))
      .reverse();
    const total = { ...EMPTY_DAY };
    for (const d of days) for (const k of Object.keys(total)) total[k] += d[k];
    total.costUsd = round6(total.costUsd);
    return {
      model: this.model,
      prices: PRICES[this.model] || null,
      keyConfigured: !!this.env.OPENAI_API_KEY,
      settings: { aiEnabled: await this.aiEnabled() },
      total,
      days,
      recent: (await this.db.get("recent")) || [],
    };
  }

  // ---------- Історія здач ----------

  async saveResult(request) {
    const body = await readBody(request, LIMITS.RESULT_BODY_BYTES);
    const result = body && cleanResult(body);
    if (!result) return json(400, { error: "Некоректні дані" });

    const key = `res:${result.id}`;
    // Повторна спроба після обриву зв'язку: результат уже є, дубля не робимо.
    if (await this.db.get(key)) return json(200, { saved: true });

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if ((await this.ipCount("results", ip)) >= LIMITS.RESULTS_PER_IP.max
      || (await this.ipCount("results-all", "*")) >= LIMITS.RESULTS_TOTAL.max) {
      return json(429, { error: "Забагато результатів за короткий час" });
    }
    await this.ipAdd("results", ip, LIMITS.RESULTS_PER_IP.windowMs);
    await this.ipAdd("results-all", "*", LIMITS.RESULTS_TOTAL.windowMs);
    // Фото лежать окремо, щоб список здач відкривався швидко.
    const photos = { start: cleanPhoto(body.photo), other: cleanPhoto(body.otherPhoto) };
    const hasPhoto = !!(photos.start || photos.other);
    if (hasPhoto) await this.db.put(`photo:${result.id}`, photos);
    await this.db.put(key, { ...result, hasPhoto, time: kyivTime(), aiScore: null });   // час — серверний, не учня
    return json(200, { saved: true });
  }

  async listResults() {
    const all = [...(await this.db.list({ prefix: "res:" })).values()];
    const rows = all.sort((a, b) => (a.time < b.time ? 1 : -1)).slice(0, RESULTS_SHOWN);

    // Назви форм: запитуємо в Google один раз і запам'ятовуємо (невдачу — на добу).
    const titles = {};
    const unknown = [];
    for (const form of new Set(rows.map((r) => r.form))) {
      if (!GOOGLE_FORM.test(form)) continue;
      const saved = await this.db.get(`form:${form}`);
      if (saved && (saved.title || saved.at > Date.now() - DAY)) titles[form] = saved.title;
      else unknown.push(form);
    }
    await Promise.all(unknown.slice(0, 10).map(async (form) => {
      titles[form] = await fetchFormTitle(form);
      await this.db.put(`form:${form}`, { title: titles[form], at: Date.now() });
    }));
    return json(200, { total: all.length, results: rows.map((r) => ({ ...r, formTitle: titles[r.form] || "" })) });
  }

  async getPhoto(request) {
    const id = new URL(request.url).searchParams.get("id") || "";
    const photos = await this.db.get(`photo:${id}`);
    return photos ? json(200, photos) : json(404, { error: "Фото немає" });
  }

  // Видалити результат разом із фото.
  async deleteResult(id) {
    await this.db.delete(`photo:${id}`);
    return this.db.delete(`res:${id}`);
  }

  async deleteResults(request) {
    const body = await readBody(request, 10_000);
    if (body?.all === true) {
      const keys = [...(await this.db.list({ prefix: "res:" })).keys()];
      for (const key of keys) await this.deleteResult(key.slice(4));
      return json(200, { deleted: keys.length });
    }
    if (typeof body?.id !== "string") return json(400, { error: "Очікую id або all" });
    return json(200, { deleted: (await this.deleteResult(body.id)) ? 1 : 0 });
  }

  // ---------- Аналіз ШІ ----------

  async analyze(request) {
    if (!this.env.OPENAI_API_KEY) return json(503, { error: "Ключ OpenAI не налаштовано" });
    if (!(await this.aiEnabled())) return json(403, { error: "Аналіз ШІ вимкнено в адмінці" });

    const payload = await readBody(request, LIMITS.AI_BODY_BYTES);
    if (!payload || !Array.isArray(payload.events) || !payload.systemScore) {
      return json(400, { error: "Некоректні дані" });
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if ((await this.ipCount("ai", ip)) >= LIMITS.AI_PER_IP.max) {
      return json(429, { error: "Забагато запитів до ШІ з цієї мережі. Спробуйте за годину." });
    }
    const day = kyivTime().slice(0, 10);
    const today = (await this.db.get(`day:${day}`)) || { ...EMPTY_DAY };
    if (today.requests >= LIMITS.AI_PER_DAY || today.costUsd >= LIMITS.AI_USD_PER_DAY) {
      return json(429, { error: "Денний ліміт аналізу ШІ вичерпано" });
    }

    // Рахуємо запит ДО звернення до OpenAI, щоб одночасні запити не обійшли ліміт.
    today.requests += 1;
    await this.db.put(`day:${day}`, today);
    await this.ipAdd("ai", ip, LIMITS.AI_PER_IP.windowMs);

    const usage = { time: kyivTime(), model: this.model, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 };
    let verdict = null;
    let message = "";
    try {
      // Надсилаємо лише відомі поля, а не все, що прийшло з браузера.
      const { durationSec, systemScore, events } = payload;
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${this.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: JSON.stringify({ durationSec, systemScore, events }) },
          ],
          response_format: { type: "json_object" },
          max_completion_tokens: 4000,
        }),
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) {
        usage.error = `HTTP ${res.status}`;
        message = `OpenAI повернув помилку ${res.status}`;
      } else {
        const data = await res.json();
        const u = data.usage || {};
        usage.inputTokens = u.prompt_tokens || 0;
        usage.outputTokens = u.completion_tokens || 0;
        usage.cachedTokens = u.prompt_tokens_details?.cached_tokens || 0;
        usage.costUsd = round6(costUsd(this.model, usage.inputTokens, usage.cachedTokens, usage.outputTokens));
        try {
          verdict = JSON.parse(data.choices[0].message.content || "{}");
        } catch {
          usage.error = "незрозуміла відповідь";
          message = "Незрозуміла відповідь ШІ";
        }
      }
    } catch {
      usage.error = "немає зв'язку";
      message = "Немає зв'язку з OpenAI";
    }
    await this.recordUsage(day, usage);

    // Дописати оцінку ШІ до збереженого результату цього учня.
    const score = Number(verdict?.score);
    if (verdict && Number.isFinite(score) && typeof payload.resultId === "string") {
      const key = `res:${payload.resultId}`;
      const result = await this.db.get(key);
      if (result) await this.db.put(key, { ...result, aiScore: Math.round(Math.max(0, Math.min(100, score))) });
    }

    return verdict ? json(200, { verdict, usage }) : json(502, { error: message });
  }

  async recordUsage(day, usage) {
    const d = (await this.db.get(`day:${day}`)) || { ...EMPTY_DAY };
    for (const k of ["inputTokens", "cachedTokens", "outputTokens"]) d[k] += usage[k];
    d.costUsd = round6(d.costUsd + usage.costUsd);
    if (usage.error) d.errors += 1;
    await this.db.put(`day:${day}`, d);

    const recent = (await this.db.get("recent")) || [];
    await this.db.put("recent", [usage, ...recent].slice(0, 30));
  }
}

// ---------- Вхідна точка ----------

export default {
  async fetch(request, env) {
    // "weur" — Західна Європа: близько до України і в регіоні, де OpenAI API доступний.
    const store = env.STORE.get(env.STORE.idFromName("main"), { locationHint: "weur" });
    return store.fetch(request);
  },
};
