import React, { useEffect, useState, useCallback, useRef } from "react";
import Icon from "./Icon.jsx";
import { approveMemoryProposal, editMemoryProposal, listMemoryProposals, memoryProposalHistory, mergeMemoryProposals, rejectMemoryProposal, getTabId, listMemoryFiles, readMemoryFile, saveMemoryFile, getMemoryHealth, verifyMemoryEntry, revokeMemoryEntry, migrateMemoryLayout } from "../api.js";
import { acquireStream } from "../长连接预算.js";
import { askText, askConfirm } from "./Feedback.jsx";

const MEMORY_CATEGORY_LABELS = {
  project_fact: "项目事实",
  work_rule: "工作规则",
  user_preference: "用户偏好",
  lesson: "经验教训",
  resource_index: "资料索引",
};

export default function MemoryTab({ workspace = "", projectId = "" }) {
  const [files, setFiles] = useState([]);
  const [active, setActive] = useState(null); // rel path
  const [content, setContent] = useState("");
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [changes, setChanges] = useState([]); // {file, preview, time}
  const [loading, setLoading] = useState(false);
  const [proposals, setProposals] = useState([]);
  const [proposalLoading, setProposalLoading] = useState(false);
  const [proposalStatus, setProposalStatus] = useState("pending");
  const [selectedProposals, setSelectedProposals] = useState([]);
  const [editingProposal, setEditingProposal] = useState(null);
  const [proposalDraft, setProposalDraft] = useState("");
  const [history, setHistory] = useState(null);
  const [proposalMsg, setProposalMsg] = useState("");
  const [health, setHealth] = useState(null);
  const [allWorkspaces, setAllWorkspaces] = useState(false);
  const [entryMsg, setEntryMsg] = useState("");
  const saveTimer = useRef(null);

  const refresh = useCallback(async () => {
    try {
      const [d, p, h] = await Promise.all([
        listMemoryFiles(workspace).catch(() => ({ files: [] })),
        listMemoryProposals(allWorkspaces ? "" : workspace, proposalStatus, allWorkspaces ? "" : projectId).catch(() => ({ proposals: [] })),
        getMemoryHealth(workspace).catch(() => null),
      ]);
      setFiles(d.files || []);
      setProposals(p.proposals || []);
      setHealth(h || null);
    } catch {}
  }, [allWorkspaces, projectId, workspace, proposalStatus]);

  useEffect(() => { refresh(); }, [refresh]);

  const loadFile = useCallback(async (rel) => {
    try {
      const d = await readMemoryFile(rel, workspace);
      setActive(rel);
      setContent(d.content || "");
      setEditing(false);
      setDirty(false);
    } catch {}
  }, [workspace]);

  // SSE 记忆变更监听。
  // 依赖只放 workspace：挂在 [active, dirty] 上会让编辑一次文件就关闭并重建连接，
  // 造成同源连接槽位抖动；而切换工作区时必须换目录监听，所以 workspace 变化要重连。
  //
  // loadFile 不能进依赖数组：它在本段之后才用 const 声明，渲染期求值 [loadFile]
  // 会踩 TDZ（Cannot access 'loadFile' before initialization），整个「记忆与沉淀」
  // 模块一挂载就抛错崩溃。改用 ref 取稳定引用，连接只随工作区变化重建。
  const loadFileRef = useRef(loadFile);
  loadFileRef.current = loadFile;
  const memoryStateRef = useRef({ active: "", dirty: false });
  memoryStateRef.current = { active, dirty };
  useEffect(() => {
    const slot = acquireStream("memory-changes", { priority: 4, label: "记忆变更流" });
    if (!slot) return undefined;
    const es = new EventSource(`/api/memory/stream?tab=${encodeURIComponent(getTabId())}&workspace=${encodeURIComponent(workspace)}`);
    slot.attach(() => es.close());
    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        // 多工作区时只处理当前工作区的事件（服务端已按目录监听，这里再兜一层）。
        if (data.workspace && workspace && data.workspace !== workspace) return;
        setChanges((prev) => {
          const next = [data, ...prev.filter((c) => c.file !== data.file)].slice(0, 8);
          return next;
        });
        // 如果正在查看变更的文件，自动刷新
        const { active: currentFile, dirty: currentDirty } = memoryStateRef.current;
        if (currentFile === data.file && !currentDirty) loadFileRef.current(currentFile);
      } catch {}
    };
    es.onerror = () => {};
    return () => {
      es.close();
      slot.release();
    };
  }, [workspace]);

  const saveFile = useCallback(async () => {
    if (!active || !dirty) return;
    setLoading(true);
    try {
      await saveMemoryFile(active, content, workspace);
      setDirty(false);
    } catch (error) {
      setEntryMsg(`保存失败：${error.message}`);
    }
    setLoading(false);
  }, [active, content, dirty, workspace]);

  // 自动保存防抖
  useEffect(() => {
    if (!dirty) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(saveFile, 800);
    return () => clearTimeout(saveTimer.current);
  }, [dirty, saveFile]);

  const handleInit = async () => {
    setLoading(true);
    try {
      const r = await fetch("/api/memory/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace }),
      });
      const d = await r.json();
      if (d.files) setFiles(d.files);
      await refresh();
    } catch (error) { setEntryMsg(`初始化失败：${error.message}`); }
    setLoading(false);
  };

  const handleMigrateLayout = async () => {
    if (loading) return;
    setLoading(true);
    setEntryMsg("");
    try {
      const result = await migrateMemoryLayout(workspace);
      setEntryMsg(`已迁移 ${result.migrated || 0} 条到分类文件${result.backup ? `；原文件备份：${result.backup}` : ""}`);
      await refresh();
    } catch (error) { setEntryMsg(`迁移失败：${error.message}`); }
    setLoading(false);
  };

  const handleVerifyEntry = async (entry) => {
    if (loading) return;
    setLoading(true);
    setEntryMsg("");
    try {
      await verifyMemoryEntry({ workspace, id: entry.id, file: entry.file });
      await refresh();
    } catch (error) { setEntryMsg(`复核失败：${error.message}`); }
    setLoading(false);
  };

  const handleRevokeEntry = async (entry) => {
    if (loading) return;
    const ok = await askConfirm(`撤回这条记忆？\n\n${String(entry.content || "").slice(0, 120)}`);
    if (!ok) return;
    setLoading(true);
    setEntryMsg("");
    try {
      await revokeMemoryEntry({ workspace, id: entry.id, file: entry.file, reason: "用户在记忆面板撤回" });
      await refresh();
    } catch (error) { setEntryMsg(`撤回失败：${error.message}`); }
    setLoading(false);
  };

  const dismissChange = (file) => {
    setChanges((prev) => prev.filter((c) => c.file !== file));
  };

  const handleApproveProposal = async (id) => {
    if (proposalLoading) return;
    setProposalLoading(true);
    setProposalMsg("");
    try {
      // 2026-11-23：写冲突返回可重试语义，最多自动重试 2 次（退避 0.6s / 1.2s）。
      for (let attempt = 0; ; attempt += 1) {
        try {
          await approveMemoryProposal(id);
          break;
        } catch (error) {
          if (error?.code === "MEMORY_WRITE_CONFLICT" && attempt < 2) {
            setProposalMsg(`文件正在被其他任务写入，${attempt === 0 ? "0.6" : "1.2"} 秒后自动重试…`);
            await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 600 : 1200));
            continue;
          }
          throw error;
        }
      }
      setSelectedProposals((prev) => prev.filter((item) => item !== id));
      refresh();
    } catch (error) { setProposalMsg(`批准失败：${error.message}`); }
    setProposalLoading(false);
  };

  const handleRejectProposal = async (id) => {
    const reason = await askText("拒绝原因（可选）", "用户拒绝该记忆建议");
    if (reason === null || proposalLoading) return;
    setProposalLoading(true);
    setProposalMsg("");
    try {
      await rejectMemoryProposal(id, reason);
      setSelectedProposals((prev) => prev.filter((item) => item !== id));
      refresh();
    } catch (error) { setProposalMsg(`拒绝失败：${error.message}`); }
    setProposalLoading(false);
  };

  const startProposalEdit = (proposal) => {
    setEditingProposal(proposal.id);
    setProposalDraft(proposal.content || "");
    setProposalMsg("");
  };

  const saveProposalEdit = async (proposal) => {
    if (proposalLoading) return;
    setProposalLoading(true);
    setProposalMsg("");
    try {
      await editMemoryProposal(proposal.id, { content: proposalDraft, category: proposal.category });
      setEditingProposal(null);
      refresh();
    } catch (error) { setProposalMsg(`编辑失败：${error.message}`); }
    setProposalLoading(false);
  };

  const toggleProposal = (id) => {
    setSelectedProposals((prev) => prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]);
  };

  const handleMerge = async () => {
    if (selectedProposals.length < 2 || proposalLoading) return;
    setProposalLoading(true);
    setProposalMsg("");
    try {
      await mergeMemoryProposals(selectedProposals[0], selectedProposals.slice(1));
      setSelectedProposals([]);
      refresh();
    } catch (error) { setProposalMsg(`合并失败：${error.message}`); }
    setProposalLoading(false);
  };

  const loadProposalHistory = async (id) => {
    if (history?.id === id) { setHistory(null); return; }
    try { setHistory(await memoryProposalHistory(id)); } catch (error) { setProposalMsg(`历史读取失败：${error.message}`); }
  };

  return (
    <div className="memory-tab">
      {/* 记忆变更 Dock（Proma MemoryChangeDock 风格） */}
      {changes.length > 0 && (
        <div className="memory-dock">
          <div className="memory-dock-head"><Icon name="info" size={12} /> 记忆已更新</div>
          {changes.map((c) => (
            <div
              key={c.file}
              className="memory-change-item"
              role="button"
              tabIndex={0}
              onClick={() => loadFile(c.file)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                loadFile(c.file);
              }}
            >
              <Icon name="file" size={12} />
              <span className="memory-change-file">{c.file}</span>
              <button className="memory-change-dismiss" aria-label={`关闭 ${c.file} 的变更提示`} onClick={(e) => { e.stopPropagation(); dismissChange(c.file); }}>
                <Icon name="close" size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 记忆健康度：过期/未核验条目集中复核或撤回 */}
      {health && (
        <div className="memory-health">
          <div className="memory-health-head">
            <span>
              <Icon name="info" size={12} /> 记忆健康度：{health.total} 条
              {health.stale ? ` · ${health.stale} 条待复核` : " · 全部新鲜"}
              {health.expired ? ` · ${health.expired} 条已到期` : ""}
              {health.global ? ` · 全局 ${health.global} 条` : ""}
            </span>
            <button className="btn-xs" onClick={handleMigrateLayout} disabled={loading} title="把 MEMORY.md 旧条目迁到分类文件并保留索引">
              整理旧布局
            </button>
          </div>
          {entryMsg && <div className="memory-proposal-msg">{entryMsg}</div>}
          {(health.entries || []).filter((entry) => entry.stale || entry.expired).slice(0, 8).map((entry) => (
            <div className="memory-health-row" key={`${entry.file}:${entry.id}`}>
              <div className="memory-health-copy">
                <strong>{MEMORY_CATEGORY_LABELS[entry.category] || entry.category} · {entry.file}</strong>
                <span>{entry.content}</span>
                <small>
                  {entry.expired ? "已到期" : "待复核"}
                  {entry.lastVerified ? ` · 核验 ${entry.lastVerified}` : " · 未标注核验"}
                  {entry.scope ? ` · 适用 ${entry.scope}` : ""}
                </small>
              </div>
              <div className="memory-health-actions">
                <button className="btn-xs" onClick={() => handleVerifyEntry(entry)} disabled={loading}>仍有效</button>
                <button className="btn-xs" onClick={() => handleRevokeEntry(entry)} disabled={loading}>撤回</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 待沉淀卡片：长期记忆必须经过用户确认 */}
      <div className="memory-proposals">
          <div className="memory-proposals-head">
            <span><Icon name="bookmark" size={12} /> 记忆治理（{proposals.length}）</span>
            <label className="memory-all-ws">
              <input
                type="checkbox"
                checked={allWorkspaces}
                onChange={(e) => { setAllWorkspaces(e.target.checked); setSelectedProposals([]); }}
              />
              全部工作区
            </label>
            <select value={proposalStatus} onChange={(e) => { setProposalStatus(e.target.value); setSelectedProposals([]); }}>
              <option value="pending">待审核</option>
              <option value="all">全部历史</option>
              <option value="approved">已批准</option>
              <option value="rejected">已拒绝</option>
              <option value="merged">已合并</option>
              <option value="expired">已过期</option>
            </select>
          </div>
          {selectedProposals.length >= 2 && <button className="btn-xs" onClick={handleMerge} disabled={proposalLoading}>合并所选（首条为主建议）</button>}
          {proposalMsg && <div className="memory-proposal-msg">{proposalMsg}</div>}
          {proposals.length === 0 && <div className="memory-proposal-empty">当前筛选下没有记忆建议。</div>}
          {proposals.map((proposal) => (
            <div className="memory-proposal-row" key={proposal.id}>
              {proposal.status === "pending" && <input type="checkbox" checked={selectedProposals.includes(proposal.id)} onChange={() => toggleProposal(proposal.id)} title="选择合并" />}
              <div className="memory-proposal-copy">
                <strong>{proposal.section || MEMORY_CATEGORY_LABELS[proposal.category] || proposal.category} · {proposal.status === "pending" ? "待审核" : proposal.status}</strong>
                {editingProposal === proposal.id ? (
                  <textarea className="memory-proposal-edit" value={proposalDraft} onChange={(e) => setProposalDraft(e.target.value)} />
                ) : <span>{proposal.content}</span>}
                <small>来源：{proposal.source?.label || "Agent"} · Run：{proposal.runId || "无"} · v{proposal.version || 1}</small>
                {history?.id === proposal.id && <div className="memory-proposal-history">{(history.history || []).map((item) => <div key={`${item.version}-${item.action}`}><b>v{item.version} {item.action}</b><span>{item.at}</span></div>)}</div>}
              </div>
              <div className="memory-proposal-actions">
                {proposal.status === "pending" && (editingProposal === proposal.id ? <><button className="btn-xs primary" onClick={() => saveProposalEdit(proposal)} disabled={proposalLoading}>保存</button><button className="btn-xs" onClick={() => setEditingProposal(null)}>取消</button></> : <><button className="btn-xs primary" onClick={() => handleApproveProposal(proposal.id)} disabled={proposalLoading}>确认写入</button><button className="btn-xs" onClick={() => startProposalEdit(proposal)}>编辑</button><button className="btn-xs" onClick={() => handleRejectProposal(proposal.id)} disabled={proposalLoading}>拒绝</button></>)}
                <button className="btn-xs" onClick={() => loadProposalHistory(proposal.id)}>历史</button>
              </div>
            </div>
          ))}
      </div>

      {/* 工具栏 */}
      <div className="memory-toolbar">
        <button className="btn-sm" onClick={refresh}>刷新</button>
        <button className="btn-sm" onClick={handleInit} disabled={loading} title="按本项目特点创建 AGENTS.md 与 memory/MEMORY.md（已存在则不覆盖）">
          {loading ? "创建中..." : "初始化项目约定"}
        </button>
      </div>

      {/* 文件列表 + 内容区 */}
      <div className="memory-layout">
        <div className="memory-file-list">
          {files.length === 0 && <div className="empty">暂无记忆文件，点击「初始化记忆」</div>}
          {files.map((f) => (
            <div
              key={f.rel}
              className={`memory-file-item ${active === f.rel ? "active" : ""}`}
              onClick={() => loadFile(f.rel)}
            >
              <Icon name="file" size={12} />
              <span className="memory-file-name">{f.rel}</span>
              <span className="memory-file-size">{(f.size / 1024).toFixed(1)}k</span>
            </div>
          ))}
        </div>
        {active && (
          <div className="memory-editor">
            <div className="memory-editor-head">
              <span className="memory-editor-name">{active}</span>
              <div className="memory-editor-actions">
                <button className={`btn-xs ${editing ? "active" : ""}`} onClick={() => setEditing(!editing)}>
                  {editing ? "预览" : "编辑"}
                </button>
                {dirty && <button className="btn-xs" onClick={saveFile}>保存</button>}
              </div>
            </div>
            <textarea
              className="memory-textarea"
              value={content}
              readOnly={!editing}
              onChange={(e) => { setContent(e.target.value); setDirty(true); }}
              placeholder="在此编辑记忆文件..."
            />
          </div>
        )}
      </div>
    </div>
  );
}
