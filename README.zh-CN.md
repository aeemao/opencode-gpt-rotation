![opencode-gpt-rotation](assets/rotation.svg)

[English](README.md) · [Русский](README.ru.md) · [Español](README.es.md) · **简体中文**

# opencode-gpt-rotation

一个 OpenCode V2 插件：当 OpenAI 明确报告 ChatGPT 额度耗尽时，把全局激活的 OpenAI OAuth 配置文件切换到下一个，并对被中断的工作做一次尽力而为的续做尝试。

OpenCode V2 · [MIT](LICENSE)

快速链接：[快速开始](#quick-start) · [使用](#usage) · [统计](#stats) · [面板](#dashboard) · [故障排查](#troubleshooting) · [常见问题](#faq)

仓库：<https://github.com/aeemao/opencode-gpt-rotation>

<a id="quick-start"></a>
## 快速开始

需要：

- OpenCode V2（带本地服务器的桌面应用，或 CLI）；
- 两个或更多已连接的 OpenAI OAuth 配置文件。API key 配置文件、登录失败的配置文件和需要重新登录的配置文件都不参与轮换。

> [!WARNING]
> 如果以前装过 `openai-oauth-rotation`，请先升级，再安装。不要把两个版本同时放在 `~/.config/opencode/plugins/`：它们共用内部锁键，彼此并不隔离，会对同一个额度错误触发两次。操作顺序见[从 openai-oauth-rotation 升级](#upgrade)。

```bash
git clone https://github.com/aeemao/opencode-gpt-rotation.git
mkdir -p ~/.config/opencode/plugins
cp -R opencode-gpt-rotation/plugins/opencode-gpt-rotation ~/.config/opencode/plugins/
```

只需安装 `plugins/opencode-gpt-rotation` 这个子目录：仓库里的其余内容都是源码、测试和文档。不需要写入 `opencode.json`，`~/.config/opencode/plugins/` 下的全局插件会被自动加载。

如果 OpenCode 已经在运行，它通常会自动重载插件。如果没有，请在 OpenCode 中执行 `/reload`。不需要重启应用。

插件依赖 OpenCode V2 的内部 API 和事件，因此在其他版本上不保证行为一致。

<a id="upgrade"></a>
## 从 openai-oauth-rotation 升级

规则只有一条：插件目录里不能留下任何一份旧版本。

1. 按标识符而不是目录名查找旧插件。旧版本声明 `id: 'openai-oauth-rotation'`，本版本声明 `id: 'opencode-gpt-rotation'`；手动改过名的目录仍然是旧版本。

```bash
grep -rl "id: 'openai-oauth-rotation'" ~/.config/opencode/plugins
```

2. 把找到的目录移出发现范围——移到 `~/.config/opencode/plugins/` 之外：

```bash
mkdir -p ~/Desktop/opencode-plugins-old
mv ~/.config/opencode/plugins/openai-oauth-rotation ~/Desktop/opencode-plugins-old/
```

如果第 1 步找到的是别的路径，把它代入 `mv` 命令。

3. 安装新版本，并确认发现范围内不再有旧版本：

```bash
cp -R opencode-gpt-rotation/plugins/opencode-gpt-rotation ~/.config/opencode/plugins/
grep -rl "id: 'openai-oauth-rotation'" ~/.config/opencode/plugins
```

第二个 `grep` 应该没有任何输出。然后执行 `/reload`。`~/Library/Logs/OpenCodeRotation/` 目录由两个版本共用：日志和统计会保留，配置文件编号也不会改变。

<a id="usage"></a>
## 使用

插件只针对 `openai` 提供方响应明确的额度证据：`provider.chatgpt-limit` 或 `provider.chatgpt-workspace-limit` 这类精确的额度错误，以及 `provider.auth` 且同一错误中嵌套的 `needs_auth` 与当前配置文件匹配、快照仍然新鲜的情况；另外只接受一份固定的受支持错误码清单。普通 429、地域限制、网络故障和 5xx 都不触发切换，一律停止。切换用内置的激活 API 改变已连接配置文件的激活状态：不读取令牌，也不需要重新登录；只有在新配置文件被确认激活之后，才通过 `osascript` 显示通知（如可用）。

遇到这类错误时，插件会：

1. 确定发生故障的配置文件，并确认它仍然处于激活状态；
2. 从当前配置文件之后严格开始、按环选择下一个合适的配置文件，跳过本链条中已耗尽额度的配置文件；
3. 记录选择结果，激活该配置文件，并校验激活的确实是它；
4. 在日志中写入确认记录，然后发起续做尝试。

一次连续故障可以压缩成三行：

```text
#1 报额度错误   → 跳过 #1，#2 激活并校验   → quota activated from=#1 to=#2 verified=#2
#2 继续报错     → #1 在本次链条中已耗尽，#3 激活 → quota activated from=#2 to=#3 verified=#3
链条内再无合适配置文件 → 停止切换，不再重试
```

遍历顺序由面板中的固定编号决定：按编号升序、成环、从当前配置文件之后严格开始，因此无论 OpenCode 以什么顺序返回连接列表，配置文件都保持自己的位置。编号尚不可知的配置文件排在已编号的之后，按各自标识符的编码顺序。如果编号不可用，或投影不正确（长度不对、重复、不是整数），整个顺序会被丢弃，遍历改用同样的确定性标识符顺序。顺序每次切换只计算一次，没有随机性，当前配置文件也不会被再次选中。

在一次连续的故障链条中，每个配置文件最多被尝试一次，一轮遍历内的耗尽标记也只写一次。当链条中没有合适的配置文件时，切换停止。链条记忆会在以下情况下重置：在当前配置文件上确认了一次成功步骤之后、用户手动切换配置文件之后，以及最后一次切换之后 120 秒——此后所有合适的配置文件重新可用。两次切换之间的最小间隔是 60 秒；例外是刚刚在切换后被确认的配置文件上又出现的错误，否则链条无法继续。

连接列表中出现重复标识符、API 返回不完整或无法解释时，按「不允许切换」处理：插件宁愿不切换，也不愿选错。

### 会话恢复与 Goal 恢复

续做只在没有分叉的根会话中进行，且使用相同的 agent 和相同的模型，并且仅当最后一条消息正是那个失败的助手回答（带错误）、其前面是原始的用户消息时才执行。

1. 先检查 goal。如果它正是由于这次故障被暂停（原因 `The session failed: …` 或 `The goal stopped after an error`），则调用 `/goal resume`。
2. 否则，在故障发生至少 500 毫秒之后、5 秒之内，向队列发送一条可见消息（俄语原文：«Продолжи незавершённый ответ в рамках исходного запроса. Не повторяй уже выполненные действия.»），意思是：请在原始请求范围内继续未完成的回答，不要重复已经执行过的操作。

尝试只有一次：发送之前就已登记，发送失败时不重试，也没有备用路径。等待会在以下情况下取消：出现新的输入或会话中有新的活动、配置文件发生切换、以及 5 秒超时。这是 best-effort 恢复：原始请求不会重新开始，也无法保证已经执行过的工具不会再次执行——模型可能重复某个动作，因此结果需要自行检查。

### 全局影响

- 切换会改变全局激活的 OpenAI 配置文件：新配置文件在其他会话中同样生效，包括已经打开的会话。
- 用户手动切换配置文件会重置链条，并在统计中记为一次手动切换。
- 插件不会修改 `opencode.json` 或其他 OpenCode 文件；`/reload` 会在不重启应用的情况下重载插件。

<a id="configuration"></a>
## 配置

没有需要填写的配置项：插件不读也不写 `opencode.json`，只要 `~/.config/opencode/plugins/` 下有 `plugins/opencode-gpt-rotation` 目录就会被加载。下面的值固定写在插件里，不可在配置中调整。

| 行为 | 固定值 |
|---|---|
| 两次切换之间的最小间隔 | 60 秒 |
| 最后一次切换之后链条记忆保持的时间 | 120 秒 |
| 续做消息的发送窗口 | 故障后 500 毫秒至 5 秒 |
| `rotation.log` 轮转阈值 | 256 KiB，轮转为 `rotation.log.1` |
| `usage.html` 刷新间隔 | 10 秒 |
| `dashboard-launch.html` 打开的面板刷新间隔 | 2 秒，只在页面可见时 |
| 日志目录与文件权限 | 目录 `0700`，文件 `0600` |

### 卸载

```bash
rm -rf ~/.config/opencode/plugins/opencode-gpt-rotation
```

然后执行 `/reload`。`~/Library/Logs/OpenCodeRotation/` 中的文件会保留，可以手动删除。

<a id="stats"></a>
## 统计

这些文件都写在 `~/Library/Logs/OpenCodeRotation/`，但不会同时出现：

| 文件 | 内容 | 何时创建 |
|---|---|---|
| `usage.json` | 本地统计 | 插件首次运行时 |
| `usage.html` | 静态汇总面板，每 10 秒重新读取文件 | 同上 |
| `error-history.json` | 最近 100 条错误记录 | 第一条错误被记录时 |
| `dashboard-launch.html` | 永久书签：同一文件在每次服务器启动时重写为当前临时回环端口和新的内部凭据 | 面板运行时（每次服务器启动） |
| `rotation.log` | 确认的切换和拒绝切换的原因；超过 256 KiB 轮转为 `rotation.log.1` | 第一条事件被写入时，因此在第一次切换或拒绝之前可能不存在 |

```bash
open ~/Library/Logs/OpenCodeRotation/usage.html
tail -n 20 ~/Library/Logs/OpenCodeRotation/rotation.log
```

示例行：

```text
2026-01-01T10:00:00.000Z quota activated from=#1 to=#2 verified=#2
2026-01-01T10:00:30.000Z quota suppressed reason=cooldown
```

一行里只有时间、结果词和配置文件编号。`reason=` 的取值为轮换的结果和拒绝的原因：`cooldown`、`busy`、`stale`、`unavailable`、`failed`、`ignored`、`retired`、`quarantine`、`ambiguous`、`unmatched*`。

统计是基于 OpenCode 事件的估算，不是 OpenAI 的账单数据。`usage.html` 显示当前激活的配置文件、请求数与错误数、令牌数据的覆盖情况、切换历史，以及未能归到具体配置文件的请求计数。它在本地打开，不使用 JavaScript 和外部资源；它的计数在下一次状态写入时更新。交互式面板见下一节。

<a id="dashboard"></a>
## 面板

`dashboard-launch.html` 是绑在 `localhost` 上的永久书签，不是一次性文件：同一文件在每次服务器启动时被重写为当前临时端口和新的内部凭据，因此可以反复打开——它不会在 60 秒后过期，也不会在交换过程中被消耗。服务器重启后同一书签仍然可用，因为文件已经更新，而旧进程的令牌会被拒绝；正常停止后留下的则是一个不含令牌的静止页面，可以长期保留并复用。打开面板需要两项环境变量，且两者都必须在 OpenCode 服务器启动之前以字面量 `1` 存在于服务器进程的环境里；它们是面板本身的开关，不是旧版补丁的别名或遗留开关。只在启动面板的浏览器里设置无效：

```bash
OPENAI_OAUTH_PATCHES=1 OPENAI_OAUTH_DASHBOARD=1 opencode
```

面板的行为：

- 有页头，列出当前激活的配置文件、连接总数与事件计数。
- 主题跟随系统：系统处于深色模式时自动使用深色主题，没有手动开关。
- 列出全部配置文件，而不只是当前链条中仍然可用的那些。
- 事件列表每页 10 条。
- 只显示安全标签加 `#N` 编号，不出现标识符、邮箱或令牌。
- 读取 `error-history.json` 中最新的 100 条错误。
- 每 2 秒刷新一次，且只在页面可见时刷新；`usage.html` 仍是固定的 10 秒。
- 启动页只接受 `localhost` 上的 `Host`/`Origin`、`fetch` 与 `JSON` 请求；这些限制没有改变。
- 同一书签可多次打开，不会在 60 秒后过期，也不会在交换过程中被消耗。
- 启用后，本地监听器和启动页一直可用，直到插件停止。
- 在可见标签页中成功刷新会让该会话保持存活；15 分钟没有活动只让这一个会话过期，监听器继续运行。
- 会话结束后重新打开 `dashboard-launch.html` 即可重新连上：文件在每次启动时已更新，旧进程的令牌会被拒绝。
- 可以手动切换配置文件，并按[使用](#usage)中的同一套规则，对符合条件的单个会话做一次可选的续做——单条聊天或 Goal，最多一次。
- 界面默认使用英语，页头提供 EN/RU 切换。面板中不出现 macOS 品牌标识。

语言与 `automaticTraversal` 一起保存在私有的 `preferences.json` 中，默认值为 `en`、`true`：

```json
{"language":"en"|"ru","automaticTraversal":true|false}
```

存储无效或不安全时，自动化按关闭处理（fail closed）。`usage.html` 为英语、`usage.ru.html` 为俄语的静态报告，两者都不使用脚本；语言链接只影响该报告本身，不改变全局设置。

写操作只有两个本地接口，与面板共用同一套 loopback bearer 和 `Origin` 防护，不续期会话，首选项也不会切换配置文件：

| 接口 | 请求体 | 说明 |
|---|---|---|
| `POST /preferences` | 每次仅一个字段：`language` 或 `automaticTraversal` | 保存首选项 |
| `POST /next` | `{revision, resume}` | 切换配置文件，可选续写 |

- Automatically switch profiles 关闭后，插件在符合条件且已确认的配额错误与 `provider.auth` 账户错误上停止自动轮换，但仍会记录并保留唯一一处可恢复的中断；手动切换仍然可用。
- Next working profile 在不带 `resume` 时按顺序循环激活下一个可用的 OAuth 配置文件：不发送测试请求，未经验证的配额按未验证显示。
- `resume: true` 只在存在唯一一个未过期的可恢复中断时切换并继续。只有该续写请求随后独立确认的配额或账户错误才会继续遍历，并仍受原绝对期限和初始冻结的可用集合限制，每个配置文件至多一次。成功、拒绝、耗尽、新输入、无关切换、模式或所有者变化都会取消续写，且永远不会重新开启自动模式。
- 触发排除的配置文件固定排除 30 分钟；较早的到期时间不会被延长。

面板的已知限制：`model.request` 事件不含用户消息的 id 与文本，因此后续归属只覆盖已准入恢复之后的单个下一个同会话、同代理、同模型的 primary 请求。仅在手动有界遍历中跟踪 goal 续做请求的归属链不受支持；`/goal resume` 本身的行为保持不变，并未移除。对未导入分支的处理为可选功能。

<a id="privacy"></a>
## 隐私

- 令牌、邮箱地址、账号标识和对话内容都不会被复制或保存。
- 在 `usage.json` 中，配置文件以标识符加随机盐的 SHA-256 形式存储；盐就在同一个文件里。在日志、面板、通知和切换历史中只出现配置文件编号。
- 续做消息的标识符是由会话和消息计算出的哈希；对话内容不会进入该哈希。
- `~/Library/Logs/OpenCodeRotation/` 目录以 `0700` 权限创建，文件为 `0600`。`usage.json` 和 `usage.html` 通过临时文件原子写入；日志只做追加，没有原子重写。
- 插件不发送遥测，也不发起网络请求，除对本地 OpenCode API 的常规调用之外。通知通过 `osascript` 输出，不联网。
- 关于续做回答需要单独说明：它是一次普通的 OpenCode 请求，因此已有的对话上下文可能会在新的激活账号下被发送给提供方。这是切换配置文件的后果，而不是插件额外发送了数据。

日志行不含个人数据，因此可以附在问题报告里——但发布前请先自行检查。

<a id="troubleshooting"></a>
## 故障排查

从日志开始：不切换的原因已经写在那里。

```bash
tail -n 40 ~/Library/Logs/OpenCodeRotation/rotation.log
grep -c 'quota activated' ~/Library/Logs/OpenCodeRotation/rotation.log
grep 'reason=' ~/Library/Logs/OpenCodeRotation/rotation.log | tail -n 20
```

| 日志中的原因 | 含义 | 该做什么 |
|---|---|---|
| `reason=cooldown` | 距上次切换不足 60 秒，或错误不是来自刚刚确认的配置文件 | 等满 60 秒再重试 |
| `reason=stale` | 错误快照已过期（超过 120 秒），或配置文件已被切换 | 无需等待，重试请求即可 |
| `reason=unavailable` | 连接列表或激活的配置文件读不到，或者没有合适的配置文件 | 检查已连接的 OAuth 配置文件，确认至少有两个 |
| `reason=ambiguous`、`reason=unmatched*`、`reason=retired`、`reason=quarantine` | 无法把 OpenCode 事件与某个请求唯一对应 | 插件放弃切换；这是防止选错配置文件的保守行为 |
| 完全没有日志行 | 插件没有被加载，或还没有发生过任何事件 | 确认目录位于 `~/.config/opencode/plugins/`，旧的 `openai-oauth-rotation` 已从那里移除，然后执行 `/reload` |

<a id="faq"></a>
## 常见问题

<details>
<summary>任何 429 或网络错误都会触发切换吗？</summary>

不会。只有两类证据符合条件：`openai` 提供方的精确额度错误（`provider.chatgpt-limit`、`provider.chatgpt-workspace-limit`），或 `provider.auth` 且同一错误中嵌套的 `needs_auth` 与当前配置文件匹配且快照新鲜；此外只有一份固定的受支持错误码清单。普通 429、地域限制、超时、网络故障和 5xx 不会触发切换，轮换就此停止。

</details>

<details>
<summary>插件能绕过 ChatGPT 的额度限制吗？</summary>

不能。它不会提高配额，也不会创建账号；它只是在 OpenAI 明确报告额度耗尽时，把工作转移到另一个已连接的 OAuth 配置文件上。

</details>

<details>
<summary>下一个账号如何选择？</summary>

依据面板中的固定编号：按编号升序、成环、从当前配置文件之后严格开始，并跳过当前链条中已耗尽额度的配置文件。没有已知编号的配置文件按标识符顺序排在已编号的之后；如果编号不可用，整个遍历都使用同样的标识符顺序。连接列表的顺序不影响它，也没有随机性。

</details>

<details>
<summary>为什么切换之后没有续做回答？</summary>

续做是 best-effort，最多发送一次。如果会话仍然繁忙，日志中会出现 `recovery reason=waiting-idle`：插件等待空闲，并在 5 秒内重新检查会话，之后写入 `recovery reason=expired` 并停止尝试。`recovery reason=goal-returned` 和 `recovery reason=prompt-returned` 只表示 `/goal resume` 或消息发送调用返回时没有报错；它们不能证明模型真的继续了工作。部分完成的回答和之前的助手步骤不会妨碍续做——重要的是最后一条消息仍是那个失败的助手回答。新的输入、切换配置文件或发生变化的历史都会取消这次尝试。

</details>

<details>
<summary>工具会不会被执行两次？</summary>

会。插件不重新开始原始请求，而是请模型从当前状态继续；「恰好执行一次」没有可靠保证，因此请检查结果。

</details>

<details>
<summary>为什么日志和面板中的配置文件编号可能不一致？</summary>

日志和通知打印的是切换瞬间该配置文件在连接列表中的位置，而遍历和面板使用固定编号——这是两个不同的量。查看切换历史更方便看面板：在那里可以看出哪个编号对应哪个配置文件。

</details>

<details>
<summary>日志、统计和面板保存在哪里？</summary>

在 `~/Library/Logs/OpenCodeRotation/`：`rotation.log`（轮转后为 `rotation.log.1`）、`usage.json`、`usage.html`、`error-history.json`。`dashboard-launch.html` 是面板的永久书签：同一文件在每次服务器启动时重写为当前临时端口，可重复打开，会话结束后仍可用它重新连接；正常停止后只剩一个不含令牌的静止页面。面板要求 `OPENAI_OAUTH_PATCHES=1` 和 `OPENAI_OAUTH_DASHBOARD=1` 两项都以字面量 `1` 在服务器启动前设置好——它们是面板自身的开关，不是旧版补丁的遗留开关。卸载插件后其余文件仍然保留。

</details>

<details>
<summary>需要在 opencode.json 里写什么吗？</summary>

不需要。只要 `~/.config/opencode/plugins/` 下有 `plugins/opencode-gpt-rotation` 目录即可；如果插件没有被加载，请执行 `/reload`。

</details>

<a id="contributing"></a>
## 贡献

在仓库根目录执行测试：

```bash
node --experimental-strip-types --test tests/opencode-gpt-rotation*.test.ts
```

需要 Node 22.15 或 22.x 分支上更新的版本，或者 24 及以上：否则 `--experimental-strip-types` 无法工作。测试运行内置的 test runner，不访问网络和账号。

<a id="support"></a>
## 支持作者

可选。如果这个插件对你有帮助，可以发送 Toncoin（TON），网络为 The Open Network，地址为：

```text
UQC549GT-pEud4eCAzaTPB9mGKye1A5A2gnlNEHSIe3KN1RS
```

<a id="license"></a>
## 许可证

MIT，Copyright (c) 2026 aeemao。完整文本见 [MIT](LICENSE) 文件。