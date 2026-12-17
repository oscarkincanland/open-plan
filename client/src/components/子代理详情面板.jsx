import React from "react";
import Icon from "./Icon.jsx";
import 子代理身份图标 from "./子代理身份图标.jsx";
import TimelineRow from "./会话流/TimelineRow.jsx";
import 跑马灯文本 from "./跑马灯文本.jsx";
import { toolIdentity } from "../事件展示.js";
import { toolPhrase } from "../工具展示.js";
import { foldToolPairs, toolArgText } from "../会话流/子代理轨迹折叠.js";
import { SUBAGENT_ROLE_LABELS, SUBAGENT_STATUS_LABELS } from "../会话流/子代理概览.js";

// 角色/状态标签统一从 会话流/子代理概览.js 取（2026-12-15-005：去掉本地第二份字典）。
const VERDICT_TEXT = { pass: "核验通过", revise: "核验需修订", fail: "核验不通过", unverified: "核验未完成" };

/** 轨迹为空时（旧数据/回放缺 transcript）用工具列表 + 摘要兜底，保证详情不为空。 */
function synthesizeTranscript(block, tools) {
  const entries = [];
  for (const tool of tools) {
    entries.push({ kind: "tool_call", toolName: tool.name || "read", toolCallId: tool.toolCallId, args: tool.args || "", status: tool.status, isError: tool.isError === true });
    if (tool.status === "done") entries.push({ kind: "tool_result", toolCallId: tool.toolCallId, isError: tool.isError === true, result: tool.result || "" });
  }
  const tail = block.summary || block.preview || "";
  if (tail) entries.push({ kind: "text", text: tail });
  return entries;
}

/**
 * 工具行动词：与主 SSE 流**同一事实源**（`工具展示.js` 的 `toolPhrase`）——
 * 服务端 `presentation.verb` 优先，回落内置映射。此前误用 `过程分组.js` 的组头汇总词表
 * （「已读取文件」），与主流的「读取文件 <路径>」不是一回事。
 */
function toolVerbOf(toolName, input, done) {
  return toolPhrase(toolName, input, done);
}

/**
 * 子代理轨迹的一行（方案 2026-12-08-002）：
 * 复用主 SSE 流的 `TimelineRow`（chevron + 语义图标 + 动作词 + 对象摘要 + 耗时 + 状态点），
 * 工具图标走 `toolIdentity`、动作词走 `过程分组.js` 的统一动词表 —— 与会话流同一套渲染，
 * 不再是第二份实现。差异仅在「只读轨迹」：不提供点击动作（无审批、无文件跳转）。
 */
function TimelineItem({ item }) {
  const kind = item?.kind;
  if (kind === "thinking") {
    const text = String(item.text || "");
    const tail = text.replace(/\s+/g, " ").trim();
    const preview = tail.length > 60 ? `…${tail.slice(-60)}` : tail;
    return (
      <TimelineRow
        icon="brain"
        verb="思考"
        obj={preview ? <span className="tl-think-preview"><跑马灯文本 text={preview} active title={tail} /></span> : "内部推理"}
        objTitle={tail || "内部推理"}
        timeText={`${text.length.toLocaleString()} 字`}
        state="ok"
        className="tl-row-think"
      >
        <div className="tl-thinking-text">{text}</div>
      </TimelineRow>
    );
  }
  if (kind === "text") {
    const text = String(item.text || "");
    return (
      <TimelineRow icon="comment" verb="回复" obj={text.replace(/\s+/g, " ").trim().slice(0, 60) || "输出"} objTitle={text} state="ok">
        <div className="sa-detail-text">{text}</div>
      </TimelineRow>
    );
  }
  if (kind === "tool_call") {
    const toolName = item.toolName || "工具";
    const done = item.done === true;
    const isError = item.isError === true;
    const args = item.args ? String(item.args) : "";
    // 动词自带对象摘要（「读取文件 <路径>」），与主流工具行一致；这里 obj 只放工具名。
    const verb = toolVerbOf(toolName, toolArgText(item.args), done);
    return (
      <TimelineRow
        icon={toolIdentity(toolName).icon}
        verb={verb}
        obj={toolName}
        objTitle={args || toolName}
        state={isError ? "err" : done ? "ok" : "run"}
      >
        {args ? <pre className="sa-detail-code">{args}</pre> : null}
        {item.result ? <pre className={`sa-detail-code ${isError ? "error" : ""}`}>{String(item.result)}</pre> : null}
      </TimelineRow>
    );
  }
  // 孤儿结果（没有配对的调用）：仍要显示，不能静默丢内容。
  if (kind === "tool_result") {
    const isError = item.isError === true;
    return (
      <TimelineRow icon={isError ? "close" : "check"} verb={isError ? "出错" : "已完成"} obj="工具结果" state={isError ? "err" : "ok"}>
        {item.result ? <pre className={`sa-detail-code ${isError ? "error" : ""}`}>{String(item.result)}</pre> : null}
      </TimelineRow>
    );
  }
  return null;
}

/**
 * 子代理详情：在右侧预览面板展示某个子 Agent 的完整过程
 * （思考 / 回复 / 工具调用与结果），实时与回放共用同一份数据（block.transcript）。
 */
export default function 子代理详情面板({ block }) {
  if (!block) {
    return (
      <div className="preview-subagent-panel">
        <div className="subagent-detail-empty">选择对话里的子 Agent 卡片，在这里查看它的完整过程。</div>
      </div>
    );
  }
  const roleText = SUBAGENT_ROLE_LABELS[block.role] || "只读任务";
  const statusText = SUBAGENT_STATUS_LABELS[block.status] || "执行中";
  const tools = Array.isArray(block.tools) ? block.tools : [];
  const rawTranscript = Array.isArray(block.transcript) && block.transcript.length
    ? block.transcript
    : synthesizeTranscript(block, tools);
  const transcript = foldToolPairs(rawTranscript);
  const toolCount = transcript.filter((item) => item.kind === "tool_call").length;
  return (
    <div className="preview-subagent-panel">
      <div className="subagent-detail-head">
        <div className="subagent-detail-title">
          <span className="subagent-detail-icon">
            <子代理身份图标
              role={block.role}
              size={18}
              state={block.status}
              agentIcon={block.agentIcon}
              agentColor={block.agentColor}
            />
          </span>
          <strong>子 Agent · {block.agentName ? `${block.agentName} · ${roleText}` : roleText}</strong>
          <span className={`subagent-detail-status ${block.status || "running"}`}>{block.status === "running" ? <i /> : null}{statusText}</span>
        </div>
        {block.task ? <div className="subagent-detail-task">{block.task}</div> : null}
        <div className="subagent-detail-meta">
          <span>{toolCount} 次工具调用</span>
          <span>·</span>
          <span>{transcript.filter((item) => item.kind === "thinking").length ? "含思考过程" : "无思考内容"}</span>
        </div>
      </div>
      {block.error ? <div className="subagent-error" role="alert">{block.error}</div> : null}
      {block.verdict ? (
        <div className={`subagent-verdict ${block.verdict}`} role="status">
          <b>对抗式核验</b>
          <span>{VERDICT_TEXT[block.verdict] || block.verdict}</span>
          {Array.isArray(block.checklist) && block.checklist.length ? (
            <ul className="sa-detail-checklist">
              {block.checklist.map((item, index) => (
                <li key={index} className={item.ok === false ? "miss" : "hit"}>
                  <Icon name={item.ok === false ? "close" : "check"} size={12} /> {item.item}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {transcript.length === 0 ? (
        <div className="subagent-detail-empty">子 Agent 尚未产生可展示的过程。</div>
      ) : (
        <div className="tl-list sa-detail-timeline">
          {transcript.map((item, index) => <TimelineItem key={`${item.kind}-${item.toolCallId || index}`} item={item} />)}
        </div>
      )}
    </div>
  );
}
