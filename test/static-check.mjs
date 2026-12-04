#!/usr/bin/env node
/**
 * 静态一致性检查（CSP 与 XSS 守门）
 *   1. index.html 无内联脚本 / 样式 / 事件属性
 *   2. app.js 不写内联 style / javascript: URL
 *   3. app.js 引用的元素 id 都存在；html 里的 id 都被用到
 *   4. app.js 模板字符串里的每个 ${…} 插值：要么是 esc(...)，要么在下方白名单里（已人工复核：常量 / 已转义拼装 / 只进 textContent）
 *      → 新增插值会直接 FAIL，逼着复核一次
 *   5. style.css 不引用外部资源
 * 用法：node test/static-check.mjs [publicDir]   （传入目录可做负向测试）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PUB = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const html = fs.readFileSync(path.join(PUB, "index.html"), "utf8");
const js = fs.readFileSync(path.join(PUB, "app.js"), "utf8");
const css = fs.readFileSync(path.join(PUB, "style.css"), "utf8");
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? "  — " + detail : ""}`); if (!ok) failed++; };

// 1 / 2
const inline = [];
if (/<style[\s>]/i.test(html)) inline.push("<style>");
if (/<script(?![^>]*\bsrc=)[\s>]/i.test(html)) inline.push("inline <script>");
if (/javascript:/i.test(html)) inline.push("javascript: URL");
for (const m of html.matchAll(/\s(on[a-z]+)\s*=/gi)) inline.push(m[1] + "=");
if (/<[^>]+\sstyle\s*=/i.test(html)) inline.push("style attribute");
check("index.html 无内联脚本 / 样式 / 事件属性", inline.length === 0, inline.join(", "));

const badJs = [...js.matchAll(/\.style\s*\.\s*\w+\s*=|\.style\s*=/g)].map((m) => m[0]);
if (/javascript:/i.test(js)) badJs.push("javascript:");
check("app.js 不写内联 style / javascript: URL", badJs.length === 0, badJs.join(", "));

// 3
const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const DYNAMIC = new Set(["f_", "setCheckin", "setTravel", "setSave", "setMsg", "mClose", "credInput", "credFile", "credFileName", "credSave", "credClear", "credMsg"]); // 弹窗运行时生成
const used = [...new Set([...js.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]))];
const missing = used.filter((id) => !ids.has(id) && !DYNAMIC.has(id) && !id.startsWith("f_"));
check(`app.js 引用的元素 id 都存在（${used.length} 个引用）`, missing.length === 0, missing.join(", "));
const unused = [...ids].filter((id) => !used.includes(id) && !["mask", "modal", "loginForm"].includes(id));
check("index.html 里的 id 都被 app.js 使用", unused.length === 0, unused.join(", "));

// 4
/** 粗略分词：跳过注释 / 字符串 / 正则字面量，收集模板字符串里的每个顶层 ${…}（嵌套模板整体算作外层表达式的一部分）。 */
function templateInterpolations(src) {
  const out = []; let i = 0; const n = src.length;
  const lineOf = (pos) => src.slice(0, pos).split("\n").length;
  const skipString = (q) => { i++; while (i < n && src[i] !== q) { if (src[i] === "\\") i++; i++; } i++; };
  const skipTemplate = () => {             // 只在"嵌套模板"场景调用：整体跳过，不单独收集里面的插值
    i++;
    while (i < n && src[i] !== "`") {
      if (src[i] === "\\") { i += 2; continue; }
      if (src[i] === "$" && src[i + 1] === "{") { let d = 1; i += 2; while (i < n && d > 0) { const c = src[i]; if (c === "`") { skipTemplate(); continue; } if (c === '"' || c === "'") { skipString(c); continue; } if (c === "{") d++; else if (c === "}") d--; i++; } continue; }
      i++;
    }
    i++;
  };
  while (i < n) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    if (ch === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i + 2) + 2; continue; }
    if (ch === "/") {                       // 正则字面量 vs 除号：看前一个有效字符能否结束一个表达式
      let j = i - 1; while (j >= 0 && /\s/.test(src[j])) j--;
      const prev = j < 0 ? "" : src[j];
      const keyword = j >= 0 && /(?:^|[^\w$.])(?:return|typeof|case|in|of|new|do|else|yield|await|throw|delete|void|instanceof)$/.test(src.slice(Math.max(0, j - 10), j + 1));
      const isRegex = prev === "" || keyword || !/[)\]"'`]/.test(prev);
      if (isRegex) {
        i++; let cls = false;
        while (i < n) { const c = src[i]; if (c === "\\") { i += 2; continue; } if (c === "[") cls = true; else if (c === "]") cls = false; else if (c === "/" && !cls) { i++; break; } else if (c === "\n") break; i++; }
        while (i < n && /[a-z]/i.test(src[i])) i++; continue;
      }
    }
    if (ch === '"' || ch === "'") { skipString(ch); continue; }
    if (ch === "`") {
      i++;
      while (i < n && src[i] !== "`") {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === "$" && src[i + 1] === "{") {
          let depth = 1; i += 2; const s = i;
          while (i < n && depth > 0) {
            const c = src[i];
            if (c === "`") { skipTemplate(); continue; }
            if (c === '"' || c === "'") { skipString(c); continue; }
            if (c === "{") depth++; else if (c === "}") depth--; i++;
          }
          out.push({ expr: src.slice(s, i - 1).replace(/\s+/g, " ").trim(), line: lineOf(s) }); continue;
        }
        i++;
      }
      i++; continue;
    }
    i++;
  }
  return out;
}

/**
 * 已人工复核的非 esc() 插值（key = 折叠空白后的表达式原文）。
 * 改动 app.js 后若这里报 FAIL：新插值若进 innerHTML，必须改成 esc(...)；
 * 若确实是 代码常量 / 已由 esc() 拼装的子结果 / 只进 textContent 或 confirm()，再加进来并写明理由。
 * 注意：嵌套模板整体作为外层表达式登记，所以里面任何一个 esc( 被删掉都会导致 key 对不上 → FAIL。
 */
const SAFE = new Map([
  // ---- 只进 textContent / confirm()（非 HTML sink）----
  ['new Date().toLocaleTimeString("zh-CN", { hour12: false })', 'log() 时间戳 → textContent'],
  ['Math.ceil(s / 60)', '数字 → ApiError.message → textContent'],
  ['res.status', '数字 → ApiError.message → textContent'],
  ['id', 'log() → textContent'],
  ['d.message', 'log() → textContent'],
  ['d.status_text ? "（" + d.status_text + "）" : ""', 'log() → textContent'],
  ['new Date(exp * 1000).toLocaleString("zh-CN", { hour12: false })', '日期 → note → textContent'],
  ['k.slice(0, 28)', 'token 键名前缀 → note → textContent'],
  ['health.has_kv ? "" : "（未绑定 KV）"', '代码常量 → log()'],
  ['r.name', 'log() → textContent'],
  ['r.message', 'log() → textContent'],
  ['p ? p.name : id', 'window.confirm() 纯文本'],
  ['out.note ? `（${out.note}）` : ""', 'out.note 是代码常量/数字 → msg.textContent'],
  ['filled', '数字计数器 → msg.textContent'],
  ['filled ? `，并填入 ${filled} 个字段` : ""', '数字 → msg.textContent'],
  // ---- 代码常量 ----
  ['logged', '代码常量'],
  ['cls', 'credLine()/metricsHtml()/travelBlock() 内的三态常量字符串'],
  ['disabled ? "disabled" : ""', '代码常量'],
  ['label', 'travelBlock() 内的常量文案'],
  ['off', '常量 " off" / ""'],
  ['tagFor(p)', '只返回代码内常量 HTML'],
  ['p.logged_in ? "" : " muted"', '代码常量'],
  ['!p.available ? "disabled" : ""', '代码常量'],
  ['p.logged_in ? "" : "disabled"', '代码常量'],
  ['r.ok ? "ok" : "err"', '代码常量'],
  ['f.key', 'HELP 里的常量字段名'],
  ['f.select.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join("")', '内部已 esc'],
  ['input', '由 esc() 拼装'],
  ['file', '由 esc() 拼装'],
  ['fields ? `<div class="fgrid">${fields}</div>` : ""', 'fields 由 esc() 拼装'],
  ['help.intro ? `<div class="sub">${esc(help.intro)}</div>` : ""', '内部已 esc'],
  ['(help.steps || []).map((s) => `<li>${s}</li>`).join("")', 'HELP.steps 是代码内常量 HTML（含 <code>/<a>）'],
  ['help.hint ? `<div class="hint">${help.hint}</div>` : ""', 'HELP.hint 是代码内常量 HTML'],
  // ---- 已由 esc() 拼装的子结果 ----
  ['text', 'credLine()：由 esc(c.expires_at) / esc(c.expires_days) 拼装'],
  ['ph ? "—" : esc(m.value)', '内部已 esc'],
  ['kvs', 'accountLine()：由 esc() 拼装'],
  ['badge', '代码常量 HTML'],
  ['meta', 'travelBlock()：由 esc(t.location/arrive_text) 或常量文案拼装'],
  ['metricsHtml(p.metrics)', '函数内全部 esc()'],
  ['p.balance_note ? `<div class="bn">${esc(p.balance_note)}</div>` : ""', '内部已 esc'],
  ['p.note ? `<div class="note-p">${esc(p.note)}</div>` : ""', '内部已 esc'],
  ['credLine(p.credential)', '函数内全部 esc()'],
  ['accountLine(p)', '函数内全部 esc()'],
  ['travelBlock(p)', '函数内全部 esc()'],
  ['timesText(s.checkin_times)', '函数内 esc() + 常量 <i>'],
  ['timesText(s.travel_times)', '函数内 esc() + 常量 <i>'],
  ['state.version ? ` · v${esc(state.version)}` : ""', '内部已 esc'],
]);

const interp = templateInterpolations(js);
const escCount = interp.filter((x) => /^esc\(/.test(x.expr)).length;
const unreviewed = interp.filter((x) => !/^esc\(/.test(x.expr) && !SAFE.has(x.expr));
const stale = [...SAFE.keys()].filter((k) => !interp.some((x) => x.expr === k));
check(`模板插值全部经过复核（${interp.length} 处：esc() ${escCount}，白名单 ${interp.length - escCount - unreviewed.length}）`,
  unreviewed.length === 0 && stale.length === 0,
  unreviewed.map((x) => `L${x.line}: \${${x.expr.slice(0, 70)}}`).join(" | ") + (stale.length ? "  || 白名单已过期: " + stale.join(" | ") : ""));

// 5
const cssRefs = [...css.matchAll(/url\(\s*["']?([^"')]+)/g)].map((m) => m[1]).filter((u) => !/^data:/.test(u));
check("style.css 不引用外部资源", cssRefs.length === 0, cssRefs.join(", "));

console.log(failed ? `\n${failed} failed` : "\nall static checks passed");
process.exit(failed ? 1 : 0);
