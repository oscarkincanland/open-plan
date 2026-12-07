#!/usr/bin/env node
/**
 * 设置导航与模型页（模型 master-detail）回归：
 * 1. 设置外壳按「基础设置 / Agent 能力 / 高级」分组，旧的状态大卡已移除；
 * 2. 模型页拆成独立组件，保留供应商列表、详情、套餐与 URL 拉取；
 * 3. 后端 fetch-models 支持任意目录 URL 与 data/models/数组三种响应；
 * 4. 新增样式走设计令牌，不含硬编码色值。
 *
 * 这是 L1 源码契约测试（与既有设置类测试一致），不启动服务、不读凭据。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), "utf8");

const panel = read("client/src/components/SettingsPanel.jsx");
const page = read("client/src/components/模型设置页.jsx");
const css = read("client/src/styles.css");
const server = read("server/index.mjs");

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name}: ${error.message}`);
  }
}

const app = read("client/src/App.jsx");

console.log("▶ 设置导航");
check("全窗口 + 左侧竖向分组导航（2026-11-27 低保真）", () => {
  assert.match(panel, /settings-window/);
  assert.match(panel, /SETTINGS_NAV_GROUPS/);
  assert.match(panel, /settings-titlebar-search/);
  assert.match(panel, /settings-nav-item/);
  for (const label of ["通用", "外观与交互", "模型与推理", "对话与权限", "记忆与上下文", "项目与工作区", "归档历史", "网络与搜索", "地图与底图", "Office 与运行环境", "功能开关", "诊断与日志", "关于与更新"]) {
    assert.match(panel, new RegExp(`label: "${label}"`), `缺少导航页 ${label}`);
  }
  assert.doesNotMatch(panel, /SETTINGS_TABS/, "不应再使用横向标签数组");
  assert.doesNotMatch(panel, /className="settings-tabs"/, "不应再渲染横向标签");
});
check("模型套餐并入模型与推理 master 列表", () => {
  assert.match(panel, /id: "providers", label: "模型与推理"/);
  assert.match(page, /visiblePlans/);
  assert.match(page, /renderNavItem\("plan"/);
  assert.match(panel, /id === "model" \|\| id === "plans"/);
});
check("设置 module 覆盖应用左栏并自带完成按钮", () => {
  assert.match(app, /module-view settings-module/);
  assert.match(app, /onClose=\{closeExternalModules\}/);
  assert.match(panel, /settings-nav-foot/);
  assert.match(panel, /settings-window-body/);
});
check("旧入口 model / plans / services 映射到新页", () => {
  assert.match(panel, /initialSection === "model" \|\| initialSection === "plans"/);
  assert.match(panel, /initialSection === "services" \? "office" : initialSection/);
});
check("设置外壳把模型页作为独立组件装载", () => {
  assert.match(panel, /<模型设置页/);
  assert.doesNotMatch(panel, /view=\{modelView\}/, "旧 view 分支应已移除");
  assert.match(panel, /id="settings-network"/);
});

console.log("▶ 模型页");
check("模型页为左侧 master + 右侧常驻详情", () => {
  assert.match(page, /model-page-body/);
  assert.match(page, /renderMasterList/);
  assert.match(page, /model-page-nav/);
  assert.match(page, /model-page-detail/);
  assert.match(page, /renderDiagnosticsDetail/);
  assert.match(page, /Pi 内置供应商库/);
  assert.match(page, /连接诊断/);
  assert.doesNotMatch(page, /renderDetailDrawer\(\)/, "不应再调用右侧抽屉");
});
check("已接入 / 套餐 / 目录分组数据仍保留", () => {
  assert.match(page, /visibleConfigs/);
  assert.match(page, /visiblePlans/);
  assert.match(page, /unconfiguredProviders/);
  assert.match(page, /visiblePlans\.map/);
});
check("供应商、套餐与 URL 拉取入口", () => {
  for (const token of ["agentProviderImport", "agentProviderDetail", "agentPlanApply", "agentPlanDisconnect", "probeAgentModel", "agentSetDefaultModel", "fetchAgentModels"]) {
    assert.ok(page.includes(token), `缺少 ${token}`);
  }
  assert.match(page, /从 URL 拉取/);
  assert.match(page, /url: fetchUrl\.trim\(\)/);
  assert.match(page, /账号登录（订阅制）/);
  assert.match(page, /测试/);
  assert.match(page, /设为默认/);
});
check("模型页不写死颜色", () => {
  assert.doesNotMatch(page, /#[0-9a-fA-F]{3,8}\b/, "新增组件不应包含硬编码色值");
});

console.log("▶ 远程目录接口");
check("支持显式 url 与多形态响应", () => {
  assert.match(server, /normalizeFetchedModelList/);
  assert.match(server, /explicitUrl/);
  assert.match(server, /Array\.isArray\(body\?\.models\)/);
  assert.match(server, /Array\.isArray\(body\) \? body/);
  assert.match(server, /fetchModelCatalog/);
  assert.match(server, /urls: explicit \? \[explicit\] : undefined/);
  assert.match(server, /sourceUrl: fetchedUrl \|\| target/);
});

console.log("▶ 样式");
check("竖向窗口与模型 master-detail 样式", () => {
  assert.match(css, /\.settings-window \{/);
  assert.match(css, /\.settings-window-body \{[^}]*grid-template-columns/);
  assert.match(css, /\.settings-nav \{/);
  assert.match(css, /\.model-page-body \{[^}]*grid-template-columns/);
  assert.match(css, /@media \(max-width: 900px\)/);
});

if (failed) {
  console.error(`\n设置导航与模型页测试：存在 ${failed} 项失败`);
  process.exit(1);
}
console.log("\n设置导航与模型页测试：全部通过");
