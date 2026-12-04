#!/usr/bin/env node
/**
 * 本地预览服务器（零依赖，不需要安装 wrangler）
 *   node test/dev-server.mjs                        → 演示模式  http://127.0.0.1:8788
 *   node test/dev-server.mjs --password 1234        → 口令模式（内存 KV，重启即清空）
 *   node test/dev-server.mjs --password 1234 --persist .dev-kv.json
 *   node test/dev-server.mjs --no-worker            → 模拟纯静态托管（没有 Worker API 时的页面表现）
 *
 * 所有请求（含静态文件与安全头）都走 src/index.js，与线上行为一致。
 * 默认禁止 Worker 访问外网：任何非本机请求都直接返回 401，因此本地预览绝不会把凭证发到真实平台；
 * 确实要联网调试可加 --allow-network（风险自担，正式使用请部署到 Cloudflare）。
 * 同时被 test/e2e.mjs 当作夹具使用（import { startServer }）。
 */
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { parseArgs } from "node:util";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};

/** 与 Cloudflare KV 接口兼容的内存实现（值一律按字符串保存） */
export class MemoryKV {
  constructor(entries = []) { this.map = new Map(entries); this.onChange = null; }
  async get(key, type) {
    if (!this.map.has(key)) return null;
    const v = this.map.get(key);
    if (type === "json") return JSON.parse(v);
    if (type === "arrayBuffer") return new TextEncoder().encode(v).buffer;
    return v;
  }
  async put(key, value) {
    this.map.set(key, typeof value === "string" ? value : new TextDecoder().decode(value));
    if (this.onChange) await this.onChange(this);
  }
  async delete(key) { this.map.delete(key); if (this.onChange) await this.onChange(this); }
  async list({ prefix = "" } = {}) { return { keys: [...this.map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; }
  toJSON() { return [...this.map.entries()]; }
}

const isLoopback = (host) => host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
let networkAllowed = false;
const realFetch = globalThis.fetch;
function installNetworkGuard() {
  if (globalThis.fetch !== realFetch && globalThis.fetch.__scGuard) { return; }
  const guard = async (input, init) => {
    const raw = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    if (networkAllowed || isLoopback(new URL(raw).hostname)) return realFetch(input, init);
    return new Response(JSON.stringify({ code: 401, message: "登录态失效（dev-server 默认禁止访问外网，需要联网请加 --allow-network）" }), { status: 401, headers: { "content-type": "application/json" } });
  };
  guard.__scGuard = true;
  globalThis.fetch = guard;
}

/** 模拟 Workers 的 ASSETS 绑定：从 public/ 读文件；找不到时按纯静态托管的惯例回 index.html（200） */
async function serveAsset(dir, request, spaFallback = true) {
  let p = decodeURIComponent(new URL(request.url).pathname);
  if (p.endsWith("/")) p += "index.html";
  const file = path.normalize(path.join(dir, p));
  if (file !== dir && !file.startsWith(dir + path.sep)) return new Response("forbidden", { status: 403 });
  let data;
  try {
    data = await readFile(file);
  } catch {
    if (spaFallback) return new Response(await readFile(path.join(dir, "index.html")), { status: 200, headers: { "content-type": MIME[".html"] } });
    return new Response("not found", { status: 404 });
  }
  const ext = path.extname(file).toLowerCase();
  return new Response(data, { status: 200, headers: { "content-type": MIME[ext] || "application/octet-stream" } });
}

/**
 * 启动服务器。返回 { port, url, kv, close() }。
 *   password  为空 → 演示模式（与线上一致：没有 ACCESS_PASSWORD 或 KV 就进演示模式）
 *   withWorker=false → 只托管 public/，模拟「只传了静态页、Worker 没部署」的情形
 */
export async function startServer({ port = 0, password = "", kv = [], withWorker = true, allowNetwork = false, persist = "", assetsDir = path.join(ROOT, "public") } = {}) {
  networkAllowed = allowNetwork;
  installNetworkGuard();
  const CHECKIN_KV = password ? new MemoryKV(kv) : undefined;
  if (persist && CHECKIN_KV) {
    await mkdir(path.dirname(path.resolve(persist)), { recursive: true });
    CHECKIN_KV.onChange = (store) => writeFile(persist, JSON.stringify(store.toJSON()));
  }
  const worker = withWorker ? (await import(pathToFileURL(path.join(ROOT, "src/index.js")).href)).default : null;
  const env = { ACCESS_PASSWORD: password || undefined, CHECKIN_KV, ASSETS: { fetch: (req) => serveAsset(assetsDir, req, !withWorker) }, TZ_NAME: "Asia/Shanghai" };
  const ctx = { waitUntil() {}, passThroughOnException() {} };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      const method = req.method.toUpperCase();
      let body;
      if (method !== "GET" && method !== "HEAD") { const chunks = []; for await (const c of req) chunks.push(c); body = Buffer.concat(chunks); }
      const request = new Request(url, { method, headers, ...(body && body.length ? { body } : {}) });
      const out = worker ? await worker.fetch(request, env, ctx) : await serveAsset(assetsDir, request, true);
      const buf = Buffer.from(await out.arrayBuffer());
      res.statusCode = out.status;
      out.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(method === "HEAD" ? undefined : buf);
    } catch (err) {
      console.error("[dev-server]", err);
      res.statusCode = 500; res.end("internal error");
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  const actual = server.address().port;
  return { port: actual, url: `http://127.0.0.1:${actual}`, kv: CHECKIN_KV, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    port: { type: "string", short: "p" }, password: { type: "string" }, persist: { type: "string" },
    "allow-network": { type: "boolean" }, "no-worker": { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) { console.log("用法: node test/dev-server.mjs [--port 8788] [--password 口令] [--persist 文件] [--no-worker] [--allow-network]"); process.exit(0); }
  const s = await startServer({ port: Number(values.port || 8788), password: values.password || "", persist: values.persist || "", withWorker: !values["no-worker"], allowNetwork: !!values["allow-network"] });
  console.log(`super-checkin-cf 预览: ${s.url}  （${values["no-worker"] ? "纯静态模式" : values.password ? "口令模式" : "演示模式"}；Ctrl+C 退出）`);
}
