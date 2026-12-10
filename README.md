# dsh-codex-hands

Половинка моста: **dsh на Linux — оркестратор, Codex на Windows — руки**.
dsh получает четыре MCP-инструмента и может запускать задачи Codex в любом
каталоге Windows, продолжать тред и убивать зависшие прогоны.

```
┌──────────────── Linux ────────────────┐        ┌──────────── Windows ────────────┐
│ dsh (web/headless)                    │  ssh   │ sshd                            │
│  └─ mcp-client: codex-hands ──────────┼───────▶│  codex-hands.cmd                │
│                                       │ stdio  │   └─ node server.mjs            │
│                                       │◀───────┼────── codex exec --json         │
└───────────────────────────────────────┘        └─────────────────────────────────┘
```

## Что нужно

- Linux: `dsh` 0.2.x на PATH, `ssh`, `node` ≥ 20, `DSH_HOME` выставлен.
- Windows: Windows 10/11, Node.js ≥ 20, Codex CLI установлен и залогинен
  (`codex --version` работает), права администратора для установки sshd.

## Установка

Обмен ключом идёт в три шага: Linux генерирует ключ и печатает публичную часть,
Windows её авторизует и печатает путь к своей обёртке, Linux эту обёртку прописывает.

```bash
# 1. Linux: создать ключ и напечатать публичную часть
./install/linux.sh --host 192.168.1.50 --user kyro --print-key
```

```powershell
# 2. Windows, PowerShell от администратора: включить sshd, авторизовать ключ,
#    поставить MCP-сервер и проверить его
.\install\windows.ps1 -LinuxPubKey 'ssh-ed25519 AAAA... dsh-codex-hands@linux'
```

Скрипт напечатает строку `--remote-cmd`. Подставьте её в третий шаг:

```bash
# 3. Linux: прописать MCP-сервер в профиль dsh и проверить ssh
./install/linux.sh --host 192.168.1.50 --user kyro \
  --remote-cmd 'C:\Users\kyro\AppData\Local\codex-hands\codex-hands.cmd' --check
```

Перезапустите dsh (или `/reload`) и проверьте, что появились инструменты
`mcp__codex-hands__codex_probe`, `..._codex_task`, `..._codex_job`, `..._codex_cancel`.

Если на Linux уже есть ключ, шаги 1 и 3 можно слить: `--print-key` нужен только
чтобы отдать ключ на Windows; путь по умолчанию `~/.ssh/id_ed25519_codex-hands`.

## Инструменты

| инструмент | что делает |
|---|---|
| `codex_probe` | версия Codex, node, платформа, рабочий каталог по умолчанию |
| `codex_task` | `codex exec` с промптом; `cwd` — абсолютный путь Windows; возвращает `answer`, `thread_id`, `job_id` |
| `codex_job` | опрос длинной задачи по `job_id` |
| `codex_cancel` | убить дерево процессов задачи |

`codex_task` блокируется на `wait_sec` (по умолчанию 25 с). Если задача не
успела — вернётся `state: "running"` и `job_id`; опрашивайте `codex_job`.
`resume_thread` с полученным `thread_id` продолжает тот же тред Codex.

Песочница по умолчанию — `workspace-write`; `bypass: true` передаёт
`--dangerously-bypass-approvals-and-sandbox` и снимает и песочницу, и аппрувы.

## Проверка без dsh

```bash
node bridge/server.mjs --selftest        # JSON: ok, codex_version, platform
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  | node bridge/server.mjs
```

## Как это устроено

- `bridge/core.mjs` — MCP stdio-сервер (JSON-RPC 2.0 построчно) и менеджер
  дочерних процессов: лимит параллельных задач, таймауты, убийство группы
  процессов, хвосты stdout/stderr.
- `bridge/server.mjs` — разбор `codex exec --json`
  (`thread.started`, `item.completed.agent_message`, `turn.failed`), финальный
  ответ берётся из `--output-last-message`. Промпт уходит в stdin (`codex exec ... -`),
  поэтому пользовательский текст не попадает в argv: на Windows обёртка `codex.cmd`
  запускается через шелл и не может исказить команду.
- `install/linux.sh` — ключ, блок `- insert:` в `cordis.patch.yml`, проверка
  через `dsh --dump-config`; при провале профиль восстанавливается из бэкапа.
- `install/windows.ps1` — OpenSSH Server, `administrators_authorized_keys`
  (или пользовательский файл), копия сервера в `%LOCALAPPDATA%\codex-hands`,
  обёртка `.cmd`, selftest.

## Частые проблемы

- `dsh --dump-config` не видит `mcp-codex-hands` → профиль не тот: укажите
  `--profile headless`, если web-профиля нет.
- selftest на Linux падает с `Permission denied (publickey)` → ключ не попал в
  `authorized_keys`; на Windows при подключении под администратором sshd читает
  `%ProgramData%\ssh\administrators_authorized_keys`, а не пользовательский файл.
- `codex` не найден в неинтерактивной сессии → обёртка использует абсолютный
  путь к `node.exe`, но `codex` ищется по PATH процесса; проверьте
  `where codex` в обычной консоли.
- Таймаут MCP-клиента dsh — `toolCallTimeoutMs: 3600000` уже прописан;
  после правки профиля нужен перезапуск dsh.

## Удаление

```bash
./install/linux.sh --uninstall
```

На Windows: удалить `%LOCALAPPDATA%\codex-hands` и ключ, при необходимости
остановить `sshd`. Ключ из `authorized_keys` убрать вручную.

## Тесты

```bash
node test/mcp.mjs                      # MCP-хендшейк, задача, resume, cancel
DSH_HOME=... bash test/install-config.sh  # вставка/идемпотентность/uninstall
```
