#!/usr/bin/env node
/**
 * 交互前端契约测试（2026-11-08 D2；计划 2026-11-08-001 §11、DESIGN §6.4/§6.5/§7、ADR-0026）
 *
 * 守护（静态 + 纯函数动态校验）：
 *   1) 交互组件存在：交互模型.js / InteractionDock.jsx / InteractionCard.jsx；
 *   2) ChatPanel 用 `flag("interactionHub")` + flagsReady 读取开关，默认关闭 = 基线行为；
 *   3) hub 开启时 ask_user 分支不再插入旧 `type:"ask"` 块（只留预览/等待态），避免双渲染；
 *   4) settle/assume 走 `/api/interactions/*`，成功后从待处理列表移除；
 *   5) Dock 最多 3 条摘要并显示"第 n/m 个"；倒计时只在最后 5 分钟出现；
 *   6) 卡片三形态（字段表单 / 选项+自由输入 / 草稿预览）与已决回执（含"改一下"）；
 *   7) styles.css 有交互坞/卡片样式且只用既有令牌；styles 窄屏不溢出。
 *
 * 用法: node scripts/交互前端契约测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error?.message || error}`);
  }
};

console.log("\n▶ 组件存在与开关接线");

const modelPath = "client/src/components/交互/交互模型.js";
const dockPath = "client/src/components/交互/InteractionDock.jsx";
const cardPath = "client/src/components/交互/InteractionCard.jsx";
const chatPath = "client/src/components/ChatPanel.jsx";

test("三个交互前端文件存在且非空", () => {
  for (const file of [modelPath, dockPath, cardPath]) {
    assert.ok(exists(file), `${file} 不存在`);
    assert.ok(read(file).trim().length > 500, `${file} 内容过少`);
  }
});

test("ChatPanel 用 flag(\"interactionHub\") 且 mount 后用 flagsReady 补读", () => {
  const chat = read(chatPath);
  assert.match(chat, /flag\("interactionHub"\)/, "缺少 flag(\"interactionHub\")");
  assert.match(chat, /flagsReady\.then\(apply\)/, "缺少 flagsReady.then 补读开关");
  assert.match(chat, /const \[interactionHub, setInteractionHub\] = useState\(false\)/, "开关默认必须为 false（关闭=基线）");
  assert.match(chat, /interactionHubRef\.current = interactionHub/, "缺少同步 ref，事件处理器读不到最新开关");
});

console.log("\n▶ hub 开启不双渲染旧 ask 块");

test("ask_user 分支先判 hub 开关，再走旧 ask 卡路径", () => {
  const chat = read(chatPath);
  const start = chat.indexOf('case "ask_user":');
  assert.ok(start > 0, "缺少 ask_user 分支");
  const end = chat.indexOf('case "tool_approval_request":', start);
  assert.ok(end > start, "ask_user 分支边界异常");
  const segment = chat.slice(start, end);
  const guard = segment.indexOf("if (interactionHubRef.current)");
  const legacyBlock = segment.indexOf('type: "ask"');
  assert.ok(guard > 0, "hub 开启守卫缺失");
  assert.ok(legacyBlock > guard, "旧 ask 块必须在守卫之后（hub 关闭才渲染）");
  assert.match(segment, /previewFile/, "hub 开启时仍应打开 previewFile 草稿预览");
  assert.match(segment, /setAgentPhase\("等待你的回答"\)/, "hub 开启时仍应保留等待状态");
});

test("历史水合/恢复路径也不再补旧 pending ask 卡", () => {
  const chat = read(chatPath);
  const reconcile = chat.indexOf("listPendingQuestions(clientId, threadId)");
  assert.ok(reconcile > 0, "缺少 pending ask 对账逻辑");
  const before = chat.slice(Math.max(0, reconcile - 1200), reconcile);
  assert.match(before, /if \(interactionHubRef\.current\) \{[\s\S]*?refreshInteractionsRef\.current\?\.\(\)/, "对账前缺少 hub 守卫");
});

console.log("\n▶ 交互事实源与提交接口");

test("进入会话/切线程时 GET /api/interactions 对账", () => {
  const chat = read(chatPath);
  assert.match(chat, /fetch\(`\/api\/interactions\?\$\{query\}`/, "缺少 GET /api/interactions");
  assert.match(chat, /const query = `client=\$\{encodeURIComponent\(clientId \|\| ""\)\}&thread=\$\{encodeURIComponent\(threadId \|\| ""\)\}`/, "缺少 client/thread 查询参数");
  assert.match(chat, /useEffect\(\(\) => \{[\s\S]*?setInteractions\(\(previous\) => \(previous\.length \? \[\] : previous\)\)[\s\S]*?refreshInteractions\(\)/, "切线程应清空并重新对账");
});

test("SSE interaction_* 事件只驱动交互列表（hub 关闭时忽略）", () => {
  const chat = read(chatPath);
  for (const type of ["interaction_open", "interaction_settled", "interaction_expired", "interaction_assumption"]) {
    assert.ok(chat.includes(`case "${type}"`), `缺少 ${type} 事件处理`);
  }
  assert.match(chat, /mergeInteractionEvent\(list, \{ type, data \}\)/, "缺少事件合并（去重）");
  assert.match(chat, /if \(!interactionHubRef\.current\) break;/, "hub 关闭时应忽略 interaction_* 事件");
});

test("settle 成功后从待处理列表移除，409 按失效处理", () => {
  const chat = read(chatPath);
  assert.match(chat, /\/api\/interactions\/\$\{encodeURIComponent\(id\)\}\/settle/, "缺少 settle 接口调用");
  assert.match(chat, /body: JSON\.stringify\(payload && typeof payload === "object" \? payload : \{\}\)/, "settle body 应为 answer/values/skip");
  assert.match(chat, /response\.status === 409/, "缺少 409 已失效处理");
  assert.match(chat, /setInteractions\(\(list\) => list\.filter\(\(item\) => item\.interactionId !== id\)\)/, "成功后应从列表移除");
});

test("onAssume 调 assume 接口并可更新回执假设", () => {
  const chat = read(chatPath);
  assert.match(chat, /\/api\/interactions\/\$\{encodeURIComponent\(id\)\}\/assume/, "缺少 assume 接口调用");
  assert.match(chat, /body: JSON\.stringify\(\{ assumption: text \}\)/, "assume body 应为 {assumption}");
  assert.match(chat, /setInteractionReceipts\(patchAssumption\)/, "assume 后应同步回执");
});

test("ChatPanel 渲染交互坞与消息流内交互卡片", () => {
  const chat = read(chatPath);
  const card = read(cardPath);
  assert.match(chat, /<InteractionDock[\s\S]*?onSettle=\{settleHubInteraction\}[\s\S]*?onAssume=\{assumeHubInteraction\}[\s\S]*?onLocate=\{locateHubInteraction\}/, "Dock 接线不完整");
  assert.match(chat, /<InteractionCard[\s\S]*?interaction=\{item\}/, "缺少消息流卡片渲染");
  assert.match(card, /data-interaction-id=\{item\.interactionId\}/, "卡片缺少定位锚点");
  assert.match(chat, /querySelectorAll\("\[data-interaction-id\]"\)/, "定位逻辑应查找卡片锚点");
});

console.log("\n▶ 交互模型纯函数（动态校验）");

const model = await import(new URL(`../${modelPath}`, import.meta.url));

test("kind 文案符合 DESIGN §6.4", () => {
  assert.equal(model.kindLabel("clarify"), "需要你补充");
  assert.equal(model.kindLabel("confirm"), "请确认");
  assert.equal(model.kindLabel("review"), "草稿已就绪");
  assert.equal(model.kindLabel("approval"), "需要审批");
});

test("优先级 approval > confirm > clarify > review", () => {
  assert.ok(model.KIND_PRIORITY.approval > model.KIND_PRIORITY.confirm);
  assert.ok(model.KIND_PRIORITY.confirm > model.KIND_PRIORITY.clarify);
  assert.ok(model.KIND_PRIORITY.clarify > model.KIND_PRIORITY.review);
  const sorted = model.sortInteractions([
    { interactionId: "r", kind: "review", status: "open", createdAt: "2026-11-08T00:00:00Z" },
    { interactionId: "a", kind: "clarify", status: "open", createdAt: "2026-11-08T00:00:01Z" },
    { interactionId: "p", kind: "approval", status: "open", createdAt: "2026-11-08T00:00:02Z" },
    { interactionId: "c", kind: "confirm", status: "open", createdAt: "2026-11-08T00:00:03Z" },
  ]);
  assert.deepEqual(sorted.map((item) => item.kind), ["approval", "confirm", "clarify", "review"]);
});

test("倒计时只在最后 5 分钟出现", () => {
  assert.equal(model.COUNTDOWN_WINDOW_MS, 5 * 60 * 1000, "窗口应为 5 分钟");
  const now = Date.parse("2026-11-08T12:00:00Z");
  const make = (seconds) => model.normalizeInteraction({ interactionId: `i${seconds}`, kind: "clarify", status: "open", expiresAt: new Date(now + seconds * 1000).toISOString() });
  assert.equal(model.countdownText(make(6 * 60), now), "", "还剩 6 分钟不应显示倒计时");
  assert.equal(model.countdownText(make(301), now), "", "还剩 5:01 不应显示倒计时");
  assert.equal(model.countdownText(make(299), now), "还剩 4:59", "最后 5 分钟应显示秒级倒计时");
  assert.equal(model.countdownText(make(-1), now), "", "已超时由状态文案表达，不重复倒计时");
});

test("事件去重合并：同一 interactionId 只保留一条", () => {
  const open = { type: "interaction_open", data: { interactionId: "itx_1", kind: "clarify", status: "open", runId: "run_1", priority: 10, payload: { question: "Q" } } };
  let list = model.mergeInteractionEvent([], open);
  list = model.mergeInteractionEvent(list, open);
  assert.equal(list.length, 1, "重复 open 应去重");
  const settled = model.mergeInteractionEvent(list, { type: "interaction_settled", data: { interactionId: "itx_1", reason: "assumed", assumption: "按默认口径" } });
  assert.equal(settled[0].status, "settled");
  assert.equal(settled[0].settledReason, "assumed");
  assert.equal(settled[0].assumption, "按默认口径");
  assert.match(model.receiptText(settled[0]), /已按假设继续/);
});

test("回执行文案覆盖 answered/skipped/assumed/expired", () => {
  const now = Date.now();
  const base = { interactionId: "itx_2", kind: "clarify", status: "open", expiresAt: new Date(now + 90000).toISOString() };
  assert.match(model.receiptText(model.normalizeInteraction({ ...base, status: "settled", settledReason: "answered", answer: "方案 A" })), /已回答：方案 A/);
  assert.match(model.receiptText(model.normalizeInteraction({ ...base, status: "settled", settledReason: "skipped" })), /已跳过/);
  assert.match(model.receiptText(model.normalizeInteraction({ ...base, status: "expired", settledReason: "expired" })), /已超时/);
});

test("Dock 最多 3 条摘要，并给出 n/m 总数", () => {
  assert.equal(model.DOCK_LIMIT, 3);
  const items = Array.from({ length: 5 }, (_, index) => ({ interactionId: `i${index}`, kind: "clarify", status: "open", createdAt: new Date(2026, 10, 8, 12, 0, index).toISOString() }));
  const summary = model.dockSummary(items);
  assert.equal(summary.items.length, 3, "最多 3 条");
  assert.equal(summary.total, 5, "总数用于 第 n/m 个");
});

console.log("\n▶ 组件行为静态契约");

test("Dock：空态不占位、显示第 n/m 个、倒计时仅最后 5 分钟", () => {
  const dock = read(dockPath);
  assert.match(dock, /if \(!summary\.total\) return null;/, "无交互时不占位");
  assert.match(dock, /第 \{index \+ 1\}\/\{summary\.total\} 个/, "缺少第 n/m 个");
  assert.match(dock, /COUNTDOWN_WINDOW_MS/, "倒计时窗口应复用模型常量");
  assert.match(dock, /countdownText\(item, now\)/, "缺少倒计时文案");
  assert.match(dock, /dockSummary\(interactions, DOCK_LIMIT\)/, "应复用模型排序/截断");
});

test("Card：三形态 + 已决回执 + 必填校验", () => {
  const card = read(cardPath);
  assert.match(card, /fields\.length \?/, "缺少字段表单形态");
  assert.match(card, /options\.length > 0/, "缺少选项形态");
  assert.match(card, /item\.previewFile/, "缺少草稿预览形态");
  assert.match(card, /请填写：\$\{missing\.label\}/, "缺少必填内联校验");
  assert.match(card, /receiptText\(item\)/, "缺少已决回执");
  assert.match(card, />改一下</, "假设回执缺少“改一下”入口");
  assert.match(card, /runSettle\(\{ skip: true \}\)/, "缺少跳过（按默认假设继续）");
  assert.match(card, /kind === "confirm"[\s\S]*?跳过/, "confirm 不得提供假设跳过（安全约束）");
});

/* ===== 2026-11-24-005：批量追问（题内分页器）===== */
console.log("\n▸ 批量追问（2026-11-24-005）");

const pagerPath = "client/src/components/交互/问题分页器.jsx";

test("分页器组件存在且复用既有控件/令牌，键盘不抢光标", () => {
  assert.ok(exists(pagerPath), "问题分页器.jsx 不存在");
  const pager = read(pagerPath);
  assert.match(pager, /interaction-field-options/, "选项应复用既有表单控件样式");
  assert.match(pager, /interaction-card-input/, "自定义输入应复用既有输入样式");
  assert.match(pager, /pageLabel\(index, total\)/, "缺少「第 n/N 题」标签");
  assert.match(pager, /pageActionLabel\(index, total\)/, "缺少翻页/提交按钮文案");
  assert.match(pager, /tag === "input" \|\| tag === "textarea" \|\| tag === "select"/, "焦点在输入控件时必须让出方向键");
  assert.match(pager, /isComposing/, "IME 组字期间 Enter 不得提交");
});

test("多题走分页器、单题走原路，批量时旧操作条不渲染", () => {
  const card = read(cardPath);
  assert.match(card, /const isBatch = questions\.length > 1;/, "缺少分流判定");
  assert.match(card, /\) : isBatch \? \(/, "缺少分页器分支");
  assert.match(card, /!isApproval && !isBatch && \(/, "批量时不得渲染旧操作条（防双提交）");
  assert.match(card, /batchDraftValues\(questions, batchDraft\)/, "提交应走批量 values 组装");
});

test("分页器样式在人机协作中枢分节内且只用 14/12 字号档", () => {
  const styles = read("client/src/styles.css");
  const 中枢起 = styles.indexOf("/* ===== 人机协作中枢");
  const 画布起 = styles.indexOf("/* ===== 创作画布", 中枢起);
  assert.ok(中枢起 >= 0 && 画布起 > 中枢起, "缺少分节标记");
  const slice = styles.slice(中枢起, 画布起);
  assert.ok(slice.includes(".interaction-pager {"), "分页器样式必须落在中枢分节内（否则令牌守卫扫不到）");
  assert.doesNotMatch(slice, /font-size: (10|11|13|16)px/, "字号只用 14/12 档");
  assert.doesNotMatch(slice, /#[0-9a-fA-F]{3,8}\b/, "交互样式不得新增色值");
});

console.log("\n▶ 样式与脚本接线");

test("styles.css 含交互坞/卡片样式且只用既有令牌", () => {
  const styles = read("client/src/styles.css");
  for (const selector of [".interaction-dock {", ".interaction-item {", ".interaction-card {", ".interaction-receipt {", ".interaction-card-list {"]) {
    assert.ok(styles.includes(selector), `缺少样式 ${selector}`);
  }
  // 只截交互坞/卡片自身段落：右界到下一分节「创作画布」为止。2026-11-18 修正统计口径——
  // 原先切到文件末尾，把后加入的工作区开始页（10/11/13px 属 DESIGN §5.6 全局四档令牌）
  // 一并扫入导致误报；交互坞段落自身仍按 DESIGN §6.4 只用 12/14 两档。
  const 中枢起 = styles.indexOf("/* ===== 人机协作中枢");
  const 画布起 = styles.indexOf("/* ===== 创作画布", 中枢起);
  assert.ok(中枢起 >= 0 && 画布起 > 中枢起, "styles.css 缺少人机协作中枢/创作画布分节标记");
  const interactionStyles = styles.slice(中枢起, 画布起);
  assert.match(interactionStyles, /border-radius: var\(--radius-lg\)/, "圆角应使用 --radius-lg");
  for (const token of ["--border", "--success", "--warning", "--danger", "--muted"]) {
    assert.ok(interactionStyles.includes(`var(${token})`), `样式应使用既有令牌 ${token}`);
  }
  assert.doesNotMatch(interactionStyles, /#[0-9a-fA-F]{3,8}\b/, "交互样式不得新增色值");
  assert.doesNotMatch(interactionStyles, /font-size: (10|11|13|16)px/, "字号只用 14/12 档");
  assert.match(interactionStyles, /@media \(max-width: 560px\)/, "缺少窄屏适配");
});

test("package.json 注册 test:interaction-ui", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts?.["test:interaction-ui"], "node scripts/交互前端契约测试.mjs");
});

/* ===== 2026-11-23-001：待处理动作弹窗（用户：审批/提问卡片一直留在对话栏）===== */
console.log("\n▸ 待处理动作弹窗（2026-11-23-001）");

const modalPath = "client/src/components/交互/PendingActionModal.jsx";
const stylesPath = "client/src/styles.css";

test("弹窗组件存在且覆盖对话栏（fixed + 高层级 + 不点遮罩关闭）", () => {
  assert.ok(exists(modalPath), "PendingActionModal.jsx 不存在");
  const src = read(modalPath);
  assert.match(src, /pending-modal-mask/, "必须有遮罩类");
  const styles = read(stylesPath);
  const maskRule = styles.slice(styles.indexOf(".pending-modal-mask"), styles.indexOf(".pending-modal-mask") + 400);
  assert.match(maskRule, /position:\s*fixed/, "遮罩必须 fixed 才能覆盖对话栏");
  assert.match(maskRule, /inset:\s*0/, "遮罩必须铺满视口");
  assert.match(maskRule, /z-index:\s*var\(--z-confirm\)/, "弹窗层级必须高于对话栏（走 --z-confirm 令牌，不写死数字）");
  // 阻塞式动作：点遮罩不得关闭（只有显式放弃才收起），否则用户会误以为已处理。
  assert.doesNotMatch(src, /pending-modal-mask[^>]*onClick/, "点击遮罩不得关闭弹窗");
});

test("弹窗结算后自动收起：approval/ask 变空即不渲染", () => {
  const src = read(modalPath);
  assert.match(src, /const visible = Boolean\(id\)/, "可见性必须由待处理项驱动");
  assert.match(src, /if \(!visible\) return null/, "结算后必须返回 null（自动收起，不留空壳）");
});

/* 2026-11-24-005：hub 路径的待处理交互必须覆盖对话栏，不能只埋在消息流里
   （用户反馈「很容易看不到」——实测批次卡在 chat-body 滚动区内 top=603，需滚动才可见）。 */
test("hub 待处理交互走覆盖对话栏的弹窗，并复用题内分页器", () => {
  const src = read(modalPath);
  assert.match(src, /interaction = null/, "弹窗需接受 hub 交互");
  assert.match(src, /interactionQuestions\(hubItem\)/, "需按 hub 交互归一化题目");
  assert.match(src, /<问题分页器/, "批次必须在弹窗内复用分页器");
  assert.match(src, /onSettleInteraction/, "结算回调由 ChatPanel 注入，弹窗不自拼接口");
  const styles = read("client/src/styles.css");
  const mask = styles.slice(styles.indexOf(".pending-modal-mask {"), styles.indexOf(".pending-modal-mask {") + 300);
  assert.match(mask, /position:\s*fixed/, "遮罩必须 fixed 才能覆盖对话栏");
  assert.match(mask, /inset:\s*0/, "遮罩必须铺满对话栏");
});

test("ChatPanel 把活动交互接进弹窗（hub 开启时）", () => {
  const chat = read(chatPath);
  assert.match(chat, /interaction=\{pendingModalInteraction\}/, "未接 hub 交互，批次卡会埋在消息流里");
  assert.match(chat, /onSettleInteraction=\{settleHubInteraction\}/, "缺结算回调，弹窗提交无处去");
});

test("弹窗与消息流不重复渲染同一交互（避免两份独立题号/草稿）", () => {
  const chat = read(chatPath);
  assert.match(chat, /pendingModalInteractionId/, "缺少「当前弹窗展示的交互」标识");
  assert.match(chat, /item\.interactionId === pendingModalInteractionId \? null/, "消息流未跳过弹窗已展示的那条");
  // 弹窗消失后卡片应自动回来：跳过的判定只依赖该 id，不引入额外常驻状态。
  assert.match(chat, /interactionHub \? \(interactionCards\[0\] \|\| null\) : null/, "弹窗数据源应取活动交互首项");
});


test("回答超过时限自动放弃：Esc 需二次确认（防误触把阻塞动作当已处理）", () => {
  const src = read(modalPath);
  assert.match(src, /confirmLeave/, "Esc 必须有二次确认");
  assert.match(src, /确认放弃/, "二次确认要有明确文案");
});

test("审批卡不残留：expire 同时处理 ask 与 approval，且失败/超时即收起", () => {
  const chat = read(chatPath);
  // 1) 清理函数必须同时覆盖 approval（原实现只处理 ask → 卡片永久停留）
  assert.match(chat, /const expireOpenInteractions = useCallback/, "必须有统一清理函数");
  const expireBlock = chat.slice(chat.indexOf("const expireOpenInteractions"), chat.indexOf("const expireOpenAsks = expireOpenInteractions"));
  assert.match(expireBlock, /"approval"[\s\S]*?!block\.decision/, "清理函数必须处理未结算的 approval");
  assert.match(expireBlock, /decision: "expired"/, "未结算审批必须落定为 expired，否则 !block.decision 永远为真");
  // 2) 审批结算必须区分「已失效(404)」与「网络失败」：前者收起卡片，后者保留可重试。
  //    2026-11-23-001 收口后改走 api.js 通道（组件不再自己 fetch，架构边界棘轮不涨），
  //    因此断言认两种等价形态：`error.status === 404` 或旧的 `res.status === 404`。
  const approvalBlock = chat.slice(chat.indexOf("function ApprovalBlock"), chat.indexOf("function ApprovalBlock") + 3000);
  assert.match(approvalBlock, /=== 404/, "审批提交必须区分 404（已失效）");
  assert.match(approvalBlock, /resolveAgentApproval/, "审批结算必须走 api.js 通道");
  assert.match(approvalBlock, /onExpire\?\.\(block/, "审批结算后必须回调收起");
});

test("服务端结算契约：超时发事件；无法确认送达时不得假装成功（2026-11-23-002 v2）", () => {
  const policy = read("server/审批策略.mjs");
  // 超时分支仍须发结算事件
  const timeoutIdx = policy.indexOf("const timer = setTimeout(");
  const timeoutBlock = policy.slice(timeoutIdx, timeoutIdx + 900);
  assert.match(timeoutBlock, /tool_approval_resolved[\s\S]*?decision: "expired"/, "超时分支必须发 decision=expired 的结算事件");

  // v2：磁盘有 pending 但本进程不持有 Promise 时，绝不能改状态、绝不能返回 ok:true。
  // 旧实现会写 approved + 发结算事件 + return {ok:true,recovered:true}，
  // 而 agent 端的 Promise 从未被唤醒 —— 用户看到「已批准」却无任何执行。
  assert.match(policy, /APPROVAL_LOST/, "必须显式报告「无法确认送达」");
  const lostIdx = policy.indexOf('code: "APPROVAL_LOST"');
  assert.ok(lostIdx > 0, "必须返回 APPROVAL_LOST");
  // 只截取该 return 语句本身（到分号为止），避免把相邻幂等分支的赋值算进来
  const lostReturn = policy.slice(lostIdx, policy.indexOf(";", lostIdx) + 1);
  assert.doesNotMatch(lostReturn, /item\.status\s*=/, "APPROVAL_LOST 返回前不得改写持久化状态");
  assert.doesNotMatch(policy, /recovered:\s*true/, "不得再返回 recovered:true（假成功）");

  // 幂等：已终态记录不得被重复提交覆盖（PRD「重复提交只生效一次」）
  assert.match(policy, /via: "idempotent"/, "重复提交必须走幂等分支");
  assert.match(policy, /via: "local"/, "本地持有必须可区分");

  // resolveToolApproval 没有 emit 作用域，需模块级发射器
  assert.match(policy, /approvalEmitter/, "必须有兜底发射器供 resolveToolApproval 使用");
  assert.match(policy, /registerApprovalEmitter\(emit\)/, "requireToolApproval 必须登记发射器");
});

test("旧窄条 PendingActionBar 不再挂载（避免与弹窗重复提交同一审批）", () => {
  const chat = read(chatPath);
  const mounts = chat.match(/<PendingActionBar\b/g) || [];
  assert.equal(mounts.length, 0, "PendingActionBar 不得再挂载（会与弹窗各发一次 fetch）");
  assert.match(chat, /<PendingActionModal\b/, "必须挂载弹窗");
});

test("弹窗按钮不得被外部 busy 禁用（实测「允许一次」是灰的、点不动）", () => {
  const src = read(modalPath);
  // 事故：ChatPanel 在收到 tool_approval_request 时 setBusy(true) 并保持整轮，
  // 弹窗用 busy 禁用三个按钮 → 等待审批的整段时间里按钮永久灰掉。
  // 禁止重复点击必须靠弹窗自己的 sending 态。
  assert.doesNotMatch(src, /disabled=\{busy/, "弹窗按钮不得绑定外部 busy");
  assert.match(src, /const \[sending, setSending\] = useState\(false\)/, "弹窗必须自带提交态");
  assert.match(src, /disabled=\{sending/, "按钮禁用必须走弹窗自己的 sending");
  // 只允许在注释里提到 busy（解释事故原因），不允许出现在 props 解构里
  const decl = src.slice(src.indexOf("export default function PendingActionModal"), src.indexOf("const [answer, setAnswer]"));
  assert.doesNotMatch(decl, /busy\s*=\s*false/, "弹窗不再接收 busy prop");
  // ChatPanel 也不得再传
  const chat = read(chatPath);
  const mount = chat.slice(chat.indexOf("<PendingActionModal"), chat.indexOf("<PendingActionModal") + 900);
  assert.doesNotMatch(mount, /busy=\{busy\}/, "ChatPanel 不得向弹窗传 busy");
});

test("弹窗不得重复声明提交态（曾导致 esbuild 构建失败）", () => {
  const src = read(modalPath);
  const decls = src.match(/const \[sending, setSending\] = useState\(false\)/g) || [];
  assert.equal(decls.length, 1, `sending 只能声明一次（实际 ${decls.length} 次）`);
});

console.log(failed ? "\n交互前端契约测试：存在失败项" : "\n交互前端契约测试：全部通过");
process.exit(failed ? 1 : 0);
