import { useEffect, useRef, useState } from "react";
import { readCodeFontSize } from "../界面排版.js";
import { EditorState, Compartment, Transaction } from "@codemirror/state";
import {
  EditorView,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  keymap,
} from "@codemirror/view";
import { HighlightStyle, LanguageDescription, LanguageSupport, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { defaultKeymap, history, historyKeymap, undo, redo, undoDepth, redoDepth } from "@codemirror/commands";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { tags } from "@lezer/highlight";
import Icon from "./Icon.jsx";
import 提示气泡 from "./提示气泡.jsx";
import { computeMarkdownFormat } from "../markdown格式化.js";

/**
 * 只读源码查看器（类 VSCode 的基础体验）。
 *
 * - CodeMirror 6：行号、语法高亮、搜索（Ctrl/Cmd+F）、选区、复制；
 * - 只读：不执行、不保存，不提供终端；
 * - 语言按需加载：仅内置核心语言集（见下方 languages），其余代码文件回退纯文本；
 *   收窄语言清单是为通过 JS 体积门禁（@codemirror/language-data 全量引入约 1.2MB 懒加载分片）；
 * - 颜色全部走 --code-* 令牌，跟随明暗主题。
 */
function legacy(parser) {
  return new LanguageSupport(StreamLanguage.define(parser));
}
function sql(dialectName) {
  return import("@codemirror/lang-sql").then((m) => m.sql({ dialect: m[dialectName] }));
}
// 核心语言集（PRD 源码预览验收口径）：js/ts/jsx/tsx、python、json、css、html、xml、yaml、sql、shell、markdown
const languages = [
  LanguageDescription.of({ name: "JavaScript", alias: ["ecmascript", "js", "node"], extensions: ["js", "mjs", "cjs"], load() { return import("@codemirror/lang-javascript").then((m) => m.javascript()); } }),
  LanguageDescription.of({ name: "JSX", extensions: ["jsx"], load() { return import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true })); } }),
  LanguageDescription.of({ name: "TSX", extensions: ["tsx"], load() { return import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true, typescript: true })); } }),
  LanguageDescription.of({ name: "TypeScript", alias: ["ts"], extensions: ["ts", "mts", "cts"], load() { return import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })); } }),
  LanguageDescription.of({ name: "Python", alias: ["py"], extensions: ["py", "pyw"], load() { return import("@codemirror/lang-python").then((m) => m.python()); } }),
  LanguageDescription.of({ name: "JSON", alias: ["json5"], extensions: ["json", "map"], load() { return import("@codemirror/lang-json").then((m) => m.json()); } }),
  LanguageDescription.of({ name: "CSS", extensions: ["css"], load() { return import("@codemirror/lang-css").then((m) => m.css()); } }),
  LanguageDescription.of({ name: "HTML", alias: ["xhtml"], extensions: ["html", "htm"], load() { return import("@codemirror/lang-html").then((m) => m.html()); } }),
  LanguageDescription.of({ name: "XML", alias: ["rss", "wsdl", "xsd"], extensions: ["xml", "xsl", "xsd", "svg"], load() { return import("@codemirror/lang-xml").then((m) => m.xml()); } }),
  LanguageDescription.of({ name: "YAML", alias: ["yml"], extensions: ["yaml", "yml"], load() { return import("@codemirror/lang-yaml").then((m) => m.yaml()); } }),
  LanguageDescription.of({ name: "SQL", extensions: ["sql"], load() { return sql("StandardSQL"); } }),
  LanguageDescription.of({ name: "Markdown", extensions: ["md", "markdown"], load() { return import("@codemirror/lang-markdown").then((m) => m.markdown()); } }),
  LanguageDescription.of({ name: "Shell", alias: ["bash", "sh", "zsh"], extensions: ["sh", "bash"], load() { return import("@codemirror/legacy-modes/mode/shell").then((m) => legacy(m.shell)); } }),
];
const appHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.controlKeyword], color: "var(--code-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--code-string)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--code-comment)", fontStyle: "italic" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--code-number)" },
  { tag: [tags.function(tags.variableName), tags.labelName], color: "var(--code-function)" },
  { tag: [tags.typeName, tags.className, tags.definition(tags.typeName)], color: "var(--code-type)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--code-attr)" },
  { tag: [tags.tagName, tags.angleBracket], color: "var(--code-tag)" },
  { tag: [tags.heading], color: "var(--accent)", fontWeight: "700" },
  { tag: [tags.link, tags.url], color: "var(--code-string)", textDecoration: "underline" },
]);

const appTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "var(--code-font-size, 12.5px)", color: "var(--text)", backgroundColor: "transparent" },
  ".cm-scroller": { overflow: "auto", fontFamily: 'ui-monospace, "Cascadia Code", "Source Code Pro", Menlo, Consolas, monospace' },
  ".cm-content": { padding: "12px 0", lineHeight: "1.65", caretColor: "var(--accent)" },
  ".cm-gutters": { backgroundColor: "transparent", color: "var(--dim)", border: "none", paddingRight: "4px" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 10px", minWidth: "32px" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 7%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--muted)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { backgroundColor: "color-mix(in srgb, var(--accent) 24%, transparent)" },
  ".cm-cursor": { borderLeftColor: "var(--accent)" },
  "&.cm-focused": { outline: "none" },
  ".cm-panels": { backgroundColor: "var(--panel2-bg)", color: "var(--text)", borderColor: "var(--border)" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--warning) 28%, transparent)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--accent) 35%, transparent)" },
});

function languageDescription(language) {
  const key = String(language || "").toLowerCase();
  if (!key || key === "text") return null;
  return languages.find((item) => item.name.toLowerCase() === key || (item.alias || []).some((alias) => String(alias).toLowerCase() === key)) || null;
}

/** 可编辑性扩展（默认只读；editable=true 时开启编辑并允许 CodeMirror 处理文本输入）。 */
export function editableExtensions(editable) {
  return [
    EditorState.readOnly.of(!editable),
    EditorView.editable.of(editable),
  ];
}

export default function CodeViewer({
  content = "",
  language = "text",
  fileName = "",
  truncated = false,
  editable = false,
  onChange = null,
  onSave = null,
  initialState = null,
  onStateChange = null,
  truncatedLabel = "",
}) {
  const hostRef = useRef(null);
  const viewRef = useRef(null);
  const wrapCompartment = useRef(new Compartment());
  const editableCompartment = useRef(new Compartment());
  const callbacksRef = useRef({ editable, onChange, onSave, onStateChange });
  callbacksRef.current = { editable, onChange, onSave, onStateChange };
  const suppressChangeRef = useRef(false);
  const lastLocalTextRef = useRef(null);
  const wrapRef = useRef(false);
  const initialContentRef = useRef(String(content || ""));
  const [ready, setReady] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [fontSize, setFontSize] = useState(() => readCodeFontSize());
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [histState, setHistState] = useState({ canUndo: false, canRedo: false });
  const showMdFormat = Boolean(editable && language === "markdown");
  const mdFormatRef = useRef(showMdFormat);
  mdFormatRef.current = showMdFormat;

  useEffect(() => {
    let cancelled = false;
    let view = null;
    setReady(false);
    setError("");
    const reusable = initialState && initialState.doc?.toString?.() === initialContentRef.current ? initialState : null;
    (async () => {
      let state = reusable;
      if (!state) {
        const extensions = [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          drawSelection(),
          dropCursor(),
          rectangularSelection(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          history(),
          search({ top: true }),
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                const cb = callbacksRef.current;
                if (!cb.editable || typeof cb.onSave !== "function") return false;
                cb.onSave();
                return true;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
          ]),
          editableCompartment.current.of(editableExtensions(callbacksRef.current.editable)),
          appTheme,
          syntaxHighlighting(appHighlight),
          wrapCompartment.current.of(wrapRef.current ? EditorView.lineWrapping : []),
          EditorView.updateListener.of((update) => {
            if (mdFormatRef.current) {
              const canUndo = undoDepth(update.state) > 0;
              const canRedo = redoDepth(update.state) > 0;
              setHistState((prev) => (prev.canUndo === canUndo && prev.canRedo === canRedo ? prev : { canUndo, canRedo }));
            }
            if (!update.docChanged || suppressChangeRef.current) return;
            const text = update.state.doc.toString();
            lastLocalTextRef.current = text;
            callbacksRef.current.onChange?.(text);
          }),
        ];
        const description = languageDescription(language);
        if (description) {
          try {
            const support = await description.load();
            if (!cancelled) extensions.push(support);
          } catch {
            // 语言包加载失败不影响纯文本查看
          }
        }
        if (cancelled || !hostRef.current) return;
        state = EditorState.create({ doc: initialContentRef.current, extensions });
      }
      if (cancelled || !hostRef.current) return;
      try {
        view = new EditorView({ state, parent: hostRef.current });
        viewRef.current = view;
        lastLocalTextRef.current = view.state.doc.toString();
        setReady(true);
      } catch (loadError) {
        setError(String(loadError?.message || loadError).slice(0, 200));
      }
    })();
    return () => {
      cancelled = true;
      try {
        if (view) {
          callbacksRef.current.onStateChange?.(view.state);
          view.destroy();
        }
      } catch {}
      if (viewRef.current === view) viewRef.current = null;
    };
  }, [language]);

  // 外部基线/显示文本变化时做不进入撤销栈的增量替换（不触发 dirty 回调）；本地输入回声忽略
  useEffect(() => {
    const view = viewRef.current;
    if (!ready || !view) return;
    const next = String(content || "");
    if (next === view.state.doc.toString() || next === lastLocalTextRef.current) return;
    suppressChangeRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: next },
        annotations: Transaction.addToHistory.of(false),
      });
      lastLocalTextRef.current = next;
    } catch {} finally {
      suppressChangeRef.current = false;
    }
  }, [content, ready]);

  useEffect(() => {
    const view = viewRef.current;
    if (!ready || !view) return;
    try {
      view.dispatch({ effects: editableCompartment.current.reconfigure(editableExtensions(editable)) });
    } catch {}
  }, [editable, ready]);

  useEffect(() => {
    const view = viewRef.current;
    if (!ready || !view) return;
    wrapRef.current = wrap;
    try {
      view.dispatch({ effects: wrapCompartment.current.reconfigure(wrap ? EditorView.lineWrapping : []) });
    } catch {}
  }, [wrap, ready]);

  useEffect(() => {
    const view = viewRef.current;
    if (!ready || !view || !showMdFormat) return;
    setHistState({ canUndo: undoDepth(view.state) > 0, canRedo: redoDepth(view.state) > 0 });
  }, [showMdFormat, ready]);

  const preventButtonBlur = (event) => event.preventDefault();

  const runMarkdownFormat = (kind) => {
    const view = viewRef.current;
    if (!view || !editable) return;
    const { from, to } = view.state.selection.main;
    const result = computeMarkdownFormat(view.state.doc.toString(), from, to, kind);
    if (!result) return;
    view.dispatch({ changes: result.changes, selection: { anchor: result.selection.from, head: result.selection.to }, scrollIntoView: true });
    view.focus();
  };

  const runHistory = (command) => {
    const view = viewRef.current;
    if (!view || !editable) return;
    if (command === "undo") undo(view);
    else redo(view);
    view.focus();
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(viewRef.current?.state.doc.toString() ?? String(content || ""));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="code-viewer" style={{ "--code-font-size": `${fontSize}px` }}>
      <div className="code-viewer-toolbar">
        {showMdFormat ? (
          <div className="md-format-bar" role="toolbar" aria-label="Markdown 格式">
            <提示气泡 label="撤销 (Ctrl+Z)" placement="bottom">
              <button type="button" className="md-fmt-btn" aria-label="撤销" data-md-action="undo" disabled={!ready || !histState.canUndo} onMouseDown={preventButtonBlur} onClick={() => runHistory("undo")}><Icon name="undo" size={14} /></button>
            </提示气泡>
            <提示气泡 label="重做 (Ctrl+Shift+Z)" placement="bottom">
              <button type="button" className="md-fmt-btn" aria-label="重做" data-md-action="redo" disabled={!ready || !histState.canRedo} onMouseDown={preventButtonBlur} onClick={() => runHistory("redo")}><Icon name="redo" size={14} /></button>
            </提示气泡>
            <span className="md-fmt-sep" />
            <select
              className="md-fmt-select"
              aria-label="标题格式"
              defaultValue=""
              onChange={(e) => { const value = e.target.value; e.target.value = ""; if (value) runMarkdownFormat(value); }}
            >
              <option value="" disabled>H</option>
              <option value="p">正文</option>
              <option value="h1">H1</option>
              <option value="h2">H2</option>
              <option value="h3">H3</option>
            </select>
            <span className="md-fmt-sep" />
            <提示气泡 label="加粗" placement="bottom">
              <button type="button" className="md-fmt-btn" aria-label="加粗" data-md-kind="bold" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("bold")}><Icon name="bold" size={14} /></button>
            </提示气泡>
            <提示气泡 label="斜体" placement="bottom">
              <button type="button" className="md-fmt-btn" aria-label="斜体" data-md-kind="italic" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("italic")}><Icon name="italic" size={14} /></button>
            </提示气泡>
            <提示气泡 label="删除线" placement="bottom">
              <button type="button" className="md-fmt-btn" aria-label="删除线" data-md-kind="strike" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("strike")}><Icon name="strikethrough" size={14} /></button>
            </提示气泡>
            <提示气泡 label="行内代码" placement="bottom">
              <button type="button" className="md-fmt-btn md-fmt-opt-code" aria-label="行内代码" data-md-kind="code" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("code")}><Icon name="code" size={14} /></button>
            </提示气泡>
            <span className="md-fmt-sep" />
            <提示气泡 label="引用" placement="bottom">
              <button type="button" className="md-fmt-btn md-fmt-opt-quote" aria-label="引用" data-md-kind="quote" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("quote")}><Icon name="quote" size={14} /></button>
            </提示气泡>
            <提示气泡 label="无序列表" placement="bottom">
              <button type="button" className="md-fmt-btn md-fmt-opt-ul" aria-label="无序列表" data-md-kind="ul" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("ul")}><Icon name="list" size={14} /></button>
            </提示气泡>
            <提示气泡 label="有序列表" placement="bottom">
              <button type="button" className="md-fmt-btn md-fmt-opt-ol" aria-label="有序列表" data-md-kind="ol" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("ol")}><Icon name="listNumbers" size={14} /></button>
            </提示气泡>
            <span className="md-fmt-sep md-fmt-optional-sep" />
            <span className="md-fmt-optional md-fmt-subgroup">
              <提示气泡 label="链接" placement="bottom">
                <button type="button" className="md-fmt-btn" aria-label="链接" data-md-kind="link" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("link")}><Icon name="link" size={14} /></button>
              </提示气泡>
              <提示气泡 label="图片" placement="bottom">
                <button type="button" className="md-fmt-btn" aria-label="图片" data-md-kind="image" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("image")}><Icon name="image" size={14} /></button>
              </提示气泡>
              <提示气泡 label="分割线" placement="bottom">
                <button type="button" className="md-fmt-btn" aria-label="分割线" data-md-kind="hr" disabled={!ready} onMouseDown={preventButtonBlur} onClick={() => runMarkdownFormat("hr")}><Icon name="hr" size={14} /></button>
              </提示气泡>
            </span>
          </div>
        ) : (
          <>
            <span className="code-viewer-title" title={fileName}>{fileName || "源码"}</span>
            {language && language !== "text" ? <span className="code-viewer-lang">{language}</span> : null}
            {editable ? <span className="code-viewer-lang">可编辑 · Ctrl+S 保存</span> : null}
          </>
        )}
        {truncated ? <span className="code-viewer-notice" title={truncatedLabel || "文件超过预览上限，仅显示部分内容"}>已截断</span> : null}
        <span className="code-viewer-actions">
          {showMdFormat ? (
            <>
              <提示气泡 label={copied ? "已复制" : "复制全文"} placement="bottom">
                <button type="button" className="btn-xs" aria-label="复制全文" onClick={copy}><Icon name={copied ? "check" : "copy"} size={12} /></button>
              </提示气泡>
              <提示气泡 label="自动换行" placement="bottom">
                <button type="button" className={`btn-xs ${wrap ? "active" : ""}`} aria-label="自动换行" onClick={() => setWrap((value) => !value)}><Icon name="wrap" size={12} /></button>
              </提示气泡>
            </>
          ) : (
            <>
              <button type="button" className="btn-xs" onClick={copy} title="复制全文">
                <Icon name={copied ? "check" : "copy"} size={12} /> {copied ? "已复制" : "复制"}
              </button>
              <button type="button" className={`btn-xs ${wrap ? "active" : ""}`} onClick={() => setWrap((value) => !value)} title="自动换行">
                <Icon name="wrap" size={12} /> 换行
              </button>
            </>
          )}
          <button type="button" className={`btn-xs ${showMdFormat ? "md-code-font-btn" : ""}`} onClick={() => setFontSize((value) => Math.max(11, value - 1))} title="减小字号">A−</button>
          <button type="button" className={`btn-xs ${showMdFormat ? "md-code-font-btn" : ""}`} onClick={() => setFontSize((value) => Math.min(18, value + 1))} title="增大字号">A+</button>
        </span>
      </div>
      {error ? <div className="code-viewer-error">源码渲染失败：{error}</div> : null}
      {!ready && !error ? <div className="code-viewer-loading" role="status">正在加载源码…</div> : null}
      <div className="code-viewer-host" ref={hostRef} />
    </div>
  );
}
