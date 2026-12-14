> Для Arena используйте [инструкцию Ed25519 и Stripe](../license_server/ARENA.md). Описанная ниже настройка HMAC относится к старым версиям.

# Деплой и обновление license-сервера AeroOpt

> 🖱️ **Предпочтительный способ — без командной строки, только веб-интерфейсы
> Cloudflare/Stripe/Resend: см. [DEPLOY_DASHBOARD.md](./DEPLOY_DASHBOARD.md).**
> Ниже — тот же процесс через `wrangler` (терминал), как альтернатива.

Архитектура: **приложение AeroOpt → Cloudflare Worker → D1 (база лицензий)**.
Никакого публичного `licenses.json` в Git нет: ключи выдаются админкой на
сайте (или автоматически после оплаты Stripe) и хранятся только в D1.

---

## 1. Первичная установка (если воркер ещё не задеплоен)

```bash
cd license_server
npm install
npx wrangler login

# 1) база (database_id вставить в wrangler.toml)
npx wrangler d1 create aeroopt-licenses

# 2) схема
npx wrangler d1 execute aeroopt-licenses --file=schema.sql
#    тестовые ключи (опционально):
npx wrangler d1 execute aeroopt-licenses --file=seed.sql

# 3) секреты
#    LICENSE_HMAC_KEY — строго значение из раздела 3 ниже (оно зашито в клиент)!
npx wrangler secret put LICENSE_HMAC_KEY   # вставить 64-hex ключ, не генерировать новый
npx wrangler secret put ADMIN_TOKEN        # придумать длинный токен админки
#    (опц.) email и Stripe:
#    npx wrangler secret put RESEND_API_KEY
#    npx wrangler secret put RESEND_FROM
#    npx wrangler secret put STRIPE_WEBHOOK_SECRET

# 4) деплой
npx wrangler deploy
```

После деплоя воркер доступен на
`https://aeroopt-license-server.<ваш-subdomain>.workers.dev`
(сейчас в коде прописан `tgmg`).

## 2. Обновление уже работающего воркера (миграция 2026)

Если база создавалась по старой схеме (без `expires_at`, `features` и
`activations.revoked_at`) — выполните миграцию на БОЕВОЙ базе:

```bash
cd license_server
npx wrangler d1 execute aeroopt-licenses --remote --file=migrate_2026.sql
npx wrangler deploy
```

> D1 не поддерживает `ADD COLUMN IF NOT EXISTS`: если колонка уже есть,
> wrangler покажет ошибку «duplicate column name» на соответствующем
> ALTER и продолжит со следующего оператора — это нормально.

## 3. Секрет LICENSE_HMAC_KEY и десктоп-клиент

Подпись ответов сервера проверяется в приложении встроенным HMAC-ключом.
Они ДОЛЖНЫ совпадать:

- сервер: `npx wrangler secret put LICENSE_HMAC_KEY` → введите 64 hex;
- приложение: тот же ключ зашит в
  `desktop_client/license_client/license_checker.py`
  (XOR-обфускация, метод `_decode_hmac_key`).

Текущий ключ сборки 4.1.0 (64 hex):

```
7d7a18a6632e3ef6f0a933e83bb4b5c48092b39718ea106554e4b870d04f2eaf
```

Если ротируете ключ — задайте его в секрете воркера И пересоберите
приложение с новым обфусцированным значением (см. INTEGRATE_LICENSE.md,
раздел «Ротация HMAC-ключа»).

При сборке через PyInstaller можно также передавать URL и ключ
переменными окружения (они имеют приоритет над встроенными):

```
AEROOPT_LICENSE_SERVER = https://aeroopt-license-server.tgmg.workers.dev
AEROOPT_LICENSE_HMAC_KEY = <64 hex>
```

## 4. Проверка после деплоя

```bash
curl https://aeroopt-license-server.tgmg.workers.dev/healthz
# {"ok":true,...,"status":"ok","version":"4.1.0"}

# активация демо-ключа (после миграции он есть в базе):
curl -X POST https://aeroopt-license-server.tgmg.workers.dev/v1/activate \
  -H "Content-Type: application/json" \
  -d '{"license_key":"AERO-DEMO-2026-TEST","hwid":"0123456789abcdef0123456789abcdef","app_version":"4.1.0"}'
# → {"ok":true,"status":"active",...,"signature":"..."}
```

## 5. Кастомный домен api.aeroopt.app (опционально)

Cloudflare Dashboard → Workers → Triggers → Custom routes →
`api.aeroopt.app/*`. Затем поменять `DEFAULT_URL` в
`desktop_client/license_client/license_checker.py` и `API_BASE`
в `site/admin/admin.js`, `site/account/portal.js` на `https://api.aeroopt.app`.

## 6. Управление ключами

- Веб-админка: `https://<сайт>/admin/` → вход по `ADMIN_TOKEN`
  (кнопка «Выдать ключ», список, отзыв, примечания, срок действия).
- CLI (Node):  `cd license_server && ADMIN_TOKEN=... node admin_cli.js ...`
- CLI (Python, на машине без Node):
  `set ADMIN_TOKEN=... && python ..\generate_license.py issue --email x@x --product pro`
- Сейчас покупка идёт через sales@aeroopt.app (онлайн-оплата — заглушка),
  ключ выдаётся вручную в админке.

## 7. Платежи (на будущее, сейчас заглушка)

Сейчас покупка идёт через `sales@aeroopt.app`: кнопки сайта ведут на
почту, ключ выдаётся вручную в админке. В воркере заготовлен маршрут
`/v1/stripe_webhook` (создание ключа в D1 после события
`checkout.session.completed`, идемпотентность по событию и сессии, отправка
ключа письмом при настроенном Resend) — без секрета
`STRIPE_WEBHOOK_SECRET` он не срабатывает. Когда выберете платёжную
систему: добавьте секрет подписи вебхука, укажите в метаданных сессии
`product=personal|pro`, замените mailto на платёжные ссылки.

## 8. Проверка обновления сервера лицензий

Запустите из каталога `license_server` команды `npm install`, `npm test` и `npx wrangler deploy --dry-run`. Для теста совместимости нужен Python 3 в PATH (либо переменная `PYTHON`). Для проверки с отдельной сборкой укажите в `AEROOPT_CLIENT` каталог, содержащий пакет `license_client`. Miniflare создаёт временную D1, ключи для тестов случайны, отправка писем заменяется локальным обработчиком.

Перед обновлением сохраните резервную копию D1. Проверьте наличие секретов LICENSE_HMAC_KEY и ADMIN_TOKEN. Сначала обновляйте Worker, затем настольный клиент. Первый запрос к API создаёт таблицу `stripe_orders`. Переустанавливать базу и повторно выдавать лицензии не требуется. Не запускайте db:reset. Локальную админку открывайте через http://localhost:8000 из каталога site. Произвольные домены и file:// не получают разрешение CORS.

Контрольный пример для одного места. Две одновременные активации разных устройств должны дать один успешный ответ и один hwid_limit. После отвязки первого устройства второе занимает место. При отзыве ключа все его устройства отключаются в той же транзакции. Восстановление ключа требует новой активации.

### Разовые оплаты Stripe

Подпишите Worker на события `checkout.session.completed` и `checkout.session.async_payment_succeeded`. Выдача происходит при `payment_status=paid` и наличии почты покупателя. Неизвестный тариф требует исправления метаданных. Одна Checkout Session соответствует одному ключу независимо от числа уведомлений. В новых строках stripe_events сохраняются идентификатор объекта и статус платежа. Старые строки не меняются.

При настроенном Resend ошибка доставки возвращает 503. Повтор события использует созданный ключ и тот же Idempotency-Key. Для контроля недоставленных писем выполните `SELECT COUNT(*) FROM stripe_orders WHERE mail_pending=1`. При длительном сбое проверьте историю доставки в Resend перед повтором, поскольку срок хранения идентификатора ограничен. При отключённом Resend ключ выдают покупателю вручную. Продления, отмена подписок и возвраты требуют отдельного учёта. Этот обработчик рассчитан на разовые покупки.
