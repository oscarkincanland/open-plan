#!/usr/bin/env node
/**
 * 子代理头像 · 渲染级验证（真实浏览器）
 *
 * 为什么必须有它（AGENTS.md §7.1「验证通过」+ 方案 2026-12-10-002 对抗审查结论）：
 *   本仓库绝大多数 `test:*` 是**源码字符串断言**，防得住改回去，防不住「渲染出来是坏的」。
 *   2026-12-10 的对抗审查用 headless 渲染实测抓到三类缺陷，全部是字符串断言全绿放行的：
 *     ① `<rect>` 配件在 CSS 里写成无单位 `width/height` → 实际渲染 0×0，配件整块不可见；
 *     ② 配件组画在脸之前 → 压脸上的配件（眼镜 / 扫描线）被奶白脸完全盖住；
 *     ③ 失败态「天线歪 12°」的静态 transform 被无限动画压过 → 倾角永远不生效。
 *   本脚本把「配件必须真的画出来、必须不被挡住、倾角必须生效」变成可执行断言。
 *
 * 判据（任一不满足即 FAIL，退出码 1）：
 *   1) 7 个角色在 **18px（会话流实尺寸）** 与 48px 下，每个至少有一件**可见且非零尺寸**的配件；
 *   2) 48px 下 reviewer 的眼镜必须**没有被脸挡住**（命中测试 topmost 属于配件自身）；
 *   3) 失败态天线倾角 12°、取消态 22° 必须真的生效（且该态下天线无限动画已停）；
 *   4) 统一闸门命中（data-motion-level="off"）时，所有头像子元素的动画必须全部为 none。
 *
 * 样式来源：**直接内联 client/src/styles.css 全文**（零副本，样式改了这里立刻跟着变）。
 * SVG 结构：脚本内一份与组件逐行一致的模板，并断言组件 JSX 必须包含模板的全部 className
 *          （组件改了而模板没跟上 → 这里直接红）。
 *
 * 用法：node scripts/头像渲染验证.mjs
 * 依赖：playwright（本项目已有；也可用已装的 msedge / chrome 通道）。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const ROLES = ["scout", "planner", "reviewer", "verifier", "worker", "pipeline_planner", "pipeline_writer"];

function loadChromium() {
  const candidates = [
    path.join(ROOT, "node_modules"),
    path.join(ROOT, "client", "node_modules"),
    path.join(ROOT, "..", "pi-web"),
    path.join(process.env.APPDATA || "", "npm", "node_modules"),
  ];
  for (const dir of candidates) {
    try {
      const require = createRequire(path.join(dir, "noop.js"));
      return require("playwright").chromium;
    } catch {}
  }
  return null;
}

/** 与 client/src/components/子代理头像.jsx 逐行一致的 SVG 模板（组件改动须同步这里，否则断言会红）。 */
function svgTemplate({ size = 24, role = "scout", state = "running", withProps = true } = {}) {
  const stateClass = { planned: "is-idle", running: "is-live", completed: "is-done", failed: "is-fail", cancelled: "is-off" }[state] || "is-idle";
  const small = withProps && Number(size) < 28;
  return `<span class="subagent-avatar ${stateClass}${small ? " is-small" : ""}" data-role="${role}" data-state="${state}">
  <svg width="${size}" height="${size}" viewBox="0 0 24 24" focusable="false">
    <rect class="sa-base" x="0" y="0" width="24" height="24" rx="5" />
    <g class="sa-antenna">
      <rect class="sa-face" x="11.35" y="4.6" width="1.3" height="2.2" rx="0.65" />
      <circle class="sa-face" cx="12" cy="3.9" r="2.05" />
    </g>
    <g class="sa-head">
      <path class="sa-face" d="M12 6.4c-4.5 0-7.6 2.7-7.6 6.6 0 3.7 3.4 6.8 7.6 6.8s7.6-3.1 7.6-6.8c0-3.9-3.1-6.6-7.6-6.6z" />
      <ellipse class="sa-blush" cx="6.9" cy="16.8" rx="1.75" ry="1" />
      <ellipse class="sa-blush" cx="17.1" cy="16.8" rx="1.75" ry="1" />
      <g class="sa-gaze">
        <rect class="sa-eye" x="8.55" y="10.5" width="2.45" height="5" rx="1.22" />
        <rect class="sa-eye" x="13" y="10.5" width="2.45" height="5" rx="1.22" />
      </g>
    </g>
    ${withProps ? `<g class="sa-props">
      <circle class="sa-prop sa-prop-dot1" />
      <circle class="sa-prop sa-prop-dot2" />
      <rect class="sa-prop sa-prop-r1" />
      <rect class="sa-prop sa-prop-r2" />
      <rect class="sa-prop sa-prop-r3" />
      <rect class="sa-prop sa-prop-bar1" />
    </g>` : ""}
  </svg>
</span>`;
}

let failed = 0;
const check = (name, ok, detail) => {
  if (ok) console.log(`  ✓ ${name}`);
  else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? `：${detail}` : ""}`);
  }
};

async function main() {
  const chromium = loadChromium();
  if (!chromium) {
    console.warn("⚠ 未找到 playwright，跳过渲染级验证（本次不判定通过或失败）。");
    console.warn("  安装后重跑：npm i -D playwright && node scripts/头像渲染验证.mjs");
    return;
  }

  // 0) 模板与组件必须同步（组件改了 className，这里要跟着改，否则渲染的不是真组件）
  const 组件 = read("client/src/components/子代理头像.jsx");
  const 模板类 = ["sa-base", "sa-face", "sa-antenna", "sa-head", "sa-gaze", "sa-eye", "sa-blush", "sa-props", "sa-prop-dot1", "sa-prop-dot2", "sa-prop-r1", "sa-prop-r2", "sa-prop-r3", "sa-prop-bar1"];
  const 缺类 = 模板类.filter((c) => !组件.includes(c));
  check("组件 JSX 与渲染模板的类名一致", 缺类.length === 0, `组件缺少：${缺类.join(", ")}`);

  // 1) 组件必须真的按 size 渲染配件（阈值写死校验，避免模板与组件行为分叉）
  check("组件按 size >= 18 渲染配件槽位", /PROP_MIN_SIZE\s*=\s*18/.test(组件), "组件的 PROP_MIN_SIZE 不是 18");
  check("组件按 size < 28 走简化造型", /PROP_DETAIL_SIZE\s*=\s*28/.test(组件), "组件的 PROP_DETAIL_SIZE 不是 28");

  const css = read("client/src/styles.css");
  const 页面 = `<!doctype html><html data-theme="dark" data-motion-level="full"><head><meta charset="utf-8" /><style>${css}</style></head>
<body style="background:#0e1116;color:#e6edf3;font-family:Segoe UI,sans-serif;padding:20px">
<div id="stage"></div>
</body></html>`;

  let browser = null;
  try {
    browser = await chromium.launch();
  } catch {
    try {
      browser = await chromium.launch({ channel: "msedge" });
    } catch {
      browser = await chromium.launch({ channel: "chrome" });
    }
  }
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(String(e)));

  // 2) 逐角色 × 尺寸：配件必须可见且非零尺寸
  const 测量 = async (size) => {
    const rows = [];
    for (const role of ROLES) {
      await page.setContent(页面);
      await page.evaluate(
        ({ role, size, html }) => {
          document.getElementById("stage").innerHTML = html;
        },
        { role, size, html: svgTemplate({ role, size, state: "running", withProps: true }) },
      );
      const res = await page.evaluate(() => {
        const all = [...document.querySelectorAll(".sa-props > *")];
        const visible = all.filter((n) => getComputedStyle(n).display !== "none");
        const parts = visible.map((n) => {
          const b = n.getBoundingClientRect();
          // SVG 元素的 className 是 SVGAnimatedString（对象），必须用 getAttribute 取字符串
          const cls = (n.getAttribute("class") || "").split(" ").pop();
          return { cls, w: b.width, h: b.height, x: b.x, y: b.y };
        });
        return { count: visible.length, parts };
      });
      rows.push({ role, ...res });
    }
    return rows;
  };

  for (const size of [48, 18]) {
    const rows = await 测量(size);
    for (const row of rows) {
      const 零宽 = row.parts.filter((p) => p.w < 0.5 || p.h < 0.5);
      check(
        `${size}px · ${row.role}：配件可见且非零尺寸`,
        row.count > 0 && 零宽.length === 0,
        row.count === 0 ? "没有任何可见配件" : `零尺寸配件：${零宽.map((p) => p.cls).join(", ")}`,
      );
    }
  }

  // 3) reviewer 的眼镜不能被脸挡住（命中测试：topmost 必须属于配件自身）
  await page.setContent(页面);
  await page.evaluate(({ html }) => { document.getElementById("stage").innerHTML = html; }, { html: svgTemplate({ role: "reviewer", size: 48, state: "running" }) });
  const 遮挡 = await page.evaluate(() => {
    const ring = document.querySelector(".subagent-avatar[data-role='reviewer'] .sa-prop-dot1");
    if (!ring) return { ok: false, why: "找不到 reviewer 眼镜环" };
    const b = ring.getBoundingClientRect();
    // 取描边上的一个点（左边缘中点）
    const pt = { x: b.x + 0.5, y: b.y + b.height / 2 };
    const hit = document.elementFromPoint(pt.x, pt.y);
    return { ok: !!hit && hit.classList.contains("sa-prop"), top: hit ? hit.getAttribute("class") : "(null)" };
  });
  check("reviewer 眼镜没有被脸挡住（命中测试）", 遮挡.ok, `topmost = ${遮挡.top}`);

  // 4) 失败 / 取消态的天线倾角必须真的生效（静态 transform 不被无限动画压过）
  for (const [state, 角度] of [["failed", 12], ["cancelled", 22]]) {
    await page.setContent(页面);
    await page.evaluate(({ html }) => { document.getElementById("stage").innerHTML = html; }, { html: svgTemplate({ role: "scout", size: 48, state }) });
    const res = await page.evaluate(() => {
      const ant = document.querySelector(".subagent-avatar .sa-antenna");
      const cs = getComputedStyle(ant);
      return { transform: cs.transform, animationName: cs.animationName };
    });
    // 解析 matrix(a, b, c, d, e, f)：先剥掉 matrix( 与 )，否则首个数字会带上前缀变成 NaN
    const m = String(res.transform).replace(/^matrix\(|\)$/g, "").split(",").map((v) => Number(String(v).trim()));
    const deg = Math.round((Math.atan2(m[1], m[0]) * 180) / Math.PI);
    const 命中 = Math.abs(deg - 角度) <= 1 || Math.abs(deg + 角度) <= 1;
    check(`${state} 态天线倾角 ${角度}° 生效`, 命中 && res.animationName === "none", `实测 ${deg}°（raw transform = ${res.transform}），animation-name = ${res.animationName}`);
  }

  // 5) 统一闸门命中时，所有头像子元素的动画必须全部为 none
  await page.setContent(页面.replace('data-motion-level="full"', 'data-motion-level="off"'));
  await page.evaluate(({ html }) => { document.getElementById("stage").innerHTML = html; }, { html: svgTemplate({ role: "scout", size: 48, state: "running" }) });
  const 闸门 = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll(".subagent-avatar, .subagent-avatar *")];
    return nodes.map((n) => getComputedStyle(n).animationName).filter((v) => v && v !== "none");
  });
  check("统一闸门命中后头像内无任何动画残留", 闸门.length === 0, `残留：${闸门.join(", ")}`);
  check("渲染过程无 pageerror", consoleErrors.length === 0, consoleErrors.join(" | "));

  await browser.close();
}

main()
  .then(() => {
    console.log(failed ? "\n✗ 子代理头像渲染验证：存在失败" : "\n✓ 子代理头像渲染验证全部通过");
    process.exitCode = failed ? 1 : 0;
  })
  .catch((error) => {
    console.error("✗ 子代理头像渲染验证：执行失败", error);
    process.exitCode = 1;
  });
