/**
 * 超级签到助手 · Cloudflare Workers 版
 *
 * 复刻自 https://github.com/codeDDW/super-checkin（Python 本地版，commit b59e68c）。
 * 部署在你自己的 Cloudflare 账号里：public/ 是静态页面，本文件提供 /api/* 与定时签到。
 *
 * 和上游「只跑在本机」不同，这里是公网可达的地址，所以多了几层防护：
 *   1. 访问口令 ACCESS_PASSWORD：除 /api/health、/api/login 外，所有接口都要有效会话 Cookie
 *   2. 会话 = HMAC-SHA256 签名的时间戳，Cookie 带 HttpOnly / Secure / SameSite=Strict，默认 7 天
 *   3. 登录失败按 IP 限速（KV 计数：15 分钟内最多 5 次）
 *   4. POST 必须 application/json 且同源；不返回任何 CORS 头
 *   5. 各平台 token 用 AES-GCM 加密后写入 KV，密钥只在 Worker Secret；接口与日志一律脱敏
 *   6. 没配 ACCESS_PASSWORD 或没绑 KV 时进入「演示模式」：只返回演示数据，不接受写入
 *
 * 平台接口都是非公开接口，官方一改版就可能失效——这是上游就有的风险，不是本版引入的。
 */

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runCron(env, controller));
  },
};

const VERSION = "1.0.0";
const SESSION_COOKIE = "sc_session";
const SESSION_TTL_S = 7 * 86400;
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_S = 15 * 60;
const CRON_WINDOW_MIN = 15;          // cron 每 5 分钟一跳；到点后 15 分钟内都算「这一轮」
const TZ_DEFAULT = "Asia/Shanghai";
const STATE_KEY = "state";
const RUNS_KEY = "runs";
const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_SETTINGS = { checkin_times: "08:15,10:15", travel_times: "08:15,12:30,16:45,21:00" };
const METRIC_FIELDS = ["今日奖励", "签到状态", "剩余积分", "总积分", "已消耗", "签到奖励累计"];
// 腾讯系网关会拒绝没有 User-Agent 的请求（10085「请求不合法」）
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

// ---------------------------------------------------------------- 通用工具
const enc = new TextEncoder();
const dec = new TextDecoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const round1 = (v) => Math.round(v * 10) / 10;

function bytesToBinary(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return s;
}
const b64 = (bytes) => btoa(bytesToBinary(bytes));
function unb64(text) {
  const s = String(text || "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64url = (bytes) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const TOKEN_RE = /(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\b(?:pt|jt|dt|drt)-[A-Za-z0-9_-]{8,})/g;
const redact = (s) => (typeof s === "string" ? s.replace(TOKEN_RE, "[REDACTED]") : s);
function redactDeep(v) {
  if (typeof v === "string") return redact(v);
  if (Array.isArray(v)) return v.map(redactDeep);
  if (isObj(v)) {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = redactDeep(x);
    return out;
  }
  return v;
}

function json(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(redactDeep(payload)), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      ...extraHeaders,
    },
  });
}

function logLine(tag, msg) {
  console.log(`[${tag}] ${redact(String(msg))}`);
}

/** 平台 HTTP 调用：HTTP 错误不抛异常，统一返回 { status, body }；网络错误 status = -1 */
async function http(method, url, headers = {}, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort("timeout"), 20000);
  try {
    const init = { method, headers: { "User-Agent": UA, ...headers }, signal: ctrl.signal };
    if (body !== undefined) init.body = JSON.stringify(body ?? {});
    const res = await fetch(url, init);
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { _raw: text.slice(0, 400) };
    }
    return { status: res.status, body: data };
  } catch (err) {
    const what = err?.name === "AbortError" ? "请求超时" : String(err?.message || err);
    return { status: -1, body: { _network_error: what } };
  } finally {
    clearTimeout(timer);
  }
}

function jwtPayload(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(dec.decode(unb64(parts[1])));
  } catch {
    return null;
  }
}
function jwtExp(token) {
  const exp = jwtPayload(token)?.exp;
  return typeof exp === "number" ? exp : null;
}

// ---------------------------------------------------------------- KV 状态
function tzName(env) {
  return env.TZ_NAME || TZ_DEFAULT;
}

/** 演示模式：没口令或没 KV 时，不碰任何真实数据 */
function getMode(env) {
  return { demo: !env.ACCESS_PASSWORD || !env.CHECKIN_KV };
}

function defaultState() {
  return { rev: 0, session_gen: 0, credentials: {}, settings: { ...DEFAULT_SETTINGS } };
}

async function loadState(env, minRev = 0) {
  if (!env.CHECKIN_KV) return defaultState();
  let state = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    state = await env.CHECKIN_KV.get(STATE_KEY, "json");
    if (!isObj(state)) state = defaultState();
    if (!isObj(state.credentials)) state.credentials = {};
    if (!isObj(state.settings)) state.settings = { ...DEFAULT_SETTINGS };
    if (typeof state.session_gen !== "number") state.session_gen = 0;
    if ((state.rev || 0) >= minRev) return state;
    await sleep(400);            // KV 是最终一致：刚写完可能读到旧值，稍等再读
  }
  return state;
}

async function saveState(env, state) {
  state.rev = (state.rev || 0) + 1;
  state.updated_at = Date.now();
  await env.CHECKIN_KV.put(STATE_KEY, JSON.stringify(state));
  return state.rev;
}

async function loadRuns(env) {
  if (!env.CHECKIN_KV) return { list: [], done: {} };
  const runs = await env.CHECKIN_KV.get(RUNS_KEY, "json");
  return isObj(runs) ? { list: runs.list || [], done: isObj(runs.done) ? runs.done : {} } : { list: [], done: {} };
}
async function saveRuns(env, runs) {
  await env.CHECKIN_KV.put(RUNS_KEY, JSON.stringify(runs));
}

// ---------------------------------------------------------------- 时区 / 设置校验
function tzParts(ts, tz) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = {};
  for (const part of fmt.formatToParts(new Date(ts))) p[part.type] = part.value;
  return p;
}
function tzNow(env, ts = Date.now()) {
  const p = tzParts(ts, tzName(env));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hm: `${p.hour}:${p.minute}`,
    hms: `${p.hour}:${p.minute}:${p.second}`,
    min: Number(p.hour) * 60 + Number(p.minute),
  };
}
function fmtDateTime(ts, env) {
  const p = tzParts(ts, tzName(env));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

function parseTimes(text) {
  return String(text || "")
    .split(/[，,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function validTimes(text, { allowEmpty = false } = {}) {
  const list = parseTimes(text);
  if (!list.length) return allowEmpty ? { ok: true, list: [] } : { ok: false, error: "至少填一个时间" };
  if (list.length > 12) return { ok: false, error: "最多 12 个时间点" };
  for (const t of list) {
    const m = TIME_RE.exec(t);
    if (!m) return { ok: false, error: `「${t}」不是 HH:MM 格式` };
    if (Number(m[2]) % 5 !== 0) return { ok: false, error: `「${t}」分钟需是 5 的倍数（Cron 每 5 分钟检查一次）` };
  }
  return { ok: true, list: [...new Set(list)].sort() };
}

// ---------------------------------------------------------------- 加密 / 会话 / 登录限速
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}
async function hmacKey(env) {
  const src = env.SESSION_SECRET || env.ACCESS_PASSWORD || "super-checkin-demo";
  return crypto.subtle.importKey("raw", enc.encode(`session:${src}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function aesKey(env) {
  const src = env.TOKEN_KEY || env.ACCESS_PASSWORD || "super-checkin-demo";
  const raw = await sha256(enc.encode(`token:${src}`));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** AES-GCM 加密，输出 base64(iv[12] || ciphertext || tag[16])；密钥只存在于 Worker Secret */
async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), enc.encode(text)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return b64(out);
}
async function unseal(env, sealed) {
  try {
    const raw = unb64(sealed);
    if (raw.length < 29) return null;
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, await aesKey(env), raw.subarray(12));
    return dec.decode(pt);
  } catch {
    return null;
  }
}

/** 会话 = "exp.gen.sig"，sig = HMAC-SHA256(secret, "exp=<exp>&gen=<gen>")；
 *  gen 保存在 KV（state.session_gen），退出登录时 +1，让所有已签发的会话一起失效 */
async function makeSession(env, gen = 0) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_S;
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(`exp=${exp}&gen=${gen}`));
  return `${exp}.${gen}.${b64url(new Uint8Array(sig))}`;
}
async function checkAuth(request, env, state) {
  const cookie = parseCookies(request.headers.get("cookie") || "")[SESSION_COOKIE];
  if (!cookie) return false;
  const [expStr, genStr, sig] = String(cookie).split(".");
  const exp = Number(expStr);
  if (!expStr || !sig || !Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  if (Number(genStr || 0) !== (state?.session_gen || 0)) return false;
  try {
    return await crypto.subtle.verify("HMAC", await hmacKey(env), unb64(sig), enc.encode(`exp=${expStr}&gen=${genStr}`));
  } catch {
    return false;
  }
}
function parseCookies(header) {
  const out = {};
  for (const part of String(header).split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip */ }
    }
  }
  return out;
}
const sessionCookie = (value) => `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_S}`;
const clearCookie = () => `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

async function passwordOk(env, given) {
  const a = await sha256(enc.encode(String(given || "")));
  const b = await sha256(enc.encode(String(env.ACCESS_PASSWORD || "")));
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** 登录失败限速：按 IP（哈希后作 KV key，不存原始 IP）计数，15 分钟窗口内最多 5 次 */
async function ipKey(request) {
  const ip = request.headers.get("cf-connecting-ip") || (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "local";
  return `rl:${hex(await sha256(enc.encode(ip))).slice(0, 32)}`;
}
async function tooManyFailures(env, key) {
  if (!env.CHECKIN_KV) return false;
  const rec = await env.CHECKIN_KV.get(key, "json");
  return isObj(rec) && rec.count >= LOGIN_MAX_FAILS && Date.now() - rec.first < LOGIN_WINDOW_S * 1000;
}
async function noteFailure(env, key) {
  if (!env.CHECKIN_KV) return;
  const rec = await env.CHECKIN_KV.get(key, "json");
  const now = Date.now();
  const fresh = isObj(rec) && now - rec.first < LOGIN_WINDOW_S * 1000;
  const count = fresh ? rec.count + 1 : 1;
  const first = fresh ? rec.first : now;
  await env.CHECKIN_KV.put(key, JSON.stringify({ count, first }), { expirationTtl: LOGIN_WINDOW_S });
}
async function clearFailures(env, key) {
  if (env.CHECKIN_KV) await env.CHECKIN_KV.delete(key);
}

// ---------------------------------------------------------------- 凭证封装 / 展示脱敏
const CRED_FIELDS = {
  workbuddy: ["token", "uid"],
  trae: ["token", "device_id", "region", "user_id"],
  qoder: ["token", "machine_id", "region"],
};
/** 把用户提交的凭证加密成 {sealed, exp} 存入 state.credentials[platform] */
async function sealCred(env, platform, input) {
  const cred = { token: String(input.token || "").trim() };
  for (const f of CRED_FIELDS[platform].slice(1)) {
    const v = String(input[f] || "").trim();
    if (v) cred[f] = v.slice(0, 256);
  }
  if (!cred.region) cred.region = "CN";
  cred.exp = jwtExp(cred.token);
  cred.saved_at = Date.now();
  return { sealed: await seal(env, JSON.stringify(cred)), exp: cred.exp || null };
}
async function unsealCred(env, state, platform) {
  const rec = isObj(state.credentials) ? state.credentials[platform] : null;
  if (!isObj(rec) || !rec.sealed) return null;
  const text = await unseal(env, rec.sealed);
  if (!text) return null;
  try {
    const c = JSON.parse(text);
    if (!isObj(c) || !c.token) return null;
    if (platform === "qoder" && c.token.startsWith("pt-")) c.renewable = true;
    return c;
  } catch {
    return null;
  }
}

const maskId = (id) => { const s = String(id || ""); return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s; };

/** 卡片上的「账号」行：白名单字段 + 脱敏，其余一律不下发 */
const ACCOUNT_LABEL = { uid: "账号", user_id: "用户", nickname: "昵称", name: "名称", region: "区域", device_id: "设备" };
function accountView(meta) {
  const out = {};
  if (!isObj(meta)) return out;
  for (const key of Object.keys(ACCOUNT_LABEL)) {
    const v = meta[key];
    if (v === null || v === undefined || v === "" || v === false) continue;
    out[key] = (key === "device_id" || key === "uid" || key === "user_id") ? maskId(v) : String(v).slice(0, 64);
  }
  return out;
}

function fmtDate(ms, env) {
  const p = tzParts(ms, tzName(env));
  return `${p.year}-${p.month}-${p.day}`;
}
/** 从凭证元信息算有效期，提前预警静默失效 */
function credentialHealth(env, meta) {
  const exp = isObj(meta) && typeof meta.token_exp === "number" ? meta.token_exp : 0;
  if (!exp || exp <= 0) return {};
  const now = Date.now() / 1000;
  if (meta.renewable) {
    return { expires_at: fmtDateTime(exp * 1000, env), expires_days: round1((exp - now) / 86400), expiring_soon: false, expired: false, renewable: true };
  }
  const days = (exp - now) / 86400;
  return { expires_at: fmtDate(exp * 1000, env), expires_days: round1(days), expiring_soon: days < 7, expired: days <= 0 };
}

// ---------------------------------------------------------------- 结果结构（移植自上游 tasks.py）
function metric(label, value, hint = "") {
  const m = { label, value: value === null || value === undefined ? "" : String(value) };
  if (hint) m.hint = hint;
  return m;
}
/** 把各平台零散字段补齐成固定 6 项，保证每张卡片结构一致 */
function normalizeMetrics(fields) {
  const out = [];
  for (const name of METRIC_FIELDS) {
    let raw = isObj(fields) ? fields[name] : undefined;
    let hint = "";
    if (Array.isArray(raw)) [raw, hint] = raw;
    const value = raw === null || raw === undefined || raw === "" || raw === "—" ? "—" : raw;
    out.push(metric(name, value, hint));
  }
  return out;
}
function num(v) {
  if (typeof v === "boolean") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}
function fmt(v) {
  if (v === null || v === undefined) return "-";
  return Number.isInteger(v) ? String(v) : Number(v).toFixed(2);
}
function result(ok, message, detail, fields, today_done = null, balance_available = false) {
  return { ok: !!ok, message: String(message ?? ""), detail: detail || {}, fields: fields || {}, today_done, balance_available: !!balance_available };
}
function maskDetail(detail) {
  if (!isObj(detail)) return {};
  const { account, logged_in, ...rest } = detail;
  return rest;
}

// ---------------------------------------------------------------- 平台适配（移植自上游 tasks.py）
// 统一契约：status() 今日状态（只读）/ balance() 积分余额（只读）/ claim() 领取（幂等）
// 签名统一为 (env, job, cred)。job 是 Qoder 的 jobToken 缓存对象，其它平台不用。
const errText = (body) => (isObj(body) && body.msg ? String(body.msg) : (isObj(body) ? JSON.stringify(body).slice(0, 200) : String(body)));

const WorkBuddy = {
  id: "workbuddy",
  name: "WorkBuddy / CodeBuddy CN",
  vendor: "腾讯系",
  reward: "100 积分/天",
  note: "余额为所有资源包的合计（跨套餐求和）。",
  BASE: "https://copilot.tencent.com",
  IDEMPOTENT_MARKS: ["今天已签到", "请明天再来", "请求处理中", "请勿重复操作"],
  headers(cred) {
    const h = { Authorization: `Bearer ${cred.token}`, "X-Product-Code": "workbuddy", "Content-Type": "application/json" };
    if (cred.uid) h["X-User-Id"] = cred.uid;
    return h;
  },
  async status(env, job, cred) {
    // 注意：资源查询接口没有 /v2 前缀，且必须带 User-Agent（http() 已统一补上）
    const r = await http("POST", `${this.BASE}/v2/billing/meter/checkin-activity-status`, this.headers(cred));
    if (r.status === -1) return result(false, `网络错误: ${r.body._network_error}`);
    if (r.status === 401 || r.status === 403) return result(false, "登录态已失效，请重新登录 WorkBuddy");
    if (!isObj(r.body) || r.body.code !== 0 || !r.body.data) {
      return result(false, `活动状态查询失败 (HTTP ${r.status}): ${errText(r.body)}`);
    }
    const d = isObj(r.body.data) ? r.body.data : {};
    const done = !!d.today_checked_in;
    const streak = d.streak_days || 0;
    const daily = d.daily_credit || 0;
    const total = d.total_credits;
    const dates = Array.isArray(d.checkin_dates) ? d.checkin_dates : [];
    return result(
      true,
      done ? `今日已签到 · 连续 ${streak} 天` : `今日未签到 · 可得 ${daily} 积分`,
      { today_done: done, streak_days: streak, daily_credit: daily, today_credit: d.today_credit, total_credits: total,
        checkin_dates: dates.slice(0, 14), activity: d.activity_name || "", end_time: d.end_time || "" },
      { 今日奖励: `${daily} 积分`,
        签到状态: [done ? "已领取" : "待领取", `连续 ${streak} 天`],
        签到奖励累计: [total !== null && total !== undefined ? `${total} 积分` : null, `本活动已签 ${dates.length} 天`] },
      done,
    );
  },
  async balance(env, job, cred) {
    const r = await http("POST", `${this.BASE}/billing/meter/get-user-resource-summary`, this.headers(cred));
    if (r.status === -1) return result(false, `网络错误: ${r.body._network_error}`);
    if (!isObj(r.body) || r.body.code !== 0) return result(false, `余额查询失败 (HTTP ${r.status}): ${errText(r.body)}`);
    const data = isObj(r.body.data) ? r.body.data : {};
    const packages = (Array.isArray(data.Packages) ? data.Packages : []).filter(isObj);
    let total = 0, remain = 0, used = 0;
    for (const p of packages) {
      total += num(p.CycleTotalCapacity) || 0;
      remain += num(p.CycleRemainCapacity) || 0;
      used += num(p.CycleUsedCapacity) || 0;
    }
    return result(
      true, "",
      { package_count: packages.length, is_paid_user: !!data.IsPaidUser, unit: packages[0] ? packages[0].CapacityUnit || "credits" : "credits" },
      { 剩余积分: packages.length ? [fmt(remain), `${packages.length} 个资源包合计`] : null,
        总积分: packages.length ? fmt(total) : null,
        已消耗: packages.length ? fmt(used) : null },
      null, packages.length > 0,
    );
  },
  async claim(env, job, cred) {
    const r = await http("POST", `${this.BASE}/v2/billing/meter/daily-checkin`, this.headers(cred));
    if (r.status === -1) return result(false, `网络错误: ${r.body._network_error}`);
    if (!isObj(r.body)) return result(false, `响应异常 (HTTP ${r.status})`);
    const bcode = r.body.code;
    const msg = String(r.body.msg ?? "");
    if (bcode === 0) {
      const d = isObj(r.body.data) ? r.body.data : {};
      return result(true, `签到成功 +${d.credit ?? "?"} 积分（连续 ${d.streak_days ?? "?"} 天）`, { credit: d.credit, streak_days: d.streak_days }, {}, true);
    }
    if (bcode === 10001 || this.IDEMPOTENT_MARKS.some((m) => msg.includes(m))) {
      return result(true, `今日已签到，跳过（${msg}）`, { already: true }, {}, true);
    }
    if (r.status === 401 || r.status === 403 || bcode === 401 || bcode === 403) return result(false, "登录态已失效，请重新登录 WorkBuddy");
    return result(false, `签到失败: code=${bcode} msg=${msg}`, { http: r.status });
  },
};

const Trae = {
  id: "trae",
  name: "TRAE SOLO CN / Trae CN",
  vendor: "字节系",
  reward: "200 积分/天",
  note: "余额为通用积分（TraeCode + TraeWork 共用），签到发放的是 Work 专属积分。",
  BASE: "https://api.trae.cn/trae/api/v2/ug/checkin_credits",
  USAGE: "https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage",
  RISK_CODE: 9074,
  headers(cred) {
    const h = { Authorization: `Cloud-IDE-JWT ${cred.token}`, "Content-Type": "application/json", "X-User-Region": cred.region || "CN" };
    if (cred.device_id) h["x-device-id"] = cred.device_id;
    return h;
  },
  rewardOf(body) {
    const n = (k) => (typeof body[k] === "number" ? body[k] : 0);
    return n("credits") + n("extra_credits");
  },
  statusRaw(cred) {
    return http("POST", `${this.BASE}/status`, this.headers(cred));
  },
  async status(env, job, cred) {
    const r = await this.statusRaw(cred);
    if (r.status === -1) return result(false, `网络错误: ${r.body._network_error}`);
    if (!isObj(r.body)) return result(false, `响应异常 (HTTP ${r.status})`);
    const bcode = r.body.code;
    if (bcode === this.RISK_CODE) {
      return result(false, "被设备校验拒绝(9074)：device_id 未与账号绑定。请用登录过该账号的 TRAE 客户端目录里的 storage.json 重新导入。", { logged_in: true });
    }
    if (bcode !== 0) return result(false, `查询失败: code=${bcode} msg=${r.body.message ?? r.body.msg ?? ""}`);
    const done = !!(r.body.checked_in || r.body.did_checked_in);
    const reward = this.rewardOf(r.body);
    return result(
      true,
      done ? `今日已签到（奖励 ${reward} 积分）` : `今日未签到（可得 ${reward} 积分）`,
      { today_done: done, credits: r.body.credits, extra_credits: r.body.extra_credits, reward_total: reward, enabled: r.body.enable },
      { 今日奖励: `${reward} 积分`, 签到状态: done ? "已领取" : "待领取" },
      done,
    );
  },
  async balance(env, job, cred) {
    const r = await http("POST", this.USAGE, this.headers(cred));
    if (r.status === -1 || !isObj(r.body)) return result(false, "余额查询失败");
    const summary = isObj(r.body.usage_summary) ? r.body.usage_summary : {};
    const total = num(summary.total_amount);
    const consumed = num(summary.consumed_amount);
    const remain = total !== null && consumed !== null ? total - consumed : null;
    let signin = 0;
    const packs = Array.isArray(r.body.user_entitlement_pack_list) ? r.body.user_entitlement_pack_list : [];
    for (const p of packs) {
      if (!isObj(p)) continue;
      const info = isObj(p.entitlement_base_info) ? p.entitlement_base_info : {};
      const pe = isObj(info.product_extra) ? info.product_extra : {};
      const extra = isObj(pe.package_extra) ? pe.package_extra : {};
      if (extra.package_name === "签到奖励") signin += num((isObj(info.quota) ? info.quota : {}).credits_limit) || 0;
    }
    return result(
      true, "",
      { total, consumed, remain, signin_credits: signin, pack_count: packs.length },
      { 剩余积分: fmt(remain), 总积分: fmt(total), 已消耗: fmt(consumed),
        签到奖励累计: signin ? [fmt(signin), "签到奖励包合计"] : null },
      null, total !== null,
    );
  },
  async claim(env, job, cred) {
    // TRAE 的 claim 接口即使今天已签也返回 code=0，所以必须先查状态，已签就跳过（幂等的关键）
    const pre = await this.statusRaw(cred);
    if (pre.status === -1) return result(false, `网络错误: ${pre.body._network_error}`);
    if (isObj(pre.body)) {
      const bcode = pre.body.code;
      if (bcode === this.RISK_CODE) return result(false, "返回 9074：设备未绑定该账号（或今日已签）。请确认 storage.json 与 device_id 来自登录过该账号的同一客户端。", { risk: true });
      if (bcode === 0 && (pre.body.checked_in || pre.body.did_checked_in)) {
        const reward = this.rewardOf(pre.body);
        return result(true, `今日已签到，跳过（${reward} 积分已到账）`, { already: true, reward }, {}, true);
      }
    }
    const r = await http("POST", `${this.BASE}/claim`, this.headers(cred), { req_source: 1 });
    if (r.status === -1) return result(false, `网络错误: ${r.body._network_error}`);
    if (!isObj(r.body)) return result(false, `响应异常 (HTTP ${r.status})`);
    const bcode = r.body.code;
    const msg = String(r.body.message ?? r.body.msg ?? "");
    if (bcode === this.RISK_CODE) return result(false, "返回 9074：设备未绑定该账号。请用登录过该账号的 TRAE 客户端目录里的 storage.json 重新导入。", { risk: true });
    if (bcode === 0) {
      let reward = 0;
      const r2 = await this.statusRaw(cred);
      if (isObj(r2.body) && r2.body.code === 0) reward = this.rewardOf(r2.body);
      return result(true, reward ? `签到成功 +${reward} 积分` : "签到成功", { reward }, {}, true);
    }
    return result(false, `签到失败: code=${bcode} msg=${msg}`);
  },
};

// ---- Qoder：PAT(pt-) 不能直接调业务接口，必须先换 jobToken(jt-)，缓存到独立 KV key
const JOB_KEY = "qoder_jobtoken";
async function loadJobToken(env) {
  if (!env.CHECKIN_KV) return {};
  const rec = await env.CHECKIN_KV.get(JOB_KEY, "json");
  return isObj(rec) ? rec : {};
}
async function flushJobToken(env, job) {
  if (!job.dirty || !env.CHECKIN_KV) return;
  job.dirty = false;
  const { dirty, ...rec } = job;
  await env.CHECKIN_KV.put(JOB_KEY, JSON.stringify(rec));
}
function parseExp(expiresAt, expiresIn) {
  let exp = 0;
  if (typeof expiresAt === "string") {
    const t = Date.parse(expiresAt);
    if (Number.isFinite(t)) exp = Math.floor(t / 1000);
  } else if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) {
    exp = expiresAt > 1e11 ? Math.floor(expiresAt / 1000) : Math.floor(expiresAt);
  }
  if (!exp && typeof expiresIn === "number" && expiresIn > 0) {
    exp = Math.floor(Date.now() / 1000) + (expiresIn > 1e6 ? Math.floor(expiresIn / 1000) : Math.floor(expiresIn));
  }
  return exp;
}
async function qoderAuth(env, job, cred, force = false) {
  const base = cred.region === "GLOBAL" ? "https://openapi.qoder.sh" : "https://openapi.qoder.com.cn";
  // 请求头按客户端日志（[Campaign] 活动状态请求发出）复现
  const headers = { "Cosy-ClientType": "10", "Cosy-Version": "0.3.4", "User-Agent": "Qoder", "Content-Type": "application/json" };
  if (cred.machine_id) headers["Cosy-MachineId"] = cred.machine_id;
  let token = cred.token;
  let exp = jwtExp(cred.token) || 0;
  if (cred.token.startsWith("pt-")) {
    const fp = hex(await sha256(enc.encode(cred.token))).slice(0, 16);
    const cached = !force && job.token && job.fp === fp && job.exp - Date.now() / 1000 > 300 ? await unseal(env, job.token) : null;
    if (cached) {
      token = cached;
      exp = job.exp;
    } else {
      // 交换用的是 PAT 本身；实测只需 personal_token，机器身份字段可省略
      const r = await http("POST", `${base}/api/v1/jobToken/exchange`, headers, { personal_token: cred.token });
      if (r.status !== 200 || !isObj(r.body)) throw new Error(`Qoder PAT 交换失败 (HTTP ${r.status})，请确认 PAT 有效且未过期`);
      const jt = r.body.token || r.body.device_token || r.body.access_token;
      if (!jt) throw new Error("Qoder PAT 交换响应异常（没有 token 字段）");
      token = jt;
      exp = parseExp(r.body.expires_at, r.body.expires_in);
      job.fp = fp;
      job.token = await seal(env, jt);
      job.exp = exp;
      job.dirty = true;
    }
  }
  headers.Authorization = `Bearer ${token}`;
  return { base, headers, token, exp, renewable: cred.token.startsWith("pt-") };
}
async function qoderCall(env, job, cred, method, path, body) {
  const auth = await qoderAuth(env, job, cred);
  let r = await http(method, auth.base + path, auth.headers, body);
  // jobToken 失效且用的是 PAT：强制换新后重试一次
  if (cred.token.startsWith("pt-") && (r.status === 401 || r.status === 403 || r.body?.code === "TOKEN_EXPIRE" || r.body?.code === "TOKEN_INVALID")) {
    const again = await qoderAuth(env, job, cred, true);
    r = await http(method, again.base + path, again.headers, body);
  }
  return r;
}

const Qoder = {
  id: "qoder",
  name: "Qoder CN",
  vendor: "阿里系",
  reward: "100 Credits/天",
  note: "Qoder 活动每天北京时间 10:00 刷新 campaignId，定时任务请设在 10:00 之后。",
  CAMPAIGNS: "/sash/api/v1/me/campaigns",
  USAGE: "/sash/api/v2/me/usage",
  claimState(item) {
    const raw = String(item.claimStatus || "").toUpperCase();
    if (["CLAIMABLE", "UNCLAIMED", "AVAILABLE"].includes(raw)) return false;
    if (["CLAIMED", "FINISHED", "COMPLETED", "RECEIVED"].includes(raw)) return true;
    for (const key of ["claimed", "is_claimed", "isClaimed", "finished", "completed", "received"]) {
      if (typeof item[key] === "boolean") return item[key];
    }
    return null;
  },
  rewardOf(item) {
    const benefit = isObj(item.benefit) ? item.benefit : {};
    const amount = benefit.amount;
    const kind = String(benefit.kind || "CREDITS");
    return amount !== undefined && amount !== null ? `${amount} ${kind.charAt(0)}${kind.slice(1).toLowerCase()}` : "100 Credits";
  },
  async campaign(env, job, cred) {
    const r = await qoderCall(env, job, cred, "GET", this.CAMPAIGNS);
    if (r.status === -1) return [null, `网络错误: ${r.body._network_error}`];
    if (r.status === 401 || r.status === 403) return [null, "登录态失效（HTTP 401/403），请重新生成 PAT"];
    if (!isObj(r.body)) return [null, `响应异常 (HTTP ${r.status})`];
    const bcode = r.body.code;
    if (bcode === "TOKEN_EXPIRE" || bcode === "TOKEN_INVALID") return [null, `登录态失效，请重新生成 PAT（${bcode}）`];
    if (bcode !== undefined && bcode !== null && bcode !== 0) return [null, `查询失败: code=${bcode} msg=${r.body.msg || r.body.message || ""}`];
    const payload = isObj(r.body.data) ? r.body.data : r.body;
    for (const item of Array.isArray(payload.campaigns) ? payload.campaigns : []) {
      if (isObj(item) && (item.campaignId || item.id)) return [item, ""];
    }
    return [null, "今日没有可领取的活动（Qoder 活动每天 10:00 刷新，请 10:00 后再试）"];
  },
  async status(env, job, cred) {
    const [item, err] = await this.campaign(env, job, cred);
    if (!item) return result(false, err, {}, { 今日奖励: this.reward.replace("/天", "") });
    const cid = String(item.campaignId || item.id);
    const claimed = this.claimState(item);
    const state = claimed === true ? "已领取" : (claimed === false ? "待领取" : "待确认");
    return result(true, `今日活动已开放（${item.campaignKey || cid}）`,
      { campaign_id: cid, claimed, campaign_key: item.campaignKey, end_at: item.endAt },
      { 今日奖励: this.rewardOf(item), 签到状态: state }, claimed);
  },
  async balance(env, job, cred) {
    const r = await qoderCall(env, job, cred, "GET", this.USAGE);
    if (r.status === -1) return result(false, `网络错误: ${r.body._network_error}`);
    if (!isObj(r.body)) return result(false, `余额查询响应异常 (HTTP ${r.status})`);
    const bcode = r.body.code;
    if (r.status === 401 || r.status === 403 || bcode === "TOKEN_EXPIRE" || bcode === "TOKEN_INVALID") {
      return result(false, `登录态失效，请重新生成 PAT（${bcode || r.status}）`);
    }
    const usage = isObj(r.body.qoderUsage) ? r.body.qoderUsage : (isObj(r.body.data) ? r.body.data : r.body);
    let total = 0, used = 0, remain = 0, parts = 0;
    for (const key of ["userQuota", "addOnQuota", "packageQuota", "quota"]) {
      const q = usage[key];
      if (!isObj(q)) continue;
      parts += 1;
      total += num(q.total) || 0;
      used += num(q.used) || 0;
      remain += num(q.remaining) || 0;
    }
    if (!parts) return result(false, "余额查询响应里没有配额字段");
    return result(true, "",
      { user_type: usage.userType, usage_type: usage.usageType, quota_parts: parts, expires_at: usage.expiresAt,
        exceeded: usage.isQuotaExceeded, user_id: usage.userId ? String(usage.userId) : "" },
      { 剩余积分: [fmt(remain), `${parts} 个配额池合计`], 总积分: fmt(total), 已消耗: fmt(used) },
      null, true);
  },
  async claim(env, job, cred) {
    // 幂等：先查 claimStatus，已 CLAIMED 直接跳过；领完再回查确认，避免「假成功」
    const [item, err] = await this.campaign(env, job, cred);
    if (!item) return result(false, err);
    const cid = String(item.campaignId || item.id);
    const reward = this.rewardOf(item);
    if (this.claimState(item) === true) return result(true, `今日已领取，跳过（${reward}）`, { already: true, campaign_id: cid }, {}, true);
    const r = await qoderCall(env, job, cred, "POST", `${this.CAMPAIGNS}/${encodeURIComponent(cid)}/claim`);
    if (r.status === -1) return result(false, `网络错误: ${r.body._network_error}`);
    if (!isObj(r.body)) return result(false, `响应异常 (HTTP ${r.status})`);
    const bcode = r.body.code;
    const msg = String(r.body.message || r.body.msg || "");
    if (r.status === 401 || r.status === 403 || bcode === "TOKEN_EXPIRE" || bcode === "TOKEN_INVALID") {
      return result(false, `登录态失效，请重新生成 PAT（${bcode || r.status}）`);
    }
    if (r.status >= 400 || (bcode !== 0 && bcode !== null && bcode !== undefined && bcode !== "0")) {
      if (["已领取", "already", "claimed"].some((m) => msg.toLowerCase().includes(m.toLowerCase()))) {
        return result(true, `今日已领取，跳过（${msg}）`, { already: true }, {}, true);
      }
      return result(false, `领取失败: code=${bcode} msg=${msg}`);
    }
    const [item2] = await this.campaign(env, job, cred);
    const confirmed = item2 ? this.claimState(item2) : null;
    if (confirmed === true) return result(true, `领取成功 +${reward}`, { reward, campaign_id: cid, confirmed: true }, {}, true);
    return result(true, `已提交领取（${reward}），但未回查到 CLAIMED，请稍后刷新确认`, { campaign_id: cid, confirmed: false }, {}, null);
  },
};

const TASKS = [WorkBuddy, Trae, Qoder];
const taskById = (id) => TASKS.find((t) => t.id === id);
const NOT_CONFIGURED = {
  workbuddy: "未配置凭证：点「更新凭证」填入 WorkBuddy 的 accessToken",
  trae: "未配置凭证：点「更新凭证」上传 TRAE 的 storage.json 或粘贴 token",
  qoder: "未配置凭证：点「更新凭证」填入 Qoder PAT（pt- 开头）",
};
const AUTH_FAIL_RE = /登录态已失效|登录态失效|TOKEN_EXPIRE|TOKEN_INVALID|HTTP 401|HTTP 403/;

/** 给页面用：一次拿到登录态 + 今日状态 + 余额 */
async function probeTask(env, job, state, task) {
  const knownReward = { 今日奖励: task.reward.replace("/天", "") };
  const cred = await unsealCred(env, state, task.id);
  if (!cred) return result(false, NOT_CONFIGURED[task.id], { logged_in: false }, knownReward);
  let st;
  try {
    st = await task.status(env, job, cred);
  } catch (e) {
    return result(false, `状态查询异常: ${e.message}`, { logged_in: false }, knownReward);
  }
  const meta = { token_exp: cred.exp || 0, renewable: !!cred.renewable };
  for (const k of ["uid", "user_id", "nickname", "name", "region", "device_id"]) if (cred[k]) meta[k] = cred[k];
  if (task.id === "qoder") {
    const payload = jwtPayload(cred.token) || {};
    const uid = payload.userId || payload.uid || payload.id;
    if (uid && !meta.user_id) meta.user_id = String(uid);
    const name = payload.nickname || payload.name || payload.userName;
    if (name && !meta.name) meta.name = String(name);
    if (job.exp && cred.renewable) meta.token_exp = job.exp;
  }
  st.detail.logged_in = st.ok ? true : !AUTH_FAIL_RE.test(st.message);
  st.detail.account = meta;
  st.fields = { ...knownReward, ...st.fields };
  try {
    const bal = await task.balance(env, job, cred);
    st.fields = { ...st.fields, ...bal.fields };
    st.balance_available = bal.balance_available;
    if (isObj(bal.detail) && bal.detail.note) st.detail.balance_note = bal.detail.note;
    if (bal.detail?.user_id && !meta.user_id) meta.user_id = bal.detail.user_id;
  } catch (e) {
    st.detail.balance_note = `余额查询失败: ${e.message}`;
  }
  return st;
}

/** 保存凭证前先校验：失败则不落盘，避免把无效凭证留在 KV 里 */
async function validateCredential(env, job, task, input) {
  const cred = { ...input, exp: jwtExp(input.token) || 0 };
  if (task.id === "qoder") {
    let bal = null;
    try { bal = await task.balance(env, job, cred); } catch (e) { return result(false, `校验异常: ${e.message}`); }
    if (bal.ok) return result(true, "积分余额查询通过", {}, {}, null, true);
    let st = null;
    try { st = await task.status(env, job, cred); } catch (e) { return result(false, `校验异常: ${e.message}`); }
    if (st.ok) return st;
    const msgs = [bal.message, st.message].filter(Boolean);
    return result(false, msgs.find((m) => AUTH_FAIL_RE.test(m)) || msgs[0] || "校验失败");
  }
  try {
    const st = await task.status(env, job, cred);
    if (!st.ok) return st;
    try {
      const bal = await task.balance(env, job, cred);
      st.fields = { ...st.fields, ...bal.fields };
    } catch { /* 余额查不到不影响校验 */ }
    return st;
  } catch (e) {
    return result(false, `校验异常: ${e.message}`);
  }
}

/** 执行一次签到；未配置凭证返回 null（调用方跳过） */
async function doCheckin(env, job, state, task) {
  const cred = await unsealCred(env, state, task.id);
  if (!cred) return null;
  try {
    return await task.claim(env, job, cred);
  } catch (e) {
    return result(false, `执行异常: ${e.message}`);
  }
}

// ---------------------------------------------------------------- 成长计划 · 派猫猫旅行（移植自上游 travel.py）
const TRAVEL = {
  BASE: "https://copilot.tencent.com",
  LOCATIONS: { 1: "咖啡馆", 2: "商场店铺", 3: "健身房", 4: "古镇客栈" },
  TEXT: { idle: "待出发", traveling: "旅行中", arrived: "已归来·待领取" },
};
function locName(v) {
  if (isObj(v)) return v.name || String(v.id ?? "?");
  if (typeof v === "number") return TRAVEL.LOCATIONS[v] || String(v);
  return String(v || "?");
}
function tsText(v, env) {
  if (!v) return "-";
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return fmtDateTime(n > 1e11 ? n : n * 1000, env).slice(5);   // MM-DD HH:MM
}
async function buddyInfo(env, cred) {
  const r = await http("GET", `${TRAVEL.BASE}/v2/activity/growth/buddy/info`, WorkBuddy.headers(cred));
  if (r.status !== 200 || !isObj(r.body) || r.body.code !== 0) return result(false, "Buddy 信息查询失败");
  const d = isObj(r.body.data) ? r.body.data : {};
  const buddy = isObj(d.buddy) ? d.buddy : d;
  const name = buddy.name || "?";
  const rarity = buddy.rarity || "?";
  const soul = buddy.soul_desc || "";
  return result(true, `${name}（${rarity}）` + (soul ? ` · ${soul}` : ""), buddy);
}
/** 只读：查询旅行状态供界面展示，不派遣、不领取 */
async function travelStatus(env, cred) {
  const out = {};
  const info = await buddyInfo(env, cred);
  if (info.ok) {
    out.buddy = info.message;
    out.rarity = info.detail.rarity || "";
    out.soul = info.detail.soul_desc || "";
  }
  const r = await http("GET", `${TRAVEL.BASE}/activity/growth/buddy/travel/status`, WorkBuddy.headers(cred));
  if (r.status !== 200 || !isObj(r.body) || r.body.code !== 0) {
    out.state = "unknown";
    out.state_text = "查询失败";
    return out;
  }
  const d = isObj(r.body.data) ? r.body.data : {};
  const state = String(d.state || "unknown");
  Object.assign(out, {
    state,
    state_text: TRAVEL.TEXT[state] || state,
    location: locName(d.location),
    arrive_at: d.arrive_at,
    arrive_text: d.arrive_at ? tsText(d.arrive_at, env) : "",
    daily_limit: !!d.daily_limit_reached,
    record_id: d.record_id,
  });
  out.can_depart = state === "idle" && !out.daily_limit;
  out.can_claim = state === "arrived";
  return out;
}
/** 跑一轮旅行状态机（全部幂等）：arrived→领奖；idle→派出（未达上限）；traveling→只记录 */
async function runTravel(env, cred, locationId = 1) {
  const r = await http("GET", `${TRAVEL.BASE}/activity/growth/buddy/travel/status`, WorkBuddy.headers(cred));
  if (r.status === -1) return result(false, `网络错误: ${r.body._network_error}`);
  if (!isObj(r.body)) return result(false, `状态查询响应异常 (HTTP ${r.status})`);
  if (r.body.code === 401 || r.body.code === 403 || r.status === 401 || r.status === 403) return result(false, "登录态失效，请重新登录 WorkBuddy");
  if (r.body.code !== 0) return result(false, `状态查询失败: code=${r.body.code} msg=${r.body.msg}`);
  const d = isObj(r.body.data) ? r.body.data : {};
  const state = d.state;
  const limit = !!d.daily_limit_reached;
  const record = d.record_id;

  if (state === "arrived") {
    const c = await http("POST", `${TRAVEL.BASE}/activity/growth/buddy/travel/claim`, WorkBuddy.headers(cred));
    if (!isObj(c.body)) return result(false, `领取响应异常 (HTTP ${c.status})`);
    if (c.body.code === 0) {
      const cd = isObj(c.body.data) ? c.body.data : {};
      const got = cd.reward_credit || d.reward_credit || "?";
      return result(true, `旅行奖励领取成功 +${got} 积分（record=${record}）`, { reward: got, record_id: record, action: "claim" });
    }
    const msg = String(c.body.msg ?? "");
    if (msg.includes("no unclaimed") || msg.includes("已领取")) return result(true, "旅行奖励已领取过，跳过", { already: true, action: "claim" });
    return result(false, `领取失败: code=${c.body.code} msg=${msg}`);
  }
  if (state === "traveling") {
    return result(true, `旅行中：${locName(d.location)}，预计 ${tsText(d.arrive_at, env)} 回来（record=${record}）`,
      { state, record_id: record, arrive_at: d.arrive_at, action: "wait" });
  }
  if (state === "idle") {
    if (limit) return result(true, "今日旅行次数已达上限，跳过派遣", { state, limited: true, action: "skip" });
    // location_id 必须是整数，传字符串会返回 invalid request
    const c = await http("POST", `${TRAVEL.BASE}/activity/growth/buddy/travel/depart`, WorkBuddy.headers(cred), { location_id: Number(locationId) || 1 });
    if (!isObj(c.body)) return result(false, `派遣响应异常 (HTTP ${c.status})`);
    if (c.body.code === 0) {
      const cd = isObj(c.body.data) ? c.body.data : {};
      return result(true, `派遣成功：前往 ${locName(cd.location)}，预计 ${tsText(cd.arrive_at, env)} 回来（record=${cd.record_id}）`,
        { state, record_id: cd.record_id, arrive_at: cd.arrive_at, action: "depart" });
    }
    const msg = String(c.body.msg ?? "");
    if (msg.toLowerCase().includes("limit")) return result(true, `服务端返回已达上限，跳过（${msg}）`, { limited: true, action: "skip" });
    return result(false, `派遣失败: code=${c.body.code} msg=${msg}`);
  }
  return result(false, `未知旅行状态: ${state}，本轮跳过`, { state });
}

// ---------------------------------------------------------------- 运行记录 / 定时去重
function pushRun(runs, entry) {
  runs.list.unshift(entry);
  if (runs.list.length > 200) runs.list.length = 200;
}
/** done 表只保留今天的数据（key = "YYYY-MM-DD|HH:MM|kind"） */
function pruneRuns(runs, env) {
  const today = tzNow(env).date + "|";
  for (const k of Object.keys(runs.done)) if (!k.startsWith(today)) delete runs.done[k];
  return runs;
}
const runView = (r, env) => ({
  time: fmtDateTime(r.ts, env),
  kind: r.kind,
  trigger: r.trigger,
  platform: r.platform || "",
  ok: !!r.ok,
  message: r.message || "",
});

// ---------------------------------------------------------------- 演示数据（未配置口令 / KV 时的展示用）
const DEMO_PLATFORMS = [
  { id: "workbuddy", name: "WorkBuddy / CodeBuddy CN", vendor: "腾讯系", reward: "100 积分/天",
    note: "余额为所有资源包的合计（跨套餐求和）。",
    logged_in: true, available: true, today_done: true, status_text: "今日已签到 · 连续 12 天",
    metrics: normalizeMetrics({ 今日奖励: "100 积分", 签到状态: ["已领取", "连续 12 天"], 剩余积分: ["2641.50", "2 个资源包合计"], 总积分: "4638", 已消耗: "1996.50", 签到奖励累计: ["1200 积分", "本活动已签 12 天"] }),
    balance_available: true, balance_note: "",
    credential: { expires_at: "2026-12-25", expires_days: 21.0, expiring_soon: false, expired: false, renewable: true, kind: "manual", note: "手工录入" },
    account: { uid: "demo00…a1b2" },
    travel: { buddy: "龙焰喵（SSR） · 身披龙鳞铠甲、头戴龙角战盔，肩上盘踞着机械小龙。", rarity: "SSR", state: "traveling", state_text: "旅行中",
      location: "咖啡馆", arrive_text: "今天 16:30", daily_limit: false, can_depart: false, can_claim: false } },
  { id: "trae", name: "TRAE SOLO CN / Trae CN", vendor: "字节系", reward: "200 积分/天",
    note: "余额为通用积分（TraeCode + TraeWork 共用），签到发放的是 Work 专属积分。",
    logged_in: true, available: true, today_done: true, status_text: "今日已签到（奖励 200 积分）",
    metrics: normalizeMetrics({ 今日奖励: "200 积分", 签到状态: "已领取", 剩余积分: "3850", 总积分: "3850", 已消耗: "0", 签到奖励累计: ["3350", "签到奖励包合计"] }),
    balance_available: true, balance_note: "",
    credential: { expires_at: "2026-11-03", expires_days: 7.0, expiring_soon: true, expired: false, kind: "manual", note: "手工录入" },
    account: { user_id: "demo00…0001", region: "CN", device_id: "demo00…0001" } },
  { id: "qoder", name: "Qoder CN", vendor: "阿里系", reward: "100 Credits/天",
    note: "Qoder 活动每天北京时间 10:00 刷新 campaignId，定时任务请设在 10:00 之后。",
    logged_in: true, available: true, today_done: false, status_text: "今日活动已开放（act-demo-0001）",
    metrics: normalizeMetrics({ 今日奖励: "100 Credits", 签到状态: "待领取", 剩余积分: ["2600", "2 个配额池合计"], 总积分: "2600", 已消耗: "0", 签到奖励累计: null }),
    balance_available: true, balance_note: "",
    credential: { expires_at: "2026-10-28", expires_days: 1.0, expiring_soon: true, expired: false, renewable: true, kind: "manual", note: "手工录入" },
    account: {} },
];
const DEMO_RUNS = [
  { ts: 0, kind: "checkin", trigger: "cron", platform: "workbuddy", ok: true, message: "签到成功 +100 积分（连续 12 天）" },
  { ts: 0, kind: "checkin", trigger: "cron", platform: "trae", ok: true, message: "今日已签到，跳过（200 积分已到账）" },
  { ts: 0, kind: "checkin", trigger: "cron", platform: "qoder", ok: false, message: "今日没有可领取的活动（Qoder 活动每天 10:00 刷新，请 10:00 后再试）" },
  { ts: 0, kind: "travel", trigger: "cron", platform: "workbuddy", ok: true, message: "旅行中：咖啡馆，预计 今天 16:30 回来" },
];
function demoPayload(env) {
  const now = tzNow(env);
  const runs = DEMO_RUNS.map((r, i) => ({ ...r, time: `${now.date} 08:15`, platform_name: (taskById(r.platform) || {}).name || r.platform }));
  return { platforms: DEMO_PLATFORMS, demo: true, settings: { ...DEFAULT_SETTINGS }, runs, rev: 0, server_time: now.hms };
}

// ---------------------------------------------------------------- HTTP 入口
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const API_ROUTES = new Set(["/api/health", "/api/login", "/api/logout", "/api/platforms", "/api/settings", "/api/checkin", "/api/travel", "/api/credential", "/api/credential/clear"]);

function withSecurity(res) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!h.has(k)) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/** 只接受同源请求：Sec-Fetch-Site 不是 same-origin/none，或 Origin 与当前 host 不一致 → 拒绝 */
function sameOrigin(request) {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== new URL(request.url).host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** POST 必须是 application/json 且不超过 64KB */
async function readJson(request) {
  if (request.method !== "POST") return { ok: false, res: json(405, { error: "method not allowed" }) };
  const ctype = String(request.headers.get("content-type") || "").toLowerCase();
  if (!ctype.startsWith("application/json")) return { ok: false, res: json(415, { error: "content-type must be application/json" }) };
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) return { ok: false, res: json(413, { error: "body too large" }) };
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { ok: false, res: json(413, { error: "body too large" }) };
  try {
    const data = JSON.parse(text || "{}");
    if (!isObj(data)) throw new Error("not an object");
    return { ok: true, data };
  } catch {
    return { ok: false, res: json(400, { error: "bad json" }) };
  }
}

async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  try {
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return withSecurity(await handleApi(request, env, url));
    if (env.ASSETS) return withSecurity(await env.ASSETS.fetch(request));
    return withSecurity(json(404, { error: "not found" }));
  } catch (err) {
    logLine("error", err?.stack || String(err));
    return withSecurity(json(500, { error: "internal error" }));
  }
}

async function handleApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;
  if (method === "OPTIONS") return json(403, { error: "forbidden" });
  if (!API_ROUTES.has(path)) return json(404, { error: "not found" });
  if (!sameOrigin(request)) return json(403, { error: "cross-origin request refused" });
  const mode = getMode(env);

  if (path === "/api/health") {
    if (method !== "GET") return json(405, { error: "method not allowed" });
    return json(200, { ok: true, demo: mode.demo, version: VERSION, has_kv: !!env.CHECKIN_KV, auth: mode.demo ? "open" : "password", server_time: tzNow(env).hms });
  }

  if (path === "/api/login") {
    if (method !== "POST") return json(405, { error: "method not allowed" });
    if (mode.demo) return json(200, { ok: true, demo: true });
    const key = await ipKey(request);
    if (await tooManyFailures(env, key)) return json(429, { error: "too many attempts", retry_after: LOGIN_WINDOW_S });
    const { ok, data, res } = await readJson(request);
    if (!ok) return res;
    if (!(await passwordOk(env, data.password))) {
      await noteFailure(env, key);
      logLine("login", "wrong password");
      return json(401, { error: "wrong password" });
    }
    await clearFailures(env, key);
    const state = await loadState(env);
    logLine("login", "ok");
    return json(200, { ok: true }, { "Set-Cookie": sessionCookie(await makeSession(env, state.session_gen || 0)) });
  }

  if (path === "/api/logout") {
    if (method !== "POST") return json(405, { error: "method not allowed" });
    if (!mode.demo) {
      const st = await loadState(env);
      if (await checkAuth(request, env, st)) {             // 只有持有效会话的退出才递增 gen：匿名请求不能把别人踢下线
        st.session_gen = (st.session_gen || 0) + 1;        // 让所有已签发的会话一起失效
        await saveState(env, st);
      }
    }
    return json(200, { ok: true }, { "Set-Cookie": clearCookie() });
  }

  // 以下接口在真实模式下都需要有效会话
  const state = await loadState(env);
  if (!mode.demo && !(await checkAuth(request, env, state))) return json(401, { error: "unauthorized" });

  if (path === "/api/platforms") {
    if (method !== "GET") return json(405, { error: "method not allowed" });
    return json(200, await platformsPayload(env, state));
  }

  const { ok, data, res } = await readJson(request);
  if (!ok) return res;
  if (mode.demo) return demoPost(path);

  if (path === "/api/settings") return saveSettings(env, state, data);
  if (path === "/api/checkin") return apiCheckin(env, state, data);
  if (path === "/api/travel") return apiTravel(env, state, data);
  if (path === "/api/credential") return apiSaveCredential(env, state, data);
  if (path === "/api/credential/clear") return apiClearCredential(env, state, data);
  return json(404, { error: "not found" });
}

function runsView(runs, env) {
  return runs.list.slice(0, 50).map((r) => ({ ...runView(r, env), platform_name: (taskById(r.platform) || {}).name || r.platform || "" }));
}

async function platformsPayload(env, state) {
  if (getMode(env).demo) return demoPayload(env);
  const job = await loadJobToken(env);
  const probed = await Promise.all(TASKS.map((t) => probeTask(env, job, state, t)));
  await flushJobToken(env, job);
  const platforms = [];
  for (let i = 0; i < TASKS.length; i++) {
    const task = TASKS[i];
    const r = probed[i];
    const meta = isObj(r.detail.account) ? r.detail.account : {};
    const p = {
      id: task.id, name: task.name, vendor: task.vendor, reward: task.reward, note: task.note,
      logged_in: r.detail.logged_in !== false,
      available: r.detail.logged_in !== false,
      today_done: r.today_done,
      status_text: r.message,
      metrics: normalizeMetrics(r.fields),
      balance_available: !!r.balance_available,
      balance_note: r.detail.balance_note || "",
      credential: { ...credentialHealth(env, meta), kind: "manual", note: "手工录入" },
      account: accountView(meta),
    };
    if (task.id === "workbuddy" && p.logged_in) {
      try {
        p.travel = await travelStatus(env, await unsealCred(env, state, "workbuddy"));
      } catch {
        p.travel = {};
      }
    }
    platforms.push(p);
  }
  const runs = pruneRuns(await loadRuns(env), env);
  return { platforms, demo: false, settings: state.settings, runs: runsView(runs, env), rev: state.rev, server_time: tzNow(env).hms };
}

async function saveSettings(env, state, data) {
  const ct = validTimes(data.checkin_times, { allowEmpty: true });
  if (!ct.ok) return json(400, { error: `签到时间：${ct.error}` });
  const tt = validTimes(data.travel_times, { allowEmpty: true });
  if (!tt.ok) return json(400, { error: `旅行时间：${tt.error}` });
  state.settings = { checkin_times: ct.list.join(","), travel_times: tt.list.join(",") };
  const rev = await saveState(env, state);
  logLine("settings", `checkin=[${state.settings.checkin_times}] travel=[${state.settings.travel_times}]`);
  return json(200, { ok: true, message: "定时设置已保存", settings: state.settings, rev });
}

function demoPost(path) {
  const msg = {
    "/api/settings": "演示模式：设置不会保存",
    "/api/checkin": "签到成功（演示）",
    "/api/travel": "派遣成功：前往 咖啡馆（演示）",
    "/api/credential": "演示模式不会保存任何凭证（校验通过仅为演示）",
    "/api/credential/clear": "已清除（演示）",
  }[path] || "演示模式";
  const results = path === "/api/checkin" ? DEMO_PLATFORMS.map((p) => ({ id: p.id, name: p.name, ok: true, message: "签到成功（演示）" })) : undefined;
  return json(200, { ok: true, demo: true, message: msg, results });
}

async function apiCheckin(env, state, data) {
  const target = String(data.platform || "all");
  if (target !== "all" && !taskById(target)) return json(400, { error: `unknown platform: ${target}` });
  const ids = target === "all" ? TASKS.map((t) => t.id) : [target];
  const job = await loadJobToken(env);
  const runs = await loadRuns(env);
  const now = Date.now();
  const results = [];
  for (const id of ids) {
    const task = taskById(id);
    const r = await doCheckin(env, job, state, task);
    if (!r) {
      results.push({ id, name: task.name, ok: false, message: NOT_CONFIGURED[id] });
      continue;
    }
    results.push({ id, name: task.name, ok: r.ok, message: r.message, detail: maskDetail(r.detail) });
    pushRun(runs, { ts: now, kind: "checkin", trigger: "manual", platform: id, ok: r.ok, message: r.message });
    logLine("checkin", `${id}: ${r.message}`);
  }
  await flushJobToken(env, job);
  await saveRuns(env, runs);
  return json(200, { results, ok: results.every((r) => r.ok), rev: state.rev, runs: runsView(runs, env) });
}

async function apiTravel(env, state, data) {
  const runs = await loadRuns(env);
  const cred = await unsealCred(env, state, "workbuddy");
  let r;
  if (!cred) {
    r = result(false, NOT_CONFIGURED.workbuddy);
  } else {
    try {
      r = await runTravel(env, cred, Number(data.location_id) || 1);
    } catch (e) {
      r = result(false, `执行异常: ${e.message}`);
    }
  }
  pushRun(runs, { ts: Date.now(), kind: "travel", trigger: "manual", platform: "workbuddy", ok: r.ok, message: r.message });
  await saveRuns(env, runs);
  logLine("travel", r.message);
  return json(200, { ok: r.ok, message: r.message, detail: maskDetail(r.detail), results: [{ id: "workbuddy", name: WorkBuddy.name, ok: r.ok, message: r.message }], runs: runsView(runs, env) });
}

async function apiSaveCredential(env, state, data) {
  const platform = String(data.platform || "");
  const task = taskById(platform);
  if (!task) return json(400, { error: `unknown platform: ${platform}` });
  const token = String(data.token || "").trim();
  if (token.length < 20) return json(200, { ok: false, message: "内容太短，看起来不是完整凭证" });
  if (token.length > 16384) return json(200, { ok: false, message: "内容过长" });
  const input = { token };
  for (const f of CRED_FIELDS[platform].slice(1)) input[f] = String(data[f] || "").trim().slice(0, 256);

  const job = await loadJobToken(env);
  const probe = await validateCredential(env, job, task, input);
  if (!probe.ok) {
    const hint = String(probe.message).includes("9074") ? "。请同时填入 device_id（上传 storage.json 可自动填充）" : "";
    logLine("credential", `${platform}: validation failed (${probe.message})`);
    return json(200, { ok: false, message: `校验失败，未保存：${probe.message}${hint}` });
  }
  state.credentials[platform] = await sealCred(env, platform, input);
  const rev = await saveState(env, state);
  await flushJobToken(env, job);
  logLine("credential", `${platform}: saved`);
  return json(200, { ok: true, message: "凭证已保存并校验通过", status_text: probe.message, rev });
}

async function apiClearCredential(env, state, data) {
  const platform = String(data.platform || "");
  if (!taskById(platform)) return json(400, { error: `unknown platform: ${platform}` });
  const had = !!state.credentials[platform];
  delete state.credentials[platform];
  const rev = await saveState(env, state);
  if (platform === "qoder" && env.CHECKIN_KV) await env.CHECKIN_KV.delete(JOB_KEY);
  logLine("credential", `${platform}: cleared`);
  return json(200, { ok: true, message: had ? "已清除该平台的凭证" : "本来就没有保存凭证", rev });
}

// ---------------------------------------------------------------- Cron：每 5 分钟一跳
async function runCron(env, controller) {
  if (getMode(env).demo) return;
  const nowMs = controller?.scheduledTime || Date.now();
  const now = tzNow(env, nowMs);
  const state = await loadState(env);
  const runs = pruneRuns(await loadRuns(env), env);
  const plan = [];
  for (const [kind, key] of [["checkin", "checkin_times"], ["travel", "travel_times"]]) {
    for (const t of parseTimes(state.settings[key])) {
      const [h, m] = t.split(":").map(Number);
      const diff = now.min - (h * 60 + m);
      if (diff < 0 || diff >= CRON_WINDOW_MIN) continue;          // 到点后 15 分钟内都算「这一轮」
      const doneKey = `${now.date}|${t}|${kind}`;
      if (runs.done[doneKey]) continue;
      runs.done[doneKey] = true;
      plan.push({ kind, time: t });
      break;                                                      // 每轮每种任务只跑最早的一个时间点
    }
  }
  if (!plan.length) return;
  await saveRuns(env, runs);                                      // 先占位再执行，执行中出错也不会重复领取
  logLine("cron", `due: ${plan.map((p) => `${p.kind}@${p.time}`).join(" ")}`);
  const job = await loadJobToken(env);
  for (const item of plan) {
    if (item.kind === "checkin") {
      for (const task of TASKS) {
        const r = await doCheckin(env, job, state, task);
        if (!r) continue;
        pushRun(runs, { ts: nowMs, kind: "checkin", trigger: "cron", time: item.time, platform: task.id, ok: r.ok, message: r.message });
        logLine("cron", `${task.id}: ${r.message}`);
      }
    } else {
      const cred = await unsealCred(env, state, "workbuddy");
      if (!cred) continue;
      let r;
      try {
        r = await runTravel(env, cred);
      } catch (e) {
        r = result(false, `执行异常: ${e.message}`);
      }
      pushRun(runs, { ts: nowMs, kind: "travel", trigger: "cron", time: item.time, platform: "workbuddy", ok: r.ok, message: r.message });
      logLine("cron", `travel: ${r.message}`);
    }
  }
  await flushJobToken(env, job);
  await saveRuns(env, runs);
}