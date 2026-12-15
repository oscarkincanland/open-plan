/**
 * 内置浏览器导航页（2026-12-13）。
 *
 * 为什么是服务端内联 HTML：内置浏览器跑在独立 Chrome profile 里，不共享主界面
 * Cookie；导航页是纯静态搜索页，不能依赖 /api 鉴权，也不引入外部资源。
 * 路由 GET /browser-home 公开（非 /api），只返回本文件内容。
 *
 * 页面能力：
 *   - 搜索框 + 引擎切换（百度默认 / 必应 / Google / 搜狗 / 360），选择记 localStorage；
 *   - 快捷入口（百度 / 必应 / 知乎 / GitHub / 示例页）；
 *   - 跟随 prefers-color-scheme；窄面板自适应；无外部字体/图片/脚本。
 */
export const BROWSER_HOME_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>新标签页 · Open Plan 浏览器</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --panel: #ffffff;
  --text: #1c2024;
  --muted: #5f6b76;
  --border: #e3e7eb;
  --accent: #3b7a2f;
  --accent-soft: rgba(59, 122, 47, .12);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14171a;
    --panel: #1d2126;
    --text: #eef2f5;
    --muted: #98a4b0;
    --border: #2d343b;
    --accent: #8fd07a;
    --accent-soft: rgba(143, 208, 122, .16);
  }
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 14px/1.6 system-ui, "Segoe UI", "Microsoft YaHei", sans-serif;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: clamp(28px, 10vh, 110px) 20px 40px;
}
main { width: min(720px, 100%); }
.brand { display: flex; align-items: center; gap: 10px; margin-bottom: 22px; }
.logo {
  width: 34px; height: 34px; border-radius: 10px;
  background: var(--accent-soft); color: var(--accent);
  display: grid; place-items: center; font-weight: 700; font-size: 13px;
}
h1 { font-size: 16px; margin: 0; font-weight: 650; }
.brand small { display: block; color: var(--muted); font-size: 12px; font-weight: 400; }
form {
  display: flex; gap: 8px; align-items: center;
  background: var(--panel); border: 1px solid var(--border); border-radius: 14px;
  padding: 8px 8px 8px 14px; box-shadow: 0 8px 30px rgba(0, 0, 0, .06);
}
input {
  flex: 1; min-width: 0; border: 0; outline: 0; background: transparent;
  color: var(--text); font: inherit; font-size: 15px;
}
input::placeholder { color: var(--muted); }
form button {
  flex: 0 0 auto; border: 0; border-radius: 10px; padding: 8px 16px;
  background: var(--accent); color: #17200f; font: inherit; font-weight: 600; cursor: pointer;
}
form button:hover { filter: brightness(1.05); }
.engines { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 26px; }
.engines button {
  border: 1px solid var(--border); background: var(--panel); color: var(--muted);
  border-radius: 999px; padding: 5px 12px; font: inherit; font-size: 12px; cursor: pointer;
}
.engines button:hover { color: var(--text); }
.engines button.active {
  color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, var(--border));
  background: var(--accent-soft);
}
.links { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 8px; }
a.link {
  display: flex; align-items: center; gap: 8px; padding: 10px 12px;
  border: 1px solid var(--border); border-radius: 10px; background: var(--panel);
  color: var(--text); text-decoration: none; font-size: 13px;
}
a.link:hover { border-color: color-mix(in srgb, var(--accent) 40%, var(--border)); background: var(--accent-soft); }
.tip { margin-top: 18px; color: var(--muted); font-size: 12px; }
@media (max-width: 420px) {
  body { padding-top: 32px; }
  form { flex-wrap: wrap; }
  form button { width: 100%; }
}
</style>
</head>
<body>
<main>
  <div class="brand">
    <div class="logo">OP</div>
    <h1>Open Plan 浏览器<small>搜索或打开一个网站</small></h1>
  </div>
  <form id="search-form">
    <input id="q" autofocus autocomplete="off" spellcheck="false" placeholder="搜索内容，或输入网址后回车">
    <button type="submit">搜索</button>
  </form>
  <div class="engines" id="engines" aria-label="搜索引擎"></div>
  <nav class="links" aria-label="快捷入口">
    <a class="link" href="https://www.baidu.com">百度</a>
    <a class="link" href="https://cn.bing.com">必应</a>
    <a class="link" href="https://www.zhihu.com">知乎</a>
    <a class="link" href="https://github.com">GitHub</a>
    <a class="link" href="https://example.com">示例页</a>
  </nav>
  <p class="tip">提示：地址栏也可以直接输入网址或搜索词。</p>
</main>
<script>
(() => {
  const engines = [
    { id: "baidu", name: "百度", url: "https://www.baidu.com/s?wd=" },
    { id: "bing", name: "必应", url: "https://cn.bing.com/search?q=" },
    { id: "google", name: "Google", url: "https://www.google.com/search?q=" },
    { id: "sogou", name: "搜狗", url: "https://www.sogou.com/web?query=" },
    { id: "so", name: "360", url: "https://www.so.com/s?q=" }
  ];
  const KEY = "oaw.browser.engine";
  const input = document.getElementById("q");
  const box = document.getElementById("engines");
  let current = "baidu";
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && engines.some((engine) => engine.id === saved)) current = saved;
  } catch {}
  const render = () => {
    box.replaceChildren();
    for (const engine of engines) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.engine = engine.id;
      button.textContent = engine.name;
      if (engine.id === current) button.className = "active";
      box.appendChild(button);
    }
  };
  box.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-engine]");
    if (!button) return;
    current = button.dataset.engine;
    try { localStorage.setItem(KEY, current); } catch {}
    render();
    input.focus();
  });
  document.getElementById("search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const query = input.value.trim();
    if (!query) { input.focus(); return; }
    if (/^(https?:\\/\\/|localhost:)/i.test(query)) {
      location.href = /^localhost:/i.test(query) ? "http://" + query : query;
      return;
    }
    const engine = engines.find((item) => item.id === current) || engines[0];
    location.href = engine.url + encodeURIComponent(query);
  });
  render();
})();
</script>
</body>
</html>
`;
