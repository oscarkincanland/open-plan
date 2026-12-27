#!/usr/bin/env node
/**
 * 桌面端端口稳定性测试（2026-12-08）。
 *
 * 背景：桌面壳每次启动随机监听端口 → 渲染进程 origin 每次都变 → localStorage
 * 里的主题/皮肤/画布/会话预览全部丢失。`chooseDesktopPort` 必须优先复用上次端口，
 * 只有被占用时才换新端口并把新端口写回提示文件。
 *
 * 用法：node scripts/桌面端口稳定性测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const { chooseDesktopPort } = await import("../server/服务入口.mjs");

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed = 1; console.error(`  ✗ ${name}: ${e.message}`); }
}
async function testAsync(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed = 1; console.error(`  ✗ ${name}: ${e.message}`); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-desktop-port-"));
try {
  let first = 0;
  await testAsync("首次选择端口并写入提示文件", async () => {
    first = await chooseDesktopPort(dir);
    assert.ok(Number.isInteger(first) && first >= 1024, `非法端口：${first}`);
    const hint = JSON.parse(fs.readFileSync(path.join(dir, "desktop-port.json"), "utf8"));
    assert.equal(Number(hint.port), first);
  });

  await testAsync("再次启动复用同一端口（origin 稳定）", async () => {
    const second = await chooseDesktopPort(dir);
    assert.equal(second, first);
  });

  await testAsync("端口被占用时换新端口并记住", async () => {
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(first, "127.0.0.1", resolve);
    });
    try {
      const third = await chooseDesktopPort(dir);
      assert.notEqual(third, first, "被占用时不能继续用旧端口");
      const hint = JSON.parse(fs.readFileSync(path.join(dir, "desktop-port.json"), "utf8"));
      assert.equal(Number(hint.port), third);
      // 释放后下一次应复用新端口
      await new Promise((resolve) => blocker.close(resolve));
      const fourth = await chooseDesktopPort(dir);
      assert.equal(fourth, third);
    } finally {
      try { blocker.close(); } catch {}
    }
  });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failed) {
  console.error("\n✗ 桌面端口稳定性测试失败");
  process.exit(1);
}
console.log("\n✓ 桌面端口稳定性测试通过");
