#!/usr/bin/env node
/**
 * 外部打开与文件管理器定位回归测试（2026-12-17）
 *
 * 覆盖：
 * 1. PowerShell -EncodedCommand 编码与单引号转义；
 * 2. 默认打开：Start-Process 成功、无默认关联回退应用、无回退时报 OPEN_NO_ASSOCIATION、
 *    PowerShell 被拦时回退 cmd start；
 * 3. 文件管理器定位：PowerShell 成功、失败回退 explorer /select；
 * 4. 扩展名 → 首选应用（csv 优先 Excel、md 优先编辑器、txt 优先记事本）；
 * 5. 客户端「服务端优先」：服务端成功不碰桌面桥；业务错误不回退；路由缺失/网络失败回退桥。
 *
 * 用法：node scripts/外部打开与文件定位测试.mjs
 * 退出码：0 通过，1 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_FILE = fileURLToPath(import.meta.url);

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}

const {
  encodePowerShellScript,
  buildWindowsOpenScript,
  buildWindowsRevealScript,
  isNoAssociationError,
  pickOpenerForExtension,
  openWithDefaultApp,
  revealInFileManager,
  resolveAgainstRoots,
} = await import("../server/原生文件.mjs");

console.log("▶ PowerShell 脚本与编码");

await check("编码是 UTF-16LE Base64，可还原原文", () => {
  const script = "Start-Process -LiteralPath 'D:\\中文 目录\\a.txt'";
  const encoded = encodePowerShellScript(script);
  assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), script);
});

await check("打开脚本包含 OpenWith 检测与退出码 4", () => {
  const script = buildWindowsOpenScript("C:\\a'b&c 目录\\file.docx");
  assert.match(script, /Start-Process -FilePath \$target/);
  assert.match(script, /C:\\a''b&c 目录\\file\.docx/);
  assert.match(script, /OpenWith/);
  assert.match(script, /exit 4/);
  assert.doesNotMatch(script, /cmd\s*\/c\s*start/i);
});

await check("定位脚本包含 /select 与置前尝试", () => {
  const script = buildWindowsRevealScript("D:\\工作区\\回报\\a.md");
  assert.match(script, /explorer\.exe/);
  assert.match(script, /\/select/);
  assert.match(script, /AppActivate/);
});

console.log("▶ 错误识别与回退应用选择");

await check("识别中英文「没有关联应用」错误", () => {
  assert.equal(isNoAssociationError("This file has no associated app"), true);
  assert.equal(isNoAssociationError("未找到与此文件关联的应用。"), true);
  assert.equal(isNoAssociationError("没有应用程序与此文件关联"), true);
  assert.equal(isNoAssociationError("拒绝访问"), false);
});

await check("扩展名优先顺序：csv→Excel、md→编辑器、txt→记事本", () => {
  const apps = [
    { id: "trae", extensions: ["md", "txt", "csv"] },
    { id: "excel", extensions: ["csv", "xlsx"] },
    { id: "notepad", extensions: ["txt", "md"] },
  ];
  assert.equal(pickOpenerForExtension(apps, "csv")?.id, "excel");
  assert.equal(pickOpenerForExtension(apps, ".md")?.id, "trae");
  assert.equal(pickOpenerForExtension(apps, "txt")?.id, "notepad");
  assert.equal(pickOpenerForExtension(apps, "unknown"), null);
});

console.log("▶ 相对路径多根回退");

function makeTempRoots() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-roots-"));
  const a = path.join(base, "a");
  const b = path.join(base, "b");
  fs.mkdirSync(a, { recursive: true });
  fs.mkdirSync(b, { recursive: true });
  return { base, a, b };
}

await check("优先调用方工作区（第一个根）", () => {
  const { base, a, b } = makeTempRoots();
  try {
    fs.mkdirSync(path.join(a, "回报"), { recursive: true });
    fs.mkdirSync(path.join(b, "回报"), { recursive: true });
    fs.writeFileSync(path.join(a, "回报", "r.md"), "a", "utf8");
    fs.writeFileSync(path.join(b, "回报", "r.md"), "b", "utf8");
    const hit = resolveAgainstRoots("回报/r.md", [a, b]);
    assert.equal(hit, fs.realpathSync(path.join(a, "回报", "r.md")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

await check("第一个根缺失时回退后续根（历史会话漏传 cwd）", () => {
  const { base, a, b } = makeTempRoots();
  try {
    fs.mkdirSync(path.join(b, "回报"), { recursive: true });
    fs.writeFileSync(path.join(b, "回报", "r.md"), "b", "utf8");
    const hit = resolveAgainstRoots("回报/r.md", ["", a, b, a]);
    assert.equal(hit, fs.realpathSync(path.join(b, "回报", "r.md")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

await check("全部未命中返回 null，且不做路径穿越", () => {
  const { base, a } = makeTempRoots();
  try {
    fs.writeFileSync(path.join(base, "escape.md"), "x", "utf8");
    assert.equal(resolveAgainstRoots("../escape.md", [a]), null);
    assert.equal(resolveAgainstRoots("不存在.md", [a]), null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

console.log("▶ 默认打开（注入平台与命令，不触碰真实系统）");

await check("Windows 成功：只调 PowerShell Start-Process", async () => {
  const calls = [];
  const result = await openWithDefaultApp(TEST_FILE, {
    platform: "win32",
    run: async (file, args) => { calls.push({ file, args }); },
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "powershell.exe");
  assert.ok(calls[0].args.includes("-EncodedCommand"));
  const script = Buffer.from(calls[0].args[calls[0].args.length - 1], "base64").toString("utf16le");
  assert.match(script, /Start-Process -FilePath \$target/);
});

await check("无默认关联：回退到检测到的应用", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-open-"));
  const target = path.join(dir, "报告.md");
  fs.writeFileSync(target, "test", "utf8");
  try {
    const calls = [];
    const result = await openWithDefaultApp(target, {
      platform: "win32",
      run: async (file) => {
        calls.push(file);
        throw Object.assign(new Error("Command failed"), { code: 4 });
      },
      detectOpeners: async () => [{ id: "trae", label: "Trae CN", extensions: ["md"] }],
      openWithApp: async (_path, appId) => { calls.push(`app:${appId}`); return { ok: true }; },
    });
    assert.equal(result.ok, true);
    assert.equal(result.opened, "fallback-app");
    assert.equal(result.appId, "trae");
    assert.ok(calls.includes("app:trae"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await check("无默认关联且无回退应用：OPEN_NO_ASSOCIATION", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-open-"));
  const target = path.join(dir, "未知.xyz");
  fs.writeFileSync(target, "test", "utf8");
  try {
    await assert.rejects(
      () => openWithDefaultApp(target, {
        platform: "win32",
        run: async () => { throw Object.assign(new Error("Command failed"), { code: 4 }); },
        detectOpeners: async () => [],
      }),
      (error) => error.code === "OPEN_NO_ASSOCIATION",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await check("PowerShell 被拦（非关联错误）：回退 cmd start 保持可用", async () => {
  const calls = [];
  const result = await openWithDefaultApp(TEST_FILE, {
    platform: "win32",
    run: async (file) => {
      calls.push(file);
      if (file === "powershell.exe") throw Object.assign(new Error("拒绝访问"), { stderr: "拒绝访问" });
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["powershell.exe", "cmd"]);
});

console.log("▶ 文件管理器定位");

await check("Windows 成功：PowerShell 一次调用", async () => {
  const calls = [];
  const result = await revealInFileManager(TEST_FILE, {
    platform: "win32",
    run: async (file) => { calls.push(file); },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["powershell.exe"]);
});

await check("PowerShell 失败：回退 explorer /select", async () => {
  const calls = [];
  const result = await revealInFileManager(TEST_FILE, {
    platform: "win32",
    run: async (file, args, options) => {
      calls.push({ file, args, options });
      if (file === "powershell.exe") throw new Error("blocked");
    },
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].file, "explorer");
  assert.equal(calls[1].options?.tolerateNonZeroExit, true);
});

console.log("▶ 客户端服务端优先与桌面桥回退");

const { 用系统打开, 在文件夹中显示 } = await import("../client/src/平台/外部打开.js");
const realFetch = globalThis.fetch;
const realWindow = globalThis.window;

function stubFetch(handler) {
  globalThis.fetch = async (url, options) => handler(url, options);
}

await check("服务端成功：不调用桌面桥", async () => {
  let bridgeCalls = 0;
  globalThis.window = { __OAW_HOST__: { openPath: async () => { bridgeCalls += 1; return { ok: true }; } } };
  stubFetch(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
  const result = await 用系统打开("D:\\ws\\a.md", "D:\\ws");
  assert.equal(result.ok, true);
  assert.equal(bridgeCalls, 0);
});

await check("服务端业务错误（OPEN_NO_ASSOCIATION）：不回退桥", async () => {
  let bridgeCalls = 0;
  globalThis.window = { __OAW_HOST__: { openPath: async () => { bridgeCalls += 1; return { ok: true }; } } };
  stubFetch(async () => ({ ok: false, status: 422, json: async () => ({ ok: false, code: "OPEN_NO_ASSOCIATION", error: "没有默认打开方式" }) }));
  const result = await 用系统打开("D:\\ws\\a.xyz", "D:\\ws");
  assert.equal(result.ok, false);
  assert.equal(result.error, "没有默认打开方式");
  assert.equal(bridgeCalls, 0);
});

await check("服务端路由缺失（404 无 code）：回退桌面桥", async () => {
  let bridgeCalls = 0;
  globalThis.window = { __OAW_HOST__: { openPath: async () => { bridgeCalls += 1; return { ok: true }; } } };
  stubFetch(async () => ({ ok: false, status: 404, json: async () => ({ error: "not found" }) }));
  const result = await 用系统打开("D:\\ws\\a.md", "D:\\ws");
  assert.equal(result.ok, true);
  assert.equal(bridgeCalls, 1);
});

await check("网络失败：定位回退桌面桥", async () => {
  let bridgeCalls = 0;
  globalThis.window = { __OAW_HOST__: { showItemInFolder: async () => { bridgeCalls += 1; return { ok: true }; } } };
  stubFetch(async () => { throw new Error("network down"); });
  const result = await 在文件夹中显示("D:\\ws\\a.md", "D:\\ws");
  assert.equal(result.ok, true);
  assert.equal(bridgeCalls, 1);
});

globalThis.fetch = realFetch;
if (realWindow === undefined) delete globalThis.window;
else globalThis.window = realWindow;

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exitCode = 1;
} else {
  console.log("\n全部通过");
}
