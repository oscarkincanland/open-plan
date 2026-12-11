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

test("头像动效：5 个通用关键帧已登记闸门与动效治理清单", () => {
  // 审计 B4（8b7cf894）把持续动画收敛为有限次数：呼吸/天线/腮红只在动作期间播放有限次；
  // 眨眼与视线跟随仍为持续动画（仅子代理执行中开启）。已收敛的动画不得回退为 infinite。
  for (const 动画 of ["sa-face-breathe", "sa-antenna-sway", "sa-gaze-shift", "sa-eye-blink", "sa-blush-flush"]) {
    assert.match(样式, new RegExp(`@keyframes\\s+${动画}\\b`), `styles.css 缺少 @keyframes ${动画}`);
  }
  for (const 动画 of ["sa-face-breathe", "sa-antenna-sway", "sa-blush-flush"]) {
    assert.doesNotMatch(样式, new RegExp(`${动画}[^;{}]*infinite`), `${动画} 已被审计 B4 收敛为有限次数，不得回退为 infinite`);
  }
  for (const 动画 of ["sa-gaze-shift", "sa-eye-blink"]) {
    assert.match(样式, new RegExp(`${动画}[^;{}]*infinite`), `${动画} 应为持续动画（infinite）`);
  }
  // 闸门（data-reduce-motion / data-motion-level="off"）必须能关掉全部 5 个宿主。
  const 闸门 = 样式.slice(样式.indexOf('[data-reduce-motion="1"], [data-motion-level="off"]'));
  for (const 宿主 of [".sa-head", ".sa-antenna", ".sa-gaze", ".sa-eye", ".sa-blush"]) {
    assert.ok(闸门.includes(宿主), `统一动效闸门缺少宿主：${宿主}`);
  }
  // 动效治理测试的持续动画清单只登记仍为 infinite 的头像动画（审计 B4）。
  for (const 动画 of ["sa-gaze-shift", "sa-eye-blink"]) {
    assert.ok(动效测试.includes(动画), `动效治理测试期望清单缺少 ${动画}`);
  }
  for (const 动画 of ["sa-face-breathe", "sa-antenna-sway", "sa-blush-flush"]) {
    assert.ok(!动效测试.includes(动画), `动效治理测试不应把有限动画 ${动画} 计入持续动画清单`);
  }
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

/* ────────────────────────────────────────────────────────────────────────
   2026-12-10-002：角色性格动作 + 角色配件 + 状态表情矩阵
   （A 签名动作 / B 角色配件 / C 五态表情）
   ──────────────────────────────────────────────────────────────────────── */

test("配件按渲染尺寸分级：>= 18 才渲染，< 28 走简化造型", () => {
  assert.match(组件, /PROP_MIN_SIZE\s*=\s*18/, "配件最小渲染尺寸应为 18");
  assert.match(组件, /PROP_DETAIL_SIZE\s*=\s*28/, "精细造型阈值应为 28");
  assert.match(组件, /px\s*>=\s*PROP_MIN_SIZE/, "组件应按 size 判断是否渲染配件");
  assert.match(组件, /px\s*<\s*PROP_DETAIL_SIZE/, "组件应按 size 判断是否用简化造型");
  assert.match(组件, /is-small/, "组件应输出 is-small（小尺寸简化）");
  for (const 槽 of ["sa-prop-dot1", "sa-prop-dot2", "sa-prop-r1", "sa-prop-r2", "sa-prop-r3", "sa-prop-bar1"]) {
    assert.match(组件, new RegExp(`className="sa-prop ${槽}"`), `组件缺少配件槽位 ${槽}`);
  }
  // 18px 会话流场景必须真的能看到配件（否则 B 路线在产品内等于没做）
  assert.match(样式, /\.subagent-avatar\.is-small/, "styles.css 缺少小尺寸简化造型规则");
  assert.match(样式, /\.subagent-avatar\.is-small\[data-role="reviewer"\] \.sa-prop-bar1/, "reviewer 小尺寸应退化为粗眉线");
});

test("五态映射到表情 class，未知状态回落待命", () => {
  for (const [状态, 类] of [
    ["planned", "is-idle"],
    ["running", "is-live"],
    ["completed", "is-done"],
    ["failed", "is-fail"],
    ["cancelled", "is-off"],
  ]) {
    assert.match(组件, new RegExp(`${状态}:\\s*"${类}"`), `${状态} 应映射 ${类}`);
  }
  assert.match(组件, /data-state=/, "组件应输出 data-state");
  assert.match(组件, /STATE_CLASS\[st\]\s*\|\|\s*"is-idle"/, "未知状态应回落 is-idle");
});

test("两处接入点直传 block.status（否则状态表情不生效）", () => {
  assert.match(卡片, /<子代理头像[^>]*state=\{block\.status\}/, "会话流子代理卡片未直传 block.status");
  assert.match(详情, /<子代理头像[^>]*state=\{block\.status\}/, "子代理详情面板未直传 block.status");
});

test("7 个角色各有 1 项招牌动作（覆盖通用动画参数，不新增节点）", () => {
  for (const role of ["scout", "planner", "reviewer", "verifier", "worker", "pipeline_planner", "pipeline_writer"]) {
    assert.match(
      样式,
      new RegExp(`\\.subagent-avatar\\[data-role="${role}"\\]\\.is-live \\.sa-(head|antenna|eye|gaze|prop-[a-z0-9]+)`),
      `角色 ${role} 缺少签名动作规则`,
    );
  }
});

test("通用关键帧已参数化，签名动作零新增关键帧（持续动画棘轮只降不增）", () => {
  assert.match(样式, /@keyframes sa-antenna-sway[\s\S]{0,200}?var\(--sa-sway,\s*3deg\)/, "sa-antenna-sway 未参数化");
  assert.match(样式, /@keyframes sa-face-breathe[\s\S]{0,200}?var\(--sa-breathe,\s*-\.35px\)/, "sa-face-breathe 未参数化");
  assert.match(样式, /@keyframes sa-eye-blink[\s\S]{0,200}?var\(--sa-blink-close,\s*\.12\)/, "sa-eye-blink 未参数化");
  assert.match(样式, /@keyframes sa-gaze-shift[\s\S]{0,300}?var\(--sa-gaze,\s*\.5px\)/, "sa-gaze-shift 未参数化");
  assert.match(样式, /@keyframes sa-blush-flush[\s\S]{0,200}?var\(--sa-blush-lo,\s*\.22\)/, "sa-blush-flush 未参数化");
  // 不得为角色/配件新增关键帧（持续动画种类有棘轮上限，超过即视为回退）
  assert.doesNotMatch(样式, /@keyframes\s+sa-(?!face-breathe|antenna-sway|gaze-shift|eye-blink|blush-flush|nod-once|shake-once)[a-z-]+/, "不得新增 sa-* 关键帧（持续动画棘轮只降不增）");
});

test("配件造型全在 CSS：6 个槽位有默认隐藏规则并登记进统一闸门", () => {
  const 闸门 = 样式.slice(样式.indexOf('[data-reduce-motion="1"], [data-motion-level="off"]'));
  for (const 槽 of ["sa-prop-dot1", "sa-prop-dot2", "sa-prop-r1", "sa-prop-r2", "sa-prop-r3", "sa-prop-bar1"]) {
    assert.match(样式, new RegExp(`\\.subagent-avatar \\.${槽}\\s*\\{[^}]*display:\\s*none`), `缺少配件槽位默认隐藏规则：${槽}`);
    assert.ok(闸门.includes(`.subagent-avatar .${槽}`), `统一闸门未登记配件宿主：${槽}`);
  }
  // 角色配件由 CSS 按 data-role 决定造型，JS 侧不持角色→造型字典
  assert.match(样式, /\.subagent-avatar\[data-role="scout"\] \.sa-prop-dot1\s*\{[^}]*display:\s*inline/, "scout 配件应由 CSS 按 data-role 点亮");
  assert.doesNotMatch(组件, /\b(scout|planner|reviewer|verifier|worker|pipeline_planner|pipeline_writer)\s*:/, "组件内不应出现角色→造型映射表");
});

test("五态表情都有规则，且表情块只动 transform / opacity", () => {
  const 起 = 样式.indexOf(".subagent-avatar.is-idle .sa-eye");
  const 止 = 样式.indexOf("§3.3 组件交互规范");
  assert.ok(起 > 0 && 止 > 起, "找不到状态表情段");
  const 状态块 = 样式.slice(起, 止);
  for (const 类 of ["is-idle", "is-done", "is-fail", "is-off"]) {
    assert.ok(状态块.includes(`.subagent-avatar.${类}`), `缺少状态表情规则：${类}`);
  }
  assert.doesNotMatch(
    状态块,
    /\b(color|fill|stroke|background|width|height|font-size|opacity)\s*:\s*[^;]*\b(#|rgb)/i,
    "状态表情不应动画颜色或尺寸",
  );
  assert.doesNotMatch(状态块, /\{[^}]*\bwidth\s*:/, "状态表情块不应出现 width 声明");
});

test("头像样式段不引入裸 hex（颜色只走 --subagent-* 令牌）", () => {
  const 起 = 样式.indexOf(".subagent-avatar .sa-prop-dot1");
  const 止 = 样式.indexOf("§3.3 组件交互规范");
  assert.ok(起 > 0 && 止 > 起, "找不到头像配件段");
  assert.doesNotMatch(样式.slice(起, 止), /#[0-9a-fA-F]{3,8}\b/, "头像样式段不应出现裸 hex");
});

test("一次性反馈（点头 / 摇头）定义在统一闸门之前，且不进持续动画预算", () => {
  const 闸门起点 = 样式.indexOf("P3 · 统一动效闸门");
  for (const 动画 of ["sa-nod-once", "sa-shake-once"]) {
    const 位置 = 样式.indexOf(`@keyframes ${动画}`);
    assert.ok(位置 > 0 && 位置 < 闸门起点, `${动画} 必须定义在统一闸门之前`);
    assert.match(样式, new RegExp(`animation:\\s*${动画}[^;]*\\b1\\b`), `${动画} 应为单次动画`);
  }
  assert.doesNotMatch(动效测试, /sa-nod-once|sa-shake-once/, "一次性动画不应登记进持续动画清单");
});

test("配件的 SVG 几何属性必须带单位（无单位 width/height 会被 CSS 丢弃 → 配件不可见）", () => {
  const 起 = 样式.indexOf(".subagent-avatar .sa-prop-dot1");
  const 止 = 样式.indexOf("§3.3 组件交互规范");
  assert.ok(起 > 0 && 止 > 起, "找不到头像配件段");
  const 段 = 样式.slice(起, 止);
  const 裸值 = [...段.matchAll(/\b(x|y|width|height|rx|cx|cy|r|stroke-width):\s*(-?[\d.]+)\s*;/g)];
  assert.equal(
    裸值.length,
    0,
    `几何属性缺单位会导致配件不可见（CSS 里 width/height 无单位会被丢弃）：${裸值.map((m) => m[0]).join(" | ")}`,
  );
});

test("配件组排 sa-head 之后绘制（压脸上的配件不能被脸挡住）", () => {
  assert.match(组件, /sa-head[\s\S]*?<\/g>[\s\S]*?sa-props/, "配件组必须排在 sa-head 之后（SVG 后绘制者在上层）");
  assert.doesNotMatch(组件, /sa-props[\s\S]*?sa-head/, "配件组不得排在 sa-head 之前");
});

test("失败 / 取消态的天线倾角必须停掉无限动画（否则静态 transform 被动画压过）", () => {
  // 动画的 transform 优先于静态 transform：只写 transform: rotate(12deg) 永远不会生效
  assert.match(样式, /\.subagent-avatar\.is-fail \.sa-antenna\s*\{[^}]*transform:\s*rotate\(12deg\)[^}]*animation:\s*none/, "is-fail 天线必须同时 animation: none");
  assert.match(样式, /\.subagent-avatar\.is-off \.sa-antenna\s*\{[^}]*transform:\s*rotate\(22deg\)[^}]*animation:\s*none/, "is-off 天线必须同时 animation: none");
});

test("一次性反馈只挂 is-feedback（历史回放 / 首次挂载不播，规范 §7 R5）", () => {
  assert.match(组件, /useEffect/, "组件应监听状态变化以触发一次性反馈");
  assert.match(组件, /is-feedback/, "组件应输出 is-feedback 类");
  assert.match(样式, /\.subagent-avatar\.is-feedback\.is-done \.sa-head\s*\{[^}]*sa-nod-once/, "点头动画必须绑 is-feedback");
  assert.match(样式, /\.subagent-avatar\.is-feedback\.is-fail \.sa-head\s*\{[^}]*sa-shake-once/, "摇头动画必须绑 is-feedback");
  assert.doesNotMatch(样式, /\.subagent-avatar\.is-done \.sa-head\s*\{[^}]*sa-nod-once/, "点头动画不得直接绑状态类（回放会重播）");
});

console.log(failed ? "\n✗ 子代理头像测试：存在失败" : "\n✓ 子代理头像测试全部通过");
process.exitCode = failed ? 1 : 0;
