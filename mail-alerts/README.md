# Почта AeroOpt и личные уведомления

1. Зарегистрируйте домен в своём аккаунте, делегируйте DNS в Cloudflare. Подключите домен сайта в Pages → Custom domains и проверьте HTTPS. Если домен другой, измените DOMAIN в wrangler.toml и адреса на сайте.
2. В Email Routing подтвердите внешний почтовый ящик получателя и подключите DNS-записи для входящей почты. Не смешивайте MX Email Routing с MX другого почтового сервиса. Для отправки от своего домена отдельно настройте исходящую почту, SPF, DKIM и DMARC.
3. Для уведомлений создайте бота в @BotFather командой /newbot. Откройте личный чат с ботом и отправьте /start. Получите message.chat.id из getUpdates своего бота через Telegram Bot API на доверенном устройстве. Не публикуйте токен, не передавайте его сторонним ботам.
4. Из каталога license_server установите зависимости через npm ci. Из каталога mail-alerts выполните команды ниже в своей учётной записи Cloudflare. Введите значения только по запросу Wrangler. Последние две команды нужны для Telegram.

```sh
../license_server/node_modules/.bin/wrangler login
../license_server/node_modules/.bin/wrangler deploy
../license_server/node_modules/.bin/wrangler secret put FORWARD_TO
../license_server/node_modules/.bin/wrangler secret put TELEGRAM_BOT_TOKEN
../license_server/node_modules/.bin/wrangler secret put TELEGRAM_CHAT_ID
```

5. Для sales, support, edu, business, legal и privacy создайте отдельные правила Email Routing → Send to a Worker → aeroopt-mail-alerts. Не включайте catch-all. Не назначайте получателем переадресации адрес, ведущий обратно на Worker.
6. Проверьте с внешнего ящика доставку на sales@aeroopt.app. В почте ожидается полное письмо, в Telegram только «Новое письмо на sales@aeroopt.app». Уведомление означает успешную передачу письма сервису пересылки. При сбое Telegram повтора нет. Проверьте ответ с адреса домена и только потом уберите предупреждения на сайте.

Локальная проверка без отправки писем и сообщений — `node --test worker.test.mjs`.
