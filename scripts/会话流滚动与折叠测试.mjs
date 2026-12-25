#!/usr/bin/env node
/**
 * 会话流滚动意图与折叠驱动测试（计划 2026-11-14-001 / 阶段 3–4）。
 *
 * 覆盖两端纯函数：
 *   - 滚动意图：阈值判定、手势中断、程序滚动不改变意图、锁定期冻结、恢复策略；
 *   - 折叠驱动：smoothstep 时序、解析式补偿、半屏 cap、帧间隔分位。
 * 不依赖 DOM（几何测量与 rAF 由浏览器侧负责），可在 Node 直接运行。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const {
  FOLLOW_THRESHOLD_GRAY,
  FOLLOW_THRESHOLD_FINAL,
  distanceFromBottom,
  isNearBottom,
  createScrollIntent,
  restoreFollow,
} = await import(pathToFileURL(path.join(ROOT, "client", "src", "会话流", "滚动意图.js")).href);
const {
  FOLD_TIMING,
  clamp01,
  smoothstep,
  foldProgress,
  fadeProgress,
  planScrollTop,
  capOneShotShift,
  framePercentile,
  foldVisibleInViewport,
  runFoldBatch,
  enqueueFold,
  FOLD_QUEUE_MAX_ANIMATED,
} = await import(pathToFileURL(path.join(ROOT, "client", "src", "会话流", "折叠驱动.js")).href);
const { holdInstantScroll, scrollToInstant } = await import(
  pathToFileURL(path.join(ROOT, "client", "src", "会话流", "滚动定位.js")).href
);

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}

const metrics = (scrollTop, clientHeight = 400, scrollHeight = 1000) => ({ scrollTop, clientHeight, scrollHeight });

console.log("\n▶ 程序化滚动瞬时定位（2026-12-11，SSE 跟底脱节修复）");

test("scrollToInstant：写入瞬间为 auto，写后还原 inline 值", () => {
  const seen = [];
  const el = { style: { scrollBehavior: "smooth" }, _top: 0 };
  Object.defineProperty(el, "scrollTop", {
    get() { return this._top; },
    set(value) { seen.push({ behavior: this.style.scrollBehavior, value }); this._top = value; },
  });
  scrollToInstant(el, 321);
  assert.equal(el._top, 321, "应写入目标位置");
  assert.equal(el.style.scrollBehavior, "smooth", "写后必须还原 inline 值（用户滚动仍走 smooth）");
  assert.deepEqual(seen, [{ behavior: "auto", value: 321 }], "赋值瞬间必须是 auto，否则 CSS smooth 会把跟底变成动画");
});

test("scrollToInstant：无 style 的 mock scroller 降级为直接赋值（折叠驱动单测兼容）", () => {
  const mock = { scrollTop: 0 };
  scrollToInstant(mock, 42);
  assert.equal(mock.scrollTop, 42);
});

test("holdInstantScroll：批内保持 auto，release 幂等；赋值抛错也还原", () => {
  const el = { style: { scrollBehavior: "smooth" }, scrollTop: 0 };
  const release = holdInstantScroll(el);
  assert.equal(el.style.scrollBehavior, "auto", "持锁期间应为 auto");
  release();
  release();
  assert.equal(el.style.scrollBehavior, "smooth", "release 幂等且还原");
  const boom = { style: { scrollBehavior: "smooth" } };
  Object.defineProperty(boom, "scrollTop", { set() { throw new Error("boom"); } });
  assert.throws(() => scrollToInstant(boom, 1), /boom/);
  assert.equal(boom.style.scrollBehavior, "smooth", "异常路径必须还原 inline 值");
});

test("自动滚动接线：v3 跟底/重挂/终稿揭示/历史锚点/折叠补偿统一走共享 helper", () => {
  const chat = fs.readFileSync(path.join(ROOT, "client", "src", "components", "ChatPanel.jsx"), "utf8").replace(/\r\n/g, "\n");
  assert.match(chat, /import \{ scrollToInstant \} from "\.\.\/会话流\/滚动定位\.js";/, "ChatPanel 应复用共享瞬时定位");
  assert.match(chat, /useLayoutEffect\(\(\) => \{\s*if \(!transcriptV3 \|\| !followLatestRef\.current\) return;[\s\S]{0,220}?scrollToInstant\(el, target\)/, "v3 跟底应在 layout effect 同帧写入（rAF 会晚一帧）");
  assert.match(chat, /scrollToInstant\(el, target\)/, "v3 流式跟底应瞬时落位");
  assert.match(chat, /lastPinTopRef\.current = el\.scrollHeight - el\.clientHeight;\s*\n\s*scrollToInstant\(el, el\.scrollHeight\);/, "follow-repin 应同步 pinned 目标并瞬时落位");
  assert.match(chat, /scrollToInstant\(scroller, scroller\.scrollHeight\)/, "终稿揭示贴底应瞬时落位");
  assert.match(chat, /scrollToInstant\(el, el\.scrollHeight - anchor\.height \+ anchor\.top\)/, "历史分页锚点恢复应瞬时");
  assert.doesNotMatch(chat, /el\.scrollTop = target;/, "v3 跟底不得再裸写 scrollTop");
  assert.doesNotMatch(chat, /scroller\.scrollTop = scroller\.scrollHeight/, "终稿揭示不得再裸写 scrollTop");
  const fold = fs.readFileSync(path.join(ROOT, "client", "src", "会话流", "折叠驱动.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(fold, /const releaseInstant = holdInstantScroll\(scroller\);/, "折叠批次应一次性关闭 smooth");
  assert.match(fold, /finally \{\s*releaseInstant\(\);\s*\}/, "折叠结束（含异常）应还原 scroll-behavior");
  assert.doesNotMatch(fold, /style\.scrollBehavior = "auto";\s*\n\s*scroller\.scrollTop/, "折叠帧内不得逐帧改 scroll-behavior");
});

console.log("\n▶ 滚动意图");

test("阈值常量：灰度 40 / 目标 24，且目标更严格", () => {
  assert.equal(FOLLOW_THRESHOLD_GRAY, 40);
  assert.equal(FOLLOW_THRESHOLD_FINAL, 24);
  assert.ok(FOLLOW_THRESHOLD_FINAL < FOLLOW_THRESHOLD_GRAY);
});

test("距离底部：正常、越界、非法输入都不抛", () => {
  assert.equal(distanceFromBottom(metrics(600)), 0);
  assert.equal(distanceFromBottom(metrics(500)), 100);
  assert.equal(distanceFromBottom(metrics(2000)), 0);
  assert.equal(distanceFromBottom({}), 0);
  assert.equal(distanceFromBottom(metrics(Number.NaN)), 0);
});

test("贴底判定：40px 阈值含 1px 容差，超过即离开", () => {
  assert.equal(isNearBottom(metrics(559), 40), true, "距离 41px = 阈值 40 + 1px 容差");
  assert.equal(isNearBottom(metrics(558.5), 40), false, "距离 41.5px 已超出容差");
  assert.equal(isNearBottom(metrics(500), 40), false);
  // 24px 阈值更严格：距离 40px 在 40 阈值下贴底，在 24 下已算离开
  assert.equal(isNearBottom(metrics(560), 24), false);
  assert.equal(isNearBottom(metrics(584), 24), true, "距离 16px 在 24 阈值内");
});

test("初始为跟尾；滚远退出、滚回恢复", () => {
  const intent = createScrollIntent();
  assert.equal(intent.isFollowing(), true);
  assert.equal(intent.state(), "following");
  assert.equal(intent.onScroll(metrics(400)), false);
  assert.equal(intent.isFollowing(), false);
  assert.equal(intent.state(), "reader");
  assert.equal(intent.onScroll(metrics(560)), true);
  assert.equal(intent.isFollowing(), true);
});

test("用户手势立即退出跟尾（不等下一个 scroll 采样）", () => {
  const intent = createScrollIntent();
  intent.interrupt();
  assert.equal(intent.isFollowing(), false);
});

test("锁定期内滚动采样不得改变意图（程序滚动不误判）", () => {
  const intent = createScrollIntent();
  intent.lock();
  assert.equal(intent.onScroll(metrics(100)), true, "锁定期内应保持跟尾意图");
  assert.equal(intent.isFollowing(), true);
  intent.unlock();
  assert.equal(intent.onScroll(metrics(100)), false, "解锁后按位置重算");
});

test("lock/unlock 可嵌套，不会出现负数", () => {
  const intent = createScrollIntent();
  intent.lock();
  intent.lock();
  intent.unlock();
  assert.equal(intent.isLocked(), true);
  intent.unlock();
  assert.equal(intent.isLocked(), false);
  intent.unlock();
  assert.equal(intent.isLocked(), false);
});

test("回到底部按钮：toBottom 直接置回跟尾", () => {
  const intent = createScrollIntent();
  intent.interrupt();
  intent.toBottom();
  assert.equal(intent.isFollowing(), true);
});

test("阈值可运行时切换（灰度 40 → 24）", () => {
  const intent = createScrollIntent({ threshold: 40 });
  assert.equal(intent.threshold(), 40);
  intent.setThreshold(24);
  assert.equal(intent.threshold(), 24);
  assert.equal(intent.onScroll(metrics(559)), false, "24px 阈值下 41px 距离应视为离开");
  intent.setThreshold(-5);
  assert.equal(intent.threshold(), 24, "非法阈值不生效");
});

test("恢复策略：记录位置为 null 表示继续跟尾", () => {
  assert.equal(restoreFollow(null), true);
  assert.equal(restoreFollow(undefined), true);
  assert.equal(restoreFollow(0), false);
  assert.equal(restoreFollow(320), false);
});

console.log("\n▶ 折叠驱动");

test("时序常量与 DSH 一致：50 / 110 / 70", () => {
  assert.equal(FOLD_TIMING.delay, 50);
  assert.equal(FOLD_TIMING.duration, 110);
  assert.equal(FOLD_TIMING.fade, 70);
});

test("clamp01 / smoothstep 边界与单调性", () => {
  assert.equal(clamp01(-1), 0);
  assert.equal(clamp01(2), 1);
  assert.equal(clamp01(Number.NaN), 0);
  assert.equal(smoothstep(0), 0);
  assert.equal(smoothstep(1), 1);
  const mid = smoothstep(0.5);
  assert.ok(mid > 0.49 && mid < 0.51, `smoothstep(0.5) 应约等于 0.5，实际 ${mid}`);
  let last = -1;
  for (let t = 0; t <= 1; t += 0.05) {
    const v = smoothstep(t);
    assert.ok(v >= last, "smoothstep 必须单调不减");
    last = v;
  }
});

test("高度进度：延迟期内为 0，结束为 1", () => {
  assert.equal(foldProgress(0), 0);
  assert.equal(foldProgress(49), 0);
  assert.equal(foldProgress(50), 0);
  assert.equal(foldProgress(160), 1);
  assert.equal(foldProgress(500), 1);
  const mid = foldProgress(105);
  assert.ok(mid > 0.4 && mid < 0.6, `中点应接近 0.5，实际 ${mid}`);
});

test("淡出进度：70ms 内到 1，之后保持 1", () => {
  assert.equal(fadeProgress(0), 0);
  assert.equal(fadeProgress(35), 0.5);
  assert.equal(fadeProgress(70), 1);
  assert.equal(fadeProgress(200), 1);
});

test("解析式补偿：scrollTop = top0 − height × progress", () => {
  assert.deepEqual(planScrollTop({ top0: 800, height: 400, progress: 0 }), { scrollTop: 800, shift: 0, unfulfilled: 0 });
  assert.deepEqual(planScrollTop({ top0: 800, height: 400, progress: 1 }), { scrollTop: 400, shift: 400, unfulfilled: 0 });
  const half = planScrollTop({ top0: 800, height: 400, progress: 0.5 });
  assert.equal(half.scrollTop, 600);
  assert.equal(half.shift, 200);
});

test("补偿不足时夹到 0 并报告未补足量", () => {
  const result = planScrollTop({ top0: 100, height: 400, progress: 1 });
  assert.equal(result.scrollTop, 0);
  assert.equal(result.unfulfilled, 300);
});

test("半屏 cap：一次性隐藏最多补半屏", () => {
  assert.equal(capOneShotShift(600, 400), 200, "600 > 半屏 200，应被 cap");
  assert.equal(capOneShotShift(120, 400), 120, "未超 cap 原样返回");
  assert.equal(capOneShotShift(120, 0), 120, "无视口高度时不 cap");
});

test("帧间隔分位：空数组为 0，能取到 P95", () => {
  assert.equal(framePercentile([], 0.95), 0);
  const frames = Array.from({ length: 100 }, (_, i) => i + 1);
  const p95 = framePercentile(frames, 0.95);
  assert.ok(p95 >= 95 && p95 <= 100, `P95 应落在 95–100，实际 ${p95}`);
});

console.log("\n▶ 代码接线");

test("折叠驱动不读几何（帧内只写不读，避免强制同步布局）", () => {
  const source = fs.readFileSync(path.join(ROOT, "client", "src", "会话流", "折叠驱动.js"), "utf8");
  const runBody = source.slice(source.indexOf("export async function runFoldBatch"));
  assert.ok(!/getBoundingClientRect/.test(runBody), "runFoldBatch 帧内不得调用 getBoundingClientRect");
  assert.match(runBody, /requestAnimationFrame\(step\)/, "折叠应由 rAF 帧钟驱动");
});

test("滚动意图模块不依赖 DOM/React（纯逻辑可单测）", () => {
  const source = fs.readFileSync(path.join(ROOT, "client", "src", "会话流", "滚动意图.js"), "utf8");
  assert.ok(!/from "react"/.test(source), "纯逻辑模块不应依赖 React");
  assert.ok(!/document\.|window\./.test(source), "纯逻辑模块不应直接访问 DOM");
});

// ---------- 跟底修复集成断言（方案 docs/plans/2026-11-20-001 §4 P1.1） ----------
// 教训：阶段3 验收只测了模块纯函数，ChatPanel 接线从未发生（死代码）——集成层必须有断言。
console.log("\n▶ 跟底修复集成断言");

test("贴底下滚保持跟随：wheel 向下不调 interrupt，onScroll 近底自动恢复", () => {
  const intent = createScrollIntent({ threshold: FOLLOW_THRESHOLD_GRAY });
  const atBottom = { scrollTop: 900, scrollHeight: 1000, clientHeight: 100 };
  assert.equal(intent.onScroll(atBottom), true, "贴底应保持 following");
  // wheel 向下（deltaY>0）：新 wheel handler 不调 interrupt → 意图不变
  assert.equal(intent.isFollowing(), true, "贴底向下滚不得退出跟尾");
  intent.interrupt(); // 仅上滚意图（deltaY<0）由 handler 调用
  const away = { scrollTop: 400, scrollHeight: 1000, clientHeight: 100 };
  assert.equal(intent.onScroll(away), false, "离底且已中断 → reader");
  assert.equal(intent.onScroll(atBottom), true, "滚回 40px 阈值内自动恢复 following");
});

test("restoreFollow 语义与 lock 冻结：程序滚动不改变意图", () => {
  assert.equal(restoreFollow(null), true, "记录值 null = 上次停在底部 → 跟尾");
  assert.equal(restoreFollow(400), false, "记录值非 null = 阅读态");
  const intent = createScrollIntent({ threshold: FOLLOW_THRESHOLD_GRAY });
  intent.lock();
  assert.equal(intent.onScroll({ scrollTop: 0, scrollHeight: 1000, clientHeight: 100 }), true, "锁定期间返回冻结意图");
  intent.unlock();
  assert.equal(intent.onScroll({ scrollTop: 0, scrollHeight: 1000, clientHeight: 100 }), false, "解锁后按几何重算");
});

test("ChatPanel 接线：wheel 仅上滚中断；onScroll/回到底部/恢复 effect 走意图模块", () => {
  const source = fs.readFileSync(path.join(ROOT, "client", "src", "components", "ChatPanel.jsx"), "utf8");
  const wheelStart = source.indexOf("onWheel={transcriptV3");
  assert.ok(wheelStart >= 0, "onWheel handler 应存在");
  const wheel = source.slice(wheelStart, wheelStart + 1200);
  assert.ok(!/followLatestRef\.current = false;\s*setShowScrollToBottom\(true\);\s*\}/.test(wheel), "onWheel 一刀切闭包必须已删除");
  assert.match(wheel, /Number\(event\.deltaY \|\| 0\) >= 0\) return;/, "wheel 向下/无值不得中断跟尾");
  assert.match(wheel, /intent\.interrupt\(\);/, "上滚意图才调 interrupt");
  const followStart = source.indexOf("const updateScrollFollowState");
  const followFn = source.slice(followStart, followStart + 900);
  assert.match(followFn, /intent\.onScroll\(/, "onScroll 应走滚动意图状态机（v3 分支）");
  assert.match(followFn, /followLatestRef\.current = atBottom;/, "followLatestRef 保留为镜像");
  const latest = source.slice(source.indexOf("const scrollToLatest"), source.indexOf("const scrollToLatest") + 500);
  assert.match(latest, /scrollIntentRef\.current\?\.toBottom\(\);/, "回到底部应重建跟尾意图");
  const restoreStart = source.indexOf("pendingScrollRestoreRef.current = null;");
  const restore = source.slice(restoreStart, restoreStart + 900);
  assert.match(restore, /restoreFollow\(/, "切会话恢复应走 restoreFollow");
  assert.match(source, /oaw:scroll-intent-lock/, "折叠补偿应经事件桥接冻结意图");
  assert.match(source, /oaw:follow-repin/, "行展开/收起应经事件桥接重挂跟尾（展开不打断跟底）");
});

console.log("\n▶ 组级折叠视口保护与详细模式（计划 2026-12-07-001 批次 1a）");

test("组完全在视口下方时不补偿，视口内/上方补偿，非法输入按可见处理", () => {
  assert.equal(foldVisibleInViewport({ anchorTop: 500, viewportHeight: 400 }), false, "组顶在可视区底之下 → 不可见");
  assert.equal(foldVisibleInViewport({ anchorTop: 400, viewportHeight: 400 }), false, "恰好贴住底缘 → 不可见");
  assert.equal(foldVisibleInViewport({ anchorTop: 399, viewportHeight: 400 }), true, "组顶在可视区内 → 可见");
  assert.equal(foldVisibleInViewport({ anchorTop: -50, viewportHeight: 400 }), true, "组在视口上方 → 可见（需补偿保持阅读位置）");
  assert.equal(foldVisibleInViewport({}), true, "非法输入按可见处理（宁可多补，不跳过）");
});

test("ProcessGroup 接线：视口保护 + 详细模式门控；ChatPanel 读取 processGroupDetail 开关", () => {
  const pg = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "ProcessGroup.jsx"), "utf8").replace(/\r\n/g, "\n");
  assert.match(pg, /foldVisibleInViewport\(/, "折叠前应做视口保护判定（组在视口下方不补偿）");
  assert.match(pg, /if \(detailMode \|\| !autoFold\) return;/, "详细模式 / 轮内组不得自动收起");
  assert.match(pg, /detailMode && !prevDetailRef\.current/, "详细模式切换时应把已收起的组展开");
  assert.match(pg, /enqueueFold\(/, "组级收起应走折叠驱动的共享串行队列");
  const chat = fs.readFileSync(path.join(ROOT, "client", "src", "components", "ChatPanel.jsx"), "utf8");
  assert.match(chat, /flag\("processGroupDetail"\)/, "ChatPanel 应读取过程组详细开关");
  assert.match(chat, /detailMode=\{processGroupDetail\}/, "应把详细模式透传给 ProcessGroup");
});

test("简洁运行态滚动活动行接线（Run 级 + 只显示运行中，2026-12-08）", () => {
  const stack = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "LiveActivityStack.jsx"), "utf8").replace(/\r\n/g, "\n");
  assert.match(stack, /is-leaving/, "旧行离场（向上滑出淡出）");
  assert.match(stack, /is-entering/, "新行进场（自下滑入）");
  assert.match(stack, /key=\{`leaving:\$\{leavingItem\.id\}`\}/, "离场行按 id 保持 DOM 身份");
  assert.match(stack, /aria-hidden="true"/, "离场行对读屏隐藏（避免重复播报）");
  assert.match(stack, /previous === undefined/, "首次挂载不播动画（R5）");
  assert.match(stack, /currentId === previousId/, "条目 id 不变（流式增长）不触发动画");
  assert.match(stack, /isRunningItem\(current\) \? " is-running"/, "只有运行中的当前行挂 is-running（扫光条件）");
  const chat = fs.readFileSync(path.join(ROOT, "client", "src", "components", "ChatPanel.jsx"), "utf8");
  assert.match(chat, /<LiveActivityStack/, "简洁运行态渲染滚动活动行");
  assert.match(chat, /const liveCompact = Boolean\(transcriptV3 && !processGroupDetail && isTaskLive && runTimelineSegments\)/, "仅 v3+非详细+运行中生效");
  // 2026-12-08：活动行提到 Run 级、跨轮不卸载；取最新过程条目（思考/工具/完成态），
  // 运行中才扫光，完成条目静态保留到下一条替换。
  assert.match(chat, /const liveStackItems = isTaskLive[\s\S]{0,400}?pickLiveStackItems/, "取最新过程条目（含思考与完成态）");
  assert.match(chat, /key="run-live"/, "活动行 key 固定（跨轮不重挂）");
  assert.match(chat, /items=\{liveStackItems\}/, "活动行使用 Run 级过程条目");
  assert.match(chat, /className="tl-live-activity"/, "活动行是单行紧凑结构（视频复刻）");
  assert.match(chat, /tl-live-activity-detail/, "详情右侧渐隐 + 文字渐变");
  assert.match(chat, /<TextShimmer active=\{Boolean\(shimmer\)\}>/, "运行中详情使用 TextShimmer 文字渐变");
  // 2026-12-08：写入类工具在 tool_start 之前按 deltaLength 累计 +N 字符，避免写大文件像卡住。
  assert.match(chat, /publishPendingToolProgress\(\{ toolCallId: id, name, chars: 0, phase \}\)/, "toolcall_delta 累计字符数");
  assert.match(chat, /takePendingToolProgress\(data\.toolCallId\)/, "tool_start 接管流式字符数");
  assert.match(chat, /writeChars: toolContentChars\(data\.name, data\.input\)/, "写入内容长度写入工具块");
  assert.match(chat, /className="tl-live-activity-size"/, "活动行显示 +N 字符");
  assert.doesNotMatch(chat, /showAllSteps|showLiveStack = Boolean/, "全局「已 N 步」入口与按轮挂载已移除");
  const styles = fs.readFileSync(path.join(ROOT, "client", "src", "styles.css"), "utf8");
  assert.match(styles, /\.tl-live-activity-size/, "字符计数样式存在");
  assert.match(styles, /@keyframes tl-live-row-in/, "进场关键帧存在");
  assert.match(styles, /\.tl-live-row\.is-leaving \{[\s\S]{0,120}?position: absolute;[\s\S]{0,160}?transform: translateY\(-10px\) scale\(\.985\)/, "旧行单槽重叠、向上滑出淡出");
  assert.match(styles, /@keyframes tl-live-icon-in/, "新行图标弹入关键帧存在");
  assert.match(styles, /\.tl-live-row\.is-running::after/, "扫光只挂在运行中的行");
  assert.doesNotMatch(styles, /\.tl-live-row:last-child::after/, "旧的无条件扫光已移除");
});

test("批次 1c：左对齐 + 组头类别计数 + 展开行级联滑入", () => {
  const styles = fs.readFileSync(path.join(ROOT, "client", "src", "styles.css"), "utf8");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-list \{\s*padding-left: 0;\s*\}/, "v3 过程列表与正文左缘对齐");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-chev \{ display: none; \}/, "v3 行内 chevron 不占位");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-group-chev-lead \{ display: none; \}/, "v3 组头 chevron 预留列不占位");
  assert.match(styles, /\[data-transcript-v3="1"\] \.run-fold-head \{ padding-left: 0; \}/, "折叠头与正文左缘对齐");
  assert.match(styles, /\.run-fold\.is-revealing \.tl-list > \*/, "整轮展开挂行级联动画");
  assert.match(styles, /\.tl-group\.is-revealing \.tl-group-body > \*/, "组展开挂行级联动画");
  assert.match(styles, /animation-delay: 200ms; \}/, "级联上限 6 项（第 6 行起 200ms）");
  const pg = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "ProcessGroup.jsx"), "utf8");
  assert.doesNotMatch(pg, /\{count\} 次/, "组头不再渲染右侧总数徽标（计数汇总进文案）");
  const rfb = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "RunFoldBar.jsx"), "utf8");
  assert.match(rfb, /setRevealing\(true\)/, "整轮展开触发行级联动画");
});

console.log("\n▶ 轮级折叠（计划 2026-12-07-007 批次 A/C/D）");

test("串行队列提取到折叠驱动并导出；ProcessGroup 不再自建队列", () => {
  const driver = fs.readFileSync(path.join(ROOT, "client", "src", "会话流", "折叠驱动.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(driver, /export const FOLD_QUEUE_MAX_ANIMATED = 3;/, "队列上限应在折叠驱动里导出");
  assert.match(driver, /export function enqueueFold\(job\)/, "串行队列入口应导出，组级与轮级共用");
  assert.equal(FOLD_QUEUE_MAX_ANIMATED, 3);
  assert.equal(typeof enqueueFold, "function");
  const pg = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "ProcessGroup.jsx"), "utf8").replace(/\r\n/g, "\n");
  assert.doesNotMatch(pg, /groupFoldChain|groupFoldQueueDepth|enqueueGroupFold/, "ProcessGroup 不得再自建一份队列（重复事实源）");
  const turn = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "ProcessTurnSummary.jsx"), "utf8").replace(/\r\n/g, "\n");
  assert.match(turn, /enqueueFold\(/, "轮级收起应走同一条串行队列");
  assert.match(turn, /foldVisibleInViewport\(/, "轮级收起应做视口保护");
  assert.match(turn, /hidden", "until-found"/, "收起态保留 Cmd+F 命中");
  assert.match(turn, /aria-expanded=\{open\}/, "计数行暴露展开态");
  assert.match(turn, /is-folding/, "收起时挂离场类（向上滑出）");
});

await testAsync("串行队列：排队按序执行，超上限直接落定", async () => {
  const order = [];
  const jobs = [0, 1, 2, 3].map((index) => enqueueFold(({ animated }) => {
    order.push({ index, animated });
    return new Promise((resolve) => setTimeout(resolve, 5));
  }));
  assert.equal(jobs.length, 4);
  // 第 4 个入队时深度已达上限 → 立即落定（不进链、不播动画），前三个按入队顺序串行执行。
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(order.map((entry) => entry.index), [3, 0, 1, 2], "溢出项立即落定，其余按入队顺序串行");
  assert.deepEqual(order.map((entry) => entry.animated), [false, true, true, true], "只有排队项播动画");
});

await testAsync("capOneShotShift 已接入 runFoldBatch：一次性收起最多补半屏", async () => {
  const bodyEl = { style: {}, getBoundingClientRect: () => ({ height: 600, top: 0 }) };
  const scroller = { scrollTop: 800, clientHeight: 400, getBoundingClientRect: () => ({ top: 0 }) };
  await runFoldBatch({ bodyEl, scroller, reducedMotion: true });
  assert.equal(scroller.scrollTop, 600, "600px 收起在 400px 视口里只补 200px（半屏上限）");
  assert.equal(bodyEl.style.height, "0px", "折叠体高度仍收到底（只 cap 补偿，不 cap 高度）");

  const small = { style: {}, getBoundingClientRect: () => ({ height: 120, top: 0 }) };
  const smallScroller = { scrollTop: 500, clientHeight: 400, getBoundingClientRect: () => ({ top: 0 }) };
  await runFoldBatch({ bodyEl: small, scroller: smallScroller, reducedMotion: true });
  assert.equal(smallScroller.scrollTop, 380, "未超半屏时全额补偿");
});

test("ChatPanel 按轮渲染接线 + 两行结构 + 思考行耗时文案（007 + 010）", () => {
  const chat = fs.readFileSync(path.join(ROOT, "client", "src", "components", "ChatPanel.jsx"), "utf8");
  assert.match(chat, /import ProcessTurnSummary from "\.\/会话流\/ProcessTurnSummary\.jsx";/, "应引入轮摘要组件");
  assert.match(chat, /mergeSimilarTurns\(groupTimelineByTurn\(items\)\)/, "应按轮切块并做相邻合并");
  // 2026-12-08 会话持久化（方案 A）：历史 Run 事件懒加载 + 缓存 + 轮次恢复。
  // 2026-12-10（审计 SSE-P1-6）：导入清空入口；加载器改为 async 以过滤运行中 Run。
  assert.match(chat, /import \{ loadRunEvents, peekRunEvents, clearRunEventsCache \} from "\.\.\/会话流\/Run事件缓存\.js";/, "引入 Run 事件缓存");
  assert.match(chat, /const runEventCandidates = useMemo/, "计算可见窗口内待加载 Run");
  assert.match(chat, /loadRunEvents\(String\(runId \|\| ""\), async \(id\) => \{/, "按 runId 懒加载 Run 详情事件");
  assert.match(chat, /runEvents=\{peekRunEvents\(m\.runId\)\}/, "Message 按 runId 读取缓存事件");
  assert.match(chat, /function Message\(\{[\s\S]{0,900}?runEvents = null/, "Message 接收 runEvents 回退");
  assert.match(chat, /onNeedRunEvents=\{requestRunEvents\}/, "Message 接收展开时懒加载回调");
  assert.match(chat, /onFirstOpen=\{requestRunEventsOnOpen\}/, "老轮首次展开触发 Run 事件加载");
  assert.match(chat, /const requestRunEvents = useCallback/, "展开懒加载入口存在");
  assert.match(chat, /const timelineEventsSource = timelinePath[\s\S]{0,700}?runEvents/, "事件源回退到缓存 Run 事件");
  assert.match(chat, /countText: turnCallCountText\(block\.processItems\)/, "计数行文案来自工具调用计数");
  assert.match(chat, /summary: turnSummaryText\(block\.processItems\)/, "摘要行文案来自三档归并");
  assert.match(chat, /const isNarration = \(item\) => item\?\.kind === "text"[\s\S]{0,160}?isNarrationText\(item\.text\)/, "短进度播报才做轮旁白直铺");
  assert.match(chat, /const narrationItems = block\.textItems\.filter\(isNarration\)/, "每轮旁白单独取出");
  assert.match(chat, /const bodyItems = block\.items\.filter\(\(item\) => !isNarration\(item\)\)/, "结构化文本留在轮明细，避免中段结论重复");
  assert.match(chat, /segments: buildProcessSegments\(bodyItems, \{ running: false \}\)/, "轮明细按过程条目重算且组头不显示 active");
  assert.match(chat, /renderTimelineSegment\(segment, \{ autoFold: false \}\)/, "轮内组不再自动收起（折叠单位上移到轮）");
  assert.match(chat, /const hasSummaryLine = Boolean\(countText \|\| summaryParts\.length\)/, "纯思考轮也有计数摘要行（思考 N 次）");
  // 2026-12-10（审计 SSE-P1-5）：活动轮不再无条件收起——详细模式必须展开明细，
  // 简洁模式仍收起并由 Run 级单活动行表达。
  assert.match(chat, /defaultOpen=\{!settled \? Boolean\(processGroupDetail\) : undefined\}/, "活动轮简洁模式收起、详细模式展开；完成后保持折叠");
  assert.match(chat, /const liveStackItems = isTaskLive[\s\S]{0,600}?activeDetailOpen[\s\S]{0,300}?pendingProgressItem/, "活动轮展开时仅保留流式写入进度");
  assert.match(chat, /const showLiveActivity = Boolean\(isTaskLive && liveStackItems\.length > 0\)/, "活动行有内容才渲染（详细模式也显示写入进度）");
  assert.match(chat, /activeDetailOpen = turnManualOpenRef\.current\.get\(lastTurnKey\) === true/, "活动轮默认收起、手动展开后才隐藏活动行");
  assert.match(chat, /manualKeys\.forEach\(\(memberKey\) => turnManualOpenRef\.current\.set/, "手动状态按轮存储（合并块写全部成员）");
  assert.match(chat, /thinkingTimeTextOf\(item\)/, "思考行耗时应走回合时长");
  // 2026-12-08 第六轮（ZCode 1:1）：旁白在计数行上方；运行中加粗，不再堆到消息末尾。
  assert.match(chat, /className=\{`tl-turn-narration\$\{isTaskLive \? " is-live" : ""\}`\}/, "旁白容器按运行态加 is-live");
  assert.ok(
    chat.indexOf("narrationItems.map(renderTimelineItem)") < chat.indexOf("<ProcessTurnSummary"),
    "每轮旁白渲染在计数/摘要行之前",
  );
  assert.match(chat, /headless=\{!autoFold\}/, "轮内组不渲染组头（避免与摘要重复）");
  const pgFile = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "ProcessGroup.jsx"), "utf8").replace(/\r\n/g, "\n");
  assert.match(pgFile, /if \(headless\)/, "ProcessGroup 支持 headless（轮内只渲染组体）");
  const turn = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "ProcessTurnSummary.jsx"), "utf8").replace(/\r\n/g, "\n");
  assert.match(turn, /className="tl-turn-summary"[\s\S]{0,60}?aria-expanded=\{open\}/, "摘要行即折叠入口");
  assert.match(turn, /summaryParts\.length > 0 \?/, "摘要行由结构化分档渲染（每档带图标）");
  // 摘要行本身可点（2026-12-08 用户口径：「已修改 N 文件」要能展开），同时保留收尾位置。
  assert.match(turn, /className="tl-turn-summary"\s+aria-expanded=\{open\}/, "摘要行本身可展开/收起");
  assert.ok(
    turn.indexOf('className="tl-turn-summary"') < turn.indexOf("tl-turn-body${folding"),
    "摘要行在轮明细之前（摘要即折叠入口）",
  );
  assert.match(turn, /className="tl-turn-stat-icon"/, "摘要行每档带图标");
  assert.match(turn, /STAT_ICONS = Object\.freeze\(\{ think: "brain", read: "eye", exec: "terminal", write: "edit", tools: "tool" \}\)/, "思考/三档/兜底图标复用既有 Icon 库");
  assert.doesNotMatch(turn, /liveText|liveSlot|tl-turn-live/, "活动行已上移到 Run 级（组件不再内嵌活动行）");
  const styles = fs.readFileSync(path.join(ROOT, "client", "src", "styles.css"), "utf8");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-turn-body \{[\s\S]{0,160}?border-left: 0;/, "轮明细不画左竖线（D3）");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-turn-summary \{[\s\S]{0,360}?font-size: 13px;[\s\S]{0,60}?font-weight: 400;/, "计数/摘要行 13px + 400（不加粗，让位给小节旁白）");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-list:not\(\.tl-list-replies\) \.tl-turn-narration \.textblock \.markdown-body \{[\s\S]{0,120}?font-size: 14px;[\s\S]{0,80}?font-weight: 400;/, "旁白 14px / 400（与计数行同字重，仅颜色分层）");
  assert.doesNotMatch(styles, /\.tl-turn-narration\.is-live[\s\S]{0,200}?font-weight: 600/, "不再用 600 字重区分运行中旁白");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-turn-summary:focus-visible \{ outline: 2px solid var\(--accent\);/, "摘要行作为按钮提供焦点样式");
  assert.doesNotMatch(styles, /\.tl-turn-count \{/, "旧「计数行」按钮已合并进摘要行（单一折叠入口）");
  assert.doesNotMatch(styles, /\.tl-turn-live \{/, "活动行行尾「正在执行命令」已随 Run 级活动行移除");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-turn-stat-icon \{[\s\S]{0,160}?width: 16px;/, "摘要行图标列 16px");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tool-chevron-lead \{ display: none; \}/, "v3 工具行不占 chevron 列（全部左对齐）");
  assert.match(styles, /\.tl-live-row\.is-running::after \{[\s\S]{0,320}?activity-marquee-sweep/, "只有运行中的活动行挂左右光影");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-list:not\(\.tl-list-replies\) \.tl-turn-narration \.textblock \{\s*padding: 0 8px 6px 0;\s*margin: 0;\s*\}/, "轮旁白左对齐容器左缘（padding-left 0，2026-12-21 口径），底部留 6px");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-turn-block:not\(:first-child\) \{ margin-top: 6px; \}/, "轮块之间留 6px 间距（2026-12-11 收紧：摘要行与下一轮旁白不空一行）");
  assert.match(styles, /\[data-transcript-v3="1"\] \.tl-turn-block\.has-narration \+ \.tl-turn-block \{ margin-top: 12px; \}/, "含旁白的轮块之后留 12px（2026-12-15 修复结论段落挤在一起）");
  assert.match(styles, /\.tl-turn-body\.is-folding \{ transform: translateY\(-6px\); \}/, "上一轮明细向上滑出");
  assert.match(styles, /\.tl-turn\.is-entering \{ animation: tl-live-row-in/, "新轮摘要自下滑入");
});

test("审计 D0：未提交缺陷收口（SSE-P0-3/4/5、P1-3/5/6）", () => {
  const chat = fs.readFileSync(path.join(ROOT, "client", "src", "components", "ChatPanel.jsx"), "utf8").replace(/\r\n/g, "\n");
  // SSE-P0-3：权威终稿后缀必须累加，不能覆盖未揭示缓冲。
  assert.match(chat, /state\.pending \+= gap\.missing;/, "权威后缀累加（不丢未揭示正文）");
  // SSE-P0-4：Markdown 低频重解析 + 用户上滑立即停止跟随。
  assert.match(chat, /setRenderShown\((?:current|next)\)/, "揭示期独立低频渲染进度");
  assert.match(chat, /now - lastParseAtRef\.current >= 90/, "Markdown 约 90ms 才重解析一次");
  assert.match(chat, /if \(top \+ 2 < lastTop\) stopped = true;/, "用户上滑即停止强制跟底");
  assert.doesNotMatch(chat, /frames < 60/, "移除每帧重建的 60 帧贴底循环");
  // SSE-P0-5：分组消息对象按引用缓存；工具进度只传活动锚点。
  assert.match(chat, /groupedMessageCache/, "分组消息按引用缓存");
  assert.match(chat, /pendingToolProgress=\{isExecutionAnchor \? pendingToolProgress : null\}/, "工具进度只传给活动锚点");
  // SSE-P1-3：折叠动画 Promise 交回串行队列。
  const turn = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "ProcessTurnSummary.jsx"), "utf8").replace(/\r\n/g, "\n");
  const group = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "ProcessGroup.jsx"), "utf8").replace(/\r\n/g, "\n");
  assert.match(turn, /return animateFold\(node\);/, "轮级折叠交回 Promise");
  assert.match(group, /return animateFold\(node\);/, "组级折叠交回 Promise");
  // SSE-P1-5：详细模式下运行轮默认展开。
  assert.match(chat, /defaultOpen=\{!settled \? Boolean\(processGroupDetail\) : undefined\}/, "详细模式运行轮默认展开");
  // SSE-P1-6：Run 缓存失败可重试、切工作区清空、null 不缓存。
  const bar = fs.readFileSync(path.join(ROOT, "client", "src", "components", "会话流", "RunFoldBar.jsx"), "utf8").replace(/\r\n/g, "\n");
  assert.match(bar, /firstOpenRef\.current = false;/, "加载失败后允许再次展开重试");
  assert.match(chat, /clearRunEventsCache\(\); \}, \[workspace\]\);/, "切工作区清空 Run 事件缓存");
  const cache = fs.readFileSync(path.join(ROOT, "client", "src", "会话流", "Run事件缓存.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(cache, /if \(raw == null\) return null;/, "null 结果不写缓存");
});

console.log(failed ? "\n✗ 会话流滚动与折叠测试存在失败项\n" : "\n✓ 会话流滚动与折叠测试全部通过\n");
process.exit(failed ? 1 : 0);
