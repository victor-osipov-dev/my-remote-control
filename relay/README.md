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
| `relay/windows/install-tunnel.ps1` | настройка пользовательского SSH-туннеля и автозапуска на ПК (HKCU Run) |
| `relay/windows/install-tunnel-system.ps1` | настройка SYSTEM-задачи автозапуска туннеля до входа в Windows (запуск от администратора) |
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
- Второй ПК в текущей схеме: `https://remote.fimdi.ru:8447` → nginx →
  gateway2 `127.0.0.1:8788` → туннель `127.0.0.1:17445` → ПК:7444;
  UDP-релей `40256–40511`, сервис `tailremote-relay-2.service`.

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

## Несколько ПК на одном сервере (каждый на своём порту)

Один VPS может обслуживать несколько ПК. У каждого экземпляра — свой HTTP-порт шлюза,
свой порт reverse-туннеля, свой диапазон UDP-портов и свой HTTPS-порт nginx.
На каждом HTTPS-порту nginx подставляет свой `tr_direct` и принудительно передаёт
нужный `Cookie` апстриму (`proxy_set_header Cookie "tr_direct=..."`), поэтому
cookie разных ПК в одном браузере не конфликтуют.

Важно: `proxy_set_header Cookie` должен быть в **каждом** server-блоке, включая
основной `remote-fimdi.conf` на 443, а не только во втором. Иначе при переходе
между вкладками браузер перезаписывает общий для хоста `tr_direct` (куки не
разделяются по портам), и основной ПК начинает отвечать `401` и просить пароль.

| | ПК №1 | ПК №2 (пример) |
|---|---|---|
| HTTPS (nginx) | `443` | `8447` |
| HTTP-шлюз (`127.0.0.1`) | `8787` | `8788` |
| Порт туннеля на сервере | `17444` | `17445` |
| UDP-релей | `40000–40255` | `40256–40511` |
| systemd-сервис | `tailremote-relay.service` | `tailremote-relay-2.service` |
| Конфиг nginx | `remote-fimdi.conf` | `remote-fimdi-2.conf` |

### Сервер: второй экземпляр шлюза

1. Скопируйте `relay/gateway.js` в `/opt/tailremote-relay2/gateway.js`.
2. Создайте `/etc/default/tailremote-relay-2`:

   ```ini
   LISTEN_HOST=127.0.0.1
   LISTEN_PORT=8788
   UPSTREAM_HOST=127.0.0.1
   UPSTREAM_PORT=17445
   PUBLIC_IP=<IP_СЕРВЕРА>
   RELAY_BIND_IP=0.0.0.0
   RELAY_PORT_START=40256
   RELAY_PORT_COUNT=256
   SESSION_IDLE_MS=300000
   MAX_SESSIONS=16
   DEBUG=0
   ```

3. Создайте `/etc/systemd/system/tailremote-relay-2.service` — копию
   `relay/deploy/tailremote-relay.service` с `ExecStart=/usr/bin/node /opt/tailremote-relay2/gateway.js`
   и `EnvironmentFile=/etc/default/tailremote-relay-2`, затем:

   ```bash
   systemctl daemon-reload && systemctl enable --now tailremote-relay-2
   ```

4. Откройте порты (диапазоны не должны пересекаться с другими экземплярами):

   ```bash
   ufw allow 8447/tcp comment 'TailRemote relay 2 HTTPS'
   ufw allow 40256:40511/udp comment 'TailRemote relay 2 UDP'
   ```

5. Добавьте в `/root/.ssh/authorized_keys` отдельный ключ туннеля, ограниченный
   только своим портом:

   ```text
   restrict,port-forwarding,permitlisten="127.0.0.1:17445",command="/bin/false" ssh-ed25519 AAAA... tailremote-relay-tunnel-2
   ```

6. Nginx: скопируйте `remote-fimdi.conf` в `remote-fimdi-2.conf` и замените:
   - `listen 443 ssl` / `listen [::]:443 ssl` → `listen 8447 ssl` / `listen [::]:8447 ssl`
     (server на 80 для второго порта не нужен);
   - `proxy_pass http://127.0.0.1:8787` → `http://127.0.0.1:8788` (в обоих `location`);
   - токен в `add_header Set-Cookie` и в `location = /` (`?token=...`);
   - убедитесь, что в server-блоке есть `proxy_set_header Cookie "tr_direct=<DIRECT_TOKEN>";`
     (и в основном `remote-fimdi.conf` на 443 тоже — со своим токеном);
   - при желании отдельный `ssl_session_cache shared:tailremote_ssl_2:10m;`.

   Включите сайт:

   ```bash
   ln -sfn /etc/nginx/sites-available/remote-fimdi-2.conf /etc/nginx/sites-enabled/remote-fimdi-2.conf
   nginx -t && systemctl reload nginx
   ```

### ПК: служба TailRemote (SYSTEM, автозапуск)

Установщик с `/VERYSILENT` без дополнительных ключей не ставит службу Remote Unlock,
а запускает обычный tray-хост. Чтобы хост работал как системная служба и переживал
перезагрузку/экран блокировки, запустите от имени администратора:

```powershell
Start-Process "C:\Program Files\TailRemote\TailRemote.exe" -ArgumentList "--install-service"
Start-Sleep -Seconds 3
Get-Service TailRemote
sc.exe qc TailRemote   # START_TYPE : 2 AUTO_START, SERVICE_START_NAME : LocalSystem
```

(Альтернатива: установщик с ключом `--remote-unlock`.) Служба сама запускает
`TailRemote.exe --host` в активной консольной сессии и при необходимости добавляет
правила firewall. Настройки Direct Network лежат в `C:\ProgramData\TailRemote\settings.json`
(общие для пользователя и SYSTEM):

```powershell
tailremote direct on --port 7444
tailremote status   # token из URL понадобится для nginx на сервере
```

### ПК: SYSTEM-задача для SSH-туннеля

Сгенерируйте ключ и добавьте его публичную часть в `authorized_keys` на сервере (см. выше):

```powershell
ssh-keygen -t ed25519 -N '""' -C tailremote-relay-tunnel-2 -f C:\path\tunnel_key
```

Подготовьте `known_hosts` (на Windows `ssh-keyscan` может отсутствовать — тогда возьмите
`/etc/ssh/ssh_host_rsa_key.pub` на сервере; для стандартного порта 22 строка должна быть
без скобок: `<IP> ssh-rsa AAAA...`). Затем в PowerShell от администратора:

```powershell
.\relay\windows\install-tunnel-system.ps1 -KeyPath C:\path\tunnel_key -Server <IP> -RemoteBindPort 17445 -KnownHostsFile C:\path\known_hosts
```

Скрипт кладёт ключ, `known_hosts` и `tunnel.cmd` в `C:\ProgramData\TailRemoteRelay`,
назначает ключу владельца `SYSTEM` и ACL только `SYSTEM:F` (иначе OpenSSH под SYSTEM
отклоняет ключ как «too open»), регистрирует задачу `TailRemoteRelayTunnel`
(запуск от `SYSTEM` при старте системы с задержкой 15 с, перезапуск при сбое)
и сразу запускает её.

Проверка:

```powershell
tailremote status
# на сервере:
ss -tlnp | grep -E "17445|8788|8447"
curl -s -H "Host: remote.fimdi.ru" -H "Cookie: tr_direct=<TOKEN>" -H "Origin: http://remote.fimdi.ru" http://127.0.0.1:8788/api/status
curl -sk -o /dev/null -w "%{http_code}\n" https://remote.fimdi.ru:8447/   # 401 без Basic Auth
```

Открывать: `https://<домен>:<HTTPS-порт>/` → Basic Auth из `/etc/nginx/tailremote.htpasswd`.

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
