import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const ASSETS_DIR = fileURLToPath(new URL("./dist/assets", import.meta.url));
// 2026-12-10（审计 B3）：48h 旧资源保留在正常迭代下会堆积数千份 hash 文件
// （实测 5,682 文件 / 839MB）。2h 足够覆盖一次重建期间仍开着的旧页面。
const ASSET_MAX_AGE_MS = 2 * 60 * 60_000;

/**
 * 清理 48 小时前的旧构建资源。
 *
 * build.emptyOutDir 关闭后，每次构建的 hash 资源都会保留，保证重建时仍开着
 * 旧页面的用户按需加载 lazy chunk 不 404（地图/知识库等模块最容易触发）。
 * 超过 48 小时、且已不被当前 index.html 引用的资源在这里删除，避免无限增长。
 */
function pruneOldAssets() {
  return {
    name: "oaw-prune-old-assets",
    apply: "build",
    closeBundle() {
      let names = [];
      try { names = fs.readdirSync(ASSETS_DIR); } catch { return; }
      let indexHtml = "";
      try { indexHtml = fs.readFileSync(path.join(ASSETS_DIR, "..", "index.html"), "utf8"); } catch {}
      const now = Date.now();
      for (const name of names) {
        const file = path.join(ASSETS_DIR, name);
        try {
          if (indexHtml.includes(`assets/${name}`)) continue;
          const stat = fs.statSync(file);
          if (stat.isFile() && now - stat.mtimeMs > ASSET_MAX_AGE_MS) fs.rmSync(file, { force: true });
        } catch {}
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), pruneOldAssets()],
  define: {
    // shpjs → immediate 依赖浏览器全局 global（旧打包假设），此处兜底
    global: "globalThis",
  },
  resolve: {
    alias: {
      // shpjs → safe-buffer 依赖 Node 内置 buffer，用浏览器 polyfill 包替换
      buffer: "buffer/",
    },
  },
  server: {
    port: 3002,
    proxy: {
      "/api": "http://localhost:3002",
    },
  },
  build: {
    outDir: "dist",
    // 前端重建时保留上一版 hash 资源：仍开着旧页面的用户按需加载
    // （地图/知识库等 lazy chunk）不会 404。旧文件由 pruneOldAssets 兜底清理。
    emptyOutDir: false,
    chunkSizeWarningLimit: 1500,
    // 2026-12-10（审计 B3）：把 React / Markdown / 地图拆成稳定 vendor 块，
    // 业务代码更新时这些大依赖不再整包失效，首屏与二次加载都更稳。
    manualChunks(id) {
      if (!id.includes("node_modules")) return undefined;
      if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "vendor-react";
      if (/node_modules[\\/](react-markdown|remark-|rehype-|katex|highlight\.js|hast-util|mdast-util|micromark|unified|vfile)/.test(id)) return "vendor-markdown";
      if (/node_modules[\\/](maplibre-gl|echarts|zrender|geojson-vt|vt-pbf|pbf|topojson|supercluster)/.test(id)) return "vendor-map";
      return undefined;
    },
  },
});
