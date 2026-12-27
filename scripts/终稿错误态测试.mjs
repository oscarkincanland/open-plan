#!/usr/bin/env node
/**
 * 终稿错误态（A2-lite）真实浏览器回归：
 *   1. 真实顺序 `agent_error → assistant_final`：复用当前 Run 气泡，不出现第二个气泡；
 *   2. 反向顺序 `assistant_final → agent_error`：收尾错误不回红；
 *   3. 无终稿 `agent_error → run_finished failed`：仍显示失败（真实失败不隐藏）；
 *   4. 同 batch 回放（冷启动/重连同步 flush）：复用仍生效；
 *   5. conflict：终稿与已入队片段不构成前缀时，终稿仍出现且不删旧内容；
 *   6. 仅 run_finished 带 finalText（assistant_final 丢失）：终稿兜底出现。
 *
 * 每个场景用全新空会话 + 新页面；事件分步注入，确保 `agent_retry + token`
 * 的气泡先提交（messagesRef 同步）后再注入 error/final，覆盖真实收尾窗口。
 *
 * 用法: node scripts/终稿错误态测试.mjs
 * 依赖：服务已启动（http://127.0.0.1:3002）+ playwright（与 test:ui-smoke 同源）。
 */
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";

function loadChromium() {
  const candidates = [
    path.join(PROJECT_DIR, "node_modules"),
    path.join(PROJECT_DIR, "client", "node_modules"),
    path.join(PROJECT_DIR, "..", "pi-web"),
    path.join(process.env.APPDATA || "", "npm", "node_modules"),
  ];
  for (const dir of candidates) {
    try {
      const require = createRequire(path.join(dir, "noop.js"));
      return require("playwright").chromium;
    } catch {}
  }
  throw new Error("未找到 playwright：请先 npm i -D playwright（或在本机任意项目安装后重跑）");
}

const chromium = loadChromium();

try {
  const probe = await fetch(`${BASE}/api/status`).then((r) => r.json());
  if (!probe?.ok) throw new Error("status 非 ok");
} catch (error) {
  console.error(`[跳过] 服务不可达（${BASE}）：${String(error?.message || error)}`);
  console.error("请先 npm start，再运行 node scripts/终稿错误态测试.mjs");
  process.exit(2);
}

async function createSession(label) {
  const created = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label }),
  }).then((r) => r.json()).catch(() => null);
  return String(created?.id || "");
}

let browser;
for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
  try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch {}
}
if (!browser) {
  console.error("无法启动浏览器：请确认已安装 chromium / Edge / Chrome");
  process.exit(1);
}

const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
};

let exitCode = 0;
try {
  /**
   * steps：二维数组，逐段注入并等待，让 React 先提交上一段。
   * finishEvent：agent_end 之后注入的 run_finished。
   */
  async function runScenario({ name, preSteps, preFinish, steps, finishEvent, marker, during, after, seedHistory = false }) {
    const sessionId = await createSession(name);
    if (!sessionId) throw new Error(`${name}: 无法创建测试会话`);
    if (seedHistory) {
      // 用 Pi 会话格式重写测试会话文件：一条历史 assistant 消息，让页面水合时
      // 把 assistantIdRef 指向历史气泡；当前 Run 只注入 run_finished(finalText)，
      // 验证不会串写历史。
      const file = path.join(PROJECT_DIR, ".规聚会话", `${sessionId}.jsonl`);
      const now = new Date().toISOString();
      const header = {
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: now,
        cwd: path.join(PROJECT_DIR, "office-workspace"),
        threadId: sessionId,
        label: name,
        updatedAt: now,
      };
      const message = {
        type: "message",
        id: `hist_${sessionId.slice(0, 8)}`,
        parentId: null,
        timestamp: now,
        message: { role: "user", content: [{ type: "text", text: "历史问题" }] },
      };
      const reply = {
        type: "message",
        id: `hist_reply_${sessionId.slice(0, 8)}`,
        parentId: message.id,
        timestamp: now,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "A2_HYDRATED_HISTORY_OLD" }],
          stopReason: "stop",
          usage: { input: 1, output: 1 },
        },
      };
      fs.writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n${JSON.stringify(reply)}\n`, "utf8");
    }
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    await context.addInitScript(({ id }) => {
      localStorage.setItem("oaw_client_id", "terminal-error-test");
      localStorage.setItem("oaw_thread_id", id);
    }, { id: sessionId });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
    const readState = () => page.evaluate((text) => {
      const messages = [...document.querySelectorAll(".msg.assistant")];
      const joined = messages.map((node) => (node.textContent || "")).join("\n");
      const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return {
        count: messages.length,
        finalCount: (joined.match(new RegExp(escaped, "g")) || []).length,
        errorBadge: messages.some((node) => node.querySelector(".msg-error-badge")),
        errBadge: messages.some((node) => node.querySelector(".err-badge")),
        errorClass: messages.some((node) => node.classList.contains("error")),
        text: messages.map((node) => (node.textContent || "").replace(/\s+/g, " ").slice(0, 180)),
      };
    }, marker);
    try {
      await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(7000);
      await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });
      if (seedHistory) {
        // 确保打开的是带历史的那条测试会话（localStorage 的 thread id 可能被 App 的首屏恢复覆盖）。
        const clicked = await page.evaluate((label) => {
          const nodes = [...document.querySelectorAll(".session-item, .project-session-open, button, [role=button]")]
            .filter((el) => (el.textContent || "").includes(label));
          const target = nodes[nodes.length - 1];
          if (!target) return false;
          (target.closest("button") || target).click();
          return true;
        }, name);
        if (clicked) await page.waitForTimeout(6000);
      }
      if (preSteps?.length) {
        for (const events of preSteps) {
          await page.evaluate((list) => {
            for (const event of list) window.__oawChatEvents.handle(event);
          }, events);
          await page.waitForTimeout(300);
        }
        if (preFinish) {
          await page.evaluate((event) => window.__oawChatEvents.handle(event), preFinish);
          await page.waitForTimeout(500);
        }
      }
      for (const events of steps) {
        await page.evaluate((list) => {
          for (const event of list) window.__oawChatEvents.handle(event);
        }, events);
        await page.waitForTimeout(300);
      }
      const duringState = await readState();
      check(`${name}（收尾窗口）：${during.label}`, during.ok(duringState), JSON.stringify(duringState));
      await page.evaluate((event) => window.__oawChatEvents.handle(event), finishEvent);
      await page.waitForTimeout(700);
      const afterState = await readState();
      check(`${name}（终态）：${after.label}`, after.ok(afterState), JSON.stringify(afterState));
      check(`${name}：无 pageerror`, pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
    } finally {
      try { await context.close(); } catch {}
      try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
    }
  }

  const runId = (name) => `run_a2_test_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  const noError = (s) => s.count === 1 && s.finalCount === 1 && !s.errorBadge && !s.errBadge && !s.errorClass;
  const hasError = (s) => s.count === 1 && (s.errorBadge || s.errBadge || s.errorClass);

  // 1. 真实顺序：agent_error 先到，assistant_final 复用当前 Run 气泡（含正文）。
  {
    const id = runId("error_first");
    await runScenario({
      name: "error→final",
      steps: [
        [{ type: "run_admitted", data: { runId: id } }],
        [
          { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
          { type: "token", data: { text: "A2_ERROR_FIRST_PARTIAL" } },
        ],
        [{ type: "agent_error", data: { message: "Connection error: other side closed", category: "network", retryable: true } }],
        [{ type: "assistant_final", data: { text: "A2_ERROR_FIRST_FINAL" } }],
        [{ type: "agent_end", data: {} }],
      ],
      finishEvent: { type: "run_finished", data: { runId: id, status: "completed", finalText: "A2_ERROR_FIRST_FINAL" } },
      marker: "A2_ERROR_FIRST_FINAL",
      during: { label: "复用有正文错误气泡，终稿一次且旧片段仍在", ok: (s) => noError(s) && s.text.join(" ").includes("A2_ERROR_FIRST_PARTIAL") },
      after: { label: "终态仍无红字/error 类", ok: noError },
    });
  }

  // 2. 反向顺序：终稿先到，收尾错误不回红。
  {
    const id = runId("final_first");
    await runScenario({
      name: "final→error",
      steps: [
        [{ type: "run_admitted", data: { runId: id } }],
        [
          { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
          { type: "token", data: { text: "A2_FINAL_FIRST_PARTIAL" } },
        ],
        [{ type: "assistant_final", data: { text: "A2_FINAL_FIRST_ANSWER" } }],
        [{ type: "agent_error", data: { message: "Connection error: other side closed", category: "network", retryable: true } }],
        [{ type: "agent_end", data: {} }],
      ],
      finishEvent: { type: "run_finished", data: { runId: id, status: "completed", finalText: "A2_FINAL_FIRST_ANSWER" } },
      marker: "A2_FINAL_FIRST_ANSWER",
      during: { label: "收尾错误不回红", ok: noError },
      after: { label: "终态仍无红字/error 类", ok: noError },
    });
  }

  // 3. 无终稿真实失败：仍显示失败。
  {
    const id = runId("failed");
    await runScenario({
      name: "failed-no-final",
      steps: [
        [{ type: "run_admitted", data: { runId: id } }],
        [
          { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
          { type: "token", data: { text: "A2_FAILED_PARTIAL" } },
        ],
        [{ type: "agent_error", data: { message: "Connection error: other side closed", category: "network", retryable: true } }],
        [{ type: "agent_end", data: {} }],
      ],
      finishEvent: { type: "run_finished", data: { runId: id, status: "failed" } },
      marker: "A2_FAILED_PARTIAL",
      during: { label: "无终稿失败仍显示失败徽记", ok: hasError },
      after: { label: "终态仍显示失败徽记", ok: hasError },
    });
  }

  // 4. 同 batch 回放：所有事件一次注入，验证同步 ref 复用（不依赖 messagesRef）。
  {
    const id = runId("same_batch");
    await runScenario({
      name: "same-batch-replay",
      steps: [[
        { type: "run_admitted", data: { runId: id } },
        { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
        { type: "token", data: { text: "A2_SAME_BATCH_PARTIAL" } },
        { type: "agent_error", data: { message: "Connection error: other side closed", category: "network", retryable: true } },
        { type: "assistant_final", data: { text: "A2_SAME_BATCH_FINAL" } },
        { type: "agent_end", data: {} },
      ]],
      finishEvent: { type: "run_finished", data: { runId: id, status: "completed", finalText: "A2_SAME_BATCH_FINAL" } },
      marker: "A2_SAME_BATCH_FINAL",
      during: { label: "同 batch 仍复用同一气泡", ok: noError },
      after: { label: "终态仍无红字/error 类", ok: noError },
    });
  }

  // 5. conflict：终稿不是已入队片段的前缀，终稿必须出现且不删旧内容。
  {
    const id = runId("conflict");
    await runScenario({
      name: "conflict",
      steps: [
        [{ type: "run_admitted", data: { runId: id } }],
        [
          { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
          { type: "token", data: { text: "A2_CONFLICT_PARTIAL" } },
        ],
        [{ type: "assistant_final", data: { text: "A2_CONFLICT_FINAL" } }],
        [{ type: "agent_end", data: {} }],
      ],
      finishEvent: { type: "run_finished", data: { runId: id, status: "completed", finalText: "A2_CONFLICT_FINAL" } },
      marker: "A2_CONFLICT_FINAL",
      during: { label: "conflict 终稿出现一次且不删旧片段", ok: (s) => s.count === 1 && s.finalCount === 1 && !s.errorClass && s.text.join(" ").includes("A2_CONFLICT_PARTIAL") },
      after: { label: "终态终稿仍一次", ok: (s) => s.count === 1 && s.finalCount === 1 && !s.errorClass },
    });
  }

  // 6. 仅 run_finished 带 finalText（assistant_final 丢失）：终稿兜底出现。
  {
    const id = runId("run_finished_only");
    await runScenario({
      name: "run-finished-final-only",
      steps: [
        [{ type: "run_admitted", data: { runId: id } }],
        [
          { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
          { type: "token", data: { text: "A2_RUN_FINISHED_PARTIAL" } },
        ],
        [{ type: "agent_end", data: {} }],
      ],
      finishEvent: { type: "run_finished", data: { runId: id, status: "completed", finalText: "A2_RUN_FINISHED_FINAL" } },
      marker: "A2_RUN_FINISHED_FINAL",
      during: { label: "收尾窗口尚无终稿（允许 0）", ok: (s) => s.count === 1 },
      after: { label: "run_finished 兜底注入终稿一次", ok: (s) => s.count === 1 && s.finalCount === 1 && !s.errorClass },
    });
  }

  // 8. 水合历史 + 当前 Run 无本地气泡 + 仅 run_finished(finalText)：
  //    不得把本轮终稿 patch 到历史 assistantIdRef 指向的消息。
  {
    const id = runId("hydrated_history");
    await runScenario({
      name: "hydrated-history-only-run-finished",
      seedHistory: true,
      steps: [[{ type: "run_admitted", data: { runId: id } }]],
      finishEvent: { type: "run_finished", data: { runId: id, status: "completed", finalText: "A2_HYDRATED_NEW_FINAL" } },
      marker: "A2_HYDRATED_NEW_FINAL",
      during: { label: "注入前只有历史消息", ok: (s) => s.count === 1 && s.finalCount === 0 && s.text[0].includes("A2_HYDRATED_HISTORY_OLD") },
      after: { label: "新终稿落到新气泡，历史不变", ok: (s) => s.count === 2 && s.finalCount === 1 && s.text[0].includes("A2_HYDRATED_HISTORY_OLD") && s.text[1].includes("A2_HYDRATED_NEW_FINAL") },
    });
  }
  // 7. 历史消息 + 当前 Run 无本地气泡：run_finished finalText 不得落到历史消息。
  {
    const oldId = runId("history_old");
    const currentId = runId("history_new");
    await runScenario({
      name: "history-no-local-bubble",
      preSteps: [
        [{ type: "run_admitted", data: { runId: oldId } }],
        [
          { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
          { type: "token", data: { text: "A2_HISTORY_OLD_PARTIAL" } },
        ],
        [{ type: "assistant_final", data: { text: "A2_HISTORY_OLD_FINAL" } }],
        [{ type: "agent_end", data: {} }],
      ],
      preFinish: { type: "run_finished", data: { runId: oldId, status: "completed", finalText: "A2_HISTORY_OLD_FINAL" } },
      steps: [
        [{ type: "run_admitted", data: { runId: currentId } }],
        [{ type: "agent_error", data: { message: "Connection error: other side closed", category: "network", retryable: true } }],
        [{ type: "agent_end", data: {} }],
      ],
      finishEvent: { type: "run_finished", data: { runId: currentId, status: "completed", finalText: "A2_HISTORY_NEW_FINAL" } },
      marker: "A2_HISTORY_NEW_FINAL",
      during: { label: "历史消息不被当前 Run 改写", ok: (s) => s.count === 1 && s.finalCount === 0 && s.text.join(" ").includes("A2_HISTORY_OLD_FINAL") && !s.errorClass },
      after: { label: "终稿落到新气泡，历史仍在", ok: (s) => s.count === 2 && s.finalCount === 1 && s.text[0].includes("A2_HISTORY_OLD_FINAL") && s.text[1].includes("A2_HISTORY_NEW_FINAL") && !s.errorClass },
    });
  }
} catch (error) {
  console.error(`\n[native] ${error?.stack || error}`);
  exitCode = 1;
} finally {
  try { await browser.close(); } catch {}
}

if (failures.length) {
  console.error(`\n终稿错误态测试：失败（${failures.join("；")}）`);
  exitCode = 1;
} else if (exitCode === 0) {
  console.log("\n终稿错误态测试：通过");
}
process.exit(exitCode);
