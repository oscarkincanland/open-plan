/**
 * 会话级右侧预览记忆（2026-12-08）。
 *
 * 背景：`oaw_canvas_v2` 按「工作区」保存画布标签，同一工作区的所有会话共用一份
 * 文档预览标签；切回某个会话时，用户之前打开的预览不会跟着回来。刷新后也只按
 * 工作区恢复，可能打开的是另一个会话的预览。
 *
 * 这里只负责「每个会话打开了哪些文档预览 + 当前激活哪一个」：
 *   - 只存文档标签身份（工作区相对路径），不存正文、不存 dirty 内容；
 *   - 产物/改动/浏览器等工作区级单例标签仍由 `画布状态.js` 按工作区管理；
 *   - 纯 localStorage + 纯函数，Node 可直接测试；读取失败一律回退空快照。
 *
 * 键：会话 id 优先（会话持久文件 id）；新会话尚未拿到 id 时用 thread id。
 */

const SESSION_CANVAS_KEY = "oaw_session_canvas_v1";
const MAX_DOCS = 8;
const MAX_SESSIONS = 60;

export function sessionDocKey(sessionId = "", threadId = "") {
  return String(sessionId || threadId || "").trim();
}

function readAll() {
  try {
    const raw = JSON.parse(localStorage.getItem(SESSION_CANVAS_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeAll(all) {
  try { localStorage.setItem(SESSION_CANVAS_KEY, JSON.stringify(all)); } catch {}
}

function normalizeName(value) {
  const text = String(value || "").replace(/\\/g, "/").trim();
  // 预览只接受工作区相对路径；绝对路径/上跳路径不写入记忆，避免跨工作区误开。
  if (!text || /^[A-Za-z]:/.test(text) || text.split("/").includes("..")) return "";
  return text.replace(/^\/+/, "");
}

/**
 * 保存一个会话的文档预览快照。
 * @param {string} sessionKey
 * @param {{tabs?:Array, activeId?:string}} state 直接传 App 的 canvasTabs/activeId
 */
export function saveSessionDocs(sessionKey = "", { tabs = [], activeId = "" } = {}) {
  const key = String(sessionKey || "").trim();
  if (!key) return;
  const docs = (Array.isArray(tabs) ? tabs : [])
    .filter((tab) => tab?.kind === "doc")
    .map((tab) => {
      const name = normalizeName(tab.payload?.name || tab.payload?.relativePath || tab.docId || tab.title);
      if (!name) return null;
      return {
        name,
        title: String(tab.title || tab.payload?.name || name),
        tabId: String(tab.id || ""),
      };
    })
    .filter(Boolean)
    .slice(-MAX_DOCS);
  const all = readAll();
  if (!docs.length) {
    if (!(key in all)) return;
    delete all[key];
    writeAll(all);
    return;
  }
  const keepActive = docs.some((doc) => doc.tabId === activeId) ? String(activeId) : "";
  all[key] = { docs, activeId: keepActive, savedAt: Date.now() };
  // 只保留最近 60 个会话，防 localStorage 无限增长。
  const entries = Object.entries(all).sort((a, b) => Number(b[1]?.savedAt || 0) - Number(a[1]?.savedAt || 0));
  if (entries.length > MAX_SESSIONS) writeAll(Object.fromEntries(entries.slice(0, MAX_SESSIONS)));
  else writeAll(all);
}

/**
 * 读取一个会话的文档预览快照。
 * @returns {{docs:Array<{name:string,title:string,tabId:string}>, activeId:string}}
 */
export function loadSessionDocs(sessionKey = "") {
  const key = String(sessionKey || "").trim();
  if (!key) return { docs: [], activeId: "" };
  const entry = readAll()[key];
  const docs = (Array.isArray(entry?.docs) ? entry.docs : [])
    .map((doc) => {
      const name = normalizeName(doc?.name);
      if (!name) return null;
      return { name, title: String(doc?.title || name), tabId: String(doc?.tabId || "") };
    })
    .filter(Boolean)
    .slice(0, MAX_DOCS);
  const activeId = docs.some((doc) => doc.tabId === entry?.activeId) ? String(entry.activeId) : "";
  return { docs, activeId };
}

/** 清除一个会话的预览记忆（会话删除/归档时调用）。 */
export function clearSessionDocs(sessionKey = "") {
  const key = String(sessionKey || "").trim();
  if (!key) return;
  const all = readAll();
  if (!(key in all)) return;
  delete all[key];
  writeAll(all);
}

/** 把一个会话的预览记忆复制到另一个键（新会话拿到 sessionId 时迁移草稿键）。 */
export function copySessionDocs(fromKey = "", toKey = "") {
  const from = String(fromKey || "").trim();
  const to = String(toKey || "").trim();
  if (!from || !to || from === to) return false;
  const saved = loadSessionDocs(from);
  if (!saved.docs.length) return false;
  const tabs = saved.docs.map((doc) => ({
    kind: "doc",
    id: doc.tabId || `doc:${doc.name}`,
    docId: String(doc.tabId || "").replace(/^doc:/, ""),
    title: doc.title,
    payload: { name: doc.name },
  }));
  saveSessionDocs(to, { tabs, activeId: saved.activeId });
  return true;
}
