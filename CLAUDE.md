# AI Proctor

Інтелектуальна система виявлення списування під час онлайн-тестування (шкільний проєкт / МАН).
Сайт: HTML + CSS + JavaScript, ШІ працює в браузері (MediaPipe). Маленький `server.py` (лише стандартна бібліотека
Python) віддає сайт і є посередником до OpenAI (GPT-6 Luna) для необов'язкового «покращеного аналізу».

## Memory bank

На початку роботи **прочитай**:
1. [memory-bank/projectbrief.md](memory-bank/projectbrief.md) — мета і рішення
2. [memory-bank/activeContext.md](memory-bank/activeContext.md) — де зараз і що далі
3. [memory-bank/progress.md](memory-bank/progress.md) — що зроблено і перевірено

За потреби: [systemPatterns.md](memory-bank/systemPatterns.md) (архітектура, рішення «чому»),
[techContext.md](memory-bank/techContext.md) (запуск і пастки середовища),
[TECH-STACK.md](TECH-STACK.md) (повний стек).

Після значної зміни **онови** `activeContext.md` і `progress.md`; нове рішення — у `systemPatterns.md`.
Правила ведення — в [memory-bank/README.md](memory-bank/README.md).

## Правила проєкту

- Кожне покращення — в **окремій гілці**, потім pull request і merge у `main`. Не комітити прямо в `main`:
  кожна зміна в `main` одразу оновлює публічний сайт (Cloudflare).
- Спілкуємось **українською**: у чаті, коментарях коду, текстах інтерфейсу.
- Автор — початківець: пояснювати просто, не додавати зайвих інструментів і залежностей.
- Усі пороги і ваги — лише в `js/config.js`.
- Приватність: відео й аудіо не записувати і нікуди не надсилати. До OpenAI йде лише текстовий журнал подій
  без імені учня, і лише коли вчитель увімкнув це в адмінці.
- Ключ OpenAI — тільки в `.env` (не в git, не в JS). Ціни моделей і промпт — у `server.py` **і** `cloud/worker.js` (однакові).
- Публічна версія — Cloudflare Workers (`DEPLOY.md`): секрети лише в кабінеті Cloudflare; нові файли сайту дозволяти в `.assetsignore`.
- API є у двох копіях: `server.py` і `cloud/worker.js` — змінювати обидві.
- Система лише позначає підозрілі моменти — рішення за людиною.
- Сервер запускати через термінал: `python3 server.py` (див. пастки в techContext.md).
  Старий `python3 -m http.server 8000` теж працює, але без ШІ й адмінки.
- Не комітити звіти `zvit_*.json` (імена учнів), `.env` і папку `data/`.
