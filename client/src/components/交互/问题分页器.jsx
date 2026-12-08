import React, { useEffect, useMemo, useRef, useState } from "react";
import Icon from "../Icon.jsx";
import { pageActionLabel, pageLabel } from "./交互模型.js";

/**
 * 题内分页器（2026-11-24-005，方案 docs/plans/2026-11-24-005 §4.5）。
 *
 * 一批 1–5 题在同一张卡里逐题翻页：答完点「下一个」只切本地题号，最后一题「提交全部」
 * 才真正提交（与 DSH 的 Web 问答卡一致）。
 *
 * 职责边界：
 *   - **纯受控**：draft 由 InteractionCard 持有并持久化；本组件只有 `index` 一个 UI 状态；
 *   - 不发请求、不读存储、不判结算（提交交给 onSettle）；
 *   - 控件与样式复用 InteractionCard 的 radio/checkbox 与 `.interaction-field*`，不新造表单。
 */
export default function 问题分页器({
  questions = [],
  draft = {},
  onChange,
  onSubmit,
  busy = false,
  sending = false,
  error = "",
}) {
  const [index, setIndex] = useState(0);
  const rootRef = useRef(null);
  const total = questions.length;
  const current = questions[Math.min(index, Math.max(0, total - 1))] || null;
  const entry = (current && draft[current.id]) || {};
  const selected = Array.isArray(entry.selected) ? entry.selected : [];
  const custom = String(entry.custom || "");
  const isLast = index + 1 >= total;
  const disabled = Boolean(busy || sending);

  // 题目数量变化（例如恢复出更多题）时把题号夹回有效区间。
  useEffect(() => {
    setIndex((previous) => Math.min(previous, Math.max(0, total - 1)));
  }, [total]);

  // 键盘：←/→ 翻页，但焦点在输入控件里时必须留给光标（审查建议 2）。
  useEffect(() => {
    const node = rootRef.current;
    if (!node) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const tag = String(event.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      event.preventDefault();
      setIndex((previous) => (event.key === "ArrowRight"
        ? Math.min(previous + 1, Math.max(0, total - 1))
        : Math.max(previous - 1, 0)));
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  }, [total]);

  const patchEntry = (patch) => {
    if (!current) return;
    onChange?.(current.id, { ...entry, ...patch });
  };

  const toggleOption = (label) => {
    if (!current) return;
    if (current.multiSelect) {
      const next = selected.includes(label) ? selected.filter((item) => item !== label) : [...selected, label];
      patchEntry({ selected: next });
      return;
    }
    patchEntry({ selected: [label], custom: "" });
  };

  const skipCurrent = () => {
    if (!current) return;
    onChange?.(current.id, { selected: [], custom: "" });
    setIndex((previous) => Math.min(previous + 1, Math.max(0, total - 1)));
  };

  const advance = () => {
    if (isLast) {
      onSubmit?.();
      return;
    }
    setIndex((previous) => Math.min(previous + 1, Math.max(0, total - 1)));
  };

  const meta = useMemo(() => ({ label: pageLabel(index, total), action: pageActionLabel(index, total) }), [index, total]);
  if (!current) return null;

  return (
    <div className="interaction-pager" ref={rootRef} data-question-id={current.id}>
      <div className="interaction-pager-head">
        <span className="interaction-pager-index">{meta.label}</span>
        {current.header && <span className="interaction-pager-header">{current.header}</span>}
        <span className="interaction-pager-dots" aria-hidden="true">
          {questions.map((question, position) => (
            <span key={question.id} className={`interaction-pager-dot${position === index ? " active" : ""}`} />
          ))}
        </span>
      </div>

      <div className="interaction-pager-question">{current.question}</div>

      {current.options.length > 0 && (
        <div className={`interaction-field-options interaction-pager-options${current.multiSelect ? " multi" : ""}`}>
          {current.options.map((option) => (
            <label key={option.label} className="interaction-pager-option" title={option.description || undefined}>
              <input
                type={current.multiSelect ? "checkbox" : "radio"}
                name={`${current.id}:option`}
                checked={selected.includes(option.label)}
                disabled={disabled}
                onChange={() => toggleOption(option.label)}
              />
              <span className="interaction-pager-option-label">{option.label}</span>
              {option.description && <span className="interaction-pager-option-desc">{option.description}</span>}
            </label>
          ))}
        </div>
      )}

      <div className="interaction-card-input-row">
        <input
          className="interaction-card-input"
          placeholder={current.options.length ? "其他补充（可选）…" : "输入你的回答…"}
          value={custom}
          disabled={disabled}
          onChange={(event) => patchEntry({ custom: event.target.value })}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent?.isComposing) return;
            // Enter：非最后一题先跳下一题；最后一题才提交（与 DSH「Enter 前进」一致）。
            event.preventDefault();
            if (isLast) onSubmit?.();
            else advance();
          }}
        />
      </div>

      {(error || (entry && custom)) && (
        <div className="interaction-card-meta">
          {error && <span className="interaction-card-error" role="alert">{error}</span>}
        </div>
      )}

      <div className="interaction-pager-actions">
        <button
          type="button"
          className="btn"
          disabled={disabled || index === 0}
          onClick={() => setIndex((previous) => Math.max(previous - 1, 0))}
        >上一题</button>
        <button type="button" className="btn interaction-pager-skip" disabled={disabled} onClick={skipCurrent}>
          这题先不答
        </button>
        <button type="button" className="btn primary" disabled={disabled} onClick={advance}>
          {sending ? "…" : <><span>{meta.action}</span><Icon name="chevron-right" size={12} /></>}
        </button>
      </div>

      <div className="interaction-pager-hint" role="note">
        答完可点「下一个」继续；留空的题按跳过处理，最后一题「提交全部」一次提交。
      </div>
    </div>
  );
}
