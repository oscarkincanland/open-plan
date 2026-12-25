import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Icon from "../Icon.jsx";
import OverlayPortal from "../OverlayPortal.jsx";
import 问题分页器 from "./问题分页器.jsx";
import { batchDraftValues, batchSummary, interactionQuestions } from "./交互模型.js";

/** 倒计时文案：窗口拉长到 24 小时后不再显示「86400s」，按小时/分钟自适应。 */
function formatCountdown(remain) {
  const seconds = Math.ceil(remain / 1000);
  if (seconds >= 3600) {
    const hours = Math.ceil(seconds / 3600);
    return `${hours} 小时后失效`;
  }
  if (seconds >= 60) return `${Math.ceil(seconds / 60)} 分钟后失效`;
  return `${seconds}s 后失效`;
}

/**
 * 待处理动作弹窗（2026-11-23-001）。
 *
 * 背景（用户原话）：「ask 和审批的工具 agent 接收不到？显示失败，然后这个卡片就一直留在对话栏？
 * 能否这个卡片就做成这个弹窗形式的把对话栏直接覆盖，点击了或者失败了就收起来呢？」
 *
 * 职责边界：
 *   - 只负责「把待处理动作放大到用户眼前」：覆盖对话栏、强制可见、可键盘操作。
 *   - **不做结算**：onApprove / onDeny / onAnswer / onSkip / onExpire 全部由 ChatPanel 注入，
 *     审批的安全语义（allow / always / deny 与全局规则）仍在 `/api/agent/approval`。
 *   - 不持有跨轮状态：`approval` / `ask` 由 ChatPanel 按消息块推导后传入；结算后两者变 null，
 *     弹窗自然消失（不需要额外关闭动画状态机）。
 *
 * 形态（DESIGN §6.4 弹层规范）：
 *   - `position: fixed; inset: 0`（`--z-confirm`，高于对话栏），点击遮罩**不**关闭——
 *     这是阻塞式动作，误触关闭会让人以为已处理。
 *   - Esc 关闭＝显式放弃本次（审批走 deny，提问走 skip），必须二次确认。
 *   - 顶部标题条给出「谁在等 / 等多久」，正文是可复核的命令或问题，底部是动作区。
 */
export default function PendingActionModal({
  approval = null,
  ask = null,
  // 2026-11-24-005：人机协作中枢路径的待处理交互（批次追问 / 单问）。
  // hub 开启时 ask_user 事件不再插旧 ask 块，待答项只能从 interactions 列表来；
  // 不接这个口子，批次卡就只能在消息流里滚动寻找（用户反馈「很容易看不到」）。
  interaction = null,
  now = Date.now(),
  error = "",
  onApprove,
  onDeny,
  onAnswer,
  onSkip,
  onExpire,
  onOpenFile,
  onSettleInteraction,
}) {
  const [answer, setAnswer] = useState("");
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [sending, setSending] = useState(false);
  const [batchDraft, setBatchDraft] = useState({});
  const dialogRef = useRef(null);
  const inputRef = useRef(null);

  // hub 交互：优先按批次/单问渲染；审批仍走独立安全语义。
  const hubItem = interaction && typeof interaction === "object" ? interaction : null;
  const hubQuestions = useMemo(() => (hubItem ? interactionQuestions(hubItem) : []), [hubItem]);
  const isHub = Boolean(hubItem && hubQuestions.length > 0);

  const isApproval = Boolean(approval);
  const item = isApproval ? approval : (ask || hubItem);
  const id = String(isApproval ? (approval?.id || "") : (hubItem?.interactionId || ask?.id || ""));
  const visible = Boolean(id);
  // 禁止重复点击必须靠**弹窗自己的**提交态，不能用外部 busy。
  // 事故：ChatPanel 在收到 tool_approval_request 时 `setBusy(true)` 并一直保持到本轮结束，
  // 而 busy 正是「Agent 正在跑」的标志——用它禁用会让三个按钮在等待审批的整段时间里
  // 永久灰掉、点不动（用户实测截图：允许一次是灰的）。
  const run = useCallback(async (fn) => {
    if (sending) return;
    setSending(true);
    try { await fn?.(); } finally { setSending(false); }
  }, [sending]);

  // 换了一条待处理动作就重置本地输入、批次草稿与二次确认态，避免跨批次答案串台。
  useEffect(() => {
    setAnswer("");
    setConfirmLeave(false);
    setBatchDraft({});
  }, [id]);

  // 打开后聚焦输入框（提问/批次题）或首个按钮（审批），键盘用户不迷路。
  useEffect(() => {
    if (!visible) return undefined;
    const timer = window.setTimeout(() => {
      const root = dialogRef.current;
      if (!root) return;
      if (isApproval) { root.querySelector(".pending-modal-actions button, button")?.focus?.(); return; }
      const target = inputRef.current
        || root.querySelector("textarea, input:not([type='hidden']):not([type='radio']):not([type='checkbox']), .interaction-pager button, button");
      target?.focus?.();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [visible, isApproval, id]);

  // Esc：先确认再放弃，避免误触把阻塞动作当成已处理。
  useEffect(() => {
    if (!visible) return undefined;
    const onKey = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (confirmLeave) {
        setConfirmLeave(false);
        return;
      }
      setConfirmLeave(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible, confirmLeave]);

  // 时间窗口已过就禁用提交/跳过：Agent 已按默认假设继续，再点必然失败
  // （2026-11-23 桌面端反馈：countdown 走完还能点，提交必失败）。「放弃本次」保持可用，便于关闭弹窗。
  // 注意：expired 必须在下方 useCallback 之前计算（deps 引用它，放后面会触发 TDZ 崩溃）。
  const remain = Number(item?.expiresAt || 0) ? Math.max(0, Number(item?.expiresAt) - now) : null;
  const expired = remain != null && remain <= 0;

  const submitAnswer = useCallback(() => {
    const value = String(answer || "").trim();
    if (!value || sending || expired) return;
    void run(() => onAnswer?.(item, value));
  }, [answer, sending, expired, item, onAnswer, run]);

  const submitSkip = useCallback(() => {
    if (sending || expired) return;
    void run(() => onSkip?.(item));
  }, [sending, expired, item, onSkip, run]);

  // hub 路径：批次/单问统一走 values 通道（键 = 题目 id，留空即跳过）。
  // 全部留空时等价于整卡跳过，与 InteractionCard 的 submitBatch 同语义。
  const submitHub = useCallback(() => {
    if (!hubItem || sending || expired) return;
    const values = hubQuestions.length > 1 ? batchDraftValues(hubQuestions, batchDraft) : null;
    if (!values) {
      const single = String(answer || "").trim();
      if (!single) return;
      void run(() => onSettleInteraction?.(hubItem, { answer: single }));
      return;
    }
    const summary = batchSummary(hubQuestions, values);
    void run(() => onSettleInteraction?.(hubItem, summary.answered ? { values } : { skip: true }));
  }, [hubItem, hubQuestions, batchDraft, answer, sending, expired, onSettleInteraction, run]);

  if (!visible) return null;

  const countdown = remain == null ? "" : (expired ? "已超时" : formatCountdown(remain));
  const toolName = String(item.tool || "");
  const title = isApproval
    ? `需要你审批：${toolName || "工具"}`
    : (isHub && hubQuestions.length > 1 ? `Agent 需要你补充（${hubQuestions.length} 题）` : "Agent 需要你确认");

  return (
    /* 2026-11-24-005：portal 到 body。弹窗原先挂在对话区内部，虽然自身是 fixed，
       但祖先 .center-area 在「画布最大化」时是 display:none，fixed 后代同样不渲染
       ——实测遮罩宽高都是 0，用户完全看不到（复用 OverlayPortal 解决的正是同类层叠问题）。 */
    <OverlayPortal>
      <div className="pending-modal-mask" role="presentation">
        <div
        className="pending-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-describedby="pending-modal-body"
        ref={dialogRef}
      >
        <div className="pending-modal-head">
          <Icon name={isApproval ? "shield" : "comment"} size={14} />
          <strong className="pending-modal-title">{title}</strong>
          {countdown && <span className="pending-modal-countdown" role="timer">{countdown}</span>}
        </div>

        <div className="pending-modal-body" id="pending-modal-body">
          {isApproval ? (
            <>
              <div className="pending-modal-command" title={String(item.input || "")}>{String(item.input || "")}</div>
              <div className="pending-modal-note">
                「总是允许」会把规则写入本机全局配置（跨会话、跨项目、跨工作区生效），可在「设置 → 审批与权限」随时撤销。
                自动批准不会覆盖显式拒绝。
              </div>
            </>
          ) : isHub ? (
            /* hub 路径：批次走题内分页器；单问沿用下方文本/选项形态。 */
            <>
              {String(hubItem.assumption || "") && (
                <div className="pending-modal-note">默认假设：{hubItem.assumption}（不回答将按此继续）</div>
              )}
              {hubQuestions.length > 1 ? (
                <问题分页器
                  key={String(id)}
                  questions={hubQuestions}
                  draft={batchDraft}
                  onChange={(qid, entry) => setBatchDraft((previous) => ({ ...previous, [qid]: entry }))}
                  onSubmit={submitHub}
                  sending={sending}
                  error={error}
                />
              ) : (
                <>
                  <div className="pending-modal-question">{String(item.question || item.text || "请补充信息")}</div>
                  {String(item.previewFile || "") && (
                    <button type="button" className="btn-xs" onClick={() => onOpenFile?.(item.previewFile)}>
                      <Icon name="eye" size={12} /> 查看草稿预览
                    </button>
                  )}
                  {Array.isArray(item.options) && item.options.length > 0 && (
                    <div className="pending-modal-options">
                      {item.options.map((option) => (
                        <button
                          type="button"
                          key={String(option)}
                          className="btn-xs"
                          disabled={sending || expired}
                          onClick={() => void run(() => onSettleInteraction?.(hubItem, { answer: String(option) }))}
                        >
                          {String(option)}
                        </button>
                      ))}
                    </div>
                  )}
                  <textarea
                    ref={inputRef}
                    className="pending-modal-input"
                    rows={3}
                    value={answer}
                    placeholder={expired ? "已超时：Agent 已按默认假设继续" : "输入回答后按 Ctrl+Enter 提交…"}
                    aria-label="回答内容"
                    disabled={expired}
                    onChange={(event) => setAnswer(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                        event.preventDefault();
                        submitHub();
                      }
                    }}
                  />
                </>
              )}
            </>
          ) : (
            <>
              <div className="pending-modal-question">{String(item.question || item.text || "请补充信息")}</div>
              {String(item.previewFile || "") && (
                <button type="button" className="btn-xs" onClick={() => onOpenFile?.(item.previewFile)}>
                  <Icon name="eye" size={12} /> 查看草稿预览
                </button>
              )}
              {String(item.assumption || "") && (
                <div className="pending-modal-note">默认假设：{item.assumption}（不回答将按此继续）</div>
              )}
              {Array.isArray(item.options) && item.options.length > 0 && (
                <div className="pending-modal-options">
                  {item.options.map((option) => (
                    <button
                      type="button"
                      key={String(option)}
                      className="btn-xs"
                      disabled={sending || expired}
                      onClick={() => void run(() => onAnswer?.(item, String(option)))}
                    >
                      {String(option)}
                    </button>
                  ))}
                </div>
              )}
              <textarea
                ref={inputRef}
                className="pending-modal-input"
                rows={3}
                value={answer}
                placeholder={expired ? "已超时：Agent 已按默认假设继续" : "输入回答后按 Ctrl+Enter 提交…"}
                aria-label="回答内容"
                disabled={expired}
                onChange={(event) => setAnswer(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    submitAnswer();
                  }
                }}
              />
            </>
          )}

          {error && <div className="pending-modal-error" role="alert">{error}</div>}
          {confirmLeave && (
            <div className="pending-modal-confirm" role="alert">
              关闭会放弃本次{isApproval ? "审批（等于拒绝，Agent 不会执行该操作）" : "提问（按默认假设继续）"}，确认？
              <button
                type="button"
                className="btn-xs danger"
                disabled={sending}
                onClick={() => { setConfirmLeave(false); void run(() => (isApproval ? onDeny : onSkip)?.(item)); }}
              >
                确认放弃
              </button>
              <button type="button" className="btn-xs" onClick={() => setConfirmLeave(false)}>继续处理</button>
            </div>
          )}
        </div>

        <div className="pending-modal-actions">
          {isApproval ? (
            <>
              <button type="button" className="btn primary" disabled={sending} onClick={() => void run(() => onApprove?.(item, "allow"))}>允许一次</button>
              <button type="button" className="btn" disabled={sending} onClick={() => void run(() => onApprove?.(item, "always"))}>总是允许</button>
              <button type="button" className="btn danger" disabled={sending} onClick={() => void run(() => onDeny?.(item))}>拒绝</button>
            </>
          ) : isHub ? (
            /* hub 路径：批次的分页器已自带「提交全部」；这里只留整卡跳过与放弃，
               避免与分页器重复一个提交入口（InteractionCard 同样只在单题时给按钮）。 */
            <>
              {hubQuestions.length > 1 ? null : (
                <button type="button" className="btn primary" disabled={sending || expired || !answer.trim()} onClick={submitHub}>
                  {sending ? "…" : (expired ? "已超时" : "提交回答")}
                </button>
              )}
              <button type="button" className="btn" disabled={sending || expired} onClick={() => void run(() => onSettleInteraction?.(hubItem, { skip: true }))}>跳过（按专业判断继续）</button>
              <button type="button" className="btn danger" disabled={sending} onClick={() => void run(() => onSettleInteraction?.(hubItem, { skip: true }))}>放弃本次</button>
            </>
          ) : (
            <>
              <button type="button" className="btn primary" disabled={sending || expired || !answer.trim()} onClick={submitAnswer}>
                {sending ? "…" : (expired ? "已超时" : "提交回答")}
              </button>
              <button type="button" className="btn" disabled={sending || expired} onClick={submitSkip}>跳过（按专业判断继续）</button>
              <button type="button" className="btn danger" disabled={sending} onClick={() => void run(() => onExpire?.(item))}>放弃本次</button>
            </>
          )}
        </div>
      </div>
      </div>
    </OverlayPortal>
  );
}
