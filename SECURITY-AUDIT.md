# 安全与隐私审计：codeDDW/super-checkin

- 对象：<https://github.com/codeDDW/super-checkin>，commit `b59e68c`（浅克隆，只审了最新一次提交的源码；`__pycache__` 以外的运行产物未审）
- 审计方式：人工通读 `server.py`、`providers.py`、`tasks.py`、`travel.py`、`scheduler.py`、`checkin.py`、`tools/qoder_extract.py`、`docker-compose.yml`、`index.html`；**只读，没有运行它的签到逻辑**
- 日期：2026-12-04

## 结论

**没有发现数据外泄、后门或恶意行为。** 所有外联只指向三个平台的官方接口域名，没有统计 SDK、没有 CDN、没有 webhook、没有遥测；页面对 token 做了脱敏；`.gitignore` 排除了三个凭证缓存文件。

但它是一个「**把你的登录凭证从别的软件里翻出来**」的工具，本身的安全边界很薄。下面是实际会踩到的风险，按严重程度排序。

## 实际风险

### 1. Docker 部署会把无认证的面板暴露到局域网（中）

`docker-compose.yml` L8-9：

```yaml
ports:
  - "8765:8765"                  # 宿主机访问 http://127.0.0.1:8765
```

Docker 会把它绑到 `0.0.0.0:8765`，同一 Wi-Fi 下任何人都能打开面板、读到脱敏后的账号信息、点签到、改凭证。而上游 README L55 写的是「服务默认只监听 `127.0.0.1`」——**对 Docker 方式不成立**。应改为 `"127.0.0.1:8765:8765"`。

### 2. 服务无认证，且 Host 校验可以绕过（中）

`server.py` L30-35、L65-66：只靠 `Host` 头是否在 `ALLOWED_HOSTS`（127.0.0.1 / localhost / [::1]）里来防 DNS rebinding，没有任何口令。`curl -H "Host: 127.0.0.1:8765" http://局域网IP:8765/api/credential` 即可绕过——配合上一条，局域网内任何设备都能完整操作。

### 3. 不校验 Content-Type / Origin，可被跨站 POST（中）

`server.py` L95 直接 `json.loads(self.rfile.read(length))`，不看 `Content-Type`，也没有 `Origin` / CSRF token 校验。浏览器允许跨站发 `text/plain` 的简单请求，所以你访问任意恶意网页时，该网页可以（在你的机器上）向 `http://127.0.0.1:8765/api/credential` POST 一段 JSON：**覆盖你的凭证为攻击者的账号**，或触发签到。配合「从日志里扫 JWT」的逻辑，后果不止于骚扰。

### 4. 明文凭证缓存（中）

`providers.py` L71 `~/.super-checkin-credentials.json`、L145 `~/.workbuddy-token-cache.json`、L595 `~/.qoder-cn-jobtoken.json`：token 以**明文 JSON** 落在 home 目录。虽然做了 `chmod 0600`（L97 / L108 / L226 / L709），但 **Windows 上 `chmod` 基本无效**，文件对同一台机器上的所有进程可读；任何备份、同步盘（OneDrive / iCloud Drive 把 home 目录纳管时）都可能把它带走。

### 5. 扫描客户端日志与 IDE 会话历史找 JWT（中，隐私面最广的一条）

`providers.py` L139-143、L235-246：会 `rglob` 整个 `CodeBuddyExtension/Logs` 目录（单文件 ≤ 20 MB），并按 `CodeBuddyExtension/Data/{uid}/CodeBuddyIDE/*/history/**/*.json` 去 **读取 CodeBuddy IDE 的对话历史**，用正则从里面捞 JWT。Docker 方式直接把整个 `~/Library/Application Support/CodeBuddyExtension` 挂进容器（`docker-compose.yml` L24、L63）。也就是说：你的 IDE 聊天记录会被这个脚本读一遍——即使它只找 token，这个行为本身应该让你知道。

### 6. `tools/qoder_extract.py` 开 CDP 调试端口（低-中）

L59 `PORT = 9229`：会以 `--remote-debugging-port=9229` 启动 Qoder，用 CDP 调 `safeStorage.decryptString()` 解 `auth.v1.dat`。调试端口在本机**无认证**，开着的期间任何本机进程都能连上去读该 Electron 应用的全部会话。用完请立刻关掉。

### 7. 错误串与日志可能带出敏感信息（低）

各处 `message` 把上游原始响应片段拼进去（可能含设备 ID、账号 ID）；`scheduler.py` 用 `print` 输出到 stdout，launchd 方式下会落到日志文件。

### 不是问题、但常被误会的点

- `index.html` 没有外链脚本 / 字体 / 图片，样式全是内联，不存在「统计脚本」
- 平台接口全部走 HTTPS 官方域名，没有经过任何第三方中转
- TRAE 的 `storage.json` AES 信封解密（`providers.py` 的 `_trae_decrypt`）只在本地做，密钥材料是客户端里写死的常量——这是「你能读自己的 token」，不是泄露

## Cloudflare 版（本仓库）如何处理这些

| 上游风险 | 本版做法 |
| --- | --- |
| 无认证 | `ACCESS_PASSWORD` 口令登录；会话 = HMAC-SHA256 签名时间戳，`HttpOnly / Secure / SameSite=Strict`，7 天；退出登录递增服务端代数，所有旧 Cookie 立即失效；同 IP 15 分钟 5 次失败即限速（KV 只存 IP 的 SHA-256 前缀） |
| 绑 0.0.0.0 | 不存在「监听地址」概念：只有你 Cloudflare 账号下的 Worker URL；演示模式（无口令 / 无 KV）对所有 POST 只返回假数据 |
| Host 校验可绕过 | 由 Cloudflare 边缘路由，不依赖 Host 头 |
| 跨站 POST / 无 CSRF | 只接受 `Content-Type: application/json`（415 否则）；`Sec-Fetch-Site` 非 same-origin/none 或 `Origin` 不匹配 → 403；不返回任何 CORS 头；`OPTIONS` 403；`SameSite=Strict` |
| 明文缓存 | token 用 WebCrypto AES-GCM（随机 12 字节 IV）加密后写入 KV；密钥 = SHA-256(`TOKEN_KEY` \|\| `ACCESS_PASSWORD`)，只存在于 Worker Secret；所有 API 响应在序列化层统一经 `redactDeep`、日志经 `redact`，把 JWT 与 `pt-` / `jt-` / `dt-` / `drt-` 令牌替换为 `[REDACTED]`；账号字段经 `accountView` 脱敏（uid / user_id / device_id 只留首 6 尾 4） |
| 扫日志 / 读 IDE 历史 | **不扫**。改为你在页面里选文件，浏览器用 WebCrypto 本地解析 `storage.json` / `.info`，只把解析出的字段提交；文件本身不上传 |
| CDP 调试端口 | 不用。Qoder 改用官方 **Personal Access Token**（`pt-` 开头，可随时在后台吊销）换 jobToken |
| 错误串带路径 | Worker 内没有本地路径可带；响应与日志统一经 `redactDeep` / `redact` 脱敏，下发页面的 `detail` 用 `maskDetail` 剥掉 `account`，账号只以 `accountView` 的打码形式出现 |

另外加了上游没有的：严格 CSP（`default-src 'self'`，无内联脚本 / 样式，`frame-ancestors 'none'`）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy`；以及 `test/static-check.mjs` 静态守门——`app.js` 里每个模板插值都必须是 `esc(...)` 或在带理由的白名单里，否则测试 FAIL。

## 本版仍要诚实说明的局限

1. **信任模型变了**：上游是「凭证永远不出本机」；本版凭证会经过并存储在**你自己的 Cloudflare 账号**（Worker 内存 + KV 密文）。这是用网页版换取的代价，不是消除风险而是转移风险。
2. **KV 最终一致**：登录限速是近似的，极端并发下可能多放一两次；两个标签页同时保存同一平台凭证，后者覆盖前者（没有 CAS）。
3. **Cloudflare 免费版**的 Worker Secret / KV 不是硬件级隔离，边界是 Cloudflare 本身。
4. **非公开接口**随时可能变更或加风控（TRAE 9074 设备校验、Qoder 风控），届时需要更新适配器。
5. **浏览器扩展**：你在登录后的页面里保存凭证时，token 会短暂存在于页面 JS 内存里（文件解析在本地完成）；一个恶意的浏览器扩展可以读到它。这一点任何网页方案都一样。
6. **Cron 窗口**：每 5 分钟检查一次、15 分钟窗口，Cloudflare Cron 偶有几分钟延迟；已执行的时间点按 `日期|时间|类型` 去重。
