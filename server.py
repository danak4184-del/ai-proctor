#!/usr/bin/env python3
# =============================================================
#  Локальний сервер AI Proctor
#
#  Замінює `python3 -m http.server 8000` і додає три речі:
#    1. Посередник до OpenAI: ключ лежить у файлі .env на цьому комп'ютері
#       і НІКОЛИ не потрапляє в браузер учня.
#    2. Облік використання: скільки токенів витрачено і скільки це коштує.
#    3. Адмін-сторінку (admin.html) з паролем і перемикачем ШІ.
#
#  Лише стандартна бібліотека Python — нічого встановлювати не треба.
#  Запуск:  python3 server.py
# =============================================================

import hmac
import json
import os
import ssl
import sys
import threading
import urllib.error
import urllib.request
import posixpath
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT, "data")                 # тут лежать облік і налаштування
USAGE_FILE = os.path.join(DATA_DIR, "ai-usage.json")
SETTINGS_FILE = os.path.join(DATA_DIR, "ai-settings.json")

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
            return self.send_json(200, {"aiEnabled": bool(get_settings().get("aiEnabled") and API_KEY), "model": MODEL})
        if path == "/api/admin/usage":
            if not self.is_admin():
                return self.send_json(401, {"error": "Невірний пароль"})
            return self.send_json(200, usage_report())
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

        if path == "/api/ai/analyze":
            if not API_KEY:
                return self.send_json(503, {"error": "Ключ OpenAI не налаштовано (файл .env)"})
            if not get_settings().get("aiEnabled"):
                return self.send_json(403, {"error": "Аналіз ШІ вимкнено в адмінці"})
            payload = self.read_body()
            if payload is None:
                return self.send_json(400, {"error": "Некоректні дані"})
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
