// =============================================================
//  Адмінка: використання токенів OpenAI, вартість і перемикач ШІ.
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

async function load() {
  try {
    render(await api("/api/admin/usage"));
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
