// =============================================================
//  Головна логіка: переходи між екранами і запуск модулів.
//  Порядок: старт і згода → камера → калібрування погляду → тест → підсумок
// =============================================================

const $ = (id) => document.getElementById(id);

const state = {
  studentName: "",
  formUrl: "",
  startedAt: null,
  finishedAt: null,
  timerId: null,
  calibration: null,
  faceModel: "loading", // "loading" | "ready" | "failed" | "off"
  fullscreenSupported: !!(document.fullscreenEnabled || document.webkitFullscreenEnabled),
};

// ---------- Посилання на тест ----------

// Посилання може прийти з config.js або з адреси сторінки (?form=...).
function presetFormUrl() {
  const fromQuery = new URLSearchParams(location.search).get("form");
  return (fromQuery || CONFIG.FORM_URL || "").trim();
}

// Перетворює звичайне посилання на Google Form у версію для вбудовування.
// Повертає null, якщо посилання некоректне.
function toEmbedUrl(raw) {
  const url = raw.trim();
  if (!url) return CONFIG.DEMO_FORM;

  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }

  // Лише веб-адреси: посилання виду javascript:... виконало б чужий код на нашій сторінці.
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;

  if (u.hostname === "docs.google.com" && u.pathname.includes("/forms/")) {
    // .../edit або .../viewform → .../viewform?embedded=true
    u.pathname = u.pathname.replace(/\/(edit|viewform|formResponse)?\/?$/, "/viewform");
    u.searchParams.set("embedded", "true");
    return u.toString();
  }

  // Короткі посилання forms.gle теж працюють, але без "вбудованого" вигляду.
  return u.toString();
}

// ---------- Допоміжне для інтерфейсу ----------

function showScreen(id) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  $(id).classList.add("active");
}

function setStatus(id, ok) {
  const el = $(id);
  el.classList.toggle("ok", ok === true);
  el.classList.toggle("bad", ok === false);
}

function showError(msg) {
  const el = $("setup-error");
  el.textContent = msg;
  el.hidden = !msg;
}

// Перенести віконце з камерою в інше місце сторінки.
// (Після переміщення браузер ставить відео на паузу — тому play().)
function moveVideo(container) {
  container.append($("video-wrap"));
  $("camera").play().catch(() => {});
}

// ---------- Відображення журналу ----------

function renderEvent(event, listEl, newestFirst) {
  const li = document.createElement("li");
  li.className = event.severity;
  const t = document.createElement("span");
  t.className = "t";
  t.textContent = formatTime(event.t);
  li.append(t, document.createTextNode(event.message));
  if (newestFirst) listEl.prepend(li);
  else listEl.append(li);
}

Logger.onEvent((e) => renderEvent(e, $("log"), true));

// ---------- Крок 1: стартовий екран ----------

const preset = presetFormUrl();
if (preset) {
  $("form-url").value = preset;
  $("form-url-field").hidden = true; // вчитель уже задав тест
}

function updateStartButton() {
  $("btn-start").disabled = !($("consent").checked && $("student-name").value.trim());
}
$("consent").addEventListener("change", updateStartButton);
$("student-name").addEventListener("input", updateStartButton);

$("btn-start").addEventListener("click", startExam);

// Що вміє сервер: зберігати результати, аналіз ШІ. Від цього залежить текст згоди.
// Якщо сервер звичайний (python3 -m http.server) — відповіді немає, і все це вимкнено.
async function loadServerSettings() {
  let settings = {};
  try {
    const res = await fetch("/api/settings", { cache: "no-store" });
    if (res.ok) settings = await res.json();
  } catch { /* без сервера тест теж працює */ }
  $("consent-results").hidden = !Results.init(settings);
  $("consent-photo").hidden = !(Results.enabled && CONFIG.STUDENT_PHOTO);
  $("consent-ai").hidden = !AiAnalysis.init(settings);
}
$("consent-identity").hidden = !CONFIG.IDENTITY_CHECK;
loadServerSettings();

async function startExam() {
  showError("");

  const embedUrl = toEmbedUrl($("form-url").value);
  if (!embedUrl) {
    showError("Посилання на тест некоректне. Скопіюйте його з Google Forms повністю.");
    return;
  }

  state.studentName = $("student-name").value.trim();
  state.formUrl = embedUrl;

  const btn = $("btn-start");
  btn.disabled = true;
  btn.textContent = "Вмикаємо камеру…";

  Camera.onStatus = (ok) => setStatus("st-camera", ok);
  try {
    state.cameraName = await Camera.start($("camera"));
  } catch (err) {
    showError(err.message);
    btn.textContent = "Увімкнути камеру й мікрофон";
    updateStartButton();
    return;
  }

  // Мікрофон (якщо є) — підключаємо аналіз звуку.
  if (CONFIG.AUDIO_ANALYSIS && Camera.hasMic) {
    try {
      AudioMonitor.init(Camera.stream);
    } catch (e) {
      console.error("Не вдалося підключити аналіз звуку", e);
    }
  }

  // Камера працює → екран калібрування. Модель ШІ вантажиться паралельно.
  moveVideo($("calib-video-slot"));
  showScreen("screen-calibration");
  prepareFaceModel();
}

// ---------- Крок 2: модель ШІ і калібрування ----------

async function prepareFaceModel() {
  const btn = $("btn-calibrate");
  const status = $("model-status");

  if (!CONFIG.FACE_ANALYSIS) {
    state.faceModel = "off";
    status.textContent = "Аналіз обличчя вимкнено в налаштуваннях.";
    btn.textContent = "Почати тест";
    btn.disabled = false;
    return;
  }

  try {
    // Модель порівняння облич вантажиться паралельно; без неї тест теж можливий.
    const identity = CONFIG.IDENTITY_CHECK ? loadIdentity() : null;
    await FaceMonitor.load();
    state.faceModel = "ready";
    await identity;
    status.textContent = "Модель ШІ готова ✓";
  } catch (e) {
    console.error("Не вдалося завантажити модель", e);
    state.faceModel = "failed";
    status.textContent = "Не вдалося завантажити модель ШІ (перевірте інтернет). Тест пройде без аналізу обличчя.";
    btn.textContent = "Почати тест";
  }
  btn.disabled = false;
}

async function loadIdentity() {
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("повільний інтернет")), 30000));
  try {
    await Promise.race([Identity.load(), timeout]);
  } catch (e) {
    console.error("Порівняння облич недоступне", e);
  }
}

$("btn-calibrate").addEventListener("click", async () => {
  $("btn-calibrate").disabled = true;

  // Повноекранний режим вмикаємо одразу: калібрування йде по кутах екрана.
  let fullscreenOk = true;
  if (CONFIG.REQUIRE_FULLSCREEN && state.fullscreenSupported) {
    fullscreenOk = await BrowserMonitor.enterFullscreen();
  }

  $("calib-intro").hidden = true;
  await wait(400); // дати екрану перейти в повноекранний режим

  // Фоновий шум кімнати.
  if (AudioMonitor.available) {
    const msg = $("calib-msg");
    msg.hidden = false;
    msg.textContent = "Посидьте тихо — вимірюємо фоновий шум у кімнаті…";
    state.noiseFloorDb = await AudioMonitor.measureNoise(2000);
    msg.hidden = true;
  }

  // Погляд.
  if (state.faceModel === "ready") {
    state.calibration = await Calibration.run($("camera"), $("calib-dot"), $("calib-msg"));
    if (CONFIG.STUDENT_PHOTO || CONFIG.IDENTITY_CHECK) await Identity.enroll($("camera"), $("calib-msg"));
  }

  beginExam(fullscreenOk);
});

// ---------- Крок 3: тест ----------

function beginExam(fullscreenOk) {
  moveVideo($("sidebar-video-slot"));
  $("form-frame").src = state.formUrl;
  showScreen("screen-exam");

  Logger.start();
  state.startedAt = new Date();
  Logger.log("EXAM_START", `Тест розпочато: ${state.studentName}`, "info", { camera: state.cameraName });

  // Ризик-бал наживо показуємо лише в режимі налагодження (учневі він не потрібен).
  const liveRisk = CONFIG.SHOW_DEBUG ? $("live-risk") : null;
  if (liveRisk) liveRisk.hidden = false;

  state.timerId = setInterval(() => {
    $("timer").textContent = formatTime(Logger.elapsed());
    if (liveRisk) {
      const r = Risk.compute(Logger.events);
      liveRisk.textContent = `Ризик-бал: ${r.score} (${Risk.LEVELS[r.level].label.toLowerCase()})`;
    }
  }, 500);

  // --- Браузер ---
  BrowserMonitor.onFocusStatus = (ok) => setStatus("st-focus", ok);
  BrowserMonitor.onFullscreenStatus = (fs) => {
    setStatus("st-fullscreen", fs);
    if (CONFIG.REQUIRE_FULLSCREEN) $("fullscreen-overlay").hidden = fs;
  };
  BrowserMonitor.start();

  if (!CONFIG.REQUIRE_FULLSCREEN) {
    $("st-fullscreen").classList.add("soon");
  } else if (!state.fullscreenSupported) {
    Logger.log("FULLSCREEN_UNSUPPORTED", "Браузер не підтримує повноекранний режим", "warning");
  } else if (!fullscreenOk) {
    Logger.log("FULLSCREEN_DENIED", "Браузер не дозволив повноекранний режим", "warning");
  }
  setStatus("st-fullscreen", BrowserMonitor.isFullscreen());

  // --- Обличчя і погляд ---
  const calib = state.calibration;
  if (state.faceModel === "ready" && calib) {
    Logger.log(
      "CALIBRATION",
      calib.ok ? "Калібрування погляду виконано" : "Калібрування не вдалося — точність аналізу погляду знижена",
      calib.ok ? "info" : "warning",
      { calibration: { center: calib.center, box: calib.box, signX: calib.signX, signY: calib.signY } }
    );

    FaceMonitor.onStatus = ({ face, gaze }) => {
      setStatus("st-face", face === "ok");
      setStatus("st-gaze", gaze === null ? null : gaze === "ok");
    };
    startIdentity();
    const debugEl = CONFIG.SHOW_DEBUG ? $("face-debug") : null;
    if (debugEl) debugEl.hidden = false;
    FaceMonitor.start($("camera"), calib, {
      canvas: CONFIG.SHOW_DEBUG ? $("face-canvas") : null,
      debugEl,
    });
  } else {
    if (state.faceModel === "failed") {
      Logger.log("FACE_ANALYSIS_UNAVAILABLE", "Аналіз обличчя недоступний (модель ШІ не завантажилась)", "warning");
    }
    $("st-face").classList.add("soon");
    $("st-gaze").classList.add("soon");
    $("st-person").classList.add("soon");
  }

  // --- Мікрофон ---
  if (AudioMonitor.available) {
    Logger.log("NOISE_CALIBRATION", "Фоновий шум виміряно", "info", { noiseFloorDb: +AudioMonitor.noiseFloorDb.toFixed(1) });
    AudioMonitor.onStatus = ({ speaking, level }) => {
      setStatus("st-voice", !speaking);
      $("mic-meter-fill").style.width = Math.round(level * 100) + "%";
      $("mic-meter").classList.toggle("speaking", speaking);
    };
    AudioMonitor.start();
  } else {
    if (CONFIG.AUDIO_ANALYSIS) {
      Logger.log("MIC_UNAVAILABLE", "Мікрофон недоступний — голос не аналізується", "warning");
    }
    $("st-voice").classList.add("soon");
    $("mic-meter").hidden = true;
  }
}

// Перевірка, що перед камерою та сама людина, що й після калібрування.
function startIdentity() {
  if (!CONFIG.IDENTITY_CHECK) {
    $("st-person").hidden = true;
    return;
  }
  if (!Identity.reference) {
    Logger.log("IDENTITY_UNAVAILABLE", "Не вдалося запам'ятати обличчя — особу не перевіряємо", "warning");
    $("st-person").classList.add("soon");
    return;
  }
  Logger.log("IDENTITY_READY", "Обличчя учня запам'ятовано", "info");
  Identity.onStatus = (same) => setStatus("st-person", same);
  Identity.onStatus(true);
  FaceMonitor.onMeasure = (m) => Identity.check($("camera"), m);
  Identity.start();
}

$("btn-refullscreen").addEventListener("click", async () => {
  const ok = await BrowserMonitor.enterFullscreen();
  if (!ok) {
    // Браузер відмовив навіть після натискання — не блокуємо учня, але фіксуємо.
    Logger.log("FULLSCREEN_DENIED", "Браузер не дозволив повноекранний режим", "warning");
  }
  $("fullscreen-overlay").hidden = true;
});

// ---------- Крок 4: завершення ----------

$("btn-finish").addEventListener("click", () => {
  const sure = confirm("Ви вже натиснули «Надіслати» у формі?\n\nПісля завершення повернутися до тесту не вийде.");
  if (sure) finishExam();
});

function finishExam() {
  AudioMonitor.stop();   // першим: щоб епізод голосу ще міг перевірити рух губ
  FaceMonitor.stop();
  Identity.stop();
  BrowserMonitor.stop();
  clearInterval(state.timerId);
  Logger.log("EXAM_END", "Тест завершено", "info");
  state.finishedAt = new Date();

  Camera.stop();
  if (BrowserMonitor.isFullscreen()) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  }
  $("form-frame").src = "about:blank";

  renderSummary();
  showScreen("screen-finished");
}

function buildSummary() {
  return {
    durationMs: Logger.elapsed(),
    tabSwitches: Logger.count("TAB_HIDDEN"),
    appSwitches: Logger.count("WINDOW_BLUR"),
    awayMs: Logger.totalDuration("RETURNED"),
    fullscreenExits: Logger.count("FULLSCREEN_EXIT"),
    cameraProblems: Logger.count("CAMERA_LOST") + Logger.count("CAMERA_MUTED"),
    leaveAttempts: Logger.count("PAGE_LEAVE_ATTEMPT"),
    gazeAway: Logger.count("GAZE_AWAY"),
    gazeAwayMs: Logger.totalDuration("GAZE_RETURNED"),
    noFace: Logger.count("NO_FACE"),
    multipleFaces: Logger.count("MULTIPLE_FACES"),
    differentPerson: Logger.count("DIFFERENT_PERSON"),
    voice: Logger.count("VOICE"),
    voiceMs: Logger.totalDuration("VOICE_END"),
    otherSpeaker: Logger.events.filter((e) => e.type === "VOICE_END" && e.speaker === "other").length,
  };
}

function renderSummary() {
  const duration = Logger.elapsed();
  const risk = Risk.compute(Logger.events);
  state.risk = risk;

  $("finish-meta").textContent =
    `${state.studentName} · ${state.startedAt.toLocaleString("uk-UA")} · тривалість ${formatTime(duration)}`;

  // --- Ризик-бал ---
  const lvl = Risk.LEVELS[risk.level];
  $("risk-hero").className = `risk-hero ${risk.level}`;
  $("risk-score").textContent = risk.score;
  $("risk-icon").textContent = lvl.icon;
  $("risk-label").textContent = lvl.label;
  $("risk-hint").textContent = lvl.hint;

  // --- Найпідозріліші моменти ---
  const moments = $("moments");
  moments.innerHTML = "";
  if (!risk.moments.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "Підозрілих моментів не виявлено.";
    moments.append(li);
  }
  risk.moments.forEach((m) => {
    const li = document.createElement("li");
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = m.end - m.start >= 1000 ? `${formatTime(m.start)}–${formatTime(m.end)}` : formatTime(m.start);
    const what = document.createElement("span");
    what.className = "what";
    what.textContent = m.items.join(", ");
    const pts = document.createElement("span");
    pts.className = "pts";
    pts.textContent = `${m.points} б.`;
    li.append(when, what, pts);
    moments.append(li);
  });

  // --- Шкала часу ---
  renderTimeline($("timeline"), risk.episodes, duration);

  // --- Звідки бали ---
  const tbody = $("breakdown");
  tbody.innerHTML = "";
  if (!risk.breakdown.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "muted";
    td.textContent = "Порушень не зафіксовано — 0 балів.";
    tr.append(td);
    tbody.append(tr);
  }
  risk.breakdown.forEach((row) => {
    const tr = document.createElement("tr");
    [row.label, row.count, row.ms >= 1000 ? formatSeconds(row.ms) : "—", Math.round(row.points)].forEach((v) => {
      const td = document.createElement("td");
      td.textContent = v;
      tr.append(td);
    });
    tbody.append(tr);
  });

  // --- Повний журнал ---
  const list = $("final-log");
  list.innerHTML = "";
  Logger.events.forEach((e) => renderEvent(e, list, false));
  $("events-count").textContent = Logger.events.length;

  // Спершу результат, потім ШІ: його оцінка дописується до збереженого результату.
  // Поки ШІ аналізує, вкладку закривати не можна — інакше його оцінка не дійде до вчителя.
  sendResult().then(() => renderAi(risk)).then(() => {
    if ($("send-status").classList.contains("ok")) $("send-status").textContent = SENT_TEXT;
  });
}

// ---------- Надсилання результату вчителю ----------

const SENT_TEXT = "✓ Результат надіслано вчителю. Сторінку можна закрити.";

async function sendResult() {
  const status = $("send-status");
  const retry = $("btn-resend");
  retry.hidden = true;
  if (!Results.enabled) {
    status.textContent = "Завантажте звіт і передайте його вчителю.";
    return;
  }
  // Тривалість і бал фіксуємо один раз, щоб повторна спроба їх не змінила.
  state.result = state.result || Results.buildPayload(state.studentName, state.formUrl, state.risk);
  status.className = "send-status";
  status.textContent = "Надсилаємо результат учителю…";
  try {
    await Results.send(state.result);
    status.classList.add("ok");
    status.textContent = AiAnalysis.enabled && !state.ai
      ? "✓ Результат надіслано вчителю. Не закривайте сторінку, доки ШІ завершує аналіз."
      : SENT_TEXT;
  } catch (e) {
    console.error("Результат не надіслано", e);
    status.classList.add("bad");
    status.textContent = `Не вдалося надіслати результат: ${e.message}. Спробуйте ще раз або завантажте звіт і передайте вчителю.`;
    retry.hidden = false;
  }
}

$("btn-resend").addEventListener("click", sendResult);

// ---------- Висновок ШІ (OpenAI) ----------

function fillList(id, items) {
  const ul = $(id);
  ul.innerHTML = "";
  const list = Array.isArray(items) && items.length ? items : ["—"];
  list.forEach((text) => {
    const li = document.createElement("li");
    li.textContent = String(text);
    ul.append(li);
  });
}

async function renderAi(risk) {
  state.ai = null;
  if (!AiAnalysis.enabled) return;

  $("ai-block").hidden = false;
  $("ai-model").textContent = AiAnalysis.model ? `· ${AiAnalysis.model}` : "";
  $("ai-status").hidden = false;
  $("ai-status").textContent = "ШІ аналізує журнал подій…";
  $("ai-result").hidden = true;

  try {
    const { verdict, usage } = await AiAnalysis.analyze(Logger.events, risk);
    // Відповіді ШІ не довіряємо наосліп: перевіряємо число і рівень.
    const score = Math.max(0, Math.min(100, Math.round(Number(verdict.score) || 0)));
    const level = Risk.LEVELS[verdict.level] ? verdict.level
      : score >= CONFIG.RISK_HIGH ? "high" : score >= CONFIG.RISK_MEDIUM ? "medium" : "low";
    state.ai = { ...verdict, score, level, usage };

    $("ai-score").textContent = score;
    $("ai-score-box").className = `ai-score ${level}`;
    $("ai-summary").textContent = verdict.summary || "";
    fillList("ai-reasons", verdict.reasons);
    fillList("ai-false", verdict.falsePositives);
    fillList("ai-check", verdict.check);
    $("ai-usage").textContent =
      `Використано токенів: ${usage.inputTokens} вхідних, ${usage.outputTokens} вихідних · ≈ $${usage.costUsd.toFixed(5)}`;
    $("ai-status").hidden = true;
    $("ai-result").hidden = false;
  } catch (e) {
    console.error("Аналіз ШІ не вдався", e);
    state.ai = { error: e.message };
    $("ai-status").textContent = `Не вдалося отримати висновок ШІ: ${e.message}. Оцінка системи вище від цього не залежить.`;
  }
}

$("btn-download").addEventListener("click", () => {
  const report = {
    version: "stage-4.5",
    noiseFloorDb: state.noiseFloorDb ?? null,
    student: state.studentName,
    form: state.formUrl,
    startedAt: state.startedAt.toISOString(),
    finishedAt: state.finishedAt.toISOString(),
    risk: state.risk && {
      score: state.risk.score,
      level: state.risk.level,
      rawPoints: state.risk.raw,
      breakdown: state.risk.breakdown,
      moments: state.risk.moments,
      episodes: state.risk.episodes,
    },
    summary: buildSummary(),
    identity: Identity.summary(),   // без фото: вони є лише в адмінці
    ai: state.ai || null,
    calibration: state.calibration,
    events: Logger.events,
  };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  const safeName = state.studentName.replace(/[^\p{L}\p{N}]+/gu, "_");
  a.href = URL.createObjectURL(blob);
  a.download = `zvit_${safeName}_${state.startedAt.toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});
