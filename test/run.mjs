// 本地测试：不需要 wrangler。运行：node test/run.mjs
// 用内存 KV + 伪造的各平台接口（替换 globalThis.fetch），覆盖鉴权 / 限速 / 设置 / 凭证 / 签到 / 旅行 / Cron。
import assert from "node:assert/strict";

const calls = [];
const TRAE = { risk: false, checked: false }; // checked：模拟「今日已签到」上游状态
const WB = { claimCode: 0 };
const QD = { claimed: false }; // Qoder 活动是否已领取（模拟上游状态）
const now = () => Math.floor(Date.now() / 1000);

// ---- 伪造上游
function upstream(url, init = {}) {
  const u = new URL(url);
  const p = u.pathname;
  const method = init.method || "GET";
  calls.push({ host: u.host, path: p, method, headers: init.headers || {} });
  const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (u.host === "copilot.tencent.com") {
    if (p.endsWith("/checkin-activity-status")) return J(200, { code: 0, data: { today_checked_in: false, streak_days: 3, daily_credit: 100, total_credits: 300, checkin_dates: ["d1", "d2", "d3"] } });
    if (p.endsWith("/get-user-resource-summary")) return J(200, { code: 0, data: { Packages: [{ PackageCode: "x", CycleTotalCapacity: "1000", CycleRemainCapacity: "640.5", CycleUsedCapacity: "359.5", CapacityUnit: "credits" }] } });
    if (p.endsWith("/daily-checkin")) return WB.claimCode === 0 ? J(200, { code: 0, data: { credit: 100, streak_days: 4 } }) : J(200, { code: WB.claimCode, msg: "今天已签到" });
    if (p.endsWith("/buddy/info")) return J(200, { code: 0, data: { buddy: { name: "学院喵", rarity: "R", soul_desc: "学习规划官" } } });
    if (p.endsWith("/travel/status")) return J(200, { code: 0, data: { state: "idle", daily_limit_reached: false, record_id: null } });
    if (p.endsWith("/travel/depart")) return J(200, { code: 0, data: { location: 1, arrive_at: now() + 3600, record_id: "rec_1" } });
  }
  if (u.host === "api.trae.cn") {
    if (p.endsWith("/checkin_credits/status")) return TRAE.risk ? J(200, { code: 9074, message: "risk" }) : J(200, { code: 0, checked_in: TRAE.checked, credits: 200, extra_credits: 0, enable: true });
    if (p.endsWith("/checkin_credits/claim")) { TRAE.checked = true; return J(200, { code: 0 }); }
    if (p.endsWith("/ide_user_ent_usage")) return J(200, { usage_summary: { total_amount: 3850, consumed_amount: 0 }, user_entitlement_pack_list: [{ entitlement_base_info: { product_extra: { package_extra: { package_name: "签到奖励" } }, quota: { credits_limit: 3350 } } }] });
  }
  if (u.host === "openapi.qoder.com.cn") {
    if (p.endsWith("/jobToken/exchange")) return J(200, { token: "jt-test-abcdefghijklmnopqrstuvwxyz", expires_at: now() + 86400 });
    if (p.endsWith("/me/campaigns")) return J(200, { code: 0, data: { campaigns: [{ campaignId: "cmp_1", campaignKey: "act-test", claimStatus: QD.claimed ? "CLAIMED" : "CLAIMABLE", benefit: { kind: "CREDITS", amount: 100 } }] } });
    if (p.endsWith("/claim")) { QD.claimed = true; return J(200, { code: 0 }); }
    if (p.endsWith("/me/usage")) return J(200, { qoderUsage: { userId: "u-123456789012345", userType: "personal_professional_trial", userQuota: { total: 300, used: 10, remaining: 290 }, addOnQuota: { total: 100, used: 0, remaining: 100 } } });
  }
  return J(404, { message: "mock: not found " + u.host + p });
}
globalThis.fetch = upstream;

const mod = (await import("../src/index.js")).default;

class KV {
  constructor() { this.m = new Map(); }
  async get(key, type) { const v = this.m.get(key); if (v === undefined) return null; return type === "json" ? JSON.parse(v) : v; }
  async put(key, val) { this.m.set(key, String(val)); }
  async delete(key) { this.m.delete(key); }
  dump() { return Object.fromEntries(this.m); }
}
const env = { ACCESS_PASSWORD: "p@ss-测试", CHECKIN_KV: new KV(), TZ_NAME: "Asia/Shanghai" };
const ctx = { pending: [], waitUntil(p) { this.pending.push(p); } };
const R = (method, path, body, cookie, extra = {}) => new Request("https://checkin.example.workers.dev" + path, {
  method,
  headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...extra },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});
const call = async (method, path, body, cookie, extra) => {
  const res = await mod.fetch(R(method, path, body, cookie, extra), env, ctx);
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers, text };
};
let passed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log("  ok  " + name); } catch (e) { console.log("FAIL  " + name + "\n      " + (e.stack || e)); process.exitCode = 1; } };

console.log("super-checkin-cf tests");

await t("health 公开且不带敏感信息", async () => {
  const r = await call("GET", "/api/health");
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.demo, false);
  assert.equal(r.data.auth, "password");
  assert.ok(r.headers.get("content-security-policy").includes("frame-ancestors 'none'"));
});

await t("未登录访问受保护接口 → 401", async () => {
  assert.equal((await call("GET", "/api/platforms")).status, 401);
  assert.equal((await call("POST", "/api/checkin", { platform: "all" })).status, 401);
  assert.equal((await call("POST", "/api/settings", { checkin_times: "08:15" })).status, 401);
});

await t("登录：错误口令 401，正确口令下发 HttpOnly Cookie", async () => {
  assert.equal((await call("POST", "/api/login", { password: "nope" })).status, 401);
  const r = await call("POST", "/api/login", { password: "p@ss-测试" });
  assert.equal(r.status, 200);
  const c = r.headers.get("set-cookie");
  assert.ok(/sc_session=\d+\./.test(c));
  assert.ok(c.includes("HttpOnly") && c.includes("Secure") && c.includes("SameSite=Strict"));
  globalThis.cookie = c.split(";")[0];
  assert.equal((await call("GET", "/api/platforms", undefined, cookie)).status, 200);
});

await t("登录限速：窗口内第 6 次失败起返回 429", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await call("POST", "/api/login", { password: "x" + i })).status, 401);
  const r = await call("POST", "/api/login", { password: "p@ss-测试" });
  assert.equal(r.status, 429);
  const keys = Object.keys(env.CHECKIN_KV.dump()).filter((k) => k.startsWith("rl:"));
  assert.equal(keys.length, 1);
  assert.ok(!keys[0].includes("."), "限速 key 不应包含原始 IP");
  await env.CHECKIN_KV.delete(keys[0]);
});

await t("跨站 / 非 JSON / 预检请求一律拒绝", async () => {
  assert.equal((await call("POST", "/api/checkin", { platform: "all" }, cookie, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await call("POST", "/api/checkin", { platform: "all" }, cookie, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  const plain = await mod.fetch(new Request("https://checkin.example.workers.dev/api/checkin", { method: "POST", headers: { "Content-Type": "text/plain", cookie }, body: '{"platform":"all"}' }), env, ctx);
  assert.equal(plain.status, 415);
  const opt = await mod.fetch(new Request("https://checkin.example.workers.dev/api/platforms", { method: "OPTIONS" }), env, ctx);
  assert.equal(opt.status, 403);
  assert.equal(opt.headers.get("access-control-allow-origin"), null);
});

await t("平台列表：未配置凭证时三张卡片都是「未登录」且不含任何 token", async () => {
  const r = await call("GET", "/api/platforms", undefined, cookie);
  assert.equal(r.data.platforms.length, 3);
  for (const p of r.data.platforms) {
    assert.equal(p.logged_in, false);
    assert.equal(p.metrics.length, 6);
    assert.equal(p.account === undefined || Object.keys(p.account).length === 0, true);
  }
  assert.ok(!r.text.includes("Bearer"));
});

await t("定时设置：格式校验 + 持久化", async () => {
  assert.equal((await call("POST", "/api/settings", { checkin_times: "8:00", travel_times: "" }, cookie)).status, 400);
  assert.equal((await call("POST", "/api/settings", { checkin_times: "08:07", travel_times: "" }, cookie)).status, 400);
  assert.equal((await call("POST", "/api/settings", { checkin_times: "", travel_times: "" }, cookie)).status, 200);
  const r = await call("POST", "/api/settings", { checkin_times: "10:15, 08:15，12:00", travel_times: "08:15, 12:30" }, cookie);
  assert.equal(r.status, 200);
  assert.equal(r.data.settings.checkin_times, "08:15,10:15,12:00");
  const saved = await env.CHECKIN_KV.get("state", "json");
  assert.equal(saved.settings.travel_times, "08:15,12:30");
});

await t("保存凭证：先校验再落盘，KV 里只有密文，接口脱敏", async () => {
  const traeToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXItMTIzNDU2Nzg5MCJ9.c2lnbmF0dXJlLWZvci10ZXN0LTEyMzQ1Njc4OTA";
  assert.equal((await call("POST", "/api/credential", { platform: "trae", token: "short" }, cookie)).data.ok, false);
  assert.equal((await call("POST", "/api/credential", { platform: "nope", token: traeToken }, cookie)).status, 400);

  TRAE.risk = true;
  const bad = await call("POST", "/api/credential", { platform: "trae", token: traeToken }, cookie);
  assert.equal(bad.data.ok, false);
  assert.ok(bad.data.message.includes("9074") && bad.data.message.includes("device_id"));
  assert.equal((await env.CHECKIN_KV.get("state", "json")).credentials.trae, undefined, "校验失败不应落盘");
  TRAE.risk = false;

  const ok = await call("POST", "/api/credential", { platform: "trae", token: traeToken, device_id: "dev-abcdef1234567890", region: "CN" }, cookie);
  assert.equal(ok.data.ok, true, ok.text);
  const raw = await env.CHECKIN_KV.get("state");
  assert.ok(!raw.includes(traeToken) && !raw.includes("dev-abcdef1234567890"), "KV 中不得出现明文 token / device_id");
  assert.ok(raw.includes("sealed"));

  const wbToken = "eyJhbGciOiJSUzI1NiJ9." + "eyJleHAiOjQxMDI0NDQ4MDAsInVpZCI6InVpZC0xMjM0NTY3ODkwIn0" + ".c2lnbmF0dXJlLWZvci13b3JrYnVkZHktMTIzNDU2Nzg5MDEy";
  const wb = await call("POST", "/api/credential", { platform: "workbuddy", token: wbToken, uid: "uid-1234567890abcdef" }, cookie);
  assert.equal(wb.data.ok, true, wb.text);
  const pt = "pt-test-personal-access-token-abcdefghijklmnop";
  const qo = await call("POST", "/api/credential", { platform: "qoder", token: pt, machine_id: "m-1", region: "CN" }, cookie);
  assert.equal(qo.data.ok, true, qo.text);
  assert.ok(!(await env.CHECKIN_KV.get("qoder_jobtoken")).includes("jt-test-abc"), "jobToken 缓存必须是密文");
});

await t("平台列表：已配置后展示状态 / 积分 / 脱敏账号 / 旅行状态", async () => {
  const r = await call("GET", "/api/platforms", undefined, cookie);
  const by = Object.fromEntries(r.data.platforms.map((p) => [p.id, p]));
  assert.equal(by.workbuddy.logged_in, true);
  assert.equal(by.workbuddy.today_done, false);
  assert.equal(by.workbuddy.metrics.find((m) => m.label === "剩余积分").value, "640.50");
  assert.equal(by.workbuddy.account.uid, "uid-12…cdef");
  assert.equal(by.workbuddy.travel.state, "idle");
  assert.equal(by.workbuddy.travel.buddy, "学院喵（R） · 学习规划官");
  assert.equal(by.trae.status_text, "今日未签到（可得 200 积分）");
  assert.equal(by.trae.metrics.find((m) => m.label === "签到奖励累计").value, "3350");
  assert.equal(by.trae.account.device_id, "dev-ab…7890");
  assert.equal(by.qoder.credential.renewable, true);
  assert.equal(by.qoder.account.user_id, "u-1234…2345");
  for (const secret of ["eyJhbGci", "pt-test", "jt-test", "dev-abcdef1234567890", "uid-1234567890abcdef"]) assert.ok(!r.text.includes(secret), "泄漏: " + secret);
  const exchanges = calls.filter((c) => c.path.endsWith("/jobToken/exchange")).length;
  assert.equal(exchanges, 1, "jobToken 应复用缓存，不应重复交换");
});

await t("一键签到：结果 / 运行记录 / 日志脱敏", async () => {
  WB.claimCode = 10001;
  QD.claimed = false;
  TRAE.checked = false;
  const r = await call("POST", "/api/checkin", { platform: "all" }, cookie);
  assert.equal(r.status, 200);
  assert.equal(r.data.results.length, 3);
  assert.equal(r.data.results.find((x) => x.id === "workbuddy").ok, true);
  assert.match(r.data.results.find((x) => x.id === "trae").message, /签到成功 \+200/);
  assert.match(r.data.results.find((x) => x.id === "qoder").message, /领取成功 \+100 Credits/);
  assert.ok(r.data.runs.length >= 3);
  const stored = await env.CHECKIN_KV.get("runs", "json");
  assert.equal(stored.list.filter((x) => x.kind === "checkin").length, 3);
  const single = await call("POST", "/api/checkin", { platform: "trae" }, cookie);
  assert.match(single.data.results[0].message, /今日已签到，跳过/);
  assert.equal((await call("POST", "/api/checkin", { platform: "zzz" }, cookie)).status, 400);
  WB.claimCode = 0;
});

await t("派猫猫旅行：idle → 派出", async () => {
  const r = await call("POST", "/api/travel", {}, cookie);
  assert.equal(r.data.ok, true, r.text);
  assert.match(r.data.message, /派遣成功/);
  const stored = await env.CHECKIN_KV.get("runs", "json");
  assert.equal(stored.list.filter((x) => x.kind === "travel").length, 1);
});

await t("Cron：到点执行一次并去重，非到点不执行", async () => {
  await env.CHECKIN_KV.put("runs", JSON.stringify({ list: [], done: {} }));
  TRAE.checked = false; QD.claimed = false; WB.claimCode = 0; // 三个平台都回到「今日未签到」
  const due = new Date("2026-12-04T08:20:00+08:00").getTime();
  const before = calls.length;
  const c1 = { scheduledTime: due };
  await mod.scheduled(c1, env, ctx);
  await Promise.all(ctx.pending); ctx.pending = [];
  assert.ok(calls.length - before >= 6, "应触发各平台签到 + 旅行请求");
  let runs = await env.CHECKIN_KV.get("runs", "json");
  assert.equal(runs.list.filter((x) => x.trigger === "cron" && x.kind === "checkin").length, 3);
  assert.equal(runs.list.filter((x) => x.trigger === "cron" && x.kind === "travel").length, 1);
  assert.deepEqual(Object.keys(runs.done).sort(), ["2026-12-04|08:15|checkin", "2026-12-04|08:15|travel"]);
  const mid = calls.length;
  await mod.scheduled({ scheduledTime: due + 5 * 60000 }, env, ctx);
  await Promise.all(ctx.pending); ctx.pending = [];
  assert.equal(calls.length, mid, "同一轮不应重复执行");
  runs = await env.CHECKIN_KV.get("runs", "json");
  assert.equal(runs.list.filter((x) => x.trigger === "cron").length, 4);
  QD.claimed = false; TRAE.checked = false; // 新的一天，活动可再次领取
  // 第二天同一时间：done 表按日期隔离，可再次执行
  await mod.scheduled({ scheduledTime: due + 86400000 }, env, ctx);
  await Promise.all(ctx.pending); ctx.pending = [];
  runs = await env.CHECKIN_KV.get("runs", "json");
  assert.equal(runs.list.filter((x) => x.trigger === "cron").length, 8);
  // 非到点（12:00 签到时间在 11:50 不触发）
  const off = calls.length;
  await mod.scheduled({ scheduledTime: new Date("2026-12-05T11:50:00+08:00").getTime() }, env, ctx);
  await Promise.all(ctx.pending); ctx.pending = [];
  assert.equal(calls.length, off);
});

await t("清除凭证：状态与 jobToken 缓存一起清掉", async () => {
  const r = await call("POST", "/api/credential/clear", { platform: "qoder" }, cookie);
  assert.equal(r.data.ok, true);
  assert.equal((await env.CHECKIN_KV.get("state", "json")).credentials.qoder, undefined);
  assert.equal(await env.CHECKIN_KV.get("qoder_jobtoken"), null);
  const p = await call("GET", "/api/platforms", undefined, cookie);
  assert.equal(p.data.platforms.find((x) => x.id === "qoder").logged_in, false);
});

await t("匿名 logout 不会让已登录会话失效", async () => {
  const r = await call("POST", "/api/logout", {});                 // 不带 Cookie
  assert.equal(r.status, 200);
  assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await call("GET", "/api/platforms", undefined, cookie)).status, 200, "匿名退出不应递增 session_gen");
});

await t("退出登录后 Cookie 失效", async () => {
  const r = await call("POST", "/api/logout", {}, cookie);
  assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
  // 服务端在 KV 中记录 session_gen：退出后旧 Cookie 立即失效，而不是只靠浏览器删 Cookie
  assert.equal((await call("GET", "/api/platforms", undefined, cookie)).status, 401);
  assert.equal((await call("GET", "/api/platforms", undefined, "sc_session=1.bad")).status, 401);
  assert.equal((await call("GET", "/api/platforms", undefined, "sc_session=abc.bad")).status, 401);
});

await t("演示模式：无口令时所有接口开放但只返回演示数据、不写入", async () => {
  const demoEnv = { CHECKIN_KV: env.CHECKIN_KV, TZ_NAME: "Asia/Shanghai" };
  const h = await mod.fetch(new Request("https://x.example/api/health"), demoEnv, ctx);
  assert.equal((await h.json()).demo, true);
  const p = await mod.fetch(new Request("https://x.example/api/platforms"), demoEnv, ctx);
  const pd = await p.json();
  assert.equal(pd.demo, true);
  assert.equal(pd.platforms[0].name, "WorkBuddy / CodeBuddy CN");
  const before = JSON.stringify(await env.CHECKIN_KV.get("state", "json"));
  const c = await mod.fetch(new Request("https://x.example/api/credential", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ platform: "trae", token: "x".repeat(30) }) }), demoEnv, ctx);
  assert.equal((await c.json()).demo, true);
  assert.equal(JSON.stringify(await env.CHECKIN_KV.get("state", "json")), before, "演示模式不应写入凭证");
  const n = calls.length;
  const d = { scheduledTime: new Date("2026-12-06T08:20:00+08:00").getTime() };
  await mod.scheduled(d, demoEnv, ctx);
  await Promise.all(ctx.pending); ctx.pending = [];
  assert.equal(calls.length, n, "演示模式 Cron 不应调用任何平台接口");
});

await t("静态资源：带安全头返回", async () => {
  const assetsEnv = { ...env, ASSETS: { fetch: async () => new Response("<!doctype html><title>t</title>", { headers: { "Content-Type": "text/html" } }) } };
  const r = await mod.fetch(new Request("https://x.example/"), assetsEnv, ctx);
  assert.equal(r.status, 200);
  assert.ok(r.headers.get("content-security-policy").includes("script-src 'self'"));
  assert.equal(r.headers.get("x-frame-options"), "DENY");
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
