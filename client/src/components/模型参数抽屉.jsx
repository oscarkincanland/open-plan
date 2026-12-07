import React, { useEffect, useMemo, useState } from "react";
import Icon from "./Icon.jsx";
import { askConfirm } from "./Feedback.jsx";

/**
 * 模型常用参数抽屉（P0，2026-11-29）。
 *
 * 只编辑 9 个常用字段；cost / headers / compat / inputLimits / promptCache /
 * samplingParamsByThinkingLevel 等未展示字段由调用方与 service 端原样保留。
 */

const THINKING_LEVELS = [
  ["off", "off · 关闭"],
  ["minimal", "minimal · 极低"],
  ["low", "low · 低"],
  ["medium", "medium · 中"],
  ["high", "high · 高"],
  ["xhigh", "xhigh · 极高"],
  ["max", "max · 最大"],
];

function numberText(value) {
  if (value === undefined || value === null || value === "") return "";
  return String(value);
}

function draftFromModel(model = {}) {
  const input = Array.isArray(model.input) ? model.input : (model.vision === true ? ["text", "image"] : ["text"]);
  const sampling = model.samplingParams && typeof model.samplingParams === "object" ? model.samplingParams : {};
  return {
    enabled: model.enabled !== false,
    name: String(model.name || model.id || ""),
    contextWindow: numberText(model.contextWindow),
    maxTokens: numberText(model.maxTokens),
    reasoning: model.reasoning !== false,
    thinking: model.thinkingLevelMap && typeof model.thinkingLevelMap === "object" ? { ...model.thinkingLevelMap } : (model.thinkingLevelMap === null ? null : {}),
    image: input.includes("image"),
    temperature: numberText(sampling.temperature),
    topP: numberText(sampling.top_p),
  };
}

function thinkingMode(map, level) {
  if (map === null) return "null";
  if (!map || !(level in map)) return "inherit";
  const value = map[level];
  if (value === null) return "null";
  return "custom";
}

export default function 模型参数抽屉({ model = null, provider = "", onClose, onSave }) {
  const initial = useMemo(() => draftFromModel(model), [model]);
  const [draft, setDraft] = useState(initial);
  const [customValues, setCustomValues] = useState(() => {
    const map = initial.thinking && typeof initial.thinking === "object" ? initial.thinking : {};
    return Object.fromEntries(THINKING_LEVELS.map(([level]) => [level, typeof map[level] === "string" ? map[level] : ""]));
  });
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(draftFromModel(model));
    const map = model?.thinkingLevelMap && typeof model.thinkingLevelMap === "object" ? model.thinkingLevelMap : {};
    setCustomValues(Object.fromEntries(THINKING_LEVELS.map(([level]) => [level, typeof map[level] === "string" ? map[level] : ""])));
  }, [model]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(initial)
    || JSON.stringify(customValues) !== JSON.stringify(Object.fromEntries(THINKING_LEVELS.map(([level]) => [level, typeof (initial.thinking && typeof initial.thinking === "object" ? initial.thinking[level] : "") === "string" ? initial.thinking[level] : ""])));

  const maxTokensWarning = useMemo(() => {
    const context = Number(draft.contextWindow);
    const max = Number(draft.maxTokens);
    return context > 0 && max > 0 && max > context;
  }, [draft.contextWindow, draft.maxTokens]);

  const requestClose = async () => {
    if (dirty && !(await askConfirm("参数还有未保存的修改，仍要关闭吗？"))) return;
    onClose?.();
  };

  const updateThinking = (level, mode) => {
    if (mode === "inherit") {
      setDraft((value) => {
        const next = { ...(value.thinking || {}) };
        delete next[level];
        return { ...value, thinking: next };
      });
      return;
    }
    if (mode === "null") {
      setDraft((value) => ({ ...value, thinking: { ...(value.thinking || {}), [level]: null } }));
      return;
    }
    setCustomValues((value) => ({ ...value, [level]: value[level] || level }));
    setDraft((value) => ({ ...value, thinking: { ...(value.thinking || {}), [level]: customValues[level] || level } }));
  };

  const updateCustom = (level, text) => {
    setCustomValues((value) => ({ ...value, [level]: text }));
    setDraft((value) => ({ ...value, thinking: { ...(value.thinking || {}), [level]: text || null } }));
  };

  const buildNextModel = () => {
    const context = Number(draft.contextWindow);
    if (draft.contextWindow !== "" && (!Number.isFinite(context) || context <= 0 || context > 10_000_000)) {
      throw new Error("上下文窗口必须是 1–10,000,000 的正整数");
    }
    const maxTokens = Number(draft.maxTokens);
    if (draft.maxTokens !== "" && (!Number.isFinite(maxTokens) || maxTokens <= 0 || maxTokens > 10_000_000)) {
      throw new Error("最大输出必须是 1–10,000,000 的正整数");
    }
    const temperature = draft.temperature === "" ? null : Number(draft.temperature);
    if (temperature !== null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
      throw new Error("温度必须在 0–2 之间");
    }
    const topP = draft.topP === "" ? null : Number(draft.topP);
    if (topP !== null && (!Number.isFinite(topP) || topP < 0 || topP > 1)) {
      throw new Error("Top P 必须在 0–1 之间");
    }
    let thinkingLevelMap;
    if (draft.thinking === null) thinkingLevelMap = null;
    else if (draft.reasoning) {
      const map = {};
      for (const [level] of THINKING_LEVELS) {
        if (level in (draft.thinking || {})) map[level] = draft.thinking[level];
      }
      thinkingLevelMap = map;
    } else {
      thinkingLevelMap = draft.thinking === null ? null : undefined;
    }
    return {
      ...model,
      name: String(draft.name || "").trim().slice(0, 160),
      enabled: draft.enabled !== false,
      contextWindow: draft.contextWindow === "" ? undefined : Math.floor(context),
      maxTokens: draft.maxTokens === "" ? undefined : Math.floor(maxTokens),
      reasoning: draft.reasoning !== false,
      ...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
      input: draft.image ? ["text", "image"] : ["text"],
      vision: draft.image === true,
      samplingParams: {
        ...(model?.samplingParams && typeof model.samplingParams === "object" ? model.samplingParams : {}),
        temperature: temperature === null ? null : temperature,
        top_p: topP === null ? null : topP,
      },
    };
  };

  const submit = async () => {
    if (saving) return;
    try {
      const next = buildNextModel();
      setSaving(true);
      setMessage("");
      await onSave?.(next);
      setSaving(false);
    } catch (error) {
      setSaving(false);
      setMessage(String(error?.message || error));
    }
  };

  if (!model) return null;

  return (
    <div className="model-param-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) void requestClose(); }}>
      <aside className="model-param-drawer" role="dialog" aria-modal="true" aria-label="模型常用参数">
        <header className="model-param-head">
          <div>
            <strong>{model.name || model.id}</strong>
            <p><code>{model.id}</code>{provider ? ` · ${provider}` : ""}</p>
          </div>
          <button type="button" className="btn-icon" onClick={requestClose} aria-label="关闭参数抽屉"><Icon name="close" size={14} /></button>
        </header>
        <div className="model-param-body">
          <div className="model-param-grid">
            <label className="model-field">
              <span>显示名</span>
              <input className="sp-input" value={draft.name} maxLength={160} onChange={(event) => setDraft((value) => ({ ...value, name: event.target.value }))} />
            </label>
            <label className="model-check-row model-check-row-inline">
              <input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft((value) => ({ ...value, enabled: event.target.checked }))} />
              <span className="model-check-name">启用此模型</span>
            </label>
            <label className="model-field">
              <span>上下文窗口</span>
              <input className="sp-input" type="number" min="1" max="10000000" value={draft.contextWindow} onChange={(event) => setDraft((value) => ({ ...value, contextWindow: event.target.value }))} placeholder="例如 128000" />
            </label>
            <label className="model-field">
              <span>最大输出</span>
              <input className="sp-input" type="number" min="1" max="10000000" value={draft.maxTokens} onChange={(event) => setDraft((value) => ({ ...value, maxTokens: event.target.value }))} placeholder="例如 8192" />
            </label>
            <label className="model-check-row model-check-row-inline">
              <input type="checkbox" checked={draft.reasoning} onChange={(event) => setDraft((value) => ({ ...value, reasoning: event.target.checked }))} />
              <span className="model-check-name">支持推理 / 思考</span>
            </label>
            <label className="model-check-row model-check-row-inline">
              <input type="checkbox" checked={draft.image} onChange={(event) => setDraft((value) => ({ ...value, image: event.target.checked }))} />
              <span className="model-check-name">支持图片输入</span>
            </label>
            <label className="model-field">
              <span>温度</span>
              <input className="sp-input" type="number" min="0" max="2" step="0.1" value={draft.temperature} onChange={(event) => setDraft((value) => ({ ...value, temperature: event.target.value }))} placeholder="留空 = 不设置" />
            </label>
            <label className="model-field">
              <span>Top P</span>
              <input className="sp-input" type="number" min="0" max="1" step="0.01" value={draft.topP} onChange={(event) => setDraft((value) => ({ ...value, topP: event.target.value }))} placeholder="留空 = 不设置" />
            </label>
          </div>
          <p className="model-param-hint">温度 / Top P 只对部分供应商生效，推理模型可能忽略。更多参数（cost、headers、compat 等）在 P1 开放。</p>
          {maxTokensWarning && <div className="model-param-warning">最大输出大于上下文窗口；不同供应商语义不同，仍可保存。</div>}
          {draft.reasoning && (
            <section className="model-param-thinking">
              <div className="model-param-thinking-head">
                <strong>思考档位</strong>
                <span>缺省 = 供应商默认（支持到 high）；「不支持」= null</span>
              </div>
              <div className="model-param-thinking-list">
                {THINKING_LEVELS.map(([level, label]) => {
                  const mode = thinkingMode(draft.thinking, level);
                  return (
                    <div key={level} className="model-param-thinking-row">
                      <span className="model-param-level">{label}</span>
                      <select className="sp-select" value={mode} onChange={(event) => updateThinking(level, event.target.value)} aria-label={`${level} 档位`}>
                        <option value="inherit">默认（不设置）</option>
                        <option value="null">不支持</option>
                        <option value="custom">自定义值</option>
                      </select>
                      {mode === "custom" && (
                        <input
                          className="sp-input"
                          value={customValues[level] || ""}
                          onChange={(event) => updateCustom(level, event.target.value)}
                          placeholder={`供应商原生值，例如 ${level}`}
                          aria-label={`${level} 自定义值`}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          {message && <div className="model-param-error">{message}</div>}
        </div>
        <footer className="model-param-foot">
          <button type="button" className="btn-sm" onClick={requestClose} disabled={saving}>取消</button>
          <button type="button" className={`btn-sm primary${dirty ? " is-dirty" : ""}`} onClick={submit} disabled={saving}>{saving ? "保存中…" : "保存参数"}</button>
        </footer>
      </aside>
    </div>
  );
}
