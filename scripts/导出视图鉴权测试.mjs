#!/usr/bin/env node
/**
 * 导出视图鉴权回归（test:export-auth，2026-11-24）
 *
 * 真实启动一个带 OAW_API_TOKEN 的服务实例，验证：
 *   1) 导出视图 URL 带 token → 响应种下 oaw_token Cookie；
 *   2) 不带 Cookie 访问 /api/* → 401；带 Cookie → 200；
 *   3) 不带 token 的导出视图 → 不下发 Cookie（说明修复前必然 401）；
 *   4) 地图/画布 URL 构造器：viewUrl 不带 token，浏览器打开前才注入。
 *
 * 只监听随机回环端口；临时 OAW_DATA_DIR/OAW_WORKSPACE，结束后清理。不启动浏览器。
 * 用法：node scripts/导出视图鉴权测试.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendApiToken } from "../server/导出鉴权.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "test-export-auth-token";
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
};

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`服务未在 ${timeoutMs}ms 内就绪：${url}`);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-export-auth-"));
const workspace = path.join(tempRoot, "workspace");
fs.mkdirSync(workspace, { recursive: true });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [path.join(ROOT, "server", "index.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(port),
    OAW_API_TOKEN: TOKEN,
    OAW_DATA_DIR: path.join(tempRoot, "data"),
    OAW_WORKSPACE: workspace,
    OAW_BROWSER_PROFILE: path.join(tempRoot, "profile"),
  },
  stdio: "ignore",
  windowsHide: true,
});

try {
  await waitFor(`${base}/api/status`);

  const withToken = await fetch(`${base}/?export=map&project=x&token=${encodeURIComponent(TOKEN)}`);
  const setCookie = withToken.headers.get("set-cookie") || "";
  check("带 token 打开导出视图 → 下发 oaw_token Cookie", () => {
    assert.equal(withToken.status, 200);
    assert.match(setCookie, /oaw_token=/);
  });

  const cookie = setCookie.split(";")[0];
  const unauthorized = await fetch(`${base}/api/skills`);
  check("无 Cookie 访问 /api/* → 401", () => assert.equal(unauthorized.status, 401));

  const authorized = await fetch(`${base}/api/skills`, { headers: { cookie } });
  check("带 Cookie 访问 /api/* → 200", () => assert.equal(authorized.status, 200));

  const withoutToken = await fetch(`${base}/?export=map&project=x`);
  check("不带 token 的导出视图 → 不下发 Cookie", () => {
    assert.equal(withoutToken.status, 200);
    assert.equal(withoutToken.headers.get("set-cookie"), null);
  });

  const viewUrl = `${base}/?export=canvas&slug=s`;
  check("viewUrl 不带 token；注入只发生在打开浏览器之前", () => {
    assert.equal(new URL(viewUrl).searchParams.get("token"), null);
    assert.equal(new URL(appendApiToken(viewUrl, TOKEN)).searchParams.get("token"), TOKEN);
  });
} catch (error) {
  failed = 1;
  console.error(`  ✗ 集成检查失败：${error?.message || error}`);
} finally {
  try { child.kill(); } catch {}
  await new Promise((resolve) => setTimeout(resolve, 300));
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}

console.log(failed ? "\n导出视图鉴权测试：存在失败" : "\n导出视图鉴权测试：全部通过");
process.exit(failed ? 1 : 0);
