#!/usr/bin/env python3
# =============================================================
#  Локальний сервер AI Proctor
#
#  Замінює `python3 -m http.server 8000` і додає чотири речі:
#    1. Посередник до OpenAI: ключ лежить у файлі .env на цьому комп'ютері
#       і НІКОЛИ не потрапляє в браузер учня.
#    2. Облік використання: скільки токенів витрачено і скільки це коштує.
#    3. Адмін-сторінку (admin.html) з паролем і перемикачем ШІ.
#    4. Історію здач: хто, який тест, коли і з яким ризик-балом.
#
#  Лише стандартна бібліотека Python — нічого встановлювати не треба.
#  Запуск:  python3 server.py
# =============================================================

import hmac
import html
import json
import os
import re
import ssl
import sys
import threading
import urllib.error
import urllib.request
import posixpath
from datetime import datetime, timedelta
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT, "data")                 # тут лежать облік і налаштування
USAGE_FILE = os.path.join(DATA_DIR, "ai-usage.json")
SETTINGS_FILE = os.path.join(DATA_DIR, "ai-settings.json")
RESULTS_FILE = os.path.join(DATA_DIR, "results.json")        # історія здач (містить імена учнів)
PHOTOS_DIR = os.path.join(DATA_DIR, "photos")                # фото учнів, окремий файл на здачу
TITLES_FILE = os.path.join(DATA_DIR, "form-titles.json")     # назви Google Forms

RESULTS_KEEP_DAYS = 180   # через скільки днів результати видаляються самі (так само в cloud/worker.js)
RESULT_BODY_BYTES = 70_000   # найбільший розмір результату з двома фото
PHOTO_CHARS = 24_000         # найбільший розмір одного фото
RESULTS_SHOWN = 500       # скільки останніх здач показувати в адмінці

HOST = "127.0.0.1"   # лише цей комп'ютер: камера все одно працює тільки на localhost
PORT = 8000

# Ціни OpenAI у доларах за 1 мільйон токенів (перевірено 09.12.2026,
# https://developers.openai.com/api/docs/pricing). Якщо ціни зміняться — виправте тут
# і в cloud/worker.js (PRICES і SYSTEM_PROMPT там мають бути такими самими).
PRICES = {
    "gpt-6-luna": {"input": 0.10, "cached": 0.01, "output": 0.50},
    "gpt-6-sol":  {"input": 1.00, "cached": 0.20, "output": 5.00},
}

# Файли, які сервер не віддає браузеру (ключ, облік, git).
BLOCKED = (".env", "data/", ".git/", "server.py", ".claude/", "cloud/", "wrangler.jsonc", ".assetsignore", "_headers")


def is_blocked(path):
    """Чи заборонено віддавати цей шлях. Розкодовуємо %2E тощо і не зважаємо
    на регістр літер (на Mac .ENV і .env — той самий файл)."""
    rel = posixpath.normpath(unquote(path)).lstrip("/").lower()
    return any(rel == b.rstrip("/") or rel.startswith(b) for b in BLOCKED)


lock = threading.Lock()   # щоб два запити одночасно не зіпсували файл обліку


# ---------- Налаштування з .env ----------

def load_env():
    """Прочитати файл .env (рядки виду НАЗВА=значення)."""
    env = {}
    path = os.path.join(ROOT, ".env")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                env[key.strip()] = value.strip().strip('"').strip("'")
    return env


ENV = load_env()
API_KEY = ENV.get("OPENAI_API_KEY", "")
MODEL = ENV.get("OPENAI_MODEL", "gpt-6-luna")
ADMIN_PASSWORD = ENV.get("ADMIN_PASSWORD", "")


# ---------- Робота з файлами JSON ----------

def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def write_json(path, data):
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)   # заміна "одним рухом" — файл не буде напівзаписаним


def get_settings():
    # За замовчуванням ШІ вимкнено: вчитель вмикає його в адмінці свідомо.
    return read_json(SETTINGS_FILE, {"aiEnabled": False})


# ---------- Вартість ----------

def cost_usd(model, input_tokens, cached_tokens, output_tokens):
    """Скільки коштував запит. Кешовані токени — частина вхідних, але дешевші."""
    p = PRICES.get(model) or PRICES["gpt-6-luna"]
    fresh = max(0, input_tokens - cached_tokens)
    return (fresh * p["input"] + cached_tokens * p["cached"] + output_tokens * p["output"]) / 1_000_000


# ---------- Запит до OpenAI ----------

SYSTEM_PROMPT = """Ти — помічник вчителя в системі нагляду за онлайн-тестуванням (шкільний проєкт).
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
}"""


def call_openai(payload):
    """Надіслати журнал до OpenAI. Повертає (висновок, використання)."""
    body = {
        "model": MODEL,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
        ],
        "response_format": {"type": "json_object"},
        "max_completion_tokens": 4000,
    }
    req = urllib.request.Request(
        "https://api.openai.com/v1/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": f"Bearer {API_KEY}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=90, context=ssl.create_default_context()) as resp:
        data = json.loads(resp.read().decode("utf-8"))

    text = data["choices"][0]["message"]["content"] or "{}"
    verdict = json.loads(text)

    u = data.get("usage") or {}
    input_tokens = u.get("prompt_tokens", 0)
    output_tokens = u.get("completion_tokens", 0)
    cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens", 0)
    model = data.get("model", MODEL)
    usage = {
        "time": datetime.now().isoformat(timespec="seconds"),
        "model": model,
        "inputTokens": input_tokens,
        "cachedTokens": cached,
        "outputTokens": output_tokens,
        "costUsd": round(cost_usd(MODEL, input_tokens, cached, output_tokens), 6),
    }
    return verdict, usage


def record_usage(entry):
    with lock:
        log = read_json(USAGE_FILE, [])
        log.append(entry)
        write_json(USAGE_FILE, log)


def usage_report():
    """Підсумки для адмін-сторінки: усього, по днях і останні запити."""
    log = read_json(USAGE_FILE, [])
    total = {"requests": 0, "errors": 0, "inputTokens": 0, "cachedTokens": 0, "outputTokens": 0, "costUsd": 0.0}
    days = {}
    for e in log:
        day = e["time"][:10]
        d = days.setdefault(day, {"day": day, "requests": 0, "inputTokens": 0, "outputTokens": 0, "costUsd": 0.0})
        for bucket in (total, d):
            bucket["requests"] += 1
            bucket["inputTokens"] += e.get("inputTokens", 0)
            bucket["outputTokens"] += e.get("outputTokens", 0)
            bucket["costUsd"] += e.get("costUsd", 0)
        total["cachedTokens"] += e.get("cachedTokens", 0)
        if e.get("error"):
            total["errors"] += 1
    total["costUsd"] = round(total["costUsd"], 6)
    for d in days.values():
        d["costUsd"] = round(d["costUsd"], 6)
    return {
        "model": MODEL,
        "prices": PRICES.get(MODEL),
        "keyConfigured": bool(API_KEY),
        "settings": get_settings(),
        "total": total,
        "days": sorted(days.values(), key=lambda d: d["day"], reverse=True),
        "recent": list(reversed(log[-30:])),
    }


# ---------- Історія здач ----------

def clean_text(value, limit):
    return re.sub(r"\s+", " ", str(value or "")).strip()[:limit]


def to_number(value, default=0):
    try:
        return max(0, min(1_000_000, round(float(value))))
    except (TypeError, ValueError, OverflowError):
        return default


def valid_id(value):
    """Номер результату. Суворо, бо з нього складається назва файлу з фото."""
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f-]{36}", value) is not None


def clean_identity(value):
    """Чи та сама людина складала тест: same / other / unknown."""
    value = value if isinstance(value, dict) else {}
    status = value.get("status")
    return {
        "status": status if status in ("same", "other") else "unknown",
        "checks": min(100_000, to_number(value.get("checks"))),
        "matched": min(100_000, to_number(value.get("matched"))),
    }


def clean_photo(value):
    """Фото приймаємо лише як невеликий JPEG; інше відкидаємо."""
    ok = (isinstance(value, str) and len(value) <= PHOTO_CHARS
          and re.fullmatch(r"data:image/jpeg;base64,/9j/[A-Za-z0-9+/]+=*", value))
    return value if ok else None


def photo_file(result_id):
    return os.path.join(PHOTOS_DIR, result_id + ".json")


def delete_photo(result_id):
    try:
        os.remove(photo_file(result_id))
    except FileNotFoundError:
        pass


def clean_result(body):
    """Перевірити результат зі сторінки учня. Беремо лише відомі поля; None — дані некоректні."""
    if not valid_id(body.get("id")):
        return None
    student = clean_text(body.get("student"), 100)
    score = body.get("score")
    if not student or isinstance(score, bool) or not isinstance(score, (int, float)) or not 0 <= score <= 100:
        return None

    form = "demo"
    if body.get("form") != "demo":
        try:
            u = urlsplit(str(body.get("form")))
        except ValueError:
            return None
        if u.scheme not in ("http", "https") or not u.netloc:
            return None
        form = f"{u.scheme}://{u.netloc}{u.path}"   # без параметрів: у них буває ім'я чи пошта
        if len(form) > 500:
            return None

    reasons = body.get("reasons")
    reasons = [r for r in reasons[:12] if isinstance(r, dict)] if isinstance(reasons, list) else []
    return {
        "id": body["id"],
        "student": student,
        "form": form,
        "durationSec": min(86400, to_number(body.get("durationSec"))),
        "score": round(score),
        "reasons": [{"label": clean_text(r.get("label"), 60), "count": max(1, to_number(r.get("count"), 1))}
                    for r in reasons if clean_text(r.get("label"), 60)],
        "identity": clean_identity(body.get("identity")),
    }


def save_result(result, photo=None, other_photo=None):
    oldest = (datetime.now() - timedelta(days=RESULTS_KEEP_DAYS)).isoformat(timespec="seconds")
    with lock:
        saved = read_json(RESULTS_FILE, [])
        for r in saved:
            if r["time"] < oldest:
                delete_photo(r["id"])
        results = [r for r in saved if r["time"] >= oldest]
        # Повторна спроба після обриву зв'язку: результат уже є, дубля не робимо.
        if not any(r["id"] == result["id"] for r in results):
            # Фото лежать окремо, щоб список здач відкривався швидко.
            if photo or other_photo:
                os.makedirs(PHOTOS_DIR, exist_ok=True)
                write_json(photo_file(result["id"]), {"start": photo, "other": other_photo})
            results.append({**result, "hasPhoto": bool(photo or other_photo), "time": datetime.now().isoformat(timespec="seconds"), "aiScore": None})
        write_json(RESULTS_FILE, results)


def set_ai_score(result_id, verdict):
    """Дописати оцінку ШІ до збереженого результату цього учня."""
    score = verdict.get("score") if isinstance(verdict, dict) else None
    if isinstance(score, bool) or not isinstance(score, (int, float)):
        return
    with lock:
        results = read_json(RESULTS_FILE, [])
        for r in results:
            if r["id"] == result_id:
                r["aiScore"] = round(max(0, min(100, score)))
                write_json(RESULTS_FILE, results)
                return


def delete_results(result_id=None):
    """Видалити один результат або (без id) усі. Повертає, скільки видалено."""
    with lock:
        results = read_json(RESULTS_FILE, [])
        left = [r for r in results if result_id is not None and r["id"] != result_id]
        write_json(RESULTS_FILE, left)
        kept = {r["id"] for r in left}
        for r in results:
            if r["id"] not in kept:
                delete_photo(r["id"])
    return len(results) - len(left)


GOOGLE_FORM = re.compile(r"https://(docs\.google\.com/forms/d/(e/)?[\w-]+/viewform|forms\.gle/[\w-]+)", re.ASCII)


def fetch_form_title(url):
    """Дізнатися назву Google Form з її публічної сторінки. "" — не вдалося."""
    try:
        with urllib.request.urlopen(url, timeout=5, context=ssl.create_default_context()) as resp:
            page = resp.read(2_000_000).decode("utf-8", "replace")
    except (OSError, ValueError):
        return ""
    m = re.search(r'<meta property="og:title" content="([^"]*)"', page)
    return clean_text(html.unescape(m.group(1)), 150) if m else ""


def results_report():
    results = read_json(RESULTS_FILE, [])
    rows = sorted(results, key=lambda r: r["time"], reverse=True)[:RESULTS_SHOWN]
    # Назви форм: запитуємо в Google один раз і запам'ятовуємо.
    titles = read_json(TITLES_FILE, {})
    unknown = [f for f in dict.fromkeys(r["form"] for r in rows) if GOOGLE_FORM.fullmatch(f) and not titles.get(f)]
    for form in unknown[:10]:
        titles[form] = fetch_form_title(form)
    if unknown:
        with lock:
            write_json(TITLES_FILE, {f: t for f, t in titles.items() if t})
    return {"total": len(results), "results": [{**r, "formTitle": titles.get(r["form"], "")} for r in rows]}


# ---------- HTTP ----------

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    # Тихіший журнал у терміналі: лише запити до API.
    def log_message(self, fmt, *args):
        if self.path.startswith("/api/"):
            sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    def send_json(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def read_body(self, limit=300_000):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > limit:
            return None
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            return None

    def is_json(self):
        """Чи заявлено тіло запиту як JSON. Наша сторінка завжди шле application/json.
        Звичайна форма з чужого сайту так не вміє — тож цей запит відхиляємо,
        щоб сторонній сайт не міг із браузера користувача витрачати токени (CSRF)."""
        return self.headers.get("Content-Type", "").split(";")[0].strip().lower() == "application/json"

    def is_admin(self):
        given = self.headers.get("X-Admin-Password", "")
        return bool(ADMIN_PASSWORD) and hmac.compare_digest(given.encode(), ADMIN_PASSWORD.encode())

    # --- GET: файли сайту + читання налаштувань і обліку ---
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/settings":
            # Сторінці учня достатньо знати, чи увімкнено ШІ.
            return self.send_json(200, {"aiEnabled": bool(get_settings().get("aiEnabled") and API_KEY), "model": MODEL,
                                        "saveResults": True})
        if path == "/api/admin/usage":
            if not self.is_admin():
                return self.send_json(401, {"error": "Невірний пароль"})
            return self.send_json(200, usage_report())
        if path == "/api/admin/results":
            if not self.is_admin():
                return self.send_json(401, {"error": "Невірний пароль"})
            return self.send_json(200, results_report())
        if path == "/api/admin/photo":
            if not self.is_admin():
                return self.send_json(401, {"error": "Невірний пароль"})
            result_id = parse_qs(urlsplit(self.path).query).get("id", [""])[0]
            photos = read_json(photo_file(result_id), None) if valid_id(result_id) else None
            return self.send_json(200, photos) if photos else self.send_json(404, {"error": "Фото немає"})
        if is_blocked(path):
            return self.send_error(404)
        return super().do_GET()

    def do_HEAD(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/api/") or is_blocked(path):
            return self.send_error(404)
        return super().do_HEAD()

    # --- POST: аналіз ШІ і зміна налаштувань ---
    def do_POST(self):
        path = self.path.split("?", 1)[0]

        if path.startswith("/api/") and not self.is_json():
            return self.send_json(415, {"error": "Очікую Content-Type: application/json"})

        if path == "/api/admin/settings":
            if not self.is_admin():
                return self.send_json(401, {"error": "Невірний пароль"})
            body = self.read_body(10_000)
            if body is None or not isinstance(body.get("aiEnabled"), bool):
                return self.send_json(400, {"error": "Очікую {\"aiEnabled\": true/false}"})
            with lock:
                settings = get_settings()
                settings["aiEnabled"] = body["aiEnabled"]
                write_json(SETTINGS_FILE, settings)
            return self.send_json(200, settings)

        if path == "/api/admin/results/delete":
            if not self.is_admin():
                return self.send_json(401, {"error": "Невірний пароль"})
            body = self.read_body(10_000)
            if isinstance(body, dict) and body.get("all") is True:
                return self.send_json(200, {"deleted": delete_results()})
            if not isinstance(body, dict) or not isinstance(body.get("id"), str):
                return self.send_json(400, {"error": "Очікую id або all"})
            return self.send_json(200, {"deleted": delete_results(body["id"])})

        if path == "/api/results":
            body = self.read_body(RESULT_BODY_BYTES)
            result = clean_result(body) if isinstance(body, dict) else None
            if result is None:
                return self.send_json(400, {"error": "Некоректні дані"})
            save_result(result, clean_photo(body.get("photo")), clean_photo(body.get("otherPhoto")))
            return self.send_json(200, {"saved": True})

        if path == "/api/ai/analyze":
            if not API_KEY:
                return self.send_json(503, {"error": "Ключ OpenAI не налаштовано (файл .env)"})
            if not get_settings().get("aiEnabled"):
                return self.send_json(403, {"error": "Аналіз ШІ вимкнено в адмінці"})
            payload = self.read_body()
            if not isinstance(payload, dict):
                return self.send_json(400, {"error": "Некоректні дані"})
            result_id = payload.pop("resultId", None)   # потрібен лише нам, до OpenAI не йде
            try:
                verdict, usage = call_openai(payload)
            except urllib.error.HTTPError as e:
                detail = e.read().decode("utf-8", "replace")[:500]
                record_usage({"time": datetime.now().isoformat(timespec="seconds"), "model": MODEL,
                              "inputTokens": 0, "cachedTokens": 0, "outputTokens": 0, "costUsd": 0,
                              "error": f"HTTP {e.code}"})
                sys.stderr.write(f"OpenAI повернув помилку {e.code}: {detail}\n")
                return self.send_json(502, {"error": f"OpenAI повернув помилку {e.code}"})
            except urllib.error.URLError as e:
                reason = str(e.reason)
                if "CERTIFICATE_VERIFY_FAILED" in reason:
                    sys.stderr.write("Python не довіряє сертифікатам. Запустіть «Install Certificates.command» "
                                     "з папки /Applications/Python 3.x/ або використайте /usr/bin/python3.\n")
                else:
                    sys.stderr.write(f"Немає зв'язку з OpenAI: {reason}\n")
                return self.send_json(502, {"error": "Немає зв'язку з OpenAI"})
            except (KeyError, ValueError, json.JSONDecodeError) as e:
                sys.stderr.write(f"Незрозуміла відповідь OpenAI: {e}\n")
                return self.send_json(502, {"error": "Незрозуміла відповідь ШІ"})
            record_usage(usage)
            set_ai_score(result_id, verdict)
            return self.send_json(200, {"verdict": verdict, "usage": usage})

        return self.send_error(404)


def main():
    print("AI Proctor — локальний сервер")
    print(f"  Сторінка тесту:  http://localhost:{PORT}")
    print(f"  Адмінка:         http://localhost:{PORT}/admin.html")
    print(f"  Модель ШІ:       {MODEL}" + ("" if API_KEY else "  (ключ не знайдено в .env — ШІ недоступний)"))
    if not ADMIN_PASSWORD:
        print("  Увага: ADMIN_PASSWORD не задано в .env — адмінка не відкриється.")
    print("Зупинити: Ctrl+C\n")
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nСервер зупинено.")


if __name__ == "__main__":
    main()
