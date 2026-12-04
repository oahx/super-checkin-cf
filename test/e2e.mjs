#!/usr/bin/env node
/**
 * 前端端到端测试：用本机已安装的 Chrome / Edge（无头模式，CDP 协议）打开 test/dev-server.mjs，
 * 验证登录、渲染、设置弹窗、凭证弹窗与本地文件解析、XSS 转义、退出登录、演示模式、静态回退。
 *   node test/e2e.mjs            （可用 CHROME_PATH 指定浏览器；截图写到 test/screenshots/）
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createHash, createCipheriv, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./dev-server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(HERE, "screenshots");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (buf) => Buffer.from(buf).toString("base64url");

// ---------------------------------------------------------------- 夹具：合成凭证
const makeJwt = (exp, extra = {}) => `${b64u('{"alg":"HS256"}')}.${b64u(JSON.stringify({ exp, ...extra }))}.${b64u("sig")}`;
/** 与上游 providers.py / 前端 traeDecrypt 相同的 AES-128-CBC 信封：6 字节头 || key[32] || AES(key→SHA512‖(URE^DRE)→SHA512)[HMAC64 ‖ PKCS7(JSON)] */
function traeEnvelope(obj, key = randomBytes(32)) {
  const URE = Buffer.from([82,9,106,213,48,54,165,56,191,64,163,158,129,243,215,251,124,227,57,130,155,47,255,135,52,142,67,68,196,222,233,203,84,123,148,50,166,194,35,61,238,76,149,11,66,250,195,78,8,46,161,102,40,217,36,178,118,91,162,73,109,139,209,37]);
  const DRE = Buffer.from([31,221,168,51,136,7,199,49,177,18,16,89,39,128,236,95,96,81,127,169,25,181,74,13,45,229,122,159,147,201,156,239,160,224,59,77,174,42,245,176,200,235,187,60,131,83,153,97,23,43,4,126,186,119,214,38,225,105,20,99,85,33,12,125]);
  const sha = createHash("sha512").update(key).digest();
  const xor = Buffer.alloc(64); for (let i = 0; i < 64; i++) xor[i] = URE[i] ^ DRE[i];
  const fin = createHash("sha512").update(Buffer.concat([sha, xor])).digest();
  const cipher = createCipheriv("aes-128-cbc", fin.subarray(0, 16), fin.subarray(16, 32));
  const plain = Buffer.concat([randomBytes(64), Buffer.from(JSON.stringify(obj), "utf8")]);
  return Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 1]), key, cipher.update(plain), cipher.final()]).toString("base64");
}
/** 与 Worker seal() 同格式：AES-GCM，密钥 = SHA256("token:" + (TOKEN_KEY || ACCESS_PASSWORD || demo)) */
async function sealLikeWorker(password, obj) {
  const key = createHash("sha256").update(`token:${password}`).digest();
  const { subtle } = globalThis.crypto;
  const k = await subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const iv = randomBytes(12);
  const ct = Buffer.from(await subtle.encrypt({ name: "AES-GCM", iv }, k, Buffer.from(JSON.stringify(obj), "utf8")));
  return Buffer.concat([iv, ct]).toString("base64");
}

// ---------------------------------------------------------------- 夹具：浏览器 + CDP
function findBrowser() {
  const cands = [process.env.CHROME_PATH, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"), "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"];
  const pw = path.join(process.env.LOCALAPPDATA || "", "ms-playwright");
  if (existsSync(pw)) for (const d of readdirSync(pw)) if (d.startsWith("chromium-")) cands.push(path.join(pw, d, "chrome-win64", "chrome.exe"), path.join(pw, d, "chrome-win", "chrome.exe"));
  return cands.filter(Boolean).find((p) => existsSync(p)) || null;
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = [];
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
      if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.reject(new Error(`${m.error.message} (${m.error.data || ""})`)) : p.resolve(m.result); }
      else if (m.method) for (const l of this.listeners) l(m);
    });
  }
  static connect(url) {
    return new Promise(async (resolve, reject) => {
      const ws = new WebSocket(url);
      const t = setTimeout(() => reject(new Error("CDP websocket timeout")), 10000);
      ws.addEventListener("open", () => { clearTimeout(t); resolve(new CDP(ws)); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("CDP websocket error")); }, { once: true });
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params, sessionId })); });
  }
  on(fn) { this.listeners.push(fn); }
  close() { this.ws.close(); }
}

async function launchBrowser() {
  const exe = findBrowser();
  if (!exe) throw new Error("找不到 Chrome/Edge，可用 CHROME_PATH 指定");
  const profile = await mkdtemp(path.join(os.tmpdir(), "sc-e2e-"));
  const dbgPort = 9400 + Math.floor(Math.random() * 400);
  const proc = spawn(exe, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-background-networking", "--disable-component-update", "--mute-audio", "--hide-scrollbars",
    `--user-data-dir=${profile}`, `--remote-debugging-port=${dbgPort}`, "--window-size=1280,1000", "about:blank"], { stdio: "ignore", windowsHide: true });
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${dbgPort}/json/version`); if (r.ok) { const v = await r.json(); return { exe, proc, profile, cdp: await CDP.connect(v.webSocketDebuggerUrl) }; } } catch { /* not yet */ }
    await sleep(100);
  }
  throw new Error("浏览器没有在 10 秒内打开调试端口");
}

// ---------------------------------------------------------------- 页面驱动
async function openPage(browser) {
  const { cdp } = browser;
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const problems = [];
  cdp.on((m) => {
    if (m.sessionId !== sessionId) return;
    const d = m.params;
    if (m.method === "Runtime.exceptionThrown") problems.push("JS 异常: " + (d.exceptionDetails.exception?.description || d.exceptionDetails.text));
    if (m.method === "Runtime.consoleAPICalled" && d.type === "error") problems.push("console.error: " + d.args.map((a) => a.value ?? a.description ?? "").join(" "));
    if (m.method === "Log.entryAdded" && d.entry.level === "error" && d.entry.source !== "network") problems.push(`log[${d.entry.source}]: ${d.entry.text}`);
  });
  for (const dom of ["Page", "Runtime", "Log", "Network"]) await cdp.send(`${dom}.enable`, {}, sessionId);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);
  const evaluate = async (expression) => {
    const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error("页面内执行异常: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const waitFor = async (expr, label, timeout = 10000) => {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < timeout) {
      try { if (await evaluate(expr)) return true; } catch (e) { last = e; }
      await sleep(50);
    }
    let detail = "";
      try { detail = JSON.stringify(await evaluate(`({ msg: (document.getElementById("credMsg") || document.getElementById("loginMsg") || document.getElementById("setMsg") || {}).textContent, cls: (document.getElementById("credMsg") || {}).className, cred: ((document.getElementById("credInput") || {}).value || "").slice(0, 24), files: (document.getElementById("credFile") || { files: [] }).files.length, mask: document.getElementById("mask").classList.contains("on"), log: document.getElementById("log").textContent.slice(-240) })`)); } catch { /* ignore */ }
      throw new Error(`等待超时: ${label}${last ? "（" + last.message + "）" : ""} ${detail}`);
  };
  const goto = async (url) => { await cdp.send("Network.clearBrowserCookies", {}, sessionId); await cdp.send("Page.navigate", { url }, sessionId); await waitFor(`document.readyState === "complete"`, "load " + url); };
  const shot = async (name) => { mkdirSync(SHOTS, { recursive: true }); const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId); writeFileSync(path.join(SHOTS, name + ".png"), Buffer.from(data, "base64")); };
  const click = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const fill = (id, value) => evaluate(`document.getElementById(${JSON.stringify(id)}).value = ${JSON.stringify(value)}`);
  const feedFile = (name, text) => evaluate(`(() => { const input = document.getElementById("credFile"); const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(text)}], ${JSON.stringify(name)}, { type: "application/json" })); input.files = dt.files; input.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  return { evaluate, waitFor, goto, shot, click, fill, feedFile, problems };
}

// ---------------------------------------------------------------- 断言
const results = [];
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const eq = (a, b, what) => assert(a === b, `${what}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok   ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e.message).split("\n").join("\n       ")}`); }
}
const noConsoleProblems = (page) => check("控制台无 JS 异常 / CSP 违规（network 4xx 除外）", () => assert(page.problems.length === 0, page.problems.join("\n")));

// ---------------------------------------------------------------- 场景 A：口令模式
async function scenarioPassword(browser) {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const seededToken = makeJwt(future, { sub: "seeded" });
  const xss = '<img src=x onerror="window.__xss=1">';
  const sealed = await sealLikeWorker("pw-e2e", { token: seededToken, device_id: "dev-seed-0001", region: xss, user_id: "10086", exp: future, saved_at: Date.now() });
  const kv = [
    ["state", JSON.stringify({ rev: 0, session_gen: 0, credentials: { trae: { sealed, exp: future } }, settings: { checkin_times: "08:15,10:15", travel_times: "08:15,12:30,16:45,21:00" } })],
    ["runs", JSON.stringify({ list: [{ ts: Date.now(), kind: "checkin", trigger: "cron", time: "08:15", platform: "trae", ok: false, message: `${xss} 签到失败（注入测试）` }], done: {} })],
  ];
  const srv = await startServer({ port: 0, password: "pw-e2e", kv });
  const page = await openPage(browser);
  try {
    await page.goto(srv.url + "/");
    await page.waitFor(`document.getElementById("loginCard") && !document.getElementById("loginCard").classList.contains("hidden")`, "登录卡片");
    await check("口令模式：未登录只显示登录卡片，页面里没有任何平台数据", async () => {
      const r = await page.evaluate(`({ login: !document.getElementById("loginCard").classList.contains("hidden"), mainHidden: document.getElementById("main").classList.contains("hidden"), logout: !document.getElementById("logout").classList.contains("hidden"), banner: document.getElementById("banner").classList.contains("on"), gridEmpty: document.querySelectorAll("#grid .card:not(.empty), #grid [data-act]").length === 0 })`);
      assert(r.login && r.mainHidden && r.logout && !r.banner && r.gridEmpty, JSON.stringify(r));
    });
    await page.shot("01-login");
    await page.fill("password", "wrong-password");
    await page.evaluate(`document.getElementById("loginForm").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))`);
    await page.waitFor(`document.getElementById("loginMsg").classList.contains("err")`, "错误口令提示");
    await check("口令模式：错误口令提示「口令错误」且停留在登录页", async () => {
      eq(await page.evaluate(`document.getElementById("loginMsg").textContent`), "口令错误", "loginMsg");
      assert(await page.evaluate(`document.getElementById("main").classList.contains("hidden")`), "main visible");
    });
    await page.fill("password", "pw-e2e");
    await page.evaluate(`document.getElementById("loginForm").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))`);
    await page.waitFor(`document.querySelectorAll("#grid .card").length === 3`, "3 张卡片");
    await check("登录后渲染 3 张平台卡片、定时表、运行记录", async () => {
      const r = await page.evaluate(`({ cards: document.querySelectorAll("#grid .card").length, sched: document.getElementById("schedule").textContent, runs: document.querySelectorAll("#runs tbody tr").length, main: !document.getElementById("main").classList.contains("hidden"), loginHidden: document.getElementById("loginCard").classList.contains("hidden") })`);
      assert(r.cards === 3 && r.main && r.loginHidden, JSON.stringify(r));
      assert(r.sched.includes("08:15") && r.sched.includes("北京时间") && r.sched.includes("v1.0.0"), r.sched);
      assert(r.runs === 1, "runs=" + r.runs);
    });
    await check("XSS 转义：运行记录与账号字段里的 HTML 只作为文本显示", async () => {
      const r = await page.evaluate(`({ imgs: document.querySelectorAll("#grid img, #runs img, #banner img").length, xss: typeof window.__xss, runText: document.querySelector("#runs td.msg").textContent, acctText: document.querySelector('#grid [data-act="cred"][data-id="trae"]').closest(".card").querySelector(".acct").textContent })`);
      assert(r.imgs === 0 && r.xss === "undefined", `imgs=${r.imgs} xss=${r.xss}`);
      assert(r.runText.includes("<img") && r.acctText.includes("<img"), "应显示字面量文本: " + JSON.stringify(r));
    });
    await check("令牌不进页面：保存的 JWT 没有出现在任何 DOM 节点里", async () => assert(!(await page.evaluate(`document.documentElement.outerHTML`)).includes(seededToken), "token leaked into DOM"));
    await check("未登录平台：凭证失效/缺失的卡片显示「未登录」，签到与清除按钮禁用", async () => {
      const r = await page.evaluate(`[...document.querySelectorAll("#grid .card")].map((c) => ({ id: c.querySelector('[data-act="checkin"]').dataset.id, tag: c.querySelector(".tag").textContent, checkin: c.querySelector('[data-act="checkin"]').disabled, clear: c.querySelector('[data-act="clear"]').disabled, off: c.classList.contains("off") }))`);
      for (const c of r) assert(c.tag === "未登录" && c.checkin && c.clear && c.off, JSON.stringify(r));
    });
    // ---- 设置弹窗
    await page.click("#settings");
    await page.waitFor(`document.getElementById("mask").classList.contains("on") && !!document.getElementById("setSave")`, "设置弹窗");
    await page.fill("setCheckin", "25:99");
    await page.click("#setSave");
    await page.waitFor(`document.getElementById("setMsg").classList.contains("err")`, "设置错误提示");
    await check("设置弹窗：非法时间被服务端拒绝并在弹窗内提示", async () => assert((await page.evaluate(`document.getElementById("setMsg").textContent`)).includes("签到时间"), "提示文本"));
    await page.fill("setCheckin", "09:00, 12:30");
    await page.fill("setTravel", "10:05");
    await page.click("#setSave");
    await page.waitFor(`!document.getElementById("mask").classList.contains("on")`, "设置弹窗关闭");
    await check("设置弹窗：保存后定时表刷新，服务端已持久化", async () => {
      const r = await page.evaluate(`(async () => ({ sched: document.getElementById("schedule").textContent, saved: (await (await fetch("/api/platforms")).json()).settings }))()`);
      assert(r.sched.includes("09:00") && r.sched.includes("10:05"), r.sched);
      eq(r.saved.checkin_times, "09:00,12:30", "checkin_times"); eq(r.saved.travel_times, "10:05", "travel_times");
    });
    await page.shot("02-main");
    // ---- 凭证弹窗：TRAE storage.json 本地解析
    await page.click('#grid button[data-act="cred"][data-id="trae"]');
    await page.waitFor(`document.getElementById("mask").classList.contains("on") && !!document.getElementById("credFile")`, "凭证弹窗");
    const goodToken = makeJwt(future, { sub: "from-storage" });
    const storage = {
      "iCubeAuthInfo://other-entry:x": "not-an-envelope" + "x".repeat(110),                                     // 坏信封 → 跳过
      "iCubeAuthInfo://stale-account": traeEnvelope({ token: makeJwt(Math.floor(Date.now() / 1000) - 86400), userId: 1 }),   // 过期 → 跳过
      "iCubeAuthInfo://icube-dc:dev-e2e-abcdef": traeEnvelope({ token: goodToken, userRegion: { region: "CN" }, userId: 10086 }),
    };
    await page.feedFile("storage.json", JSON.stringify(storage));
    await page.waitFor(`document.getElementById("credInput").value.startsWith("eyJ")`, "token 解析");
    await check("凭证弹窗：storage.json 在浏览器本地解出 token / device_id / 区域 / 用户（跳过坏条目与过期 token）", async () => {
      const r = await page.evaluate(`({ token: document.getElementById("credInput").value, dev: document.getElementById("f_device_id").value, region: document.getElementById("f_region").value, uid: document.getElementById("f_user_id").value, cls: document.getElementById("credMsg").className, name: document.getElementById("credFileName").textContent, fileCleared: document.getElementById("credFile").value === "" })`);
      eq(r.token, goodToken, "token"); eq(r.dev, "dev-e2e-abcdef", "device_id"); eq(r.region, "CN", "region"); eq(r.uid, "10086", "user_id");
      assert(r.cls.includes("ok") && r.fileCleared && r.name === "storage.json", JSON.stringify(r));
    });
    await check("凭证弹窗：说明文字明确「文件只在本浏览器里解析，不会上传」", async () => assert((await page.evaluate(`document.getElementById("modal").textContent`)).includes("不会上传"), "缺提示"));
    await page.shot("03-cred-modal");
    const stateBefore = srv.kv.map.get("state");
    await page.click("#credSave");
    await page.waitFor(`document.getElementById("credMsg").classList.contains("err")`, "校验失败提示");
    await check("保存凭证：平台校验失败（本地禁网 → 401）时不落盘，弹窗保持打开", async () => {
      const r = await page.evaluate(`({ msg: document.getElementById("credMsg").textContent, open: document.getElementById("mask").classList.contains("on"), btn: document.getElementById("credSave").disabled })`);
      assert(r.msg.includes("未保存"), r.msg); assert(r.open && !r.btn, JSON.stringify(r));
      eq(srv.kv.map.get("state"), stateBefore, "KV state");
    });
    await page.feedFile("local_env.json", JSON.stringify({ device_id: "dev-from-localenv" }));
    await page.waitFor(`document.getElementById("f_device_id").value === "dev-from-localenv"`, "local_env 解析");
    await check("凭证弹窗：local_env.json 只填 device_id 并提示还需 storage.json", async () => assert((await page.evaluate(`document.getElementById("credMsg").textContent`)).includes("local_env.json"), "提示文本"));
    await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await page.waitFor(`!document.getElementById("mask").classList.contains("on")`, "Esc 关闭");
    await check("按 Esc 关闭弹窗并清空弹窗内容", async () => eq(await page.evaluate(`document.getElementById("modal").innerHTML`), "", "modal"));
    // ---- 凭证弹窗：WorkBuddy workbuddy-desktop.info
    await page.click('#grid button[data-act="cred"][data-id="workbuddy"]');
    await page.waitFor(`!!document.getElementById("credFile")`, "WorkBuddy 凭证弹窗");
    const wbToken = makeJwt(future, { sub: "wb" });
    await page.feedFile("workbuddy-desktop.info", JSON.stringify({ auth: { accessToken: wbToken }, account: { uid: "u-wb-001" } }));
    await page.waitFor(`document.getElementById("credInput").value === ${JSON.stringify(wbToken)}`, "WorkBuddy token 解析");
    await check("凭证弹窗：workbuddy-desktop.info 解析出 accessToken 与 uid", async () => eq(await page.evaluate(`document.getElementById("f_uid").value`), "u-wb-001", "uid"));
    await page.feedFile("workbuddy-desktop.info", JSON.stringify({ auth: { accessToken: { $wbEncrypted: 1, envelope: "xx" } }, account: { uid: "u-wb-002" } }));
    await page.waitFor(`document.getElementById("credMsg").classList.contains("err")`, "加密存储提示");
    await check("凭证弹窗：新版加密存储（$wbEncrypted）给出明确提示，不误导", async () => assert((await page.evaluate(`document.getElementById("credMsg").textContent`)).includes("$wbEncrypted"), "提示文本"));
    await page.click("#mClose");
    await page.waitFor(`!document.getElementById("mask").classList.contains("on")`, "关闭按钮");
    // ---- 一键签到
    await page.click("#all");
    await page.waitFor(`document.querySelectorAll("#runs tbody tr").length >= 2`, "运行记录更新");
    await page.waitFor(`!document.getElementById("all").disabled`, "按钮恢复");
    await check("一键签到：每个平台都有结果；有凭证的平台写入一条「手动 · 签到」记录（未配置的不写）；按钮恢复可用", async () => {
      const r = await page.evaluate(`({ rows: [...document.querySelectorAll("#runs tbody tr")].map((tr) => [...tr.children].map((td) => td.textContent)), log: document.getElementById("log").textContent, top: document.querySelector("#runs tbody tr").className })`);
      assert(r.log.includes("TRAE") && r.log.includes("WorkBuddy") && r.log.includes("Qoder"), r.log);
      const manual = r.rows.filter((c) => c[1] === "签到" && c[2] === "手动" && c[3].includes("TRAE"));
      assert(manual.length === 1 && r.rows.length === 2, JSON.stringify(r.rows));
      assert(r.top === "err" && manual[0][4].includes("签到失败"), JSON.stringify(r.top));
    });
    await page.shot("04-after-checkin");
    // ---- bfcache：会话在别处失效（模拟另一个标签页退出登录），然后浏览器从「后退」缓存恢复本页
    await page.evaluate(`fetch("/api/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })`);
    assert(await page.evaluate(`document.querySelectorAll("#grid .card").length === 3`), "模拟前置：旧卡片应仍在");
    await page.evaluate(`window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))`);
    await page.waitFor(`!document.getElementById("loginCard").classList.contains("hidden")`, "bfcache 恢复后登录卡片");
    await check("bfcache 恢复：会话在别处失效后，pageshow(persisted) 重新拉取并清空旧数据", async () => {
      const r = await page.evaluate(`({ cards: document.querySelectorAll("#grid .card:not(.empty)").length, buttons: document.querySelectorAll("#grid [data-act]").length, acct: document.querySelectorAll("#grid .acct").length, login: !document.getElementById("loginCard").classList.contains("hidden"), mainHidden: document.getElementById("main").classList.contains("hidden"), status: null })`);
      assert(r.login && r.cards === 0 && r.buttons === 0 && r.acct === 0 && r.mainHidden, JSON.stringify(r));
      eq(await page.evaluate(`fetch("/api/platforms").then((x) => x.status)`), 401, "platforms after bfcache restore");
    });
    // 重新登录，继续下面的退出登录用例
    await page.fill("password", "pw-e2e");
    await page.evaluate(`document.getElementById("loginForm").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))`);
    await page.waitFor(`document.querySelectorAll("#grid .card").length === 3`, "重新登录后 3 张卡片");
    // ---- 退出登录
    await page.click("#logout");
    await page.waitFor(`!document.getElementById("loginCard").classList.contains("hidden")`, "退出后登录卡片");
    await check("退出登录：回到登录页、清空平台数据，旧 Cookie 立即失效（401）", async () => {
      const r = await page.evaluate(`(async () => ({ status: (await fetch("/api/platforms")).status, buttons: document.querySelectorAll("#grid [data-act]").length, placeholder: document.getElementById("grid").textContent.includes("没有可显示的平台"), runsEmpty: !!document.querySelector("#runs .empty"), mainHidden: document.getElementById("main").classList.contains("hidden"), acct: document.querySelectorAll("#grid .acct").length }))()`);
      eq(r.status, 401, "status after logout"); assert(r.buttons === 0 && r.placeholder && r.runsEmpty && r.mainHidden && r.acct === 0, JSON.stringify(r));
    });
    await check("登录限速：连续 5 次错误口令后第 6 次返回 429（retry_after）", async () => {
      const r = await page.evaluate(`(async () => { let last; for (let i = 0; i < 6; i++) { const res = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "x" + i }) }); last = { status: res.status, body: await res.json() }; } return last; })()`);
      eq(r.status, 429, "6th login"); assert(r.body.retry_after > 0, JSON.stringify(r));
    });
    await noConsoleProblems(page);
  } finally { await srv.close(); }
}

// ---------------------------------------------------------------- 场景 B：演示模式
async function scenarioDemo(browser) {
  const srv = await startServer({ port: 0 });
  const page = await openPage(browser);
  try {
    await page.goto(srv.url + "/");
    await page.waitFor(`document.querySelectorAll("#grid .card").length === 3`, "演示卡片");
    await check("演示模式：横幅说明 + 3 张演示卡片 + 没有登录页 / 退出按钮", async () => {
      const r = await page.evaluate(`({ banner: document.getElementById("banner").textContent, on: document.getElementById("banner").classList.contains("on"), cards: document.querySelectorAll("#grid .card").length, logoutHidden: document.getElementById("logout").classList.contains("hidden"), loginHidden: document.getElementById("loginCard").classList.contains("hidden") })`);
      assert(r.on && r.banner.includes("演示模式"), r.banner); assert(r.cards === 3 && r.logoutHidden && r.loginHidden, JSON.stringify(r));
    });
    await page.click("#all");
    await page.waitFor(`document.getElementById("log").textContent.includes("签到成功（演示）")`, "演示签到日志");
    await check("演示模式：签到只返回演示结果，不写任何 KV", async () => { assert(!srv.kv, "演示模式不应绑定 KV"); assert(!(await page.evaluate(`document.getElementById("all").disabled`)), "按钮卡死"); });
    await page.shot("05-demo");
    await noConsoleProblems(page);
  } finally { await srv.close(); }
}

// ---------------------------------------------------------------- 场景 C：纯静态托管
async function scenarioStatic(browser) {
  const srv = await startServer({ port: 0, withWorker: false });
  const page = await openPage(browser);
  try {
    await page.goto(srv.url + "/");
    await page.waitFor(`document.querySelectorAll("#grid .card").length === 3`, "静态演示卡片");
    await check("纯静态托管：/api 不可达时显示回退横幅与内置演示数据", async () => {
      const r = await page.evaluate(`({ banner: document.getElementById("banner").textContent, log: document.getElementById("log").textContent, main: !document.getElementById("main").classList.contains("hidden"), loginHidden: document.getElementById("loginCard").classList.contains("hidden") })`);
      assert(r.banner.includes("静态托管模式") && r.banner.includes("wrangler deploy"), r.banner); assert(r.log.includes("纯静态托管"), r.log); assert(r.main && r.loginHidden, JSON.stringify(r));
    });
    await page.click("#all");
    await page.waitFor(`document.getElementById("log").textContent.includes("签到失败")`, "静态模式签到提示");
    await check("纯静态托管：点签到给出失败提示而不是卡死", async () => assert(!(await page.evaluate(`document.getElementById("all").disabled`)), "按钮卡死"));
    await page.shot("06-static");
    await noConsoleProblems(page);
  } finally { await srv.close(); }
}

// ---------------------------------------------------------------- main
const browser = await launchBrowser();
console.log(`浏览器: ${browser.exe}`);
try {
  console.log("— 口令模式 —"); await scenarioPassword(browser);
  console.log("— 演示模式 —"); await scenarioDemo(browser);
  console.log("— 纯静态托管 —"); await scenarioStatic(browser);
} catch (e) {
  results.push(false); console.log("  FAIL 测试流程中断: " + (e.stack || e.message));
} finally {
  try { browser.cdp.close(); } catch { /* ignore */ }
  spawn("taskkill", ["/pid", String(browser.proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  await sleep(600);
  const tmp = path.resolve(os.tmpdir()) + path.sep;
  if (path.resolve(browser.profile).startsWith(tmp) && path.basename(browser.profile).startsWith("sc-e2e-")) {
    try { rmSync(browser.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.log(`  (临时浏览器目录未能删除: ${browser.profile} — ${e.message})`); }
  }
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
