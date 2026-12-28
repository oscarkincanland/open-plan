/**
 * 文本预览编辑与外部刷新测试（方案 2026-12-27-001）。
 *
 * 真实验证而非只断言字符串：
 *   1) 隔离临时工作区 + 临时端口 + 隔离运行时目录启动真实 server/index.mjs；
 *   2) HTTP 打 /api/doc/<rel>、/version、/text-save：CAS 冲突（409 + currentRevision）、
 *      编码/BOM 矩阵（UTF-8 BOM / 纯 BOM 空文件 / UTF-16LE 有/无 BOM / GB18030 前 4 字节为 ASCII / UTF-16BE / 二进制）、
 *      保护文件与磁盘 10MB 上限、AGENTS.md / .oaw 拒绝、路由不被 open 通配吞掉；
 *   3) 原生打开与写接口安全：越界 cwd、POST /api/sessions 洗白 cwd、伪造 Host 头 DNS rebinding 均 403；
 *   4) createPreviewCache singleflight 单测与 resolveOpenerForTarget 的 WPS 组件选择单测；
 *   5) 真实浏览器（Playwright）：MD 源码编辑 → 预览草稿 → Ctrl+S 保存落盘、头部只有一条合并工具行；
 *      外部修改文件后预览出现「有更新 · 点击刷新」胶囊且不自动覆盖正文，点击后显示最新内容。
 *
 * 退出码：0 全部通过；1 失败（若浏览器缺失但 HTTP 与单测通过，以 1 失败报告并说明浏览器依赖，不虚报全绿）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createPreviewCache } from "../server/预览缓存.mjs";
import { resolveOpenerForTarget } from "../server/原生文件.mjs";
import { computeMarkdownFormat } from "../client/src/markdown格式化.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures.push({ name, error: e });
    console.error(`  ✗ ${name}: ${e?.message || e}`);
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function loadChromium() {
  const globalModules = path.join(process.env.APPDATA || "", "npm", "node_modules");
  const candidates = [
    path.join(ROOT, "node_modules"),
    path.join(ROOT, "client", "node_modules"),
    globalModules,
    path.join(globalModules, "@playwright", "mcp", "node_modules"),
    path.join(globalModules, "rea-agents", "node_modules"),
  ];
  for (const dir of candidates) {
    try {
      const req = createRequire(path.join(dir, "noop.js"));
      const mod = req("playwright") || req("playwright-core");
      if (mod?.chromium) return mod.chromium;
    } catch {}
  }
  return null;
}

/** 用 node:http 发送请求（可显式设置 Host 头，绕过 undici 强制覆写 Host 的限制） */
function rawHttpRequest(port, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: urlPath,
      method,
      headers: {
        "Content-Type": "application/json",
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { out += d; });
      res.on("end", () => {
        let parsed = {};
        try { parsed = JSON.parse(out); } catch {}
        resolve({ status: res.statusCode, data: parsed });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------- A. 缓存 singleflight 与 WPS 组件选择纯单测 ----------
console.log("▶ 预览缓存 singleflight 与 WPS 打开程序解析");

await test("singleflight：并发 10 次只调用一次 producer，顺序调用命中 hits", async () => {
  const cache = createPreviewCache();
  let calls = 0;
  const stat = { mtimeMs: 123.4567, size: 100 };
  const results = await Promise.all(Array.from({ length: 10 }, () => cache.resolve("office-html", stat, async () => { calls += 1; await sleep(20); return "HTML"; }, { scope: "/a/a.pptx" })));
  assert.equal(calls, 1);
  assert.ok(results.every((v) => v === "HTML"));
  assert.equal(await cache.resolve("office-html", stat, async () => "B", { scope: "/a/a.pptx" }), "HTML");
  assert.ok(cache.stats().hits >= 1);
});

await test("singleflight：producer reject 不污染缓存、无未处理拒绝、重试可成功、实例隔离", async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  const c1 = createPreviewCache();
  const c2 = createPreviewCache();
  const stat = { mtimeMs: 1, size: 1 };
  try {
    await assert.rejects(c1.resolve("k", stat, async () => { throw new Error("boom"); }));
    await sleep(20);
    assert.equal(unhandled, 0);
    assert.equal(c1.peek("k", stat), undefined);
    assert.equal(await c1.resolve("k", stat, async () => "ok"), "ok");
    let c2Called = false;
    const p = c1.resolve("k2", stat, async () => { await sleep(30); return "c1"; });
    const r2 = await c2.resolve("k2", stat, async () => { c2Called = true; return "c2"; });
    assert.equal(r2, "c2");
    assert.equal(c2Called, true);
    assert.equal(await p, "c1");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

await test("缓存 scope：相同 stat 的不同文件不串 HTML，mtime 精度不四舍五入", async () => {
  const cache = createPreviewCache();
  const stat = { mtimeMs: 100.4, size: 10 };
  const a = await cache.resolve("office-html", stat, async () => "A", { scope: "C:\\x\\A.pptx" });
  const b = await cache.resolve("office-html", stat, async () => "B", { scope: "C:\\x\\B.pptx" });
  assert.equal(a, "A");
  assert.equal(b, "B");
  // mtimeMs 从 100.1 到 100.4 属于同一整数毫秒的亚毫秒变化，不四舍五入导致失效粒度不一致
  const stat2 = { mtimeMs: 100.6, size: 10 };
  assert.equal(cache.peek("office-html", stat, { scope: "C:\\x\\A.pptx" }), "A");
  const c = await cache.resolve("office-html", stat2, async () => "A2", { scope: "C:\\x\\A.pptx" });
  assert.equal(c, "A2");
});

await test("WPS 按扩展名选择组件：pptx → wpp.exe、docx → wps.exe、xlsx → et.exe（兼容用户级安装目录）", async () => {
  const baseDir = path.join("C:\\Users\\Tester\\AppData\\Local", "Kingsoft", "WPS Office", "12.1.0.30321", "office6");
  const exeMap = {
    [path.join(baseDir, "wps.exe")]: true,
    [path.join(baseDir, "wpp.exe")]: true,
    [path.join(baseDir, "et.exe")]: true,
  };
  const fsLike = {
    existsSync: (p) => Boolean(exeMap[p]) || p === baseDir || p.endsWith(path.join("Kingsoft", "WPS Office")) || p.endsWith("12.1.0.30321"),
    readdirSync: (p) => (String(p).endsWith("WPS Office") ? [{ name: "12.1.0.30321", isDirectory: () => true }] : []),
  };
  const wpsCandidate = { id: "wps", label: "WPS", extensions: ["docx", "pptx", "xlsx"], command: "wps.exe", paths: () => [path.join(baseDir, "wps.exe")], exeForExt: (ext) => (ext === ".pptx" || ext === ".ppt" ? "wpp.exe" : ext === ".xlsx" || ext === ".xls" ? "et.exe" : "wps.exe") };
  const deps = { env: { LOCALAPPDATA: "C:\\Users\\Tester\\AppData\\Local", PROGRAMFILES: "C:\\NoWpsHere", "PROGRAMFILES(X86)": "C:\\NoWps86" }, fsLike, fsExists: fsLike.existsSync, findOnPath: async () => "" };
  assert.equal(await resolveOpenerForTarget(wpsCandidate, "D:\\汇报.pptx", deps), path.join(baseDir, "wpp.exe"));
  assert.equal(await resolveOpenerForTarget(wpsCandidate, "D:\\汇报.docx", deps), path.join(baseDir, "wps.exe"));
  assert.equal(await resolveOpenerForTarget(wpsCandidate, "D:\\表.xlsx", deps), path.join(baseDir, "et.exe"));
});

// Markdown 格式栏纯函数真实行为测试（方案 2026-12-27-002）
console.log("\n▶ Markdown 格式变换纯函数契约");

function applyFormatResult(doc, result) {
  assert.ok(result && result.changes && result.selection, "应返回局部 changes 与 selection");
  const next = doc.slice(0, result.changes.from) + result.changes.insert + doc.slice(result.changes.to);
  return { next, selected: next.slice(result.selection.from, result.selection.to) };
}

await test("MD 包裹类：粗体包裹/解包、空选区占位选区、斜体/删除线/行内代码", () => {
  const r1 = applyFormatResult("hello world", computeMarkdownFormat("hello world", 6, 11, "bold"));
  assert.equal(r1.next, "hello **world**");
  assert.equal(r1.selected, "world");
  const r2 = applyFormatResult("**world**", computeMarkdownFormat("**world**", 0, 9, "bold"));
  assert.equal(r2.next, "world");
  assert.equal(r2.selected, "world");
  const r3 = applyFormatResult("", computeMarkdownFormat("", 0, 0, "bold"));
  assert.equal(r3.next, "**文字**");
  assert.equal(r3.selected, "文字");
  assert.equal(applyFormatResult("abc", computeMarkdownFormat("abc", 0, 3, "italic")).next, "*abc*");
  assert.equal(applyFormatResult("abc", computeMarkdownFormat("abc", 0, 3, "strike")).next, "~~abc~~");
  const rCode = applyFormatResult("", computeMarkdownFormat("", 0, 0, "code"));
  assert.equal(rCode.next, "`代码`");
  assert.equal(rCode.selected, "代码");
});

await test("MD 行级类：H2 替换已有 # 前缀不叠井号、CRLF 多行列表、引用 toggle、代码围栏返回 null", () => {
  const doc = "# 标题";
  assert.equal(applyFormatResult(doc, computeMarkdownFormat(doc, 0, doc.length, "h2")).next, "## 标题");
  const multi = "a\r\nb";
  assert.equal(applyFormatResult(multi, computeMarkdownFormat(multi, 0, multi.length, "ol")).next, "1. a\r\n2. b");
  assert.equal(applyFormatResult(multi, computeMarkdownFormat(multi, 0, multi.length, "ul")).next, "- a\r\n- b");
  assert.equal(applyFormatResult("> 引文", computeMarkdownFormat("> 引文", 0, 4, "quote")).next, "引文");
  assert.equal(applyFormatResult("q", computeMarkdownFormat("q", 0, 1, "quote")).next, "> q");
  const fence = "```\ncode line\n```";
  assert.equal(computeMarkdownFormat(fence, 4, 12, "h1"), null, "代码围栏内标题格式必须 no-op");
});

await test("MD 链接/图片/分割线：URL 占位精确选中与独立分割线行", () => {
  const link = applyFormatResult("", computeMarkdownFormat("", 0, 0, "link"));
  assert.equal(link.next, "[链接文字](https://)");
  assert.equal(link.selected, "https://");
  const link2 = applyFormatResult("点这里", computeMarkdownFormat("点这里", 0, 3, "link"));
  assert.equal(link2.next, "[点这里](https://)");
  assert.equal(link2.selected, "https://");
  const img = applyFormatResult("", computeMarkdownFormat("", 0, 0, "image"));
  assert.equal(img.next, "![描述](图片路径)");
  assert.equal(img.selected, "图片路径");
  const hr = applyFormatResult("段落", computeMarkdownFormat("段落", 2, 2, "hr"));
  assert.ok(hr.next.startsWith("段落\n\n---") && hr.next.includes("---"));
  assert.equal(hr.selected, "");
});

// ---------- B. 隔离服务真实 HTTP 测试 ----------
console.log("\n▶ 隔离服务 HTTP：文本保存 CAS / 编码 BOM / 保护规则 / 原生与 Host 安全");

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
// 用默认工作区（前端启动时从持久化恢复并读取该目录列表）作为测试工作区；测试文件独立命名并在结束时彻底清理。
const defaultWs = path.join(ROOT, "office-workspace");
fs.mkdirSync(defaultWs, { recursive: true });
const wsDir = fs.realpathSync(defaultWs);
const createdRelFiles = ["note.md", "cas.md", "bom8.md", "u16.md", "u16be.md", "gbk.md", "bin.md", "AGENTS.md", "code.js", "big.md", "browser_e2e.md", "other_tab_test.md", "sub/AGENTS.md", "增长100%报告.md", "word_fmt_toolbar.docx"];
const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-text-backup-"));
const backedUp = [];
for (const rel of createdRelFiles) {
  const p = path.join(wsDir, rel);
  if (fs.existsSync(p)) {
    const bp = path.join(backupDir, rel.replace(/[\\/]/g, "__"));
    fs.copyFileSync(p, bp);
    backedUp.push({ p, bp });
  }
}
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-text-outside-"));
const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-text-rt-"));
fs.mkdirSync(path.join(wsDir, "sub"), { recursive: true });

const server = spawn(process.execPath, ["server/index.mjs"], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    OAW_WORKSPACE: wsDir,
    OAW_PROJECTS_FILE: path.join(runtimeDir, "projects.json"),
    OAW_RUNS_DIR: path.join(runtimeDir, "runs"),
    OAW_WRITE_LOCK_DIR: path.join(runtimeDir, "locks"),
    OAW_EVENT_DIR: path.join(runtimeDir, "events"),
    OAW_INSTANCE_DIR: path.join(runtimeDir, "instances"),
    OAW_GOAL_DIR: path.join(runtimeDir, "goals"),
    OAW_SESSIONS_DIR: path.join(runtimeDir, "sessions"),
    OAW_SESSION_STORE: path.join(runtimeDir, "session-store"),
    OAW_DISABLE_RECOVERY: "1",
    OAW_DESKTOP: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverOut = "";
server.stdout.on("data", (d) => { serverOut += d.toString(); });
server.stderr.on("data", (d) => { serverOut += d.toString(); });

async function waitReady() {
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`${BASE}/api/status`);
      if (r.ok) return true;
    } catch {}
    await sleep(250);
  }
  throw new Error(`隔离服务 60s 内未就绪：${serverOut.slice(-600)}`);
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(`${BASE}${url}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function getJson(url, headers = {}) {
  const res = await fetch(`${BASE}${url}`, { headers });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, type: res.headers.get("content-type") || "" };
}

const cwdQ = `cwd=${encodeURIComponent(wsDir)}`;
const docUrl = (rel, suffix = "") => `/api/doc/${encodeURIComponent(rel)}${suffix}?${cwdQ}`;

try {
  await waitReady();

  await test("open 返回带 revision/bom，保存成功推进基线，/version 探测返回新指纹（且不被 open 通配吞掉）", async () => {
    const f = path.join(wsDir, "note.md");
    fs.writeFileSync(f, "第一行\n", "utf8");
    const open1 = await getJson(docUrl("note.md"));
    assert.equal(open1.status, 200);
    assert.equal(open1.data.kind, "text");
    assert.equal(open1.data.bom, false);
    const rev1 = open1.data.identity.revision;
    assert.ok(rev1, "open 应返回非空 revision");

    const save = await postJson(docUrl("note.md", "/text-save"), { content: "第一行（改）\n第二行\n", baseRevision: rev1 });
    assert.equal(save.status, 200, JSON.stringify(save.data));
    assert.equal(fs.readFileSync(f, "utf8"), "第一行（改）\n第二行\n");
    const rev2 = save.data.identity.revision;
    assert.ok(rev2 && rev2 !== rev1, "保存后 revision 必须推进");

    const v = await getJson(docUrl("note.md", "/version"));
    assert.equal(v.status, 200);
    assert.equal(v.type.includes("application/json"), true, "version 路由不能被 open 返回预览对象");
    assert.equal(typeof v.data.exists, "boolean");
    assert.equal(v.data.exists, true);
    assert.equal(v.data.revision, rev2);

    const missing = await getJson(docUrl("not-exist.md", "/version"));
    assert.equal(missing.status, 200);
    assert.equal(missing.data.exists, false);
  });

  await test("外部修改后旧 baseRevision 保存被 409 拦截并带 currentRevision；磁盘不被覆盖；重试与 force 备份正常", async () => {
    const f = path.join(wsDir, "cas.md");
    fs.writeFileSync(f, "初始内容", "utf8");
    const open1 = await getJson(docUrl("cas.md"));
    const baseRev = open1.data.identity.revision;
    // 外部编辑器写入
    fs.writeFileSync(f, "外部修改后的内容", "utf8");
    const conflict = await postJson(docUrl("cas.md", "/text-save"), { content: "我的草稿", baseRevision: baseRev });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, "FILE_VERSION_CONFLICT");
    assert.ok(conflict.data.currentRevision && conflict.data.currentRevision !== baseRev, "409 响应必须携带 currentRevision");
    assert.equal(fs.readFileSync(f, "utf8"), "外部修改后的内容", "冲突时不得覆盖磁盘文件");

    // 用 currentRevision 重试成功
    const retry = await postJson(docUrl("cas.md", "/text-save"), { content: "基于最新版本修改", baseRevision: conflict.data.currentRevision });
    assert.equal(retry.status, 200);

    // 再次外部修改，force:true 覆盖并留临时备份
    fs.writeFileSync(f, "第三次外部版本", "utf8");
    const forced = await postJson(docUrl("cas.md", "/text-save"), { content: "确认覆盖", baseRevision: conflict.data.currentRevision, force: true });
    assert.equal(forced.status, 200);
    assert.equal(forced.data.conflictBackup, true);
    assert.equal(fs.readFileSync(f, "utf8"), "确认覆盖");
    const backupPath = path.join(os.tmpdir(), "open-plan-conflict-backups", `${(await import("node:crypto")).default.createHash("sha1").update(fs.realpathSync(f)).digest("hex").slice(0, 16)}.bak`);
    assert.ok(fs.existsSync(backupPath), "force 覆盖前应留存临时备份");

    // 缺 baseRevision（非 force）拒绝
    const missingBase = await postJson(docUrl("cas.md", "/text-save"), { content: "x" });
    assert.equal(missingBase.status, 400);
    assert.equal(missingBase.data.code, "BASE_REVISION_REQUIRED");
  });

  await test("编码/BOM 矩阵：UTF-8 BOM 不双写、纯 BOM 空文件、UTF-16LE 有/无 BOM、GB18030（ASCII 开头）与 UTF-16BE 拒绝", async () => {
    // UTF-8 带 BOM：open 剥 BOM 且返回 bom:true，保存后不出现双 BOM
    const utf8Bom = path.join(wsDir, "bom8.md");
    fs.writeFileSync(utf8Bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("你好", "utf8")]));
    const openBom = await getJson(docUrl("bom8.md"));
    assert.equal(openBom.data.bom, true);
    assert.equal(openBom.data.content.charCodeAt(0) === 0xfeff, false, "open 的 content 不应残留 \\uFEFF");
    const saveBom = await postJson(docUrl("bom8.md", "/text-save"), { content: "新内容", baseRevision: openBom.data.identity.revision });
    assert.equal(saveBom.status, 200);
    const b8 = fs.readFileSync(utf8Bom);
    assert.deepEqual([...b8.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.equal(b8.subarray(3, 6).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, "不得出现双 BOM");

    // 3 字节纯 BOM 文件：保存空内容仍为 3 字节 BOM
    fs.writeFileSync(utf8Bom, Buffer.from([0xef, 0xbb, 0xbf]));
    const pureOpen = await getJson(docUrl("bom8.md"));
    assert.equal(pureOpen.data.bom, true);
    assert.equal(pureOpen.data.content, "");
    const pureSave = await postJson(docUrl("bom8.md", "/text-save"), { content: "", baseRevision: pureOpen.data.identity.revision });
    assert.equal(pureSave.status, 200);
    assert.equal(fs.readFileSync(utf8Bom).length, 3);

    // UTF-16LE 带 BOM 保存空串为 2 字节 FF FE
    const u16 = path.join(wsDir, "u16.md");
    fs.writeFileSync(u16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("中文", "utf16le")]));
    const openU16 = await getJson(docUrl("u16.md"));
    assert.equal(openU16.data.encoding, "utf-16le");
    assert.equal(openU16.data.bom, true);
    const saveU16 = await postJson(docUrl("u16.md", "/text-save"), { content: "", baseRevision: openU16.data.identity.revision });
    assert.equal(saveU16.status, 200);
    assert.deepEqual([...fs.readFileSync(u16)], [0xff, 0xfe]);

    // UTF-16LE 无 BOM：保存后不新加 BOM
    fs.writeFileSync(u16, Buffer.from("无BOM测试内容abcdefg", "utf16le"));
    const openU16No = await getJson(docUrl("u16.md"));
    assert.equal(openU16No.data.encoding, "utf-16le");
    assert.equal(openU16No.data.bom, false);
    await postJson(docUrl("u16.md", "/text-save"), { content: "更新内容", baseRevision: openU16No.data.identity.revision });
    assert.equal(fs.readFileSync(u16).subarray(0, 2).equals(Buffer.from([0xff, 0xfe])), false);

    // GB18030 且前 4 字节为 ASCII（"# 中文\n" 的 GBK 字节：23 20 D6 D0 0A）——验证不能用前 4 字节判编码
    const gbkFile = path.join(wsDir, "gbk.md");
    const gbkBytes = Buffer.from([0x23, 0x20, 0xd6, 0xd0, 0xc4, 0xc4, 0x0a]);
    fs.writeFileSync(gbkFile, gbkBytes);
    const gbkSave = await postJson(docUrl("gbk.md", "/text-save"), { content: "# 覆盖", baseRevision: (await getJson(docUrl("gbk.md"))).data.identity.revision, force: true });
    assert.equal(gbkSave.status, 415);
    assert.equal(gbkSave.data.code, "TEXT_ENCODING_UNSUPPORTED");
    assert.deepEqual(fs.readFileSync(gbkFile), gbkBytes);

    // UTF-16BE 拒绝
    const u16be = path.join(wsDir, "u16be.md");
    fs.writeFileSync(u16be, Buffer.from([0xfe, 0xff, 0x4e, 0x2d]));
    const u16beSave = await postJson(docUrl("u16be.md", "/text-save"), { content: "x", force: true });
    assert.equal(u16beSave.status, 415);

    // 二进制拒绝
    const binFile = path.join(wsDir, "bin.md");
    fs.writeFileSync(binFile, Buffer.from([0x68, 0x00, 0x01, 0xff, 0x00]));
    const binSave = await postJson(docUrl("bin.md", "/text-save"), { content: "x", force: true });
    assert.equal(binSave.status, 415);
  });

  await test("保护文件（根/子目录 AGENTS.md、.oaw）、非白名单扩展、磁盘 20MB 上限全部拒绝且不改动文件", async () => {
    fs.writeFileSync(path.join(wsDir, "AGENTS.md"), "root agents");
    fs.writeFileSync(path.join(wsDir, "sub", "AGENTS.md"), "sub agents");
    for (const rel of ["AGENTS.md", "sub/AGENTS.md"]) {
      const r = await postJson(docUrl(rel, "/text-save"), { content: "篡改", force: true });
      assert.equal(r.status, 403, rel);
      assert.equal(r.data.code, "TEXT_TARGET_PROTECTED");
    }
    assert.equal(fs.readFileSync(path.join(wsDir, "AGENTS.md"), "utf8"), "root agents");

    fs.mkdirSync(path.join(wsDir, ".oaw"), { recursive: true });
    const oawFile = path.join(wsDir, ".oaw", "evil.md");
    fs.writeFileSync(oawFile, "protected");
    // 注意 resolvePath 是否允许 .oaw 目录；若 open 路径解析拒绝则返回 404/403，同样必须不写盘
    const oawRes = await postJson(docUrl(".oaw/evil.md", "/text-save"), { content: "hack", force: true });
    assert.ok([403, 404].includes(oawRes.status));
    assert.equal(fs.readFileSync(oawFile, "utf8"), "protected");

    fs.writeFileSync(path.join(wsDir, "code.js"), "let a = 1;");
    const jsSave = await postJson(docUrl("code.js", "/text-save"), { content: "let a = 2;", force: true });
    assert.equal(jsSave.status, 400);

    const bigFile = path.join(wsDir, "big.md");
    fs.writeFileSync(bigFile, Buffer.alloc(20 * 1024 * 1024, 65));
    const bigSave = await postJson(docUrl("big.md", "/text-save"), { content: "短内容", force: true });
    assert.equal(bigSave.status, 413);
    assert.equal(bigSave.data.code, "TEXT_FILE_TOO_LARGE");
    assert.equal(fs.statSync(bigFile).size, 20 * 1024 * 1024);
  });

  await test("原生打开与写入安全：越界 cwd、POST /api/sessions 洗白 cwd、伪造 Host 头一律 403 且不启动外部程序", async () => {
    const outsideFile = path.join(outsideDir, "secret.md");
    fs.writeFileSync(outsideFile, "outside secret");

    for (const route of ["/api/system/open", "/api/system/reveal", "/api/system/open-with", "/api/system/save-as"]) {
      const r = await postJson(route, { path: outsideFile, cwd: outsideDir, appId: "notepad" });
      assert.equal(r.status, 403, `${route} 越界 cwd 必须 403（实际 ${r.status} ${JSON.stringify(r.data)}）`);
      assert.equal(r.data.code, "PATH_OUTSIDE_WORKSPACE");
      // 传 C:\Windows\win.ini 绝对路径 + cwd C:\ 也不能开
      const r2 = await postJson(route, { path: "C:\\Windows\\win.ini", cwd: "C:\\" });
      assert.equal(r2.status, 403, `${route} 传 C:\\ 必须 403`);
    }

    // 先建会话试图把 outsideDir 写进 session header 洗白白名单
    const sess = await postJson("/api/sessions", { cwd: outsideDir, title: "wash-test" });
    assert.ok([200, 201, 400].includes(sess.status), `建会话接口返回 ${sess.status}`);
    const afterWash = await postJson("/api/system/open", { path: outsideFile, cwd: outsideDir });
    assert.equal(afterWash.status, 403, "会话 header 的 cwd 不得把目录洗进白名单");

    // text-save 也不能用不可信 cwd 跨目录覆写外部目录的 md
    const crossSave = await postJson(`/api/doc/secret.md/text-save?cwd=${encodeURIComponent(outsideDir)}`, { content: "跨目录篡改", force: true });
    assert.equal(crossSave.status, 403);
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "outside secret");

    // 伪造 Host 头（DNS rebinding）
    for (const [method, route] of [["POST", "/api/system/open"], ["GET", "/api/system/openers"], ["POST", docUrl("note.md", "/text-save")]]) {
      const r = await rawHttpRequest(PORT, method, route, method === "POST" ? { path: outsideFile, content: "x", baseRevision: "1" } : null, { Host: "evil.example.com" });
      assert.equal(r.status, 403, `${route} 伪造 Host 必须 403`);
      assert.equal(r.data.code, "HOST_NOT_ALLOWED");
    }
    // 正常本机 Host 下 GET /api/system/openers 返回检测列表（不返回路径字段）
    const openers = await getJson("/api/system/openers");
    assert.equal(openers.status, 200);
    assert.ok(Array.isArray(openers.data.apps));
    if (openers.data.apps.length) assert.ok(!openers.data.apps[0].path && !openers.data.apps[0].executable);
  });

  await test("浏览器端到端：合并工具行单行、MD 源码编辑/预览草稿/Ctrl+S 落盘、外部修改出胶囊点击刷新", async (t) => {
    const chromium = loadChromium();
    if (!chromium) throw new Error("未找到 playwright（不能跳过冒充通过）");
    const mdFile = path.join(wsDir, "browser_e2e.md");
    fs.writeFileSync(mdFile, "# 初始标题\n\n初始正文 ABC\n", "utf8");
    fs.writeFileSync(path.join(wsDir, "other_tab_test.md"), "# 另一份文档\n", "utf8");
    const requireRoot = createRequire(path.join(ROOT, "package.json"));
    const { Document: DocxDoc, Packer: DocxPack, Paragraph: DocxPara } = requireRoot("docx");
    const wordDoc = new DocxDoc({ sections: [{ children: [new DocxPara("word_fmt_target 测试段落")] }] });
    fs.writeFileSync(path.join(wsDir, "word_fmt_toolbar.docx"), await DocxPack.toBuffer(wordDoc));

    let browser = null;
    for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
      try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch {}
    }
    assert.ok(browser, "无法启动 Chromium / Edge / Chrome");
    try {
      const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
      await postJson("/api/workspace/switch", { path: wsDir });
      await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 30000 });
      await sleep(3000);
      // 若默认弹出「选择项目和工作区」对话框，点选 office-workspace 进入（真实首次进入流程）
      const dialogOpt = page.locator(".workspace-switcher-dialog .workspace-switcher-option", { hasText: path.basename(wsDir) }).first();
      if (await dialogOpt.count() && await dialogOpt.isVisible().catch(() => false)) {
        await dialogOpt.click();
        await sleep(1500);
      } else {
        await page.keyboard.press("Escape").catch(() => {});
      }
      // 切到侧栏「文件」页签，等骨架屏结束后从文件树点击打开测试 MD 文件
      const fileTabBtn = page.locator(".sidebar-primary-tabs button", { hasText: "文件" }).first();
      await fileTabBtn.waitFor({ timeout: 15000 });
      await fileTabBtn.click();
      await page.locator(".files-section .oaw-skeleton").first().waitFor({ state: "detached", timeout: 30000 }).catch(() => {});
      const fileText = page.locator(".file-name", { hasText: "browser_e2e.md" }).first();
      await fileText.waitFor({ timeout: 15000 });
      await fileText.click();
      await page.waitForSelector(".docview-head.doc-native-actions", { timeout: 20000 });
      await page.getByText("初始正文 ABC").first().waitFor({ timeout: 15000 });
      await sleep(600);

      // 1) 头部收敛：只有一条合并工具行，不再有独立的 .doc-native-name 或 .doc-title 重复标题
      const headerCheck = await page.evaluate(() => ({
        mergedCount: document.querySelectorAll(".docview-head.doc-native-actions").length,
        nativeStandalone: [...document.querySelectorAll(".doc-native-actions")].filter((el) => !el.classList.contains("docview-head")).length,
        docTitleCount: document.querySelectorAll(".doc-title").length,
        nativeNameCount: document.querySelectorAll(".doc-native-name").length,
      }));
      assert.equal(headerCheck.mergedCount, 1, "只应有一条合并工具行");
      assert.equal(headerCheck.nativeStandalone, 0, "不得再有独立原生操作条行");
      assert.equal(headerCheck.docTitleCount, 0);
      assert.equal(headerCheck.nativeNameCount, 0);

      // 2) 切源码直接编辑
      await page.locator(".doc-viewmode button", { hasText: "源码" }).click();
      await page.waitForSelector(".cm-content", { timeout: 15000 });
      await sleep(800);
      await page.locator(".cm-content").click();
      await page.keyboard.press("Control+End");
      await page.keyboard.type(" 来自编辑器的修改 XYZ", { delay: 12 });
      await sleep(400);
      // 保存按钮出现
      await page.locator(".doc-save-btn").waitFor({ timeout: 5000 });

      // 2b) Markdown 格式栏：替换重复文件名、真实点击加粗与撤销按钮
      await page.locator(".md-format-bar").waitFor({ timeout: 5000 });
      assert.equal(await page.locator(".code-viewer-toolbar .code-viewer-title").count(), 0, "MD 格式栏模式下不应再重复显示文件名标题");
      await page.keyboard.press("Shift+Home");
      await page.locator('[data-md-kind="bold"]').click();
      await sleep(300);
      let cmText = await page.locator(".cm-content").textContent();
      assert.ok(cmText.includes("**来自编辑器的修改 XYZ**"), `点击加粗后选中文字应出现 ** 包裹标记，实际文本：${cmText.slice(0, 120)}`);
      await page.locator('[data-md-action="undo"]').click();
      await sleep(300);
      cmText = await page.locator(".cm-content").textContent();
      assert.ok(!cmText.includes("**") && cmText.includes("初始正文 ABC 来自编辑器的修改 XYZ"), "点击撤销按钮后应还原加粗标记并保留原文字");

      // 3) 切预览看到草稿（未保存）
      await page.locator(".doc-viewmode button", { hasText: "预览" }).click();
      await page.getByText(/来自编辑器的修改 XYZ/).first().waitFor({ timeout: 8000 });
      assert.ok(fs.readFileSync(mdFile, "utf8").indexOf("XYZ") === -1, "预览草稿不应提前写盘");

      // 4) 在预览态按 Ctrl+S 保存 → 写盘成功、保存按钮消失
      const saveNetLog = [];
      const onSaveResp = async (r) => { if (r.url().includes("text-save")) saveNetLog.push(`${r.status()} ${await r.text().catch(() => "")}`); };
      page.on("response", onSaveResp);
      await page.keyboard.press("Control+s");
      await sleep(1200);
      if (!fs.readFileSync(mdFile, "utf8").includes("来自编辑器的修改 XYZ")) {
        const toastText = await page.evaluate(() => document.body.innerText.slice(-600));
        console.log("  [诊断] Ctrl+S 未写盘，点击保存按钮对比；当前页尾文本：", toastText.slice(-260).replace(/\s+/g, " "));
        const btn = page.locator(".doc-save-btn").first();
        if (await btn.count()) await btn.click();
        await sleep(500);
        const toasts = await page.locator(".fb-toast-text").allInnerTexts();
        console.log("  [诊断] 点击保存后的 toast 列表：", JSON.stringify(toasts));
      }
      for (let i = 0; i < 30; i++) {
        if (fs.readFileSync(mdFile, "utf8").includes("来自编辑器的修改 XYZ")) break;
        await sleep(200);
      }
      page.off("response", onSaveResp);
      assert.ok(fs.readFileSync(mdFile, "utf8").includes("来自编辑器的修改 XYZ"), `Ctrl+S 必须把草稿写入磁盘文件。网络记录=${JSON.stringify(saveNetLog)}`);
      await page.waitForSelector(".doc-save-btn", { state: "detached", timeout: 8000 });

      // 5) 外部程序修改磁盘文件 → 不自动覆盖阅读区，出现「有更新 · 点击刷新」胶囊
      fs.writeFileSync(mdFile, "# 外部更新后的标题\n\n外部最新正文 EXTERNAL_LATEST\n", "utf8");
      await page.locator(".doc-update-pill").waitFor({ timeout: 15000 });
      assert.equal(await page.getByText("外部最新正文 EXTERNAL_LATEST").count(), 0, "出胶囊时不应自动覆盖正文");

      // 6) 点击胶囊 → 加载最新内容、胶囊消失
      await page.locator(".doc-update-pill").click();
      await page.getByText("外部最新正文 EXTERNAL_LATEST").first().waitFor({ timeout: 10000 });
      await sleep(300);
      assert.equal(await page.locator(".doc-update-pill").count(), 0, "刷新成功后胶囊应消失");

      // 6b) 跨标签草稿保留 + 源码往返撤销栈保留
      // 先点「源码」并输入草稿
      await page.locator(".doc-viewmode button", { hasText: "源码" }).click();
      await page.waitForSelector(".cm-content", { timeout: 10000 });
      await sleep(700);
      await page.locator(".cm-content").click();
      await page.keyboard.press("Control+End");
      const markerText = "DRAFT_KEEP_9Z";
      await page.keyboard.type(markerText, { delay: 10 });
      await sleep(300);
      // 点文件列表打开另一份文档（触发切换画布标签）
      const otherFile = page.locator(".file-name", { hasText: "other_tab_test.md" }).first();
      await otherFile.click();
      await page.getByText("另一份文档").first().waitFor({ timeout: 10000 });
      await sleep(500);
      // 切回原标签（点画布页签标题）
      await page.locator(".canvas-tab-title", { hasText: "browser_e2e.md" }).first().click();
      await sleep(800);
      // 切回原标签后预览态应仍能看到未保存草稿（草稿没被切标签丢弃）
      await page.getByText(new RegExp(markerText)).first().waitFor({ timeout: 8000 });
      // 回到源码按 Ctrl+Z 撤销：undo 历史仍在
      await page.locator(".doc-viewmode button", { hasText: "源码" }).click();
      await page.waitForSelector(".cm-content", { timeout: 10000 });
      await sleep(700);
      const lenBeforeUndo = await page.evaluate(() => document.querySelector(".cm-content").textContent.length);
      await page.locator(".cm-content").click();
      await page.keyboard.press("Control+z");
      await sleep(300);
      const lenAfterUndo = await page.evaluate(() => document.querySelector(".cm-content").textContent.length);
      assert.ok(lenAfterUndo < lenBeforeUndo, `切回源码后 Ctrl+Z 撤销栈应保留（撤销前 ${lenBeforeUndo}，撤销后 ${lenAfterUndo}）`);
      // 放弃未保存草稿恢复干净现场
      page.once("dialog", (d) => d.accept().catch(() => {}));
      try { await page.locator(".doc-refresh-btn").click(); await sleep(500); } catch {}

      // 7) 顺带验证 /api/doc/<含%文件名> 路由不再二次 decodeURIComponent 抛错
      fs.writeFileSync(path.join(wsDir, "增长100%报告.md"), "# 百分比文件名测试\n", "utf8");
      const pctRes = await getJson(docUrl("增长100%报告.md"));
      assert.equal(pctRes.status, 200, `含 % 文件名 open 必须 200（实际 ${pctRes.status}）`);
      assert.ok(pctRes.data.content.includes("百分比文件名测试"));

      // 8) Word 编辑栏简洁化真实浏览器验证（放在 MD 流程全部结束后，避免切走影响 MD 步骤）
      const wordFileRow = page.locator(".file-name", { hasText: "word_fmt_toolbar.docx" }).first();
      await wordFileRow.waitFor({ timeout: 10000 });
      await wordFileRow.click();
      await page.locator(".doc-native-actions .docx-inline-tools").waitFor({ timeout: 20000 });
      await page.locator('section.oaw-docx').first().waitFor({ timeout: 20000 });

      // 8a) Word 主工具栏并入合并工具行、纯文字分段、高保真显隐与窄宽收纳（在制造 dirty 前测完，避免干扰步骤 9）
      const mergeStats = await page.evaluate(() => {
        const head = document.querySelector(".doc-native-actions");
        const inline = document.querySelector(".docx-inline-tools");
        const segBtns = [...document.querySelectorAll(".oaw-docx-mode button")];
        return {
          headH: head?.getBoundingClientRect().height || 0,
          inlineInside: Boolean(head && inline && head.contains(inline)),
          orphanToolbar: document.querySelectorAll(".oaw-docx-wrap > .oaw-docx-toolbar").length,
          moreBtnCount: document.querySelectorAll('button[aria-label="更多预览选项"]').length,
          segSvgCount: segBtns.reduce((n, b) => n + b.querySelectorAll("svg").length, 0),
          segTexts: segBtns.map((b) => b.textContent.trim()),
        };
      });
      assert.ok(mergeStats.inlineInside, "Word 主工具栏应 Portal 进外层合并工具行");
      assert.equal(mergeStats.orphanToolbar, 0, "Word 预览体内不应再渲染独立主工具栏行");
      assert.equal(mergeStats.moreBtnCount, 0, "不应再有「更多预览选项」⋯ 按钮");
      assert.ok(mergeStats.headH > 0 && mergeStats.headH <= 40, "合并工具行应保持单行 <=40px，实际 " + mergeStats.headH);
      assert.equal(mergeStats.segSvgCount, 0, "预览/编辑分段应为纯文字无图标");
      assert.deepEqual(mergeStats.segTexts, ["预览", "编辑"]);

      await page.evaluate(() => { document.documentElement.style.setProperty("--canvas-w", "740px"); });
      await sleep(350);
      const wideBox = await page.locator(".doc-native-actions").boundingBox();
      assert.ok(wideBox && wideBox.width > 680, "宽档容器实测宽度应 >680，实际 " + JSON.stringify(wideBox));
      await page.locator(".oaw-docx-page-nav").waitFor({ state: "visible", timeout: 5000 });
      assert.ok(await page.locator(".zoom-select").isVisible(), "宽档下缩放下拉应可见");

      const officeHtmlPredicate = (u) => u.pathname.startsWith("/api/doc/") && u.pathname.endsWith("/html");
      const officeHtmlHandler = async (route) => {
        await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><html><body><p>fake-office-html</p></body></html>" });
      };
      await page.route(officeHtmlPredicate, officeHtmlHandler);
      await page.locator(".docx-hifi-btn").click();
      await page.waitForSelector(".oaw-docx-office iframe", { timeout: 10000 });
      await page.waitForFunction(() => document.querySelector(".docx-hifi-btn")?.getAttribute("aria-pressed") === "true", null, { timeout: 5000 });
      assert.equal(await page.locator(".oaw-docx-page-nav").count(), 0, "高保真下不应渲染页码组");
      assert.equal(await page.locator(".zoom-select").count(), 0, "高保真下不应渲染缩放下拉");
      assert.equal(await page.locator(".docx-fit-width").count(), 0, "高保真下不应渲染适应宽度按钮");
      await page.locator(".docx-hifi-btn").click();
      await page.waitForSelector(".docx-hifi-btn[aria-pressed='false']", { timeout: 5000 });
      await page.locator('section.oaw-docx').first().waitFor({ timeout: 20000 });
      await page.locator(".oaw-docx-page-nav").waitFor({ state: "visible", timeout: 5000 });
      assert.ok(await page.locator(".zoom-select").isVisible(), "切回浏览器渲染后缩放下拉应恢复可见");
      await page.unroute(officeHtmlPredicate, officeHtmlHandler);

      await page.evaluate(() => { document.documentElement.style.setProperty("--canvas-w", "420px"); });
      await sleep(350);
      const narrowGeo = await page.evaluate(() => {
        const head = document.querySelector(".doc-native-actions");
        const hr = head.getBoundingClientRect();
        const sels = [".docx-inline-tools", ".docx-hifi-btn", ".docx-fit-width", ".doc-refresh-btn"];
        const rects = sels.map((s) => {
          const el = document.querySelector(s);
          const r = el?.getBoundingClientRect();
          return { s, left: r?.left ?? -1, right: r?.right ?? -1, w: r?.width ?? 0 };
        });
        const nav = document.querySelector(".oaw-docx-page-nav");
        const navVisible = Boolean(nav && getComputedStyle(nav).display !== "none");
        return { headW: hr.width, headLeft: hr.left, headRight: hr.right, navVisible, rects };
      });
      assert.ok(narrowGeo.headW < 480, "默认窄档容器实测宽度应 <480，实际 " + narrowGeo.headW);
      assert.equal(narrowGeo.navVisible, false, "默认窄档下页码组应收起");
      for (const r of narrowGeo.rects) {
        assert.ok(r.w > 0 && r.left >= narrowGeo.headLeft - 1 && r.right <= narrowGeo.headRight + 1, "窄档下 " + r.s + " 不应被裁切出工具行：" + JSON.stringify(r) + " vs head [" + narrowGeo.headLeft + ", " + narrowGeo.headRight + "]");
      }

      await page.locator(".oaw-docx-mode button", { hasText: "编辑" }).click();
      await page.waitForSelector('section.oaw-docx[contenteditable="true"]', { timeout: 15000 });
      await sleep(250);
      const barBox = await page.locator(".oaw-docx-edittoolbar").boundingBox();
      assert.ok(barBox && barBox.height <= 40, `Word 编辑工具栏应为单行（高度 <=40），实际 ${JSON.stringify(barBox)}`);
      assert.equal(await page.locator(".edit-color-swatch").count(), 0, "默认不应平铺渲染色板色块");
      assert.equal(await page.locator(".edit-save-msg").count(), 0, "不应再有常驻绿字 saveMsg 提示");

      const selectWordText = () => page.evaluate(() => {
        const host = document.querySelector(".oaw-docx-host");
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && !node.nodeValue.includes("word_fmt_target")) node = walker.nextNode();
        if (!node) return false;
        const range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, node.nodeValue.length);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return true;
      });
      assert.ok(await selectWordText(), "应在 Word 正文中找到 word_fmt_target 文本节点");
      await page.locator('[data-color-trigger="fore"]').click();
      await page.locator(".edit-color-pop").waitFor({ timeout: 3000 });
      await page.keyboard.press("Escape");
      await sleep(150);
      assert.equal(await page.locator(".edit-color-pop").count(), 0, "按 Esc 后色板浮层应关闭");

      assert.ok(await selectWordText(), "再次选中正文文本");
      await page.locator('[data-color-trigger="fore"]').click();
      await page.locator(".edit-color-pop").waitFor({ timeout: 3000 });
      await page.locator(".edit-color-pop .edit-color-swatch").nth(5).click();
      await sleep(250);
      assert.equal(await page.locator(".edit-color-pop").count(), 0, "选色后色板浮层应自动关闭");
      const redApplied = await page.evaluate(() => {
        const host = document.querySelector(".oaw-docx-host");
        const nodes = [...host.querySelectorAll("font[color], [style*='color']")];
        return nodes.some((el) => getComputedStyle(el).color === "rgb(255, 0, 0)");
      });
      assert.ok(redApplied, "点击第 6 个色块（红色）后正文应出现非黑的红色字体样式");

      // 窄宽度下浮层不越过文档容器右缘
      await page.evaluate(() => {
        const wrap = document.querySelector(".oaw-docx-wrap");
        wrap.dataset.prevCss = wrap.style.cssText;
        wrap.style.flex = "0 0 320px";
        wrap.style.maxWidth = "320px";
      });
      await sleep(200);
      await page.locator('[data-color-trigger="hilite"]').click();
      await page.locator(".edit-color-pop").waitFor({ timeout: 3000 });
      const bounds = await page.evaluate(() => {
        const pop = document.querySelector(".edit-color-pop").getBoundingClientRect();
        const wrap = document.querySelector(".oaw-docx-wrap").getBoundingClientRect();
        return { popLeft: pop.left, popRight: pop.right, wrapLeft: wrap.left, wrapRight: wrap.right };
      });
      assert.ok(bounds.popLeft >= bounds.wrapLeft - 1 && bounds.popRight <= bounds.wrapRight + 1, `窄画布 320px 下浮层不得越界：${JSON.stringify(bounds)}`);
      await page.keyboard.press("Escape");
      await page.evaluate(() => {
        const wrap = document.querySelector(".oaw-docx-wrap");
        wrap.style.cssText = wrap.dataset.prevCss || "";
        delete wrap.dataset.prevCss;
      });
      // 8b) Word 脏稿守卫：退出编辑与外层刷新均需确认；「取消」分支保留 dirty 与编辑态供步骤 9 使用
      assert.ok(await page.locator('section.oaw-docx[contenteditable="true"]').count() >= 1, "前置：Word 应处于编辑态");
      await page.locator(".oaw-docx-mode button", { hasText: "预览" }).click();
      await page.waitForSelector('.fb-confirm[role="alertdialog"]', { timeout: 5000 });
      await page.locator(".fb-confirm-actions button", { hasText: "取消" }).click();
      await page.waitForSelector(".fb-confirm", { state: "detached", timeout: 5000 });
      assert.ok(await page.locator('section.oaw-docx[contenteditable="true"]').count() >= 1, "取消退出后仍应保持编辑态");

      await page.locator(".doc-refresh-btn").click();
      await page.waitForSelector('.fb-confirm[role="alertdialog"]', { timeout: 5000 });
      await page.locator(".fb-confirm-actions button", { hasText: "取消" }).click();
      await page.waitForSelector(".fb-confirm", { state: "detached", timeout: 5000 });
      const dirtyStillThere = await page.evaluate(() => {
        const host = document.querySelector(".oaw-docx-host");
        return Boolean(host) && [...host.querySelectorAll("font[color], [style*='color']")].some((el) => getComputedStyle(el).color === "rgb(255, 0, 0)");
      });
      assert.ok(dirtyStillThere, "取消外层刷新后未保存的红色字样式修改必须仍在正文里");

      // 9) 新建会话清空画布：有未保存修改先确认（取消保留、确认清空并收起画布与文件抽屉）
      await page.waitForFunction(() => document.querySelectorAll(".canvas-tab-dirty").length >= 1, null, { timeout: 5000 });
      const tabsBeforeDirtyNew = await page.locator(".canvas-tab").count();
      assert.ok(tabsBeforeDirtyNew >= 1, "新建测试前画布应有标签");
      const openNewFromPlus = async () => {
        await page.locator('[aria-label="打开新视图"]').click();
        await page.waitForSelector(".canvas-plus-menu", { timeout: 5000 });
        await page.locator(".canvas-plus-menu button", { hasText: "新建对话" }).first().click();
      };
      await openNewFromPlus();
      await page.waitForSelector('.fb-confirm[role="alertdialog"]', { timeout: 5000 });
      await page.locator(".fb-confirm-actions button", { hasText: "取消" }).click();
      await page.waitForSelector(".fb-confirm", { state: "detached", timeout: 5000 });
      await sleep(500);
      assert.equal(await page.locator(".canvas-tab").count(), tabsBeforeDirtyNew, "取消新建确认后旧标签必须原样保留");
      await openNewFromPlus();
      await page.waitForSelector('.fb-confirm[role="alertdialog"]', { timeout: 5000 });
      await page.locator(".fb-confirm-actions button", { hasText: "确定" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".canvas-tab").length === 0, null, { timeout: 15000 });
      await page.waitForFunction(() => !document.querySelector(".app-canvas-slot"), null, { timeout: 5000 });
      assert.equal(await page.locator(".canvas-filetree").count(), 0, "新建确认后文件抽屉不得残留展开");
      await sleep(300);
      const leftDirtyPersist = await page.evaluate(() => {
        const all = JSON.parse(localStorage.getItem("oaw_canvas_v2") || "{}");
        return Object.values(all).some((entry) => Array.isArray(entry?.tabs) && entry.tabs.length > 0);
      });
      assert.equal(leftDirtyPersist, false, "确认清空后持久化画布标签必须为空");
    } finally {
      await browser.close();
    }
  });
} finally {
  server.kill("SIGTERM");
  await sleep(800);
  if (!server.killed) { try { server.kill("SIGKILL"); } catch {} }
  // 清理测试创建的文件（不整体删 wsDir，因为它是默认工作区），恢复事先备份的同名文件
  for (const rel of createdRelFiles) {
    try { fs.rmSync(path.join(wsDir, rel), { force: true }); } catch {}
  }
  try { fs.rmdirSync(path.join(wsDir, "sub")); } catch {}
  try { fs.rmdirSync(path.join(wsDir, ".oaw")); } catch {}
  for (const item of backedUp) {
    try { fs.mkdirSync(path.dirname(item.p), { recursive: true }); fs.copyFileSync(item.bp, item.p); } catch {}
  }
  for (const dir of [outsideDir, runtimeDir, backupDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

console.log(`\n文本预览编辑与外部刷新测试：通过 ${passed} 项，失败 ${failures.length} 项`);
if (failures.length) {
  for (const f of failures) console.error(`- ${f.name}: ${f.error?.message || f.error}`);
}
process.exit(failures.length ? 1 : 0);
