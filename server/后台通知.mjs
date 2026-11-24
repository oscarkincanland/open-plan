/**
 * 后台任务完成通知（计划 2026-11-24-001 A）
 *
 * 背景：后台命令跑完后，旧实现只发 `background_job_finished` 事件——模型不知道，
 * 必须下次主动调 `job_status` 才发现。对长任务里的并行命令（compile/test/导出）来说，
 * 这段时间模型是在"盲跑"。
 *
 * 做法：完成时通过既有的 `session.steer()` 通道注入一条**中文**通知。
 *
 * 三条硬约束（对抗审查要求，缺一不可）：
 *   1. **必须以 `[系统提醒]` 开头**——历史回放靠 `INTERNAL_HARNESS_PREFIX`
 *      识别内部消息（client/src/运行展示投影.js），不以它开头会渲染成
 *      "用户气泡里的一坨裸 XML"。
 *   2. **必须声明"不是用户消息"**——否则模型可能把后台完成当成用户确认/批准。
 *   3. **Run 已结束/已取消/未活动时不注入**——pi 的 steer 是排队语义，且全仓没有
 *      clearSteeringQueue，晚到的通知会漏进下一次用户提问的首个回合，被当成用户输入。
 *
 * 本模块只做**纯判断与拼文本**，不做 IO、不碰 session；注入由 agent.mjs 负责。
 */

/** 每个 Run 最多注入多少条通知（自激保护：通知→模型再起后台→再通知）。 */
export const MAX_NOTICES_PER_RUN = 3;

/** 摘要最多带多少字，避免通知本身把上下文撑大。 */
const MAX_SUMMARY_CHARS = 200;

/**
 * 拼接一条（或合并后的）后台完成通知。
 * @param {Array<{jobId:string, status?:string, exitCode?:number|null, summary?:string, error?:string, kind?:string}>} jobs
 * @returns {string} 以 `[系统提醒]` 开头的通知文本；无有效 job 时返回空串
 */
export function buildBackgroundNotice(jobs = []) {
  const list = (Array.isArray(jobs) ? jobs : []).filter((job) => job && job.jobId);
  if (!list.length) return "";
  const head = list.length === 1
    ? `[系统提醒] 后台任务完成：${list[0].jobId}`
    : `[系统提醒] 后台任务完成 ${list.length} 个：${list.map((job) => job.jobId).join("、")}`;
  const lines = [head];
  // 声明放在 [系统提醒] 之后：前缀必须留在这条消息最前面（否则不被识别为内部消息）。
  lines.push("注意：这是系统自动事件，不是用户消息。不要把它当作用户的确认、批准或回答；自你上次收到真实用户消息以来，没有人类输入。");
  for (const job of list) {
    const status = describeStatus(job);
    const detail = summarize(job);
    lines.push(`- ${job.jobId}：${status}${detail ? `；${detail}` : ""}`);
  }
  lines.push("需要完整输出时用 job_status 读取；不需要则继续手上的事，不要为它停下。");
  return lines.join("\n");
}

/** 状态的中文描述（含退出码）。 */
export function describeStatus(job = {}) {
  const status = String(job.status || "").trim();
  if (status === "failed") {
    return job.exitCode === null || job.exitCode === undefined
      ? "失败"
      : `失败（退出码 ${job.exitCode}）`;
  }
  if (status === "cancelled") return "已取消";
  if (status === "interrupted") return "被中断";
  if (status === "completed") {
    if (job.exitCode === null || job.exitCode === undefined) return "成功";
    return Number(job.exitCode) === 0 ? "成功（退出码 0）" : `结束（退出码 ${job.exitCode}）`;
  }
  return status || "结束";
}

function summarize(job = {}) {
  const raw = String(job.error || job.summary || "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  return raw.length > MAX_SUMMARY_CHARS ? `${raw.slice(0, MAX_SUMMARY_CHARS)}…` : raw;
}

/**
 * 判断此刻能否注入。
 *
 * @param {object} input
 * @param {object|null} input.entry 当前会话 entry（需要 activeRunId）
 * @param {string} input.runId 该 job 所属 Run
 * @param {boolean} [input.stopping] 该 Run 是否已进入取消/终态（agent.mjs 的 isRunStopping）
 * @param {string} [input.jobStatus] job 终态
 * @param {number} [input.noticesSent] 本 Run 已注入条数
 * @returns {{ok:boolean, reason:string}}
 */
export function shouldInjectNotice({ entry = null, runId = "", stopping = false, jobStatus = "", noticesSent = 0 } = {}) {
  if (!entry) return { ok: false, reason: "no_entry" };
  if (!entry.activeRunId) return { ok: false, reason: "run_inactive" };
  if (runId && String(entry.activeRunId) !== String(runId)) return { ok: false, reason: "run_mismatch" };
  if (stopping) return { ok: false, reason: "run_stopping" };
  // 取消/中断的后台任务不注入：用户已经决定不要了，再来一条通知只会添乱。
  if (jobStatus === "cancelled" || jobStatus === "interrupted") return { ok: false, reason: "job_cancelled" };
  if (Number(noticesSent) >= MAX_NOTICES_PER_RUN) return { ok: false, reason: "notice_budget_exhausted" };
  return { ok: true, reason: "" };
}

/**
 * 在同一批次内把多个完成事件合并成一次注入（agent-loop 会把同轮所有 pending steer
 * 一次性拼进上下文，分成多条会挤占模型注意力）。
 *
 * @param {Array<object>} pending 待注入 job 快照
 * @param {{noticesSent?:number}} [options]
 * @returns {{inject:Array<object>, skipped:Array<{jobId:string, reason:string}>}}
 */
export function mergeNotices(pending = [], { noticesSent = 0 } = {}) {
  const list = Array.isArray(pending) ? pending.filter((job) => job && job.jobId) : [];
  const budget = Math.max(0, MAX_NOTICES_PER_RUN - Math.max(0, Number(noticesSent) || 0));
  if (budget <= 0) {
    return { inject: [], skipped: list.map((job) => ({ jobId: job.jobId, reason: "notice_budget_exhausted" })) };
  }
  // 超出预算的只保留事件、不注入（按到达顺序先到先得）。
  return {
    inject: list.slice(0, budget),
    skipped: list.slice(budget).map((job) => ({ jobId: job.jobId, reason: "notice_budget_exhausted" })),
  };
}

/** 供测试/诊断：把通知参数压成一行摘要。 */
export function describeNotice(jobs = []) {
  const text = buildBackgroundNotice(jobs);
  return text ? text.split("\n")[0] : "";
}
