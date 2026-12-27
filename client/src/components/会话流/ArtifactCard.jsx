import React, { useEffect, useMemo, useState } from "react";
import Icon from "../Icon.jsx";
import 文件类型图标 from "../文件类型图标.jsx";
import ContextMenu from "../ContextMenu.jsx";
import { buildArtifactIndex, artifactExt, absoluteArtifactPath } from "../../产物类型.js";
import { buildDocUrls, makeFileIdentity } from "../../文件地址.js";
import { 用系统打开, 在文件夹中显示 } from "../../平台/外部打开.js";
import { 读取可用应用, 用指定应用打开, 另存为 } from "../../产物打开.js";
import { notifySuccess, notifyError } from "../Feedback.jsx";

/** 首屏只列主要交付物；其余折叠成一行明细（计划 2026-11-11-011）。 */
const PRIMARY_LIMIT = 3;

/** 主要交付物排序：交付优先 → 文档类优先 → 保持原有顺序。 */
const KIND_RANK = { doc: 0, sheet: 1, slides: 2, pdf: 3, html: 4, md: 5, code: 6, image: 7, map: 8, archive: 9, text: 10, other: 11 };

function rankArtifacts(list = []) {
  return list
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const deliverable = Number(Boolean(b.item.deliverable)) - Number(Boolean(a.item.deliverable));
      if (deliverable) return deliverable;
      const kind = (KIND_RANK[a.item.kind] ?? KIND_RANK.other) - (KIND_RANK[b.item.kind] ?? KIND_RANK.other);
      if (kind) return kind;
      return a.index - b.index;
    })
    .map(({ item }) => item);
}

/** 可用应用只读列表：全进程取一次（服务端本身也有 60s 缓存），避免每张产物卡各发一次请求。 */
let openersPromise = null;
function loadOpeners() {
  if (!openersPromise) openersPromise = 读取可用应用();
  return openersPromise;
}

/**
 * 本轮产物卡（计划 2026-11-11-011 重做；2026-12-11-001 阶段 B 加打开菜单与右键）。
 *
 * 与原实现的差别：
 *   1. 默认只列 3 条**主要交付物**，其余折叠成「还有 N 个文件」一行——折叠行在滚动容器之外，
 *      不再被 320px 内部滚动裁掉（旧实现 MAX_VISIBLE_FILES=8 且折叠按钮会被滚出视野）。
 *   2. 每条产物提供**常驻打开方式**：内置预览 / 系统默认程序 / 在文件夹中显示，
 *      全是图标按钮，不产生任何向下浮层。
 *   3. 头部把口径写成「本轮产物 N 个文件 · 主要交付 X · 待确认 Y」。
 *   4. 阶段 B：新增箭头菜单与右键（同一套菜单）：推荐应用（自动检测）→ 系统默认 → 资源管理器
 *      → 另存为… → 复制绝对 / 相对路径；原有三个图标按钮保留不变。
 */
export default function ArtifactCard({ products = [], onOpenFile = null, onOpenPanel = null, onNotice = null, onOpenChanges = null, workspace = "" }) {
  const [expanded, setExpanded] = useState(false);
  const [menu, setMenu] = useState(null); // { x, y, item }
  const [openers, setOpeners] = useState([]);
  const list = useMemo(() => buildArtifactIndex(products).list, [products]);
  const sorted = useMemo(() => rankArtifacts(list), [list]);
  useEffect(() => {
    let alive = true;
    loadOpeners().then((apps) => { if (alive) setOpeners(apps); });
    return () => { alive = false; };
  }, []);
  if (!sorted.length) return null;

  const visible = expanded ? sorted : sorted.slice(0, PRIMARY_LIMIT);
  const hidden = Math.max(0, sorted.length - PRIMARY_LIMIT);
  const deliverableCount = sorted.filter((item) => item.deliverable).length;
  const provisionalCount = sorted.filter((item) => !item.confirmed).length;

  // 历史会话的产物必须按该轮工作区拼绝对路径；工作区根缺失时回退相对路径（服务端按 cwd 解析）。
  const absoluteOf = (item) => absoluteArtifactPath(workspace, item.path) || item.path;
  const rawUrlOf = (item) => buildDocUrls(makeFileIdentity({ workspaceId: workspace, cwd: workspace, relativePath: item.path })).raw;

  const openExternally = async (item) => {
    const result = await 用系统打开(absoluteOf(item), workspace);
    if (!result.ok) onNotice?.(`无法用系统应用打开 ${item.name || item.path}：${result.error || "未知原因"}`);
    else notifySuccess(`已用系统默认应用打开 ${item.name || item.path}`);
  };
  const revealItem = async (item) => {
    const result = await 在文件夹中显示(absoluteOf(item), workspace);
    if (!result.ok) onNotice?.(`无法在文件夹中显示 ${item.name || item.path}：${result.error || "未知原因"}`);
    else notifySuccess(`已在资源管理器中定位 ${item.name || item.path}`);
  };
  const openWith = async (item, appId, label) => {
    const result = await 用指定应用打开(absoluteOf(item), appId, workspace);
    if (result.ok) notifySuccess(`已用 ${label} 打开 ${item.name || item.path}`);
    else notifyError(`无法用 ${label} 打开 ${item.name || item.path}：${result.error || "未知原因"}`);
  };
  const saveAs = async (item) => {
    const result = await 另存为(absoluteOf(item), { suggestedName: item.name, cwd: workspace, rawUrl: rawUrlOf(item) });
    if (result.canceled) return;
    if (result.ok) notifySuccess(result.savedTo ? `已另存到 ${result.savedTo}` : `已另存 ${item.name || item.path}`);
    else notifyError(`另存失败：${result.error || "未知原因"}`);
  };
  const copyPath = async (value, label) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      notifySuccess(`已复制${label}`);
    } catch (error) {
      notifyError(`复制${label}失败：${error?.message || error}`);
    }
  };

  const buildMenuItems = (item) => {
    const ext = artifactExt(item.path);
    const recommended = openers.filter((app) => (app.extensions || []).includes(ext));
    const absolute = absoluteArtifactPath(workspace, item.path);
    const items = [];
    if (recommended.length) {
      items.push({ header: true, label: "推荐打开方式" });
      for (const app of recommended) {
        items.push({ icon: "externalLink", label: app.label, onClick: () => { void openWith(item, app.id, app.label); } });
      }
      items.push({ separator: true });
    }
    items.push(
      { icon: "externalLink", label: "用系统默认应用打开", onClick: () => { void openExternally(item); } },
      { icon: "folderOpen", label: "在资源管理器中显示", onClick: () => { void revealItem(item); } },
      { icon: "download", label: "另存为…", onClick: () => { void saveAs(item); } },
      { separator: true },
      { icon: "copy", label: "复制绝对路径", disabled: !absolute, onClick: () => { void copyPath(absolute, "绝对路径"); } },
      { icon: "copy", label: "复制相对路径", onClick: () => { void copyPath(item.path, "相对路径"); } },
    );
    return items;
  };

  return (
    <div className="ac-card">
      <div className="ac-head">
        <span className="ac-title">
          <Icon name="flow" size={13} />
          本轮产物
          <span className="ac-meta">{sorted.length} 个文件</span>
          {deliverableCount > 0 && <span className="ac-chip deliverable">主要交付 {deliverableCount}</span>}
          {provisionalCount > 0 && <span className="ac-chip provisional">待确认 {provisionalCount}</span>}
        </span>
        {onOpenChanges && (
          <button type="button" className="product-cards-link ac-changes-link" onClick={() => onOpenChanges()} title="查看本轮文件改动与逐文件 diff">
            查看 diff
          </button>
        )}
        {onOpenPanel && (
          <button type="button" className="product-cards-link" onClick={() => onOpenPanel()} title="在右侧「产物」面板查看版本与固定">
            在产物面板查看
          </button>
        )}
      </div>
      <div className="product-cards ac-files">
        {visible.map((item) => (
          <div
            className={`product-card${item.deliverable ? " deliverable" : ""}${item.confirmed ? "" : " provisional"}`}
            key={item.path}
            onContextMenu={(event) => {
              event.preventDefault();
              setMenu({ x: event.clientX, y: event.clientY, item });
            }}
          >
            <button type="button" className="product-card-main" onClick={() => onOpenFile?.(item.path)} title={`${item.path}\n点击在内置预览中打开`}>
              <span className="product-card-icon"><文件类型图标 file={item.path} size={18} /></span>
              <span className="product-card-meta">
                <strong>{item.name}</strong>
                <small>{item.typeLabel}{item.sizeText ? ` · ${item.sizeText}` : ""}</small>
              </span>
              {item.deliverable && <span className="product-card-badge">交付</span>}
              {!item.confirmed && (
                <span
                  className="product-card-badge provisional"
                  title="本轮没有把该文件写进台账（bash / officecli 写文件不回报路径），按「本轮确有写入 + 文件在运行窗口内变化」归属到本轮；若同一工作区有并行运行，也可能来自它"
                >待确认</span>
              )}
            </button>
            <span className="product-card-actions">
              <button type="button" className="product-card-open" onClick={() => onOpenFile?.(item.path)} title={`在内置预览中打开 ${item.path}`}>
                打开
              </button>
              <button
                type="button"
                className="product-card-iconbtn"
                onClick={() => openExternally(item)}
                aria-label={`用系统默认应用打开 ${item.name || item.path}`}
                title="用系统默认应用打开"
              >
                <Icon name="externalLink" size={13} />
              </button>
              <button
                type="button"
                className="product-card-iconbtn"
                onClick={() => revealItem(item)}
                aria-label={`在文件夹中显示 ${item.name || item.path}`}
                title="在文件夹中显示"
              >
                <Icon name="folderOpen" size={13} />
              </button>
              <button
                type="button"
                className="product-card-iconbtn"
                aria-haspopup="menu"
                aria-expanded={menu?.item?.path === item.path}
                aria-label={`更多打开方式：${item.name || item.path}`}
                title="更多打开方式（推荐应用 / 另存为 / 复制路径）；也可右键"
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setMenu({ x: Math.max(8, rect.right - 200), y: rect.bottom + 4, item });
                }}
              >
                <Icon name="chevronDown" size={13} />
              </button>
            </span>
          </div>
        ))}
      </div>
      {hidden > 0 && (
        <button
          type="button"
          className="ac-more"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          title={expanded ? "收起其余产物" : "展开其余产物"}
        >
          <Icon name={expanded ? "chevronDown" : "chevronRight"} size={12} />
          {expanded ? "收起其余文件" : `还有 ${hidden} 个文件`}
          <small>{expanded ? "只看主要交付" : "其余产物与线索"}</small>
        </button>
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={buildMenuItems(menu.item)}
          onClose={() => setMenu(null)}
          autoFocus
        />
      )}
    </div>
  );
}
