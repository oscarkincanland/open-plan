#!/usr/bin/env node
/**
 * item 22「每步进度显示」修复的浏览器验收（真实 React 渲染，非源码正则）。
 *
 * 覆盖（生产默认 transcriptV3=true 下的 UI 层）：
 *   1) 分步清单（TodoStepList）运行中 2/4：显示完整步骤、当前高亮、完成数；
 *   2) 完成态 4/4 保留清单；失败态按真实状态显示；
 *   3) 无结构化计划（todos=[]）不渲染、不虚构步骤；
 *   4) todo 归类为 plan、summaryBucket=other（不计入「已执行 N 命令」）；
 *   5) 全程 0 pageerror / 0 console.error。
 *
 * 依赖：client/node_modules（含 react、@tabler/icons-react、esbuild）+ playwright + msedge/chrome。
 * 产物：截图写入 OAW_ARTIFACT_DIR（默认 Temp/oaw-progress-fix/artifacts）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ART = process.env.OAW_ARTIFACT_DIR || path.join(os.tmpdir(), "oaw-progress-fix", "artifacts");
fs.mkdirSync(ART, { recursive: true });

const clientRequire = createRequire(path.join(ROOT, "client", "node_modules", "noop.js"));
const esbuild = clientRequire("esbuild");

function loadChromium() {
  const candidates = [
    path.join(ROOT, "node_modules"),
    path.join(ROOT, "client", "node_modules"),
    path.join(ROOT, "..", "pi-web", "node_modules"),
    path.join(ROOT, "..", "pi-web"),
    process.env.OAW_PIWEB_NODE_MODULES || "",
    path.join(process.env.APPDATA || "", "npm", "node_modules"),
  ].filter(Boolean);
  for (const dir of candidates) {
    try { return createRequire(path.join(dir, "noop.js"))("playwright").chromium; } catch {}
  }
  throw new Error("未找到 playwright");
}

const entry = `
import React from "react";
import { createRoot } from "react-dom/client";
import TodoStepList from ${JSON.stringify(path.join(ROOT, "client", "src", "components", "会话流", "TodoStepList.jsx").replace(/\\/g, "/"))};
import { toolCategory, summaryBucketOf, turnSummaryText } from ${JSON.stringify(path.join(ROOT, "client", "src", "会话流", "过程分组.js").replace(/\\/g, "/"))};

const RUNNING = [
  { id: "t1", title: "读取交通资料", status: "completed" },
  { id: "t2", title: "分析现状问题", status: "completed" },
  { id: "t3", title: "生成改善方案", status: "in_progress" },
  { id: "t4", title: "输出规划报告", status: "planned" },
];
const DONE = [
  { id: "t1", title: "读取交通资料", status: "completed" },
  { id: "t2", title: "分析现状问题", status: "completed" },
  { id: "t3", title: "生成改善方案", status: "completed" },
  { id: "t4", title: "输出规划报告", status: "completed" },
];
const FAILED = [
  { id: "t1", title: "读取交通资料", status: "completed" },
  { id: "t2", title: "分析现状问题", status: "completed" },
  { id: "t3", title: "生成改善方案", status: "failed" },
  { id: "t4", title: "输出规划报告", status: "planned" },
];
const EMPTY = [];

function App() {
  const [state, set] = React.useState({ key: "running", todos: RUNNING });
  window.__setTodos = (key, todos) => set({ key, todos });
  return React.createElement("div", { id: "host" },
    React.createElement("h4", null, "状态：" + state.key),
    React.createElement(TodoStepList, { todos: state.todos, ariaLive: "polite" }),
  );
}
const root = createRoot(document.getElementById("root"));
root.render(React.createElement(App));
window.__classify = () => ({
  toolCategoryTodo: toolCategory("todo"),
  toolCategoryTodoWrite: toolCategory("todo_write"),
  bucketTodo: summaryBucketOf("todo"),
  bucketTodoWrite: summaryBucketOf("todo_write"),
  bucketBash: summaryBucketOf("bash"),
  summaryTodoOnly: turnSummaryText([{ kind: "tool", id: "x", state: "ok", block: { id: "x", toolCallId: "x", name: "todo", done: true, input: "", output: "" } }]),
  summaryBash: turnSummaryText([{ kind: "tool", id: "y", state: "ok", block: { id: "y", toolCallId: "y", name: "bash", done: true, input: "", output: "" } }]),
});
`;

const built = await esbuild.build({
  stdin: { contents: entry, resolveDir: path.join(ROOT, "client"), loader: "js" },
  bundle: true, format: "iife", write: false, platform: "browser",
  loader: { ".jsx": "jsx", ".js": "jsx" }, jsx: "transform",
  nodePaths: [path.join(ROOT, "client", "node_modules")],
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "silent",
});
const bundle = built.outputFiles?.[0]?.text || "";
if (!bundle) { console.error("bundle 为空"); process.exit(1); }

const report = { artifacts: ART, checks: {}, pageErrors: [], consoleErrors: [], shots: {} };
let failed = 0;
const check = (name, ok, details) => {
  report.checks[name] = { ok: Boolean(ok), ...(details !== undefined ? { details } : {}) };
  if (!ok) failed = 1;
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${ok || details === undefined ? "" : ` :: ${JSON.stringify(details)}`}`);
};

const chromium = loadChromium();
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--no-sandbox"] }).catch(() => chromium.launch({ headless: true, args: ["--no-sandbox"] }));
  const page = await browser.newPage({ viewport: { width: 720, height: 560 } });
  page.on("pageerror", (e) => report.pageErrors.push(String(e?.message || e)));
  page.on("console", (msg) => { if (msg.type() === "error") report.consoleErrors.push(msg.text()); });
  await page.setContent(`<!doctype html><html><head><style>
    body { font-family: system-ui; background: #14142a; color: #e6e6f0; padding: 16px; }
    :root { --text:#e6e6f0; --muted:#9a9ab5; --dim:#5c5c78; --accent:#7aa2ff; --success:#3fbf7f; --error:#ff6b6b; --warning:#ffb454; --border:#2a2a44; --radius-sm:6px; --pulse-base:2.4s; }
    .tl-todo-steps { margin:4px 0 2px 5px; padding:6px 8px; border:1px solid var(--border); border-radius:var(--radius-sm); background:transparent; }
    .tl-todo-steps-head { display:flex; align-items:center; gap:5px; color:var(--text); font-size:12px; font-weight:600; font-variant-numeric:tabular-nums; }
    .tl-todo-steps-head .icon { flex:none; color:var(--accent); }
    .tl-todo-steps-list { list-style:none; margin:4px 0 0; padding:0; display:grid; gap:2px; }
    .tl-todo-step { display:flex; align-items:center; gap:6px; min-width:0; color:var(--muted); font-size:12px; }
    .tl-todo-step-status { flex:none; display:inline-flex; width:14px; justify-content:center; color:var(--success); }
    .tl-todo-step-dot { width:7px; height:7px; border-radius:50%; background:var(--dim); }
    .tl-todo-step-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .tl-todo-step.done { opacity:0.6; }
    .tl-todo-step.done .tl-todo-step-text { text-decoration:line-through; }
    .tl-todo-step.current { color:var(--accent); }
    .tl-todo-step.failed { color:var(--error); }
    .tl-todo-step.failed .tl-todo-step-status { color:var(--error); }
    @keyframes dot-breathe-soft { 0%,100%{opacity:.4} 50%{opacity:1} }
  </style></head><body><div id="root"></div><script>${bundle.replace(/<\/script>/gi, "<\\/script>")}</script></body></html>`, { waitUntil: "load" });
  await page.waitForFunction(() => Boolean(window.__setTodos), null, { timeout: 8000 });

  const snap = () => page.evaluate(() => {
    const head = document.querySelector(".tl-todo-steps-head")?.textContent?.trim() || "";
    const items = [...document.querySelectorAll(".tl-todo-step")].map((el) => ({
      text: el.querySelector(".tl-todo-step-text")?.textContent?.trim() || "",
      cls: el.className,
    }));
    return { head, itemCount: items.length, current: items.filter((i) => i.cls.includes("current")).map((i) => i.text), done: items.filter((i) => i.cls.includes("done")).map((i) => i.text), failed: items.filter((i) => i.cls.includes("failed")).map((i) => i.text), items };
  });

  // 运行中 2/4
  await page.evaluate(() => window.__setTodos("running", [
    { id: "t1", title: "读取交通资料", status: "completed" },
    { id: "t2", title: "分析现状问题", status: "completed" },
    { id: "t3", title: "生成改善方案", status: "in_progress" },
    { id: "t4", title: "输出规划报告", status: "planned" },
  ]));
  await page.waitForTimeout(120);
  const running = await snap();
  check("运行中分步清单：显示 2/4、完整 4 步、当前高亮 1 项", running.head.includes("2/4") && running.itemCount === 4 && running.current.length === 1 && running.current[0] === "生成改善方案", running);
  report.shots.running = path.join(ART, "20-运行中-分步清单.png");
  await page.screenshot({ path: report.shots.running });

  // 完成态 4/4
  await page.evaluate(() => window.__setTodos("completed", [
    { id: "t1", title: "读取交通资料", status: "completed" },
    { id: "t2", title: "分析现状问题", status: "completed" },
    { id: "t3", title: "生成改善方案", status: "completed" },
    { id: "t4", title: "输出规划报告", status: "completed" },
  ]));
  await page.waitForTimeout(120);
  const doneState = await snap();
  check("完成态保留清单：显示 4/4、4 步全部完成", doneState.head.includes("4/4") && doneState.itemCount === 4 && doneState.done.length === 4, doneState);
  report.shots.completed = path.join(ART, "21-完成态-分步清单.png");
  await page.screenshot({ path: report.shots.completed });

  // 失败态
  await page.evaluate(() => window.__setTodos("failed", [
    { id: "t1", title: "读取交通资料", status: "completed" },
    { id: "t2", title: "分析现状问题", status: "completed" },
    { id: "t3", title: "生成改善方案", status: "failed" },
    { id: "t4", title: "输出规划报告", status: "planned" },
  ]));
  await page.waitForTimeout(120);
  const failedState = await snap();
  check("失败态按真实状态：2 完成 + 1 失败高亮，不伪造完成", failedState.head.includes("2/4") && failedState.done.length === 2 && failedState.failed.length === 1 && failedState.failed[0] === "生成改善方案", failedState);
  report.shots.failed = path.join(ART, "22-失败态-分步清单.png");
  await page.screenshot({ path: report.shots.failed });

  // 无计划
  await page.evaluate(() => window.__setTodos("no-plan", []));
  await page.waitForTimeout(120);
  const emptyState = await snap();
  check("无结构化计划：不渲染清单、不虚构步骤", emptyState.itemCount === 0 && emptyState.head === "", emptyState);
  report.shots.noplan = path.join(ART, "23-无计划-空态.png");
  await page.screenshot({ path: report.shots.noplan });

  // 分类
  const classify = await page.evaluate(() => window.__classify());
  check("todo 归类为 plan；summaryBucket=other（不计入「已执行 N 命令」）", classify.toolCategoryTodo === "plan" && classify.bucketTodo === "other" && classify.toolCategoryTodoWrite === "plan", classify);
  check("todo 不产生「已执行 N 命令」摘要（与 bash 区分）", classify.summaryTodoOnly !== classify.summaryBash && !classify.summaryTodoOnly.includes("已执行") && classify.summaryBash.includes("已执行"), classify);

  check("无 pageErrors", report.pageErrors.length === 0, report.pageErrors);
  check("无未捕获 console error", report.consoleErrors.filter((t) => !/Failed to load resource|favicon/i.test(t)).length === 0, report.consoleErrors);
} catch (error) {
  report.error = String(error?.stack || error);
  failed = 1;
  console.error(report.error);
} finally {
  if (browser) await browser.close();
}
const OUT = process.env.OAW_RESULT_OUT || path.join(ART, "browser-report.json");
fs.writeFileSync(OUT, JSON.stringify(report, null, 2), "utf8");
console.log(failed ? "\n进度显示修复浏览器验收：失败" : "\n进度显示修复浏览器验收：全部通过");
process.exit(failed ? 1 : 0);
