# TailRemote Relay Gateway (fork addition)

Публичный доступ к TailRemote через свой домен **без VPN на телефоне**, без изменения
существующего Windows-хоста и без поломки режимов Tailscale / LAN.

## Как это работает

```text
Телефон / любой браузер
   │  HTTPS + Basic Auth (nginx, remote.example.com)
   ▼
nginx :443 ──► gateway.js (127.0.0.1:8787)
                  │  HTTP API + подмена ICE-кандидатов в SDP
                  ▼
            127.0.0.1:17444  ◄── SSH reverse tunnel (исходящий с ПК) ──► ПК:127.0.0.1:7444
                                                                       (TailRemote Direct mode)
Медиа WebRTC (STUN/DTLS/SRTP/SCTP, аудио/видео/ввод):
   Браузер ◄──UDP──► 203.0.113.10:portB  ◄─ gateway ─►  :portA  ◄──UDP── TailRTC на ПК
```

- Хост TailRemote **не пересобирается** и работает в штатном Direct Network режиме
  (порт 7444, токен). Все существующие функции (Tailscale, Remote Unlock,
  Direct Network, аудио, буфер обмена, передача файлов) остаются как есть.
- `relay/gateway.js` — HTTP-прокси и UDP-релей без зависимостей (только Node.js).
  На каждый WebRTC-сеанс он выделяет пару публичных UDP-портов и заменяет
  ICE-кандидаты в SDP:
  - из offer браузера (для ПК) → `<PUBLIC_IP>:portA`;
  - из answer хоста (для браузера) → `<PUBLIC_IP>:portB`.
- Шлюз не терминирует DTLS/SRTP и не транскодирует видео — только пересылает
  UDP-пакеты между двумя сокетами. Нагрузка на CPU сервера минимальна; трафик
  сеанса проходит через VPS.
- Видео/аудио/ввод идут через оригинальный TailRTC и оригинальный веб-вьюер.

## Файлы

| Файл | Назначение |
|---|---|
| `relay/gateway.js` | HTTP-прокси + UDP-релей + переписывание SDP |
| `relay/deploy/tailremote-relay.service` | systemd unit для шлюза |
| `relay/deploy/gateway.env.example` | переменные окружения шлюза |
| `relay/deploy/nginx-remote-fimdi.conf.example` | пример vhost nginx (HTTPS + Basic Auth + инъекция токена) |
| `relay/windows/install-tunnel.ps1` | настройка пользовательского SSH-туннеля и автозапуска на ПК |
| `relay/test/e2e-local.mjs` | e2e-проверка в headless Chrome (проверяет декодирование видео) |

## Текущее развёртывание (пример)

Сервер: `203.0.113.10` (пример; подставьте адрес своего VPS).

- Шлюз: `/opt/tailremote-relay/gateway.js`, сервис `tailremote-relay.service`,
  конфиг `/etc/default/tailremote-relay`, слушает `127.0.0.1:8787`.
- Nginx: `remote.example.com` → `127.0.0.1:8787`, Let's Encrypt сертификат,
  Basic Auth (`/etc/nginx/tailremote.htpasswd`), заголовок `Origin` для хоста
  переписывается в `http://$host`, токен Direct-режима выдаётся постоянной
  HttpOnly-cookie `tr_direct` на все ответы (включая deep links `/display/...`).
- UFW: `40000:40255/udp` (128 пар портов для сессий) и стандартные 80/443.
- ПК: TailRemote Direct Network на `0.0.0.0:7444`; пользовательский SSH-туннель
  `%LOCALAPPDATA%\TailRemoteRelay\tunnel.cmd` (исходящий `ssh -R 127.0.0.1:17444:127.0.0.1:7444`)
  с автозапуском через `HKCU\...\Run\TailRemoteRelayTunnel`.
  Ключ туннеля на сервере ограничен:
  `restrict,port-forwarding,permitlisten="127.0.0.1:17444",command="/bin/false"`.

## Установка шлюза на сервере

```bash
sudo mkdir -p /opt/tailremote-relay
sudo cp relay/gateway.js /opt/tailremote-relay/gateway.js
sudo cp relay/deploy/tailremote-relay.service /etc/systemd/system/
sudo cp relay/deploy/gateway.env.example /etc/default/tailremote-relay
# отредактируйте PUBLIC_IP и UPSTREAM_PORT при необходимости
sudo systemctl daemon-reload && sudo systemctl enable --now tailremote-relay
sudo ufw allow 40000:40255/udp comment 'TailRemote relay UDP'
```

Nginx-пример (`relay/deploy/nginx-remote-fimdi.conf.example`) рассчитан на уже
полученный сертификат Let's Encrypt и файл Basic Auth:

```bash
sudo certbot certonly --webroot -w /var/www/certbot -d remote.example.com --cert-name remote.example.com
sudo sh -c "openssl passwd -apr1 'ВАШ_ПАРОЛЬ' | sed 's/^/remote:/' > /etc/nginx/tailremote.htpasswd"
sudo chown root:www-data /etc/nginx/tailremote.htpasswd && sudo chmod 640 /etc/nginx/tailremote.htpasswd
# подставьте токен Direct-режима из `tailremote status` вместо <DIRECT_TOKEN>
sudo nginx -t && sudo systemctl reload nginx
```

## Настройка ПК

1. Включите Direct Network (если ещё не включён):
   ```powershell
   tailremote direct on
   tailremote status   # запомните token из URL
   ```
2. Создайте ключ туннеля и добавьте его публичную часть в
   `/root/.ssh/authorized_keys` на сервере с ограничениями:
   ```
   restrict,port-forwarding,permitlisten="127.0.0.1:17444",command="/bin/false" ssh-ed25519 AAAA... tailremote-relay-tunnel
   ```
3. Запустите `relay/windows/install-tunnel.ps1 -Server 203.0.113.10 -KeyPath <private_key>`
   (от имени обычного пользователя; UAC не нужен). Скрипт создаст `tunnel.cmd`,
   `run-hidden.vbs`, пропишет автозапуск в `HKCU\...\Run` и запустит туннель.
4. Проверка: `https://<домен>/` → Basic Auth → рабочий стол.

## Важные детали и безопасность

- **Пароль сайта** хранится только как APR1-хеш в `/etc/nginx/tailremote.htpasswd`.
  Сменить: повторить команду `openssl passwd -apr1` и перезагрузить nginx.
- **Токен Direct-режима** не виден в адресной строке браузера: nginx скрывает
  сессионную `Set-Cookie` хоста (`proxy_hide_header Set-Cookie`) и сам выставляет
  постоянную `tr_direct=...; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax; Secure`
  на каждый ответ, включая deep links вида `/display/DISPLAY1`. Без этого при
  открытии deep-link или после перезапуска браузера TailRemote показывал экран
  «Access token». При ротации (`tailremote direct rotate-token`) обновите токен
  в `add_header Set-Cookie` и `location = /` конфига nginx и перезагрузите nginx.
- Шлюз слушает только `127.0.0.1:8787`; наружу открыт только nginx 443 и диапазон
  UDP relay-портов. Relay-порты используются только при активном сеансе; пары портов
  выделяются из случайного места диапазона. Неактивные сессии закрываются через
  5 минут (`SESSION_IDLE_MS`).
- SSH-ключ туннеля ничего не может, кроме проброса `127.0.0.1:17444`; shell запрещён.
- Автозапуск туннеля в HKCU работает после входа пользователя в Windows. Для запуска
  до входа нужна задача SYSTEM (требует один UAC).
- Сам TailRemote Direct на ПК по-прежнему слушает `0.0.0.0:7444` (LAN/Tailscale);
  если не нужен прямой доступ по LAN, порт можно закрыть файрволом, оставив только
  `127.0.0.1` (через туннель всё равно работает).

## Проверка

```powershell
# локально (нужен запущенный шлюз и туннель):
$env:BASIC_AUTH='remote:ПАРОЛЬ'
node relay/test/e2e-local.mjs 'https://remote.example.com/' 15 shot.png
```

Скрипт откроет страницу в headless Chrome, дождётся `video.readyState >= 2`,
`videoWidth > 0` и выведет число декодированных кадров.

## Эксплуатация

```bash
journalctl -u tailremote-relay -f        # лог шлюза (регистрация host/viewer)
ss -tlnp | grep 17444                    # жив ли туннель
tail -f /var/log/nginx/error.log         # ошибки nginx
# на ПК:
type %LOCALAPPDATA%\TailRemoteRelay\tunnel.log
```

## Ограничения

- Это не SFU и не TURN: шлюз работает как пара UDP-портов на сессию и рассчитан на
  один активный сеанс/несколько одновременных (до `MAX_SESSIONS`, по умолчанию 16).
- Пропускная способность видео ограничена каналом VPS; задержка = ПК↔VPS + VPS↔телефон.
- При наличии Tailscale-соединения оно остаётся быстрее (прямой P2P), relay — удобный
  публичный запасной путь без VPN на телефоне.
- Перезапуск шлюза закрывает активные UDP-пары; браузер переподключается новым сеансом.
