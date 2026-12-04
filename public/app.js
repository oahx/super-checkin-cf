/* 超级签到助手 · Cloudflare 版 — 前端逻辑（CSP：无内联脚本，所有动态字符串经 esc() 转义） */
"use strict";
(() => {
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const state = { auth: "open", demo: false, version: "", platforms: [], runs: [], settings: {}, serverTime: "", rev: 0, staticMode: false };
let busy = false;

class ApiError extends Error {
  constructor(msg, status, data) { super(msg); this.status = status; this.data = data; }
}

/* ---------------- 日志 ---------------- */
function log(msg, cls = "i") {
  const box = $("log");
  const line = document.createElement("div");
  const t = document.createElement("span"); t.className = "t"; t.textContent = `[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] `;
  const body = document.createElement("span"); body.className = cls; body.textContent = msg;
  line.append(t, body);
  box.appendChild(line);
  while (box.childNodes.length > 300) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

/* ---------------- API ---------------- */
async function api(path, body) {
  const init = { method: body === undefined ? "GET" : "POST", credentials: "same-origin", headers: { Accept: "application/json" } };
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body || {}); }
  let res;
  try { res = await fetch(path, init); } catch (e) { throw new ApiError("网络错误：" + e.message, 0, null); }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.status === 401 && path !== "/api/login") { showLogin(); throw new ApiError("未登录或会话已过期", 401, data); }
  if (res.status === 429) {
    const s = (data && data.retry_after) || 900;
    throw new ApiError(`尝试次数过多，请 ${Math.ceil(s / 60)} 分钟后再试`, 429, data);
  }
  if (!res.ok || !data) throw new ApiError((data && (data.error || data.message)) || `HTTP ${res.status}`, res.status, data);
  return data;
}

/* ---------------- 登录 / 壳 ---------------- */
function showLogin() {
  $("loginCard").classList.remove("hidden");
  $("main").classList.add("hidden");
  $("actions").classList.add("hidden");               // 未登录时不显示定时 / 签到 / 退出
  const pw = $("password"); pw.value = "";
  setTimeout(() => pw.focus(), 0);
}
function showMain() { $("loginCard").classList.add("hidden"); $("main").classList.remove("hidden"); $("actions").classList.remove("hidden"); }

async function doLogin(e) {
  e.preventDefault();
  const btn = $("loginBtn"), msg = $("loginMsg");
  btn.disabled = true; msg.className = "msg"; msg.textContent = "登录中…";
  try {
    await api("/api/login", { password: $("password").value });
    msg.textContent = ""; $("password").value = "";
    log("登录成功", "s");
    await refreshAll(true);
  } catch (err) {
    msg.className = "msg err";
    msg.textContent = err.status === 401 ? "口令错误" : err.message;
  } finally { btn.disabled = false; }
}

async function doLogout() {
  try { await api("/api/logout", {}); } catch { /* 忽略：无论如何都回到登录页 */ }
  log("已退出登录", "w");
  state.platforms = []; state.runs = [];
  renderAll();
  showLogin();
}

function renderBanner() {
  const b = $("banner");
  let html = "";
  if (state.staticMode) {
    html = `<b>静态托管模式</b> —— 当前站点只有静态页面，<code>/api/health</code> 不可达，说明 Worker 没有部署。下面是内置演示数据，签到 / 保存凭证都不可用。请按 README 用 <code>wrangler deploy</code> 部署。`;
  } else if (state.demo) {
    html = `<b>演示模式</b> —— 还没有配置 <code>ACCESS_PASSWORD</code> 或 KV 绑定，页面展示的是演示数据：不会保存任何凭证，也不会真正签到。配置好后重新部署即可。`;
  }
  b.innerHTML = html;
  b.classList.toggle("on", !!html);
}

function applyPayload(d) {
  state.platforms = Array.isArray(d.platforms) ? d.platforms : [];
  state.runs = Array.isArray(d.runs) ? d.runs : [];
  if (d.settings) state.settings = d.settings;
  state.demo = !!d.demo;
  state.rev = Number(d.rev) || 0;
  state.serverTime = d.server_time || "";
  renderAll();
}

async function refreshAll(quiet) {
  try {
    applyPayload(await api("/api/platforms"));
    showMain();
    return true;
  } catch (e) {
    if (e.status === 401) { state.platforms = []; state.runs = []; renderAll(); }   // 会话失效就不保留旧数据（含从 bfcache 恢复的情况）
    if (!quiet || e.status !== 401) log("加载失败：" + e.message, "e");
    if (e.status !== 401 && state.auth === "open") showMain();
    return false;
  }
}

/* ---------------- 渲染 ---------------- */
const ACCOUNT_LABEL = { uid: "账号", user_id: "用户", nickname: "昵称", name: "名称", region: "区域", device_id: "设备" };
const KIND = { checkin: "签到", travel: "旅行" };
const TRIGGER = { cron: "定时", manual: "手动" };

function tagFor(p) {
  if (!p.logged_in) return '<span class="tag err">未登录</span>';
  if (p.today_done === true) return '<span class="tag ok">今日已领</span>';
  if (p.today_done === false) return '<span class="tag warn">待领取</span>';
  return '<span class="tag dim">可签到</span>';
}
function credLine(c) {
  if (!c || !c.expires_at) return "";
  if (c.renewable) return `<div class="cred dim">凭证自动续期（当前 token 至 ${esc(c.expires_at)}）</div>`;
  const cls = c.expired ? "err" : (c.expiring_soon ? "warn" : "dim");
  const text = c.expired
    ? `⚠ 登录态已过期（${esc(c.expires_at)}）—— 点下面「更新凭证」重新填入`
    : `凭证有效至 ${esc(c.expires_at)}（剩 ${esc(c.expires_days)} 天）`;
  return `<div class="cred ${cls}">${text}</div>`;
}
function metricsHtml(list) {
  if (!Array.isArray(list) || !list.length) return "";
  return '<div class="metrics">' + list.map((m) => {
    const ph = !m.value || m.value === "—";
    const cls = ph ? " ph" : (m.label === "剩余积分" ? " key" : "");
    return `<div class="metric"><div class="k">${esc(m.label)}</div><div class="v${cls}">${ph ? "—" : esc(m.value)}</div><div class="h">${esc(m.hint || "")}</div></div>`;
  }).join("") + "</div>";
}
function accountLine(p) {
  const entries = Object.entries(p.account || {}).filter(([k, v]) => ACCOUNT_LABEL[k] && v);
  const src = p.credential || {};
  const badge = src.kind === "manual" ? '<span class="src manual">手工录入</span>' : "";
  if (!entries.length && !badge) return "";
  const kvs = entries.map(([k, v]) => `<span class="kv"><b>${esc(ACCOUNT_LABEL[k])}</b> ${esc(v)}</span>`).join("");
  return `<div class="acct">${kvs}${badge}</div>`;
}
function travelBlock(p) {
  const t = p.travel;
  if (!t || !t.state || t.state === "unknown") return "";
  const cls = t.state === "traveling" ? "traveling" : (t.state === "arrived" ? "arrived" : (t.daily_limit ? "limited" : ""));
  let meta;
  if (t.state === "traveling") meta = `正在 ${esc(t.location || "路上")} · 预计 ${esc(t.arrive_text || "?")} 回来`;
  else if (t.state === "arrived") meta = `已从 ${esc(t.location || "旅途")} 归来，奖励还没领`;
  else if (t.daily_limit) meta = "今日旅行次数已用完，明天再来";
  else meta = "现在可以派猫猫出门";
  let label = "派猫猫去旅行";
  if (t.can_claim) label = "领取旅行奖励";
  else if (t.state === "traveling") label = "巡检一下（看回来没）";
  else if (t.daily_limit) label = "今日已达上限";
  const disabled = t.state === "idle" && t.daily_limit;
  return `<div class="grow"><div class="grow-h"><span>成长计划 · 派猫猫旅行</span><span class="grow-st ${cls}">${esc(t.state_text || "")}</span></div>` +
    (t.buddy ? `<div class="grow-buddy">${esc(t.buddy)}</div>` : "") +
    `<div class="grow-meta">${meta}</div><button type="button" data-act="travel" ${disabled ? "disabled" : ""}>${label}</button></div>`;
}
function cardHtml(p) {
  const off = !p.available ? " off" : "";
  return `<div class="card${off}">
    <div class="row"><div><div class="name">${esc(p.name)}</div><div class="vendor">${esc(p.vendor)} · ${esc(p.reward)}</div></div>${tagFor(p)}</div>
    <div class="status${p.logged_in ? "" : " muted"}" title="${esc(p.status_text || "")}">${esc(p.status_text || "")}</div>
    ${metricsHtml(p.metrics)}
    ${p.balance_note ? `<div class="bn">${esc(p.balance_note)}</div>` : ""}
    ${p.note ? `<div class="note-p">${esc(p.note)}</div>` : ""}
    ${credLine(p.credential)}
    ${accountLine(p)}
    ${travelBlock(p)}
    <div class="spacer"></div>
    <button type="button" data-act="checkin" data-id="${esc(p.id)}" ${!p.available ? "disabled" : ""}>签到</button>
    <div class="tools">
      <button type="button" class="mini" data-act="cred" data-id="${esc(p.id)}">更新凭证</button>
      <button type="button" class="mini" data-act="clear" data-id="${esc(p.id)}" ${p.logged_in ? "" : "disabled"}>清除凭证</button>
    </div>
  </div>`;
}
function renderRuns() {
  const el = $("runs");
  if (!state.runs.length) { el.innerHTML = '<div class="empty">还没有运行记录。到点后 Cron 会自动执行，也可以点「一键全部签到」。</div>'; return; }
  el.innerHTML = "<table><thead><tr><th>时间</th><th>类型</th><th>触发</th><th>平台</th><th>结果</th></tr></thead><tbody>" +
    state.runs.map((r) => `<tr class="${r.ok ? "ok" : "err"}"><td class="t">${esc(r.time)}</td><td>${esc(KIND[r.kind] || r.kind)}</td><td>${esc(TRIGGER[r.trigger] || r.trigger)}</td><td>${esc(r.platform_name || r.platform)}</td><td class="msg">${esc(r.message)}</td></tr>`).join("") +
    "</tbody></table>";
}
function timesText(s) { const list = String(s || "").split(",").map((x) => x.trim()).filter(Boolean); return list.length ? esc(list.join("、")) : "<i>未设置（不会定时执行）</i>"; }
function renderSchedule() {
  const s = state.settings || {};
  $("schedule").innerHTML =
    `<div class="sch"><span class="k">签到</span><span class="v">${timesText(s.checkin_times)}</span></div>` +
    `<div class="sch"><span class="k">旅行</span><span class="v">${timesText(s.travel_times)}</span></div>` +
    `<div class="sch-meta">北京时间（Asia/Shanghai）· Cron 每 5 分钟检查一次，到点后 15 分钟内执行一轮 · 服务器时间 <b>${esc(state.serverTime || "-")}</b>${state.version ? ` · v${esc(state.version)}` : ""}</div>`;
}
function renderAll() {
  $("grid").innerHTML = state.platforms.map(cardHtml).join("") || '<div class="card empty">没有可显示的平台。</div>';
  renderRuns();
  renderSchedule();
}

/* ---------------- 弹窗 ---------------- */
function openModal(html) { $("modal").innerHTML = html; $("mask").classList.add("on"); }
function closeModal() { $("mask").classList.remove("on"); $("modal").innerHTML = ""; }

async function withBusy(btn, fn) {
  if (busy) return;
  busy = true;
  const old = btn.innerHTML;
  btn.disabled = true; btn.innerHTML = '<span class="spin"></span>' + old;
  try { await fn(); } finally { busy = false; if (btn.isConnected) { btn.disabled = false; btn.innerHTML = old; } }
}

/* ---------------- 操作：签到 / 旅行 / 清除 ---------------- */
async function run(ids, btn) {
  await withBusy(btn, async () => {
    try {
      const d = await api("/api/checkin", { platform: ids.length === 1 ? ids[0] : "all" });
      for (const r of d.results || []) log(`${r.name}：${r.message}`, r.ok ? "s" : "e");
      if (Array.isArray(d.runs)) state.runs = d.runs;
      await refreshAll(true);
    } catch (e) { log("签到失败：" + e.message, "e"); }
  });
}
async function runTravel(btn) {
  await withBusy(btn, async () => {
    try {
      const d = await api("/api/travel", {});
      log(`派猫猫旅行：${d.message}`, d.ok ? "s" : "e");
      if (Array.isArray(d.runs)) state.runs = d.runs;
      await refreshAll(true);
    } catch (e) { log("派猫猫旅行失败：" + e.message, "e"); }
  });
}
async function clearCredential(id) {
  const p = state.platforms.find((x) => x.id === id);
  if (!window.confirm(`确定清除 ${p ? p.name : id} 保存的凭证？清除后该平台不再自动签到。`)) return;
  try {
    const d = await api("/api/credential/clear", { platform: id });
    log(d.message || "已清除", "i");
    await refreshAll(true);
  } catch (e) { log("清除失败：" + e.message, "e"); }
}

/* ---------------- 定时设置 ---------------- */
function openSettings() {
  const s = state.settings || {};
  openModal(`
    <h3>定时设置</h3>
    <div class="sub">格式 <code>HH:MM</code>，多个用英文逗号分隔；分钟须是 5 的倍数；每项最多 12 个。留空 = 关闭这类定时任务。</div>
    <label class="fld">签到时间<input id="setCheckin" type="text" value="${esc(s.checkin_times || "")}" placeholder="08:15,10:15" autocomplete="off"></label>
    <label class="fld">旅行时间<input id="setTravel" type="text" value="${esc(s.travel_times || "")}" placeholder="08:15,12:30,16:45,21:00" autocomplete="off"></label>
    <div class="msg" id="setMsg"></div>
    <div class="row2"><button type="button" class="primary" id="setSave">保存</button><span class="sp"></span><button type="button" id="mClose">关闭</button></div>
    <div class="hint">Qoder 的活动每天 10:00 刷新，签到时间建议设在 10:00 之后。旅行每天有次数上限；猫猫还在路上时到点只会巡检，不会重复派遣。</div>`);
  $("mClose").onclick = closeModal;
  $("setSave").onclick = () => saveSettings();
}
async function saveSettings() {
  const btn = $("setSave"), msg = $("setMsg");
  btn.disabled = true; msg.className = "msg"; msg.textContent = "保存中…";
  try {
    const d = await api("/api/settings", { checkin_times: $("setCheckin").value.trim(), travel_times: $("setTravel").value.trim() });
    if (d.settings) state.settings = d.settings;
    log(d.message || "定时设置已保存", "s");
    closeModal();
    renderSchedule();
  } catch (e) { msg.className = "msg err"; msg.textContent = e.message; btn.disabled = false; }
}

/* ---------------- 凭证弹窗 ---------------- */
const HELP = {
  workbuddy: {
    title: "更新 WorkBuddy / CodeBuddy 凭证",
    intro: "方式一：选文件自动填充（推荐）；方式二：手工粘贴 token。",
    steps: [
      '点「选择 workbuddy-desktop.info」，选客户端目录里的 <code>workbuddy-desktop.info</code>（Windows 一般在 <code>%APPDATA%\\WorkBuddy\\Data\\Public\\auth\\</code> 或 <code>%APPDATA%\\CodeBuddyExtension\\Data\\Public\\auth\\</code>）。文件只在本浏览器里解析，不会上传。',
      "方式二：手工粘贴 <code>accessToken</code>（<code>eyJ</code> 开头的 JWT 长串）。",
      '点「保存并校验」：服务端先调一次接口校验，失败不会保存。',
    ],
    placeholder: "粘贴 accessToken（eyJ 开头的长串）",
    file: { label: "选择 workbuddy-desktop.info", accept: ".info,.json,application/json", parse: parseWorkBuddyFile },
    fields: [{ key: "uid", label: "账号 uid（可选，仅用于显示）", placeholder: "留空自动忽略" }],
    hint: "新版客户端可能把 token 加密存储（<code>$wbEncrypted</code>），这种文件解不开，只能手工粘贴。保存后 token 以 AES-GCM 加密存在你自己的 KV 里，页面只显示脱敏账号。",
  },
  trae: {
    title: "更新 TRAE 凭证",
    intro: "推荐直接选客户端的 storage.json，token / device_id / 区域 会在本地一起解析出来。",
    steps: [
      '点「选择 storage.json」，选 <code>%APPDATA%\\Trae CN\\User\\globalStorage\\storage.json</code>（TRAE SOLO CN 在 <code>%APPDATA%\\TRAE SOLO CN\\User\\globalStorage\\</code>）。也可以选 <code>ModularData\\ckg_server\\local_env.json</code> 只填 device_id。文件不会上传。',
      "或者手工粘贴 token，并填写 device_id（签到绑定设备，缺失会被 9074 拒绝）。",
      '点「保存并校验」。',
    ],
    placeholder: "粘贴 TRAE 的 token",
    file: { label: "选择 storage.json / local_env.json", accept: ".json,application/json", parse: parseTraeFile },
    fields: [
      { key: "device_id", label: "device_id（必填项，否则 9074）", placeholder: "从 storage.json 自动填充" },
      { key: "region", label: "区域", placeholder: "CN" },
      { key: "user_id", label: "用户 ID（可选，仅用于显示）", placeholder: "自动填充" },
    ],
    hint: "TRAE 的 token 存在客户端的 AES 信封里，这里用浏览器 WebCrypto 在本地解开；过期的 token 会被跳过。device_id 必须和 token 来自同一个客户端。",
  },
  qoder: {
    title: "更新 Qoder 凭证",
    intro: "Qoder 用官方 Personal Access Token（PAT），可在后台随时吊销。",
    steps: [
      '打开 <a href="https://qoder.cn/account/integrations" target="_blank" rel="noreferrer noopener">qoder.cn/account/integrations</a>，生成一个 Personal Access Token（<code>pt-</code> 开头）；',
      '粘贴到下面；国内版区域选 CN（接口 openapi.qoder.com.cn），国际版选 GLOBAL（openapi.qoder.sh）。',
      '点「保存并校验」。',
    ],
    placeholder: "粘贴 pt- 开头的 Personal Access Token",
    fields: [
      { key: "region", label: "区域", select: [["CN", "CN（国内版 qoder.com.cn）"], ["GLOBAL", "GLOBAL（国际版 qoder.sh）"]] },
      { key: "machine_id", label: "machine_id（可选）", placeholder: "一般留空" },
    ],
    hint: "保存前会用 PAT 换取 jobToken 校验；PAT 失效（TOKEN_EXPIRE）时重新生成一个即可。",
  },
};

function openCredModal(id) {
  const p = state.platforms.find((x) => x.id === id) || { id, name: id };
  const help = HELP[id] || { title: "更新凭证", steps: [], placeholder: "粘贴凭证", fields: [] };
  const logged = p.logged_in ? "当前已登录" : "当前未登录";
  const fields = (help.fields || []).map((f) => {
    const input = f.select
      ? `<select id="f_${f.key}">${f.select.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join("")}</select>`
      : `<input id="f_${f.key}" type="text" placeholder="${esc(f.placeholder || "")}" autocomplete="off" spellcheck="false">`;
    return `<label class="fld">${esc(f.label)}${input}</label>`;
  }).join("");
  const file = help.file ? `<div class="file-row"><label class="file">${esc(help.file.label)}<input type="file" id="credFile" accept="${esc(help.file.accept)}"></label><span class="fname" id="credFileName"></span></div>` : "";
  openModal(`
    <h3>${esc(help.title)}</h3>
    <div class="sub">${esc(p.name)} · ${logged}</div>
    ${help.intro ? `<div class="sub">${esc(help.intro)}</div>` : ""}
    <ol>${(help.steps || []).map((s) => `<li>${s}</li>`).join("")}</ol>
    ${file}
    <textarea id="credInput" placeholder="${esc(help.placeholder || "")}" spellcheck="false"></textarea>
    ${fields ? `<div class="fgrid">${fields}</div>` : ""}
    <div class="row2"><button type="button" class="primary" id="credSave">保存并校验</button><span class="sp"></span><button type="button" id="credClear">清除已存凭证</button><button type="button" id="mClose">关闭</button></div>
    <div class="msg" id="credMsg"></div>
    ${help.hint ? `<div class="hint">${help.hint}</div>` : ""}`);
  $("mClose").onclick = closeModal;
  $("credSave").onclick = () => saveCredential(id);
  $("credClear").onclick = async () => { closeModal(); await clearCredential(id); };
  if (help.file) {
    $("credFile").addEventListener("change", () => onCredFile(help));
    $("credInput").focus();
  } else {
    $("credInput").focus();
  }
}

async function onCredFile(help) {
  const input = $("credFile");
  const f = input.files && input.files[0];
  if (!f) return;
  const msg = $("credMsg"), name = $("credFileName");
  name.textContent = f.name;
  if (f.size > 20 * 1024 * 1024) { msg.className = "msg err"; msg.textContent = "文件太大（> 20MB）"; input.value = ""; return; }
  msg.className = "msg"; msg.textContent = "本地解析中…";
  try {
    const out = (await help.file.parse(await f.text(), f.name)) || {};
    let filled = 0;
    for (const [k, v] of Object.entries(out)) {
      if (k === "token" || k === "error" || k === "note" || !v) continue;
      const el = $("f_" + k); if (el) { el.value = String(v); filled++; }
    }
    if (!out.token) {
      msg.className = "msg err";
      msg.textContent = (out.error || "没在文件里找到 token") + (filled ? `（已填入 ${filled} 个字段）` : "");
      return;
    }
    $("credInput").value = out.token;
    msg.className = "msg ok";
    msg.textContent = `已本地解析出 token${filled ? `，并填入 ${filled} 个字段` : ""}${out.note ? `（${out.note}）` : ""}。点「保存并校验」。`;
  } catch (e) {
    msg.className = "msg err"; msg.textContent = "解析失败：" + e.message;
  } finally { input.value = ""; }
}

async function saveCredential(id) {
  const btn = $("credSave"), msg = $("credMsg");
  const token = $("credInput").value.trim();
  if (token.length < 20) { msg.className = "msg err"; msg.textContent = "内容太短，看起来不是完整凭证"; return; }
  const body = { platform: id, token };
  for (const f of (HELP[id] && HELP[id].fields) || []) { const el = $("f_" + f.key); if (el) body[f.key] = el.value.trim(); }
  btn.disabled = true; msg.className = "msg"; msg.textContent = "校验中…（会请求平台接口，可能要几秒）";
  try {
    const d = await api("/api/credential", body);
    if (!d.ok) { msg.className = "msg err"; msg.textContent = d.message || "校验失败，未保存"; log(`${id}：${d.message}`, "e"); btn.disabled = false; return; }
    msg.className = "msg ok"; msg.textContent = d.message || "已保存";
    log(`${id}：${d.message}${d.status_text ? "（" + d.status_text + "）" : ""}`, "s");
    $("credInput").value = "";
    closeModal();
    await refreshAll(true);
  } catch (e) { msg.className = "msg err"; msg.textContent = e.message; btn.disabled = false; }
}

/* ---------------- 本地文件解析（只在浏览器里进行，绝不上传） ---------------- */
function jwtExp(token) {
  try {
    const p = JSON.parse(atob(String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return typeof p.exp === "number" ? p.exp : 0;
  } catch { return 0; }
}
/** WorkBuddy / CodeBuddy：workbuddy-desktop.info（JSON）。新版 token 可能是 {$wbEncrypted:1, envelope} —— 解不开，只能提示手工粘贴 */
function parseWorkBuddyFile(text) {
  let j;
  try { j = JSON.parse(text); } catch { return { error: "不是 JSON 文件" }; }
  const auth = (j && typeof j.auth === "object" && j.auth) || {};
  const account = (j && typeof j.account === "object" && j.account) || {};
  const uid = String(account.uid || "");
  const raw = auth.accessToken;
  if (raw && typeof raw === "object") return { uid, error: "这个客户端已把 token 加密存储（$wbEncrypted），网页版解不开；uid 已填入，请手工粘贴 token" };
  const token = typeof raw === "string" ? raw.trim() : "";
  if (token.length < 20) return { uid, error: "文件里没有明文 accessToken；请手工粘贴 token" };
  const exp = jwtExp(token);
  return { token, uid, note: exp ? `有效期至 ${new Date(exp * 1000).toLocaleString("zh-CN", { hour12: false })}` : "" };
}

/** TRAE：storage.json 里的 iCubeAuthInfo 信封（AES-128-CBC，密钥派生与上游 providers.py 一致）或 local_env.json 的 device_id */
const TRAE_URE = new Uint8Array([82,9,106,213,48,54,165,56,191,64,163,158,129,243,215,251,124,227,57,130,155,47,255,135,52,142,67,68,196,222,233,203,84,123,148,50,166,194,35,61,238,76,149,11,66,250,195,78,8,46,161,102,40,217,36,178,118,91,162,73,109,139,209,37]);
const TRAE_DRE = new Uint8Array([31,221,168,51,136,7,199,49,177,18,16,89,39,128,236,95,96,81,127,169,25,181,74,13,45,229,122,159,147,201,156,239,160,224,59,77,174,42,245,176,200,235,187,60,131,83,153,97,23,43,4,126,186,119,214,38,225,105,20,99,85,33,12,125]);
function b64ToBytes(s) {
  let t = String(s).replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  while (t.length % 4) t += "=";
  const bin = atob(t);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function traeDecrypt(b64) {
  const raw = b64ToBytes(b64);
  if (raw.length < 6 + 32 + 32) throw new Error("信封数据太短");
  const key = raw.slice(6, 38);
  const sha = new Uint8Array(await crypto.subtle.digest("SHA-512", key));
  const xor = new Uint8Array(64);
  for (let i = 0; i < 64; i++) xor[i] = TRAE_URE[i] ^ TRAE_DRE[i];
  const merged = new Uint8Array(sha.length + xor.length); merged.set(sha, 0); merged.set(xor, sha.length);
  const fin = new Uint8Array(await crypto.subtle.digest("SHA-512", merged));
  const ckey = await crypto.subtle.importKey("raw", fin.slice(0, 16), "AES-CBC", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: fin.slice(16, 32) }, ckey, raw.slice(38)));
  return new TextDecoder().decode(plain.slice(64));          // 前 64 字节是 HMAC；WebCrypto 已去掉 PKCS7
}
async function parseTraeFile(text) {
  let j;
  try { j = JSON.parse(text); } catch { return { error: "不是 JSON 文件" }; }
  if (!j || typeof j !== "object") return { error: "不是 JSON 对象" };
  if (typeof j.device_id === "string" && j.device_id && !Object.keys(j).some((k) => k.startsWith("iCubeAuthInfo://"))) {
    return { device_id: j.device_id, error: "这是 local_env.json：只填入了 device_id，请再选 storage.json 填入 token" };
  }
  let fileId = "";
  for (const k of Object.keys(j)) {
    if (k.startsWith("iCubeAuthInfo://icube-dc:")) { fileId = k.slice(k.lastIndexOf(":") + 1); break; }
  }
  const base = { device_id: fileId };
  let sawCandidate = false;
  for (const [k, v] of Object.entries(j)) {
    if (!k.startsWith("iCubeAuthInfo://") || typeof v !== "string" || v.length < 100) continue;
    sawCandidate = true;
    let auth = null;
    try { auth = JSON.parse(await traeDecrypt(v)); } catch { continue; }     // 密钥对条目等没有 token，跳过
    if (!auth || typeof auth !== "object") continue;
    const token = typeof auth.token === "string" ? auth.token : "";
    if (token.length < 20) continue;
    const exp = jwtExp(token);
    if (exp && exp * 1000 < Date.now()) continue;                               // 过期 token：换下一条
    const region = (auth.userRegion && typeof auth.userRegion.region === "string") ? auth.userRegion.region : "";
    return { token, device_id: fileId, region, user_id: auth.userId ? String(auth.userId) : "", note: `密钥条目 ${k.slice(0, 28)}…` };
  }
  return { ...base, error: sawCandidate ? "条目都解不出有效 token（可能已过期：请在 TRAE 客户端重新登录后再选文件）" : "文件里没有 iCubeAuthInfo 凭证条目，请确认选的是 Trae CN / TRAE SOLO CN 的 storage.json" };
}

/* ---------------- 静态托管回退：没有 Worker 时展示的内置演示数据 ---------------- */
const STATIC_DEMO = [
  { id: "workbuddy", name: "WorkBuddy / CodeBuddy CN", vendor: "腾讯系", reward: "100 积分/天", note: "余额为所有资源包的合计（跨套餐求和）。", logged_in: true, available: false, today_done: true, status_text: "演示数据 · 今日已签到 · 连续 12 天",
    metrics: [{ label: "今日奖励", value: "100 积分" }, { label: "签到状态", value: "已领取", hint: "连续 12 天" }, { label: "剩余积分", value: "2641.50", hint: "2 个资源包合计" }, { label: "总积分", value: "4638" }, { label: "已消耗", value: "1996.50" }, { label: "签到奖励累计", value: "1200 积分", hint: "本活动已签 12 天" }],
    balance_available: true, balance_note: "", credential: { kind: "manual" }, account: { uid: "demo00…a1b2" } },
  { id: "trae", name: "TRAE SOLO CN / Trae CN", vendor: "字节系", reward: "200 积分/天", note: "余额为通用积分（TraeCode + TraeWork 共用），签到发放的是 Work 专属积分。", logged_in: true, available: false, today_done: true, status_text: "演示数据 · 今日已签到（奖励 200 积分）",
    metrics: [{ label: "今日奖励", value: "200 积分" }, { label: "签到状态", value: "已领取" }, { label: "剩余积分", value: "3850" }, { label: "总积分", value: "3850" }, { label: "已消耗", value: "0" }, { label: "签到奖励累计", value: "3350", hint: "签到奖励包合计" }],
    balance_available: true, balance_note: "", credential: { kind: "manual" }, account: { user_id: "demo00…0001", region: "CN", device_id: "demo00…0001" } },
  { id: "qoder", name: "Qoder CN", vendor: "阿里系", reward: "100 Credits/天", note: "Qoder 活动每天北京时间 10:00 刷新 campaignId，定时任务请设在 10:00 之后。", logged_in: true, available: false, today_done: false, status_text: "演示数据 · 今日活动已开放（act-demo-0001）",
    metrics: [{ label: "今日奖励", value: "100 Credits" }, { label: "签到状态", value: "待领取" }, { label: "剩余积分", value: "2600", hint: "2 个配额池合计" }, { label: "总积分", value: "2600" }, { label: "已消耗", value: "0" }, { label: "签到奖励累计", value: "—" }],
    balance_available: true, balance_note: "", credential: { kind: "manual" }, account: {} },
];
function enterStaticMode() {
  state.staticMode = true;
  state.platforms = STATIC_DEMO;
  state.settings = { checkin_times: "08:15,10:15", travel_times: "08:15,12:30,16:45,21:00" };
  renderBanner(); renderAll(); showMain();
  log("当前是纯静态托管，没有 Worker API；以下为演示数据", "w");
}

/* ---------------- 启动 ---------------- */
function bind() {
  $("loginForm").addEventListener("submit", doLogin);
  $("logout").addEventListener("click", doLogout);
  $("refresh").addEventListener("click", () => refreshAll());
  $("all").addEventListener("click", (e) => run(state.platforms.map((p) => p.id), e.currentTarget));
  $("settings").addEventListener("click", openSettings);
  $("grid").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn || btn.disabled) return;
    const { act, id } = btn.dataset;
    if (act === "checkin") run([id], btn);
    else if (act === "travel") runTravel(btn);
    else if (act === "cred") openCredModal(id);
    else if (act === "clear") clearCredential(id);
  });
  $("mask").addEventListener("click", (e) => { if (e.target === $("mask")) closeModal(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("mask").classList.contains("on")) closeModal(); });
  // bfcache：浏览器「后退」会把冻结时的 DOM 原样还原而不重新请求；恢复时重新拉一次，会话若已在别处失效则清空旧数据回到登录页
  window.addEventListener("pageshow", (e) => { if (e.persisted && !state.staticMode) refreshAll(true); });
}

async function init() {
  bind();
  let health = null;
  try { health = await api("/api/health"); } catch { enterStaticMode(); return; }
  state.auth = health.auth || "open";
  state.demo = !!health.demo;
  state.version = health.version || "";
  $("logout").classList.toggle("hidden", state.auth !== "password");
  renderBanner();
  if (state.auth === "password") showLogin();
  log(health.demo ? "已连接（演示模式）" : `已连接 Worker${health.has_kv ? "" : "（未绑定 KV）"}`, "i");
  await refreshAll(true);
}
init();
})();
