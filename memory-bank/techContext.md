# Технічний контекст

Повний опис — у [TECH-STACK.md](../TECH-STACK.md). Тут лише те, що потрібно знати перед роботою.

## Стек одним рядком

Сайт: HTML + CSS + JavaScript без збірки. `server.py` (stdlib Python) — сайт + посередник до OpenAI (`gpt-6-luna`) + облік токенів. ШІ — MediaPipe Face Landmarker
`0.10.14` (CDN jsDelivr, CPU-делегат). Звук — Web Audio API. Тест — Google Forms в `<iframe>`.

## Як запустити

```bash
cd "/Users/danyakuznietsov/Desktop/AI proctor"
python3 server.py          # або без ШІ: python3 -m http.server 8000
```

Відкрити в Chrome: <http://localhost:8000>, адмінка — <http://localhost:8000/admin.html>.
Ключ і пароль — у `.env` (зразок у `.env.example`), облік і налаштування — у `data/` (не в git). Камера працює лише на `localhost` або `https`.

## Особливості середовища (ПАСТКИ)

- **Python не може стартувати з папки «Робочий стіл» через інструмент `preview_start`**
  (`PermissionError: Operation not permitted` від macOS). Запускати сервер через Bash/термінал.
  [.claude/launch.json](../.claude/launch.json) тільки підключається до вже запущеного сервера на 8000.
- **Python з python.org** на macOS може не довіряти сертифікатам (`CERTIFICATE_VERIFY_FAILED`) →
  запустити «Install Certificates.command» з `/Applications/Python 3.x/` або використати `/usr/bin/python3`.
  `server.py` пише про це в терміналі.
- **З хмарного середовища Claude api.openai.com недоступний** (проксі 403) — запити до OpenAI перевіряти лише з Mac.
- **Node.js не встановлено** → скрипти, що потребують `node`, не запускаються.
- **Вбудований браузер Claude** блокує камеру/мікрофон і повноекранний режим
  (`requestFullscreen` → `Permissions check failed`). Тестувати можна лише підміною
  `navigator.mediaDevices.getUserMedia` (відео з `canvas.captureStream`, звук з `MediaStreamDestination`)
  і прямим викликом функцій. Справжню камеру перевіряє користувач у Chrome.
- Кеш браузера: після змін у JS робити `fetch(file, {cache:'reload'})` і перезавантажувати вкладку.
- Вкладка з `file://` не може навігувати на `http://` — відкривати нову вкладку.

## Структура файлів

```
index.html          екрани: setup → calibration → exam → finished
demo-test.html      локальний демо-тест замість Google Form
css/style.css
js/config.js        ВСІ пороги і ваги (єдине місце налаштувань)
js/logger.js        журнал подій, formatTime/formatSeconds
js/condition.js     "стан, що триває" → подія з тривалістю
js/camera.js        getUserMedia (камера + мікрофон)
js/browser-monitor.js  вкладки, фокус, повноекранний режим
js/face-monitor.js  MediaPipe: обличчя, голова, очі, рот
js/audio-monitor.js детекція голосу, хто говорить
js/identity.js      фото учня, порівняння облич (face-api)
js/calibration.js   5 точок + тиша
js/risk.js          ризик-бал, моменти
js/timeline.js      SVG шкала часу
js/app.js           оркестрація екранів, підсумок, завантаження звіту
js/results.js       надсилання результату вчителю (/api/results)
js/ai-analysis.js   запит «другої думки» ШІ (через /api/ai/analyze)
admin.html, js/admin.js  адмінка: токени, вартість, перемикач ШІ
cloud/worker.js     версія server.py для Cloudflare (+ wrangler.jsonc, .assetsignore, _headers)
server.py           статичні файли + /api/settings, /api/ai/analyze, /api/results, /api/admin/{usage,settings,results,results/delete,photo}
.env                OPENAI_API_KEY, OPENAI_MODEL, ADMIN_PASSWORD (не в git, сервер не віддає)
```

## Git

Гілка `main`, GitHub: https://github.com/danak4184-del/AI_proctor. Після підключення Cloudflare push у `main` оновлює сайт.
Репозиторій `ai-proctor` (малими, з дефісом) — зайва копія, яку 2026-12-15 створив Cloudflare; працюємо лише з `AI_proctor`.
Автор коміту: Danya Kuznietsov. `.gitignore` відсікає `zvit_*.json` (імена учнів) і `.DS_Store`.
