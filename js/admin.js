// =============================================================
//  Адмінка: історія здач, використання токенів OpenAI, вартість і перемикач ШІ.
//  Усі дані бере з сервера за паролем: server.py на комп'ютері або cloud/worker.js в інтернеті.
// =============================================================

const $ = (id) => document.getElementById(id);

// Пароль тримаємо лише до закриття вкладки.
let password = sessionStorage.getItem("adminPassword") || "";

const num = (n) => Number(n || 0).toLocaleString("uk-UA");
const usd = (n) => "$" + Number(n || 0).toFixed(n >= 1 ? 2 : 4);

function showScreen(id) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  $(id).classList.add("active");
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Admin-Password": password, ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw Object.assign(new Error("Невірний пароль"), { auth: true });
  if (!res.ok) throw new Error(data.error || `Помилка сервера ${res.status}`);
  return data;
}

function fillTable(tbodyId, rows, emptyText) {
  const tbody = $(tbodyId);
  tbody.innerHTML = "";
  if (!rows.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "muted";
    td.textContent = emptyText;
    tr.append(td);
    tbody.append(tr);
    return;
  }
  rows.forEach((cells) => {
    const tr = document.createElement("tr");
    cells.forEach((v) => {
      const td = document.createElement("td");
      td.textContent = v;
      tr.append(td);
    });
    tbody.append(tr);
  });
}

function render(d) {
  $("ai-toggle").checked = !!d.settings.aiEnabled;
  $("model-name").textContent = d.model;
  $("key-warning").hidden = d.keyConfigured;

  const t = d.total;
  $("s-requests").textContent = num(t.requests);
  $("s-input").textContent = num(t.inputTokens);
  $("s-output").textContent = num(t.outputTokens);
  $("s-cost").textContent = usd(t.costUsd);

  const ok = t.requests - t.errors;
  const avg = ok > 0 ? t.costUsd / ok : 0;
  const p = d.prices;
  $("s-note").textContent =
    `Модель ${d.model}` +
    (p ? ` · ціна за 1 млн токенів: вхідні $${p.input}, кешовані $${p.cached}, вихідні $${p.output}` : "") +
    (ok > 0 && avg > 0 ? ` · у середньому ${usd(avg)} за тест (≈ ${num(Math.floor(1 / avg))} тестів на $1)` : "") +
    (t.errors ? ` · невдалих запитів: ${t.errors}` : "");

  fillTable("t-days",
    d.days.map((x) => [x.day, num(x.requests), num(x.inputTokens), num(x.outputTokens), usd(x.costUsd)]),
    "Ще не було жодного запиту.");

  fillTable("t-recent",
    d.recent.map((x) => [
      x.time.replace("T", " "),
      x.error ? `помилка (${x.error})` : num(x.inputTokens),
      num(x.cachedTokens),
      num(x.outputTokens),
      usd(x.costUsd),
    ]),
    "Ще не було жодного запиту.");
}

// ---------- Історія здач ----------

// Межі рівнів — ті самі, що й на сторінці учня (js/config.js).
function verdictFor(score) {
  if (score >= CONFIG.RISK_HIGH) return { level: "high", text: "Ймовірно, списував" };
  if (score >= CONFIG.RISK_MEDIUM) return { level: "medium", text: "Є підозри" };
  return { level: "low", text: "Ознак списування немає" };
}

function formatDuration(sec) {
  return sec < 60 ? `${sec} с` : `${Math.round(sec / 60)} хв`;
}

// Створити елемент з текстом (textContent — щоб ім'я учня не могло виконатись як HTML).
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formCell(r) {
  if (r.form === "demo") return el("span", "muted", "Демо-тест");
  const a = el("a", "", r.formTitle || r.form.replace(/^https?:\/\//, ""));
  // Сервер пропускає лише http/https, але перевіряємо ще раз: посилання прийшло від учня.
  if (/^https?:\/\//.test(r.form)) a.href = r.form;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.title = r.form;
  return a;
}

// ---------- Фото учнів ----------
// Фото завантажуємо, лише коли рядок видно на екрані: у списку може бути сотні здач.

const photoCache = new Map();

function loadPhotos(id) {
  if (!photoCache.has(id)) {
    const request = api(`/api/admin/photo?id=${encodeURIComponent(id)}`);
    request.catch(() => photoCache.delete(id));   // наступного разу спробуємо знову
    photoCache.set(id, request);
  }
  return photoCache.get(id);
}

const photoObserver = new IntersectionObserver((entries) => {
  entries.filter((e) => e.isIntersecting).forEach((e) => {
    photoObserver.unobserve(e.target);
    e.target.showPhotos();
  });
}, { rootMargin: "200px" });

const IDENTITY_TEXT = {
  same: "✓ та сама людина",
  other: "⚠ інша людина",
  unknown: "особу не перевірено",
};

function photoCell(r) {
  const td = el("td", "photo-cell");
  if (!r.hasPhoto) {
    td.append(el("span", "photo-empty", "немає"));
    return td;
  }
  const btn = el("button", "photo-btn");
  btn.type = "button";
  btn.setAttribute("aria-label", `Збільшити фото: ${r.student}`);
  btn.addEventListener("click", () => openPhotos(r));
  td.append(btn);
  td.showPhotos = async () => {
    try {
      const photos = await loadPhotos(r.id);
      for (const kind of ["start", "other"]) {
        if (!photos[kind]) continue;
        const img = el("img", kind);
        img.src = photos[kind];
        img.alt = kind === "start" ? `Фото: ${r.student}` : "Інша людина під час тесту";
        btn.append(img);
      }
    } catch {
      btn.textContent = "помилка";
    }
  };
  photoObserver.observe(td);
  return td;
}

async function openPhotos(r) {
  let photos;
  try {
    photos = await loadPhotos(r.id);
  } catch (e) {
    alert("Не вдалося завантажити фото: " + e.message);
    return;
  }
  $("photo-name").textContent = r.student;
  $("photo-start").src = photos.start || "";
  $("photo-start").parentElement.hidden = !photos.start;
  $("photo-other").src = photos.other || "";
  $("photo-other-box").hidden = !photos.other;
  const i = r.identity;
  $("photo-note").textContent = i.status === "unknown"
    ? "Система не змогла порівняти обличчя під час тесту."
    : `Обличчя збіглося у ${num(i.matched)} з ${num(i.checks)} перевірок. Система може помилятися — звірте фото самі.`;
  $("photo-dialog").showModal();
}

$("photo-close").addEventListener("click", () => $("photo-dialog").close());

function renderHistory(data) {
  const tbody = $("t-history");
  tbody.innerHTML = "";
  $("btn-clear").hidden = !data.results.length;
  $("h-note").textContent = !data.results.length ? "Ще ніхто не здавав тест."
    : data.total > data.results.length ? `Показано останні ${num(data.results.length)} із ${num(data.total)}.`
    : `Усього здач: ${num(data.total)}.`;

  data.results.forEach((r) => {
    const tr = el("tr");
    const [date, time] = r.time.split("T");

    const when = el("td", "nowrap", `${date.split("-").reverse().join(".")} ${time.slice(0, 5)}`);
    when.append(el("div", "muted small", `тривалість ${formatDuration(r.durationSec)}`));

    const form = el("td", "form-name");
    form.append(formCell(r));

    const v = verdictFor(r.score);
    const result = el("td");
    result.append(el("span", `level ${v.level}`, `${r.score} зі 100`), el("b", "", v.text));
    if (r.reasons.length) {
      result.append(el("div", "muted small", r.reasons.map((x) => `${x.label} ×${x.count}`).join(", ")));
    }

    const ai = el("td");
    if (r.aiScore === null) ai.append(el("span", "muted", "—"));
    else ai.append(el("span", `level ${verdictFor(r.aiScore).level}`, `${r.aiScore} зі 100`));

    const del = el("button", "btn-delete", "✕");
    del.type = "button";
    del.title = "Видалити запис";
    del.setAttribute("aria-label", `Видалити запис: ${r.student}`);
    del.addEventListener("click", () => deleteResults({ id: r.id }, `Видалити запис «${r.student}»?`));
    const delCell = el("td");
    delCell.append(del);

    const student = el("td", "student", r.student);
    if (r.identity) student.append(el("div", `identity ${r.identity.status}`, IDENTITY_TEXT[r.identity.status]));

    tr.append(photoCell(r), when, student, form, result, ai, delCell);
    tbody.append(tr);
  });
}

async function deleteResults(what, question) {
  if (!confirm(`${question}\n\nВідновити буде неможливо.`)) return;
  try {
    await api("/api/admin/results/delete", { method: "POST", body: JSON.stringify(what) });
    renderHistory(await api("/api/admin/results"));
  } catch (e) {
    alert("Не вдалося видалити: " + e.message);
  }
}

$("btn-clear").addEventListener("click", () => deleteResults({ all: true }, "Видалити ВСЮ історію здач?"));

// ---------- Завантаження ----------

async function load() {
  try {
    const usage = await api("/api/admin/usage");
    const history = await api("/api/admin/results");
    render(usage);
    renderHistory(history);
    showScreen("screen-panel");
  } catch (e) {
    if (e.auth) {
      sessionStorage.removeItem("adminPassword");
      showScreen("screen-login");
      if (password) showLoginError("Невірний пароль");
    } else {
      showScreen("screen-login");
      showLoginError(e.message.includes("404") || e.message.includes("501")
        ? "Сервер запущено без адмінки. Запустіть його командою: python3 server.py"
        : e.message);
    }
  }
}

function showLoginError(msg) {
  $("login-error").textContent = msg;
  $("login-error").hidden = !msg;
}

$("login-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  password = $("password").value;
  sessionStorage.setItem("adminPassword", password);
  showLoginError("");
  load();
});

$("btn-refresh").addEventListener("click", load);

$("btn-logout").addEventListener("click", () => {
  photoCache.clear();
  $("t-history").innerHTML = "";
  password = "";
  sessionStorage.removeItem("adminPassword");
  $("password").value = "";
  showScreen("screen-login");
});

$("ai-toggle").addEventListener("change", async (ev) => {
  const want = ev.target.checked;
  try {
    await api("/api/admin/settings", { method: "POST", body: JSON.stringify({ aiEnabled: want }) });
  } catch (e) {
    ev.target.checked = !want;
    alert("Не вдалося зберегти: " + e.message);
  }
});

if (password) load();
