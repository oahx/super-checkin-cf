# 超级签到助手 · Cloudflare Workers 版

自动领取 **WorkBuddy / CodeBuddy**、**TRAE**、**Qoder** 的每日签到积分，并定时把 WorkBuddy 的猫猫派去旅行。
复刻自 [codeDDW/super-checkin](https://github.com/codeDDW/super-checkin)（Python 本地版，上游未附带 LICENSE，本项目仅供个人使用）。

和上游「跑在自己电脑上」不同，这个版本是一个 **网页 + Cloudflare Worker**：打开自己 `workers.dev` 上的页面，输入口令登录，粘贴一次凭证，之后由 Cron 定时签到，电脑不用开机。

> 三个平台用的都是**非公开接口**，官方一改版就可能失效——这是上游就有的风险。本项目只做「读状态 + 领取」，不会替你发帖、改设置。

## 功能

- 一页看全部：登录状态、今日是否已领、剩余 / 总积分、凭证到期时间
- 一键全部签到，或单个平台签到；一键派猫猫旅行（仅 WorkBuddy）
- 定时签到 / 定时旅行：页面里改时间，存到你自己的 KV，按 `Asia/Shanghai` 计算
- 凭证文件**在浏览器本地解析**（TRAE 的 `storage.json` AES 信封用 WebCrypto 解；WorkBuddy 的 `.info`），文件本身不上传，只上传解析出来的 token
- 保存凭证前先向平台校验一次，失败不落盘
- 所有 token 在 KV 里是 AES-GCM 密文，页面只显示脱敏账号

## 部署（约 5 分钟）

前置：Node ≥ 20，一个 Cloudflare 账号。

```bash
cd super-checkin-cf
npm install                                   # 只装 wrangler，没有运行时依赖
npx wrangler login                            # 打开浏览器授权
npx wrangler kv namespace create CHECKIN_KV   # 把输出里的 id 填进 wrangler.toml
npx wrangler secret put ACCESS_PASSWORD       # 访问口令，自己定一个够长的
npx wrangler deploy
```

部署成功后会打印 `https://super-checkin-cf.<你的子域>.workers.dev`，打开它、输入口令即可。

可选的两个 Secret（不设也能用，会从 `ACCESS_PASSWORD` 派生）：

| Secret | 作用 | 什么时候该设 |
| --- | --- | --- |
| `SESSION_SECRET` | 会话 Cookie 的 HMAC 签名密钥 | 想在改口令时不把所有人踢下线 |
| `TOKEN_KEY` | 凭证 AES-GCM 加密密钥 | 想在改口令后**不用重填凭证** |

> ⚠️ 没设 `TOKEN_KEY` 时，加密密钥由 `ACCESS_PASSWORD` 派生：**改口令 = 已保存的凭证全部解不开**，需要重新填一次。设了 `TOKEN_KEY` 则改口令不影响凭证；但 `TOKEN_KEY` 一旦改了同样全部失效。

### 推荐：连接 GitHub，push 即自动部署（Workers Builds）

先建 KV 并填好 id（只需一次），再把目录推到一个 GitHub 仓库（private 也行，建议就叫 `super-checkin-cf`），之后 Cloudflare 会在每次 push 到 `main` 时自己跑 `npx wrangler deploy`。下面的菜单路径按 Cloudflare 控制台 2026-11 的文档整理，面板改版时以实际文案为准：

1. **建 KV**：打开 Workers KV 页面 `https://dash.cloudflare.com/<你的账号ID>/workers/kv/namespaces`（左侧菜单一般在 Storage & Databases → KV）→ **Create instance** → 名字随意（比如 `super-checkin-cf`）→ Create。把 Namespace ID 填进 `wrangler.toml` 的 `id = "..."` 并提交推送。**ID 只是标识符，不是机密**，可以进仓库
2. **连接仓库**：Workers & Pages → **Create application** → 选 **GitHub** → 首次会跳到 GitHub 授权（可以只授权这一个仓库）→ 在列表里选中该仓库
3. **构建配置**：Branch 选 `main`（默认），Root directory 留空（仓库根目录），Build command `npm install`，Deploy command `npx wrangler deploy`（默认值）→ **Save and Deploy**
   - Worker 名字来自 `wrangler.toml` 的 `name`（`super-checkin-cf`）。文档明确要求控制台里的 Worker 名与配置文件一致，否则构建失败，所以界面上不要改名
4. **加口令**：Worker → Settings → **Variables and Secrets** → Add → 类型选 **Secret** → 名称 `ACCESS_PASSWORD` → 填你定的长口令 → **Deploy**。可选的 `SESSION_SECRET`、`TOKEN_KEY` 也加在这里
   - ⚠️ 是 **Settings → Variables and Secrets**（Worker 运行时读得到），不是 **Settings → Build → Build variables and secrets**（那只给构建命令用）
5. **（建议）关掉预览构建**：Settings → Build → Branch control → 取消勾选 **Enable Preview Builds**。否则往非 `main` 分支推代码时会额外部署一份预览版本
6. **验证**：访问 `https://super-checkin-cf.<子域>.workers.dev/api/health`，应看到 `"auth":"password","has_kv":true`（若仍是 `"auth":"open"` 说明 Secret 没加上，处于演示模式）

之后每次 `git push origin main` 自动构建发布，构建日志在 Worker 的 Deployments 页面底部 **View build history**。仓库里的 `.github/workflows/ci.yml` 只是 GitHub 侧的测试，与 Cloudflare 的构建互不影响。

> 如果第一次构建报 KV 相关错误，多半是 `wrangler.toml` 里还是占位符 `<FILL-IN-KV-NAMESPACE-ID>`——填好真实 id 再 push 一次。

### 不用命令行：Dashboard 手动部署

1. Workers & Pages → Create → Create Worker → 进入编辑器，把 `src/index.js` 全部粘进去；用「上传静态资源」把 `public/` 里的 3 个文件传上去，绑定名填 `ASSETS`
2. Storage & Databases → KV → 创建一个 namespace，回到 Worker 的 Bindings 里绑定，**变量名必须是 `CHECKIN_KV`**
3. Settings → Variables and Secrets → 添加 **Secret** `ACCESS_PASSWORD`
4. Settings → Trigger Events → Cron Triggers → 填 `*/5 * * * *`
5. Deploy

`TZ_NAME` 不设默认就是 `Asia/Shanghai`。

## 配置项一览

| 名称 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `ACCESS_PASSWORD` | Secret | **是** | 访问口令。没设 → 演示模式（只有假数据、不保存任何东西） |
| `CHECKIN_KV` | KV 绑定 | **是** | 没绑 → 同样是演示模式 |
| `SESSION_SECRET` | Secret | 否 | 会话签名密钥，缺省从口令派生 |
| `TOKEN_KEY` | Secret | 否 | 凭证加密密钥，缺省从口令派生 |
| `TZ_NAME` | var | 否 | 定时时区，默认 `Asia/Shanghai` |
| `ASSETS` | 静态资源绑定 | 是 | 由 `wrangler.toml` 的 `[assets]` 提供 |

KV 里只会出现这几个 key：`state`（凭证密文 + 定时设置 + 会话代数）、`runs`（运行记录，最多 200 条）、`qoder_jobtoken`（Qoder PAT 换来的短期 jobToken）、`rl:<ip 哈希>`（登录失败计数，15 分钟自动过期）。想彻底重置：在 Cloudflare 里删掉这几个 key 或整个 namespace，再重新部署。

## 使用

### 1. 登录

打开站点 → 输入 `ACCESS_PASSWORD`。会话 Cookie 是 `HttpOnly; Secure; SameSite=Strict`，7 天有效；同一 IP 15 分钟内错 5 次会被限流 15 分钟。右上角「退出登录」会让服务端所有已签发的会话一起失效。

### 2. 填凭证（每平台一次）

点卡片上的「更新凭证」。**方式一：选文件自动填充**（文件只在你浏览器里解析）；**方式二：手工粘贴**。点「保存并校验」，服务端会先调一次平台接口，失败不会保存。

| 平台 | 需要 | 从哪拿 |
| --- | --- | --- |
| WorkBuddy / CodeBuddy | `token`（`eyJ` 开头的 JWT），`uid` 可选 | 客户端目录里的 `workbuddy-desktop.info`：`%APPDATA%\WorkBuddy\Data\Public\auth\` 或 `%APPDATA%\CodeBuddyExtension\Data\Public\auth\`。新版客户端若把 token 加密了（文件里是 `$wbEncrypted`），只能从客户端网络请求里手工复制 `accessToken` |
| TRAE | `token`、`device_id`（**必填**）、`region`、`user_id` 可选 | `%APPDATA%\Trae CN\User\globalStorage\storage.json`（TRAE SOLO 在 `%APPDATA%\TRAE SOLO CN\...`）；`ModularData\ckg_server\local_env.json` 只能填 `device_id`。device_id 必须和 token 来自同一个客户端，否则签到会报 9074 |
| Qoder | `token`（`pt-` 开头的 Personal Access Token）、`region`（CN / GLOBAL）、`machine_id` 可选 | <https://qoder.cn/account/integrations> 生成 PAT。PAT 随时可在后台吊销 |

### 3. 定时

顶栏「定时设置」：签到 / 旅行各填一串 `HH:MM`，逗号或空格分隔，最多 12 个，分钟必须是 5 的倍数（Cron 每 5 分钟一跳），留空 = 不定时。默认签到 `08:15,10:15`，旅行 `08:15,12:30,16:45,21:00`。

- Cron 每 5 分钟跑一次，发现「某个时间点已到且在 15 分钟窗口内、且这一轮没跑过」就执行——所以 Cloudflare 偶尔延迟几分钟也不会漏
- 去重 key 是 `日期|时间|类型`，同一天同一时间点最多跑一次；手动点「签到」不受影响
- **Qoder 的活动每天 10:00 刷新**，签到时间请设在 10:00 之后（默认的 10:15 就是为此）

## 本地预览（不需要 wrangler）

```bash
node test/dev-server.mjs                         # 演示模式        http://127.0.0.1:8788
node test/dev-server.mjs --password 1234         # 口令模式（内存 KV，重启即清空）
node test/dev-server.mjs --password 1234 --persist .dev-kv.json   # 落到本地文件
node test/dev-server.mjs --no-worker             # 模拟「只传了静态文件、没部署 Worker」
```

所有请求（含静态文件与安全头）都走 `src/index.js`，和线上行为一致。**默认禁止 Worker 访问外网**：任何非本机请求都直接返回 401，所以本地预览绝不会把凭证发到真实平台；确实要联网调试加 `--allow-network`（风险自担，正式使用请部署到 Cloudflare）。

想用 wrangler 本地跑：把 `ACCESS_PASSWORD=...` 写进 `.dev.vars`（已在 `.gitignore`），`npx wrangler dev`。

## API 一览

非演示模式下，除 `GET /api/health`、`POST /api/login`、`POST /api/logout` 外都需要会话 Cookie。所有 POST 必须 `Content-Type: application/json`、≤ 64 KB、同源（看 `Sec-Fetch-Site` / `Origin`，不返回任何 CORS 头）；`OPTIONS` 一律 403。

| 方法 / 路径 | 入参 | 返回 |
| --- | --- | --- |
| `GET /api/health` | — | `{ok, demo, version, has_kv, auth:"open"\|"password", server_time}`（公开，不含敏感信息） |
| `POST /api/login` | `{password}` | 200 `{ok}` + `Set-Cookie: sc_session=…`；401 口令错；429 `{retry_after}` |
| `POST /api/logout` | — | 递增 `session_gen`（仅当请求带有效会话），清 Cookie |
| `GET /api/platforms` | — | `{platforms[…], demo, settings, runs[≤50], rev, server_time}` |
| `POST /api/settings` | `{checkin_times, travel_times}`（HH:MM 列表） | `{ok, message, settings, rev}` / 400 `{error}` |
| `POST /api/checkin` | `{platform:"all"\|id}` | `{results[{id,name,ok,message}], ok, rev, runs}`（未配置凭证的平台只返回提示，不写运行记录） |
| `POST /api/travel` | `{}` | 派猫猫旅行（WorkBuddy） |
| `POST /api/credential` | `{platform, token, uid?/device_id?/region?/user_id?/machine_id?}` | 先校验再落盘；校验失败 200 `{ok:false, message}`，不保存 |
| `POST /api/credential/clear` | `{platform}` | 清掉密文与 Qoder jobToken 缓存 |

## 安全模型

和上游「只监听本机」相比，这是公网可达的地址，所以多了几层：

1. **口令登录**：HMAC-SHA256 签名的时间戳会话，`HttpOnly / Secure / SameSite=Strict`，7 天；退出登录递增服务端代数让所有旧 Cookie 立即失效
2. **登录限速**：按 IP 哈希计数（KV 里不存原始 IP），15 分钟内 5 次失败后拒绝
3. **只接受同源 JSON POST**，无 CORS；`OPTIONS` 拒绝
4. **严格 CSP**（`default-src 'self'`，无内联脚本 / 样式）、`nosniff`、`frame-ancestors 'none'`、`no-referrer`
5. **凭证 AES-GCM 加密**存 KV，密钥只在 Worker Secret；接口返回与日志一律脱敏（JWT / `pt-` 令牌替换为 `[REDACTED]`，uid / device_id 打码）
6. **不扫描本地文件**：上游会翻客户端日志目录和 IDE 会话历史找 JWT，这版改成由你在页面里选文件、浏览器本地解析
7. **演示模式**：没配口令或没绑 KV 时只有假数据，POST 一律不写
8. **不缓存**：所有 API 响应 `Cache-Control: no-store`；从浏览器「后退」缓存（bfcache）恢复页面时重新校验会话，任何 401 都清空本地数据回到登录页

**诚实说明：**
- 你的 token 会经过并存储在**你自己的 Cloudflare 账号**里（Worker 内存 + KV 密文）。这与上游「永远不出本机」是本质区别；能接受再部署
- KV 是最终一致存储：登录限速是近似的（极端并发下可能多放一两次），两个标签页同时改同一平台的凭证可能后者覆盖前者
- Cloudflare 免费版的 Secret / KV 不是硬件级隔离，它信任边界是 Cloudflare 本身
- 三个平台的接口都是非公开的，随时可能变更或加风控（例如 TRAE 的 9074 设备校验）
- 退出登录只清服务端会话，**不会**清掉 KV 里的凭证；不想再用了请点「清除凭证」或直接删 KV

## 故障排除

| 现象 | 原因 / 处理 |
| --- | --- |
| 页面顶部黄色「演示模式」条 | 没配 `ACCESS_PASSWORD` 或没绑 `CHECKIN_KV`。按上面「加口令」在 Settings → Variables and Secrets 添加后点 Deploy；本地部署则 `npx wrangler secret put ACCESS_PASSWORD` |
| 页面顶部「静态托管模式」条 | 只有静态文件、Worker 没部署（例如把 `public/` 单独传到了 Pages）。按上面步骤部署 Worker |
| 登录提示「口令错误」 | `ACCESS_PASSWORD` 不对。`wrangler secret put` 会自动发布新版本；在 Dashboard 里改 Secret 记得点 Deploy |
| 「未登录或会话已过期」 | Cookie 过期（7 天）或在别处点了退出登录。重新登录 |
| 「尝试次数过多」 | 同一 IP 15 分钟内错了 5 次，等 15 分钟 |
| TRAE：`被设备校验拒绝(9074)` | `device_id` 缺失或与 token 不来自同一客户端。用登录过该账号的 TRAE 目录里的 `storage.json` 重新导入 |
| WorkBuddy / TRAE：「登录态已失效，请重新登录 WorkBuddy」或「查询失败: code=401 …」 | token 已过期。WorkBuddy 重新导 `.info`，TRAE 重新导一份 `storage.json`（解析时会自动跳过过期条目） |
| Qoder：「登录态失效，请重新生成 PAT（TOKEN_EXPIRE）」 | PAT 失效，去 qoder.cn 重新生成一个再填 |
| Qoder：「今日没有可领取的活动（10:00 刷新）」 | 正常现象，把签到时间设到 10:00 之后 |
| WorkBuddy 选文件后提示 `$wbEncrypted` | 新版客户端把 token 加密存储，文件解不开，只能手工粘贴 `accessToken` |
| 卡片显示「凭证有效至 … ⚠ 已过期」 | 卡片上有到期时间，WorkBuddy / TRAE 的 JWT 到期后需重新导入 |

## 测试

```bash
npm test          # 后端 17 项（内存 KV + 伪造平台接口，不联网）+ 静态守门（CSP / XSS 白名单）
npm run test:e2e  # 前端 26 项：无头 Chrome/Edge 走 CDP，覆盖登录、渲染、弹窗、本地文件解析、XSS 转义、演示模式、静态回退
npm run check     # 全部
```

静态守门会把 `app.js` 里每一个模板插值 `${…}` 列出来：不是 `esc(...)` 就必须在白名单里登记理由，否则 FAIL——这是为了防止以后改页面时顺手写出一个 XSS。e2e 会把截图写到 `test/screenshots/`（已 gitignore）。

## 目录结构

```
super-checkin-cf/
├─ src/index.js          Worker：/api/*、鉴权、加密、三个平台适配、Cron
├─ public/               静态页面（index.html / app.js / style.css，无内联脚本）
├─ test/
│  ├─ run.mjs            后端测试
│  ├─ static-check.mjs   静态守门
│  ├─ dev-server.mjs     本地预览服务器（也是 e2e 的夹具）
│  └─ e2e.mjs            前端端到端测试
├─ .github/workflows/ci.yml   GitHub Actions：push 时跑测试
├─ wrangler.toml
├─ SECURITY-AUDIT.md     对上游 super-checkin 的隐私审计 + 本版的缓解
└─ README.md
```

外联只有这三个域名：`copilot.tencent.com`（WorkBuddy / CodeBuddy）、`api.trae.cn`、`openapi.qoder.com.cn` / `openapi.qoder.sh`。没有统计、没有 CDN、没有 webhook。
