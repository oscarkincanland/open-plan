import React, { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import App, { AppErrorBoundary } from "./App.jsx";
// F4：桌面原型仅 ?prototype=desktop 可达，lazy 化后不进入主 bundle（按需 chunk 加载）。
const DesktopAgentPrototype = lazy(() => import("./components/桌面端Agent原型.jsx"));
// G7：批量导出视图仅 ?export=map 可达（服务端经内置浏览器打开），同样 lazy 按需加载。
const MapExportView = lazy(() => import("./components/地图导出视图.jsx"));
// 创作画布导出视图仅 ?export=canvas 可达（服务端经内置浏览器打开）。
const CanvasExportView = lazy(() => import("./components/创作画布导出视图.jsx"));
import { ThemeProvider } from "./theme.jsx";
import { installStaleChunkRecovery } from "./分包恢复.js";
import { installAutoHideScrollbar } from "./auto-hide-scrollbar.js";
import "./styles.css";

// 服务端重新构建后旧页面会持有已失效的分包哈希（组件加载失败），入口先装全局自动恢复
installStaleChunkRecovery();
// 滚动条随滚动显形（方案 2026-12-04-001 阶段 4）：只打 data-scrolling，
// 不动滚动条宽度与 scrollbar-gutter 预留位。
installAutoHideScrollbar();

// 某些第三方库会在 bundle 加载时把 window.FileReader 覆盖为自己的空壳类，
// 导致图片/附件导入的 FileReader.readAsDataURL 不可用。index.html 已保存原生引用，
// 这里恢复，并轮询防止后续懒加载 chunk 再次覆盖。
const restoreNativeFileApis = () => {
  if (window.__oawNativeFileReader && window.FileReader !== window.__oawNativeFileReader) window.FileReader = window.__oawNativeFileReader;
  if (window.__oawNativeFile && window.File !== window.__oawNativeFile) window.File = window.__oawNativeFile;
  if (window.__oawNativeBlob && window.Blob !== window.__oawNativeBlob) window.Blob = window.__oawNativeBlob;
  if (window.__oawNativeFileList && window.FileList !== window.__oawNativeFileList) window.FileList = window.__oawNativeFileList;
};
restoreNativeFileApis();
window.setInterval(restoreNativeFileApis, 1000);

const isDesktopPrototype = new URLSearchParams(window.location.search).get("prototype") === "desktop";
// 2026-12-10（审计 B4）：桌面原型是 ?prototype=desktop 的演示视图，其 39KB 样式
// 不应计入/下载到正常界面。样式移到 public/，仅演示页按需挂载。
if (isDesktopPrototype && typeof document !== "undefined") {
  const prototypeCss = document.createElement("link");
  prototypeCss.rel = "stylesheet";
  prototypeCss.href = "/prototype-desktop.css";
  document.head.appendChild(prototypeCss);
}
const exportViewParam = new URLSearchParams(window.location.search).get("export");
const isMapExportView = exportViewParam === "map";
const isCanvasExportView = exportViewParam === "canvas";

// 启动页：bundle 已执行（所有静态 import 已解析），点亮第二个阶段点。
try { window.__oawBoot?.stage("bundle"); } catch {}

// 仅测试用故障注入：Playwright 通过 addInitScript 设置该私有全局，用于验证根错误边界；
// 不是 URL 参数，生产用户无法触发。
const bootTestError = typeof window !== "undefined" && window.__OAW_BOOT_TEST_ERROR__ === true;
function BootTestError() {
  throw new Error("BOOT_TEST_ERROR");
}

createRoot(document.getElementById("root")).render(
  <ThemeProvider>
    <AppErrorBoundary>
      <Suspense fallback={null}>
        {bootTestError ? <BootTestError /> : isCanvasExportView ? <CanvasExportView /> : isMapExportView ? <MapExportView /> : isDesktopPrototype ? <DesktopAgentPrototype /> : <App />}
      </Suspense>
    </AppErrorBoundary>
  </ThemeProvider>
);
