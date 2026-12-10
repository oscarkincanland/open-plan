#!/usr/bin/env node
/**
 * 子代理角色头像测试（方案 2026-12-08-001，DESIGN §5.9.1）。
 *
 * 守护四件事：
 *   1) 7 个角色的 data-role → --subagent-* 映射规则齐备（styles.css 承载映射）；
 *   2) 暗/亮双主题令牌齐备，且前景令牌（face/eye）不漏；
 *   3) 组件不把 var() 写进 SVG 表现属性（表现属性不解析 var()，会静默失效）；
 *   4) 两处接入点均传入 role，且详情面板角色字典含 7 键（缺 pipeline 两键会「角色色头像 + 只读任务」错配）。
 *
 * 本仓库没有 DOM 测试环境（无 jsdom/playwright），因此这里做源码/契约级断言，
 * 与 scripts/文件类型图标测试.mjs 同类。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
};

const 样式 = read("client/src/styles.css");
const 组件 = read("client/src/components/子代理头像.jsx");
const 卡片 = read("client/src/components/ChatPanel.jsx");
const 详情 = read("client/src/components/子代理详情面板.jsx");
const 动效测试 = read("scripts/动效治理测试.mjs");

/* 角色键 ↔ 令牌名：data-role 用下划线，令牌名用连字符。 */
const 角色表 = [
  ["scout", "scout"],
  ["planner", "planner"],
  ["reviewer", "reviewer"],
  ["verifier", "verifier"],
  ["worker", "worker"],
  ["pipeline_planner", "pipeline-planner"],
  ["pipeline_writer", "pipeline-writer"],
];

console.log("\n▶ 子代理角色头像");

test("styles.css 含 7 个角色的 data-role → --subagent-tone 映射规则", () => {
  for (const [role, token] of 角色表) {
    const 规则 = new RegExp(`\\.subagent-avatar\\[data-role="${role}"\\]\\s*\\{\\s*--subagent-tone:\\s*var\\(--subagent-${token}\\);`);
    assert.match(样式, 规则, `缺少 .subagent-avatar[data-role="${role}"] → --subagent-${token} 映射`);
  }
});

test(".subagent-avatar 基础规则带兜底（未知角色回落 scout，不出现无色块）", () => {
  assert.match(
    样式,
    /\.subagent-avatar\s*\{[^}]*--subagent-tone:\s*var\(--subagent-scout\);/,
    "缺少 .subagent-avatar 基础规则里的 --subagent-tone 兜底",
  );
});

test("暗色与亮色主题都声明了 7 个角色色 + 前景色令牌", () => {
  const 亮色起点 = 样式.indexOf('[data-theme="light"]');
  assert.ok(亮色起点 > 0, "找不到 [data-theme=\"light\"] 块");
  const 暗色段 = 样式.slice(0, 亮色起点);
  const 亮色段 = 样式.slice(亮色起点);
  for (const [, token] of 角色表) {
    const 名 = `--subagent-${token}`;
    assert.match(暗色段, new RegExp(`${名}:\\s*#[0-9a-fA-F]{3,8}\\s*;`), `暗色主题缺少 ${名}`);
    assert.match(亮色段, new RegExp(`${名}:\\s*#[0-9a-fA-F]{3,8}\\s*;`), `亮色主题缺少 ${名}`);
  }
  for (const 名 of ["--subagent-face", "--subagent-eye"]) {
    assert.match(暗色段, new RegExp(`${名}:\\s*#[0-9a-fA-F]{3,8}\\s*;`), `暗色主题缺少 ${名}`);
    assert.match(亮色段, new RegExp(`${名}:\\s*#[0-9a-fA-F]{3,8}\\s*;`), `亮色主题缺少 ${名}`);
  }
});

test("SVG 着色走 CSS 规则，不把 var() 写进表现属性", () => {
  // 先剥掉 JSX 注释（里面的说明文字会提到 fill="var(--…)"），只对真实属性位置断言。
  const 代码 = 组件.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(
    代码,
    /fill\s*=\s*"\s*var\(/,
    'SVG 表现属性不解析 var()，应改用 class 由 CSS 施加（.sa-base / .sa-face / .sa-eye）',
  );
  for (const 类 of ["sa-base", "sa-face", "sa-eye"]) {
    assert.match(代码, new RegExp(`className="${类}"`), `组件缺少 ${类} 图形`);
    assert.match(样式, new RegExp(`\\.subagent-avatar \\.${类}\\s*\\{[^}]*fill:`), `styles.css 缺少 .${类} 的 fill 规则`);
  }
});

test("组件输出 data-role 且带 scout 兜底，组件内无 hex 色值、无 emoji", () => {
  assert.match(组件, /data-role=/, "组件应输出 data-role");
  assert.match(组件, /role\s*=\s*"scout"/, "组件应有 scout 默认值");
  assert.match(组件, /\|\|\s*"scout"/, "组件应对未知/空角色回落 scout");
  assert.doesNotMatch(组件, /#[0-9a-fA-F]{3,8}\b/, "组件内不应出现 hex 色值");
  assert.doesNotMatch(组件, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, "组件内不应出现 emoji");
});

test("两处接入点均传入 role", () => {
  assert.match(卡片, /subagent-card-icon[^]*?<子代理头像\s+role=\{block\.role\}/, "会话流子代理卡片未传入 role");
  assert.match(详情, /subagent-detail-icon[^]*?<子代理头像\s+role=\{block\.role\}/, "子代理详情面板未传入 role");
});

test("详情面板 ROLE_TEXT 含 7 键（含两个流水线内部角色）", () => {
  for (const [role, label] of [
    ["scout", "资料探索"],
    ["planner", "方案拆解"],
    ["reviewer", "审阅"],
    ["verifier", "独立核验"],
    ["worker", "执行"],
    ["pipeline_planner", "规划结构"],
    ["pipeline_writer", "撰写正文"],
  ]) {
    assert.match(详情, new RegExp(`${role}:\\s*"${label}"`), `详情面板 ROLE_TEXT 缺少 ${role}: "${label}"`);
  }
});

test("图标容器保留布局、底色交给角色头像", () => {
  // 容器只留布局，不再写 color/background，否则青底会盖住角色色。
  assert.match(样式, /\.subagent-card-icon\s*\{[^}]*width:\s*22px/, ".subagent-card-icon 应保留 22px 尺寸");
  assert.doesNotMatch(样式, /\.subagent-card-icon\s*\{[^}]*background:/, ".subagent-card-icon 不应再有背景色");
  assert.doesNotMatch(样式, /\.subagent-detail-icon\s*\{[^}]*background:/, ".subagent-detail-icon 不应再有背景色");
});

test("头像动效：5 个持续动画已登记闸门与动效治理清单", () => {
  // 新增无限动画必须同步三处：CSS 闸门清单 / 动效治理测试期望清单 / 宿主表。
  for (const 动画 of ["sa-face-breathe", "sa-antenna-sway", "sa-gaze-shift", "sa-eye-blink", "sa-blush-flush"]) {
    assert.match(样式, new RegExp(`@keyframes\\s+${动画}\\b`), `styles.css 缺少 @keyframes ${动画}`);
    assert.match(样式, new RegExp(`${动画}[^;{}]*infinite`), `${动画} 应为持续动画（infinite）`);
  }
  // 闸门（data-reduce-motion / data-motion-level="off"）必须能关掉全部 5 个宿主。
  const 闸门 = 样式.slice(样式.indexOf('[data-reduce-motion="1"], [data-motion-level="off"]'));
  for (const 宿主 of [".sa-head", ".sa-antenna", ".sa-gaze", ".sa-eye", ".sa-blush"]) {
    assert.ok(闸门.includes(宿主), `统一动效闸门缺少宿主：${宿主}`);
  }
  // 动效治理测试的期望清单与宿主表也要登记（scripts/动效治理测试.mjs）。
  assert.ok(动效测试.includes("sa-face-breathe"), "动效治理测试期望清单缺少 sa-face-breathe");
  assert.ok(动效测试.includes("sa-antenna-sway"), "动效治理测试期望清单缺少 sa-antenna-sway");
  assert.ok(动效测试.includes("sa-gaze-shift"), "动效治理测试期望清单缺少 sa-gaze-shift");
  assert.ok(动效测试.includes("sa-eye-blink"), "动效治理测试期望清单缺少 sa-eye-blink");
  assert.ok(动效测试.includes("sa-blush-flush"), "动效治理测试期望清单缺少 sa-blush-flush");
});

test("动效只动 transform/opacity，不动画颜色与尺寸", () => {
  // 会话流前端规范 §8.1 红线：动效只作用于 transform / opacity。
  const 关键帧块 = [...样式.matchAll(/@keyframes\s+sa-[a-z-]+\s*\{([^}]*(?:\}[^@]*?)?)\}/g)];
  assert.ok(关键帧块.length >= 5, `应至少有 5 个 sa-* 关键帧，实际 ${关键帧块.length}`);
  for (const [, 块] of 关键帧块) {
    const 属性 = [...块.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]).filter((p) => !["from", "to"].includes(p));
    for (const 属性名 of 属性) {
      assert.ok(
        ["transform", "opacity", "scaleY", "translateX", "translateY", "rotate"].includes(属性名),
        `sa-* 关键帧出现了非 transform/opacity 属性：${属性名}`,
      );
    }
  }
});

test("腮红走令牌，组件内不出现裸 hex", () => {
  assert.match(样式, /--subagent-blush:\s*#[0-9a-fA-F]{3,8}\s*;/, "缺少 --subagent-blush 令牌");
  assert.match(样式, /\.subagent-avatar \.sa-blush\s*\{[^}]*fill:\s*var\(--subagent-blush\)/, "腮红应引用 --subagent-blush 令牌");
  const 代码 = 组件.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(代码, /#[0-9a-fA-F]{3,8}\b/, "组件内不应出现 hex 色值");
});

console.log(failed ? "\n✗ 子代理头像测试：存在失败" : "\n✓ 子代理头像测试全部通过");
process.exitCode = failed ? 1 : 0;
