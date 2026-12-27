# 会话流滚动引擎重构（引入 use-stick-to-bottom）方案

> 状态：**需修订（对抗审查发现 3 项阻塞，未开始改生产代码）**　级别：S3　日期：2026-12-12
> 触发：用户 2026-12-11/12 反馈「动态滚动不够丝滑，跟折叠栏配合不好」；已确认落地路线为**引入开源库**。
> 关联：PRD R3（过程可见）、DESIGN §6.1 / 轮块与摘要行、[会话流前端规范](../规范/会话流前端规范.md) §2.1/§8、计划 2026-11-15-003、2026-12-07-007、2026-12-11-002（自动跟底瞬时化）。
> Demo：`docs/demos/2026-12-11-滚动跟底与折叠配合-demo.html`（左侧当前实现 / 右侧弹簧 + 折叠事务；实测阅读锚点漂移 257px → 0px）。

---

## 0. 一句话

把会话流滚动从「多个 effect/补偿各自写 scrollTop」改为**单一滚动引擎**：引入 MIT 许可的 `use-stick-to-bottom` 负责 ResizeObserver + 速度弹簧 + 用户意图；折叠/展开改为向引擎申报事务——跟尾时不补偿（浏览器自然夹底），阅读时只做锚点补偿，删除 300ms `oaw:follow-repin` 补丁。

## 1. 现状与问题

- 跟底：v3 在 `useLayoutEffect` 每消息变更写 `scrollTop = scrollHeight - clientHeight`（`ChatPanel.jsx:6200` 附近）。
- 折叠：`runFoldBatch` 每帧写 `top0 - cap×progress`（`折叠驱动.js:127`），cap 为半屏；结束后 `ProcessGroup/ProcessTurnSummary/RunFoldBar` 派发 `oaw:follow-repin`，ChatPanel 300ms 循环补底（`ChatPanel.jsx:6100` 附近）。
- 流式 token 与折叠动画会同时写 scrollTop（双写者）；阅读态半屏 cap 只补一半，锚点被拽走。
- 2026-12-11 已把程序化写改为瞬时并修掉 CSS smooth 反复打断，但**没有解决双写者与半屏 cap**；demo 复现阅读锚点漂移 257px。

## 2. 开源选型（用户已确认）

**use-stick-to-bottom 1.1.6**（MIT，作者 Sam Denty / StackBlitz；Vercel AI Chatbot 使用）：
- `ResizeObserver` 监听内容；正/负 resize 分开处理；
- 速度弹簧（默认 damping 0.7 / stiffness 0.05 / mass 1.25），写入时临时绕过 CSS smooth；
- 滚轮上滑脱离、近底 70px 恢复；程序滚动事件用 `ignoreScrollToTop`/`resizeDifference` 忽略；
- 内容变矮且近底时重新贴底，支持 shrink；
- API：`useStickToBottom()` → `{ scrollRef, contentRef, scrollToBottom, stopScroll, isAtBottom, isNearBottom, escapedFromLock, state }`；`scrollToBottom()` 返回 Promise。

不选 `react-virtuoso`（虚拟列表，我们不是）；不引入第二套 intent 库。

## 3. 界面与操作怎么变

- 改前：流式时视口可能落后/抖动；折叠后有时跳一段；阅读时折叠上方轮次会把正在读的行拽走。
- 改后：跟尾时视口以弹簧连续贴底；折叠/展开时跟尾不额外补偿（内容变矮自然夹底），阅读时锚点保持不动；「回到底部」仍保留平滑（减少动效时瞬时）；不再有 300ms 重挂补丁。
- 历史前插、切会话、用户上滑/回到底部的语义不变；不新增按钮或模式。

## 4. 复用与新增

- **复用**：现有 `.chat-body` 滚动容器与 `ChatTimeline`；现有 `滚动定位.js` 的瞬时写 helper；现有会话/历史恢复 effect；现有 `isMotionReduced()` 闸门；现有折叠时序 50/110/70ms。
- **新增依赖**：`client/package.json` → `"use-stick-to-bottom": "1.1.6"`（MIT，peer 仅 React）。需更新 `client/package-lock.json`；构建体积增加约数 KB。
- **新增代码**：`client/src/会话流/滚动运行时.jsx`（React Context + `useScrollRuntime` + 锚点选择 helper，约 80 行）；`chat-content` 包裹层。
- **不新增**：不新增第二套滚动 intent、不新增虚拟列表、不移除 CSS smooth 基线、不改滚动阈值与 Markdown 节流。

## 5. 架构与数据流

```
ChatPanel
  useStickToBottom({ resize: reduced ? "instant" : "smooth", initial: false })
  ├─ scrollRef  → .chat-body（与 bodyRef 组合）
  ├─ contentRef → .chat-content（新增包裹层）
  ├─ isAtBottom / isNearBottom → 回到底部按钮、未读、followLatest 镜像
  └─ scrollToBottom / stopScroll / state.scrollTop → 发送、回底、恢复位置
  Provider value（稳定 ref）
     ├─ isFollowing() 读 stick.state.isAtBottom
     ├─ stopFollow() 读 stopScroll（阅读态）
     └─ scrollToBottom()

ProcessTurnSummary / ProcessGroup / RunFoldBar
  useScrollRuntime()
  runFoldBatch({ bodyEl, scroller, follow: runtime.isFollowing(), anchorEl })
     follow=true  → 只动 height/opacity，不写 scrollTop（库的 ResizeObserver 跟底）
     follow=false → 只按 anchorEl 视口位移写 scrollTop（单写者、无半屏 cap）
  runUnfoldBatch 同理（展开时阅读态保持锚点）
```

- 折叠锚点：`pickFoldAnchor(scroller, foldEl)` 优先取**视口内、且不在折叠体内**的第一个 `.msg / .chat-load-older / .chat-history-window-note / [data-fold-anchor]`；找不到时退回折叠头的下一个兄弟/自身。
- 历史前插：沿用现有 `scrollAnchorRef`，用 `stick.state.scrollTop = top`（库的 setter 会临时绕过 smooth 并记录 ignoreScrollToTop）；切会话阅读位置同理；回到底部用 `scrollToBottom({ animation })`。
- 删除：`scrollIntentRef`、`followLatestRef` 的跟随判定、`lastPinTopRef`/`pinned`、`v3PinFrameRef`、`scrollTimerRef` 跟底定时器、`oaw:scroll-intent-lock` / `oaw:follow-repin` 的 ChatPanel 监听与组件派发（保留事件桥接仅用于兼容旧历史？本版直接移除）。
- `transcriptV3` 关闭时**同样使用该引擎**（渲染通道不变），避免两套滚动引擎；相应旧测试改为新语义。

## 6. 分阶段实施

### 阶段 A：依赖与 DOM 包裹（不改行为）
1. `client/package.json` 加依赖并安装。
2. `.chat-body` 内新增 `.chat-content`，作为所有消息/加载条/骨架/时间线的容器；`contentRef` 挂这里。
3. CSS：`.chat-body` 的 `gap` 移到 `.chat-content`；`gap:10px; display:flex; flex-direction:column; min-height:100%;`；更新 `.center-chat-slot .chat-body > .msg` 等直接子选择器与相关测试；`scrollbar-gutter`/padding 留在 `.chat-body`。
4. 验收：`test:chat-layout`、`test:ui-smoke`、`test:answer-slot`。

### 阶段 B：接入滚动引擎（替换跟底）
1. ChatPanel 调用 `useStickToBottom`；组合 `scrollRef`/`contentRef` 与 `bodyRef`。
2. 删除 token 级 layout-effect pin、`v3PinFrameRef`、60ms 定时器、独立的 wheel intent/onScroll follow 判定；`showScrollToBottom` 由 `!stick.isAtBottom && scrollable` 驱动；未读沿用。
3. 发送/回底/恢复/历史锚点改走 `scrollToBottom` / `state.scrollTop`。
4. 验收：`test:scroll-follow`（现有 token 注入）max gap ≤ 8、无 pageerror；`test:answer-slot`；`test:ui-smoke`。

### 阶段 C：折叠事务（删补丁）
1. `runFoldBatch` / `runUnfoldBatch` 增加 `follow`、`anchorEl` 参数；跟随时不写 scrollTop；阅读时按锚点位移写（`scrollToInstant`），删除 `capOneShotShift` 滚动补偿。
2. `ProcessGroup` / `ProcessTurnSummary` / `RunFoldBar` 通过 `useScrollRuntime()` 传 follow/anchor；删除 `oaw:scroll-intent-lock` / `oaw:follow-repin` 派发与监听。
3. 锚点 helper + `data-fold-anchor`（消息/答案/折叠头）。
4. 验收：`test:scroll-fold`（跟随=0 写；阅读锚点漂移 ≤2px）、`test:scroll-follow` 扩展「阅读折叠」场景、`test:ui-smoke`。

### 阶段 D：收口
1. 删除旧滚动 intent 相关死代码与测试断言；更新 `会话流前端规范`、`DESIGN`、`变更日志`。
2. `npm run verify`、`npm run test:ui-smoke`、`test:scroll-fold`、`test:scroll-follow`、`test:answer-slot`、`npm run build`。
3. 真机流式 + 折叠各一次手动验收（含减少动效）。

## 7. 不做清单

- 不引入虚拟列表、不改消息窗口分页。
- 不移除 `.chat-body { scroll-behavior: smooth }`（用户动作仍可平滑）。
- 不改滚动意图阈值（库内 70px 近底、我们外层不另设）。
- 不改 Markdown 90ms 重解析节流、不改折叠 50/110/70ms 时序。
- 不重构消息渲染通道（C1/C2/C7 不变）。
- 不处理窗口 resize 不触发贴底（沿用库行为，单列为遗留）。

## 8. 风险与回滚

- 包裹层影响直接子 CSS/测试：阶段 A 全量跑布局/UI 测试；必要时用 `:is()` 统一选择器。
- 库的 `initial:false` 与阅读位置恢复：恢复顺序必须「渲染 → 设置 scrollTop → stopScroll（阅读）/scrollToBottom（跟尾）」，补测试。
- 折叠跟随依赖库的 negative resize；若库在高度动画每帧都触发 scrollToBottom，需观察是否产生弹簧抖动；阶段 C 用真实浏览器录屏/采样 gap。
- 阅读锚点接近 scrollTop 0 时浏览器夹取会有残差；验收允许 ≤2px，超出时记录为遗留（与 demo 一致）。
- `transcriptV3` 关闭路径同样换引擎；若出现回归，回滚顺序：阶段 C → B → A（依赖可保留）。
- 依赖安装/锁文件变化单独提交；不改 server。

## 9. 验收口径

- 流式（motion 开）：跟尾 gap 最大 ≤8px，无 pageerror，意图不翻转。
- 折叠（跟尾）：`runFoldBatch` 对 scrollTop 写入次数 = 0；折叠结束仍贴底。
- 折叠（阅读）：锚点元素视口位移 ≤2px（受 scrollTop 0 夹取影响的场景单列）。
- 历史前插/切会话：阅读位置不跳；启动页/骨架不闪。
- `npm run verify` + 受影响 `test:*` 全绿；新依赖 lockfile 提交。

## 10. 对抗审查

> 审查者：独立子代理（只读）　日期：2026-12-12　结论：**方向成立，但 v1 方案有 3 项阻塞，不能按原样实施**。
> 证据基线 HEAD `0ce9625c`；方案行号有约 20 行漂移，审查按 HEAD 行号复核。

### 10.1 必须修正（M1–M3）

- **M1 先证明库在本项目能工作，否则不要删现有 wheel/lock**：
  - 库 `handleWheel` 用 `getComputedStyle(element).overflow` 精确匹配 `["scroll","auto"]`；`.chat-body` 是 `overflow-y:auto; overflow-x:hidden`（`styles.css:878/8321`），Chromium/Edge 计算值为 `"hidden auto"`，库的滚轮上滚脱离**不会生效**；方案又要删除 `ChatPanel.jsx:6742-6753` 的应用层 `onWheel`，会失去唯一可靠的手势中断。
  - 库的 `state.scrollTop` setter 写入后会把计算值 `"smooth"` 重新写回 inline，覆盖 `styles.css:12055` 的 reduce-motion 闸门与 `界面外观.js:198-199` 的 `motionScrollBehavior()`。
  - 修法：保留应用层上滚中断；让 `.chat-body` 的计算值保持 `auto`（用户动作显式 `behavior:"smooth"`），或 fork 库修 `handleWheel`/setter。
- **M2 重写折叠事务的锚点与补偿规则**：
  - “视口内第一个 `.msg`”会选中折叠体的祖先 `.msg`（`ChatPanel.jsx:9192` 起），补偿为 0，答案被拽走；`data-fold-anchor` 文档序也排在祖先之后。
  - 改为“折叠体之后第一个可见元素，或一次性测量判定体上/体下，体下才补偿”，跳过 `hidden`/零 rect；帧内继续只写不读（`DESIGN.md:608`、`规范:80-84`、`test:scroll-fold:272-274`），复用 `measureFold` 的 `anchorTop`，不另造每帧读几何的 helper。
  - 覆盖非动画路径（`ProcessGroup.jsx:169-183`、`ProcessTurnSummary.jsx:179-191`）与三个展开调用点（`ProcessGroup:147`、`ProcessTurnSummary:158`、`RunFoldBar:143`）；`foldVisibleInViewport` 保留。
  - 半屏 cap 删除后必须给出 `scrollTop=0` 夹取策略与验收口径，不能只用“记录为遗留”。
- **M3 冻结状态迁移与运行时契约**：
  - `followLatestRef` 至少五处外部依赖：未读（`ChatPanel:6211`）、审批定位（`:6426`）、`finalSettleFollow`（`:4425-4451/9252`）、`scrollPositionsRef`（`:6186-6187`）、切会话恢复（`:1282-1288/2480`）；方案没有替代来源。
  - 库 `isAtBottom = isAtBottom || isNearBottom`（70px）与现有 40px 意图/80px chip 不一致；需给出唯一 `isFollowing` 公式、阈值取舍与全部依赖的新来源。
  - `transcriptV3` 关闭必须保持基线（`DESIGN.md:608`、`规范:210`），不能由新引擎直接取消 kill switch；需要独立滚动引擎 flag 或保留基线分支。
  - 测试更新必须与对应阶段同批：`test:scroll-fold` 在 import 阶段依赖 `capOneShotShift` 并断言旧源码，不能留到阶段 D。

### 10.2 其他确认项

- DOM 包裹层影响至少 4 个测试文件 + 1 个真实浏览器用例；`ChatTimeline` 不在 `.chat-body` 内，必须继续作为 `.chat-stream-shell` 的绝对定位兄弟，不能放进 `.chat-content`。
- 三处 gap（`styles:878/8324/9391`）都要迁移；map-mode 12px 不能丢。
- 折叠跟随不能只依赖库的负 resize：弹簧仍有余量时负 resize 不会夹底，gap 会累加；库无 pause API，`stopScroll` 会退出跟尾，需明确“折叠期间暂停弹簧”的实现。
- `SettledAnswerSlot`、`scrollToLatest`、历史恢复、审批定位等仍是独立写者；“单写者”验收范围要重新定义。
- demo 是手写模型，不是 `use-stick-to-bottom`；257px→0 只能证明交互模型，不能作为库可用性的证据。

### 10.3 处置

- 采用 **适配封装库** 而不是原样引入：库只提供弹簧/跟底核心；应用层保留 wheel 中断、阈值与 kill switch；`.chat-body` 计算值保持 `auto`；折叠事务自研并覆盖所有路径。
- 按 M1–M3 修订方案 v2，重新做对抗审查后再提交用户确认；**审查前不改生产代码**。

