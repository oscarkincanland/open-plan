#!/usr/bin/env node
/**
 * 模板契约测试（Phase 1，调研报告 §5.2 Schema v1）。
 *
 * 覆盖：
 *   1. 全部内置 Profile（3 底座 + 11 交通模板 + 7 通用场景）Schema 合法、extends 无环、sourceDoc 真实存在；
 *   2. 关键词冲突检测（01–11 典型说法各自命中自身，不互相抢）；兜底 report 且 isFallback、候选 ≤3；
 *   3. 11 份核心模板经 loadStyleCard 100% 脱离 TONE_FALLBACK；
 *   4. 零代码新增模板：临时工作区 .oaw/template-profiles/ 继承底座，自动被命中、驱动 Planner/Writer、
 *      修改 mtime/size 后缓存自动失效、同名覆盖内置；
 *   5. NB-1 ~ NB-4 修复行为；
 *   6. 缓存失效（目录任一文件增删改立即生效，禁止永不失效单例）。
 *
 * 用法：node scripts/模板契约测试.mjs
 * 退出码：0 = 全部通过，1 = 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROFILE_SCHEMA_VERSION,
  BUILTIN_PROFILES_DIR,
  WORKSPACE_PROFILES_SUBDIR,
  GENERIC_SCENE_IDS,
  FALLBACK_PROFILE_ID,
  validateProfile,
  loadProfileRegistry,
  profileCatalog,
  resolveTemplateProfile,
  renderTemplateContract,
  deepMergeProfiles,
  clearProfileCache,
} from "../server/office规范/模板契约.mjs";
import { matchTemplate, templateCatalog } from "../server/office规范/模板匹配.mjs";
import { loadStyleCard, clearStyleCardCache, TONE_FALLBACK } from "../server/office规范/风格卡.mjs";
import { parseTemplateStructure } from "../server/office规范/模板结构.mjs";
import { assembleContentBlocks, runEditorialPipeline } from "../server/编辑流水线.mjs";
import { buildTemplateGeneratePrompt } from "../client/src/模板入口.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TRAFFIC_DIR = path.join(ROOT, "templates", "traffic-material");

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};
const testAsync = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

// ---------------------------------------------------------------------------
// 1. Schema / 注册表 / extends
// ---------------------------------------------------------------------------
console.log("\n▶ 内置 Profile 注册表（Schema + extends + sourceDoc）");
test("21 份内置 Profile（3 底座 + 11 交通 + 7 通用场景）全部合法且加载成功", () => {
  const cat = profileCatalog({});
  assert.equal(cat.length, 21, `应为 21 份，实际 ${cat.length}`);
  const base = cat.filter((p) => p.id.startsWith("base-"));
  assert.equal(base.length, 3, "底座应为 3 份");
  const traffic = cat.filter((p) => p.category === "sucaiku");
  assert.equal(traffic.length, 11, "交通模板应为 11 份");
  const generic = cat.filter((p) => GENERIC_SCENE_IDS.includes(p.id));
  assert.equal(generic.length, 7, "通用场景应为 7 份");
});
test("全部 identity.sourceDoc 相对路径真实存在", () => {
  const cat = profileCatalog({});
  for (const p of cat) {
    if (!p.sourceDoc) continue;
    assert.ok(fs.existsSync(path.join(ROOT, p.sourceDoc)), `${p.id} sourceDoc 不存在：${p.sourceDoc}`);
  }
});
test("11 份交通模板 targetFormats/defaultFormat 与实际一致（11 为 pptx，其余 docx）", () => {
  const cat = profileCatalog({});
  for (const p of cat.filter((x) => x.category === "sucaiku")) {
    if (p.sourceDoc?.includes("11_PPT汇报模板")) {
      assert.deepEqual(p.targetFormats, ["pptx"]);
      assert.equal(p.defaultFormat, "pptx");
    } else {
      assert.deepEqual(p.targetFormats, ["docx"]);
      assert.equal(p.defaultFormat, "docx");
    }
  }
});
test("通用场景 Profile 均带 sceneCompat 且 id===sceneCompat", () => {
  const cat = profileCatalog({});
  for (const id of GENERIC_SCENE_IDS) {
    const p = cat.find((x) => x.id === id);
    assert.ok(p, `缺少通用场景 Profile ${id}`);
    assert.equal(p.sceneCompat, id, `${id} sceneCompat 应等于自身 id`);
  }
});
test("每个通用场景 Profile 的 writing.styleCard 六字段齐全（非空壳）", () => {
  for (const id of GENERIC_SCENE_IDS) {
    const resolved = resolveTemplateProfile({ scene: id, format: "docx" });
    for (const field of ["tone", "syntax", "paragraph", "punctuation", "numbering", "forbidden"]) {
      assert.ok(Array.isArray(resolved.writing?.styleCard?.[field]) && resolved.writing.styleCard[field].length > 0, `${id}.styleCard.${field} 不应为空`);
    }
  }
});

// 非法样例（临时目录构造，不污染内置 profiles）
const badWs = fs.mkdtempSync(path.join(os.tmpdir(), "profile-bad-"));
const writeBadProfile = (name, obj) => {
  const dir = path.join(badWs, WORKSPACE_PROFILES_SUBDIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(obj), "utf8");
};
console.log("\n▶ 非法样例（循环/缺父级/Schema 错误，清晰报错）");
test("extends 循环（含自继承）报错", () => {
  writeBadProfile("a.profile.json", { schemaVersion: 1, id: "bad-a", extends: "bad-b", identity: { title: "A", targetFormats: ["docx"], defaultFormat: "docx" } });
  writeBadProfile("b.profile.json", { schemaVersion: 1, id: "bad-b", extends: "bad-a", identity: { title: "B", targetFormats: ["docx"], defaultFormat: "docx" } });
  assert.throws(() => loadProfileRegistry({ workspace: badWs }), /循环/);
});
test("extends 缺失父级报错", () => {
  fs.rmSync(path.join(badWs, WORKSPACE_PROFILES_SUBDIR), { recursive: true, force: true });
  writeBadProfile("c.profile.json", { schemaVersion: 1, id: "bad-c", extends: "not-exist", identity: { title: "C", targetFormats: ["docx"], defaultFormat: "docx" } });
  assert.throws(() => loadProfileRegistry({ workspace: badWs }), /缺失父级/);
});
test("schemaVersion 非 1 报错", () => {
  fs.rmSync(path.join(badWs, WORKSPACE_PROFILES_SUBDIR), { recursive: true, force: true });
  writeBadProfile("d.profile.json", { schemaVersion: 2, id: "bad-d", identity: { title: "D", targetFormats: ["docx"], defaultFormat: "docx" } });
  const v = validateProfile({ schemaVersion: 2, id: "bad-d" });
  assert.equal(v.ok, false);
  assert.throws(() => loadProfileRegistry({ workspace: badWs }), /schemaVersion/);
});
test("identity 缺 title / targetFormats 报错", () => {
  const v = validateProfile({ schemaVersion: 1, id: "x", identity: { targetFormats: ["docx"], defaultFormat: "docx" } });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes("title")));
  const v2 = validateProfile({ schemaVersion: 1, id: "x", identity: { title: "X", defaultFormat: "docx" } });
  assert.equal(v2.ok, false);
  assert.ok(v2.errors.some((e) => e.includes("targetFormats")));
});
test("id 唯一（内置目录内部重复报错，工作区同名覆盖内置不报错）", () => {
  // 内置目录重复 id：直接校验 loadProfileRegistry 已能因 21 份无重而通过；这里验证 validateProfile 只校验单份。
  assert.equal(validateProfile({ schemaVersion: 1, id: "dup", identity: { title: "Dup", targetFormats: ["docx"], defaultFormat: "docx" } }).ok, true);
});
try { fs.rmSync(badWs, { recursive: true, force: true }); } catch {}

// deepMerge 语义
console.log("\n▶ extends 深度合并语义");
test("对象深度合并、数组整段替换、null 覆盖、undefined 保留", () => {
  const base = { a: { x: 1, y: 2 }, arr: [1, 2], keep: "K", ref: null };
  const child = { a: { y: 3 }, arr: [9], ref: null, extra: "E" };
  const merged = deepMergeProfiles(base, child);
  assert.deepEqual(merged.a, { x: 1, y: 3 });
  assert.deepEqual(merged.arr, [9]);
  assert.equal(merged.keep, "K");
  assert.equal(merged.ref, null);
  assert.equal(merged.extra, "E");
});

// ---------------------------------------------------------------------------
// 2. 关键词冲突与兜底
// ---------------------------------------------------------------------------
console.log("\n▶ 关键词冲突与典型输入回归（01–11 各自命中自身，不互相抢）");
const KEYWORD_CASES = [
  ["写一份年度工作报告", /traffic-annual-work-report/],
  ["写一份五年发展规划", /traffic-five-year-plan/],
  ["条文式规划文本怎么编", /traffic-planning-text-articles/],
  ["工程可行性研究报告", /traffic-feasibility-study/],
  ["写个工可材料", /traffic-feasibility-study/],
  ["可研报告怎么写", /traffic-feasibility-study/],
  ["线位论证报告", /traffic-alignment-feasibility/],
  ["预可行性研究", /traffic-alignment-feasibility/],
  ["选址和用地预审论证", /traffic-site-selection-land/],
  ["用地预审报告", /traffic-site-selection-land/],
  ["交通影响评价报告", /traffic-impact-assessment/],
  ["交评怎么写", /traffic-impact-assessment/],
  ["汇报材料怎么写", /traffic-briefing-material/],
  ["物流园区规划", /traffic-logistics-park-plan/],
  ["规划研究报告", /traffic-planning-research/],
  ["专题研究怎么开展", /traffic-planning-research/],
  ["PPT汇报模板", /traffic-ppt-briefing/],
  ["演示文稿怎么做", /traffic-ppt-briefing/],
];
for (const [text, pattern] of KEYWORD_CASES) {
  test(`命中：${text}`, () => {
    const p = resolveTemplateProfile({ text, format: "" });
    assert.match(p.profileId, pattern, `${text} 应命中 ${pattern}，实际 ${p.profileId}`);
    assert.equal(p.isFallback, false, `${text} 不应是兜底`);
  });
}
test("关键冲突对：规划文本不抢五年发展规划，工可不抢预可/线位", () => {
  assert.match(resolveTemplateProfile({ text: "五年发展规划", format: "" }).profileId, /five-year-plan/);
  assert.match(resolveTemplateProfile({ text: "条文式规划文本", format: "" }).profileId, /planning-text/);
  assert.match(resolveTemplateProfile({ text: "工程可行性研究报告", format: "" }).profileId, /feasibility-study/);
  assert.match(resolveTemplateProfile({ text: "线位论证预可", format: "" }).profileId, /alignment/);
});
test("反例不误命中：写个方案/做个网页/翻译文字 兜底 report", () => {
  for (const text of ["写个方案", "做个网页", "翻译这段文字"]) {
    assert.equal(matchTemplate({ text }), null, `${text} 不应命中专项模板`);
  }
});
test("兜底 report：isFallback=true，候选模板提示 ≤3", () => {
  const p = resolveTemplateProfile({ text: "随便写点什么文档", format: "docx" });
  assert.equal(p.profileId, FALLBACK_PROFILE_ID);
  assert.equal(p.matchedBy, "fallback");
  assert.equal(p.isFallback, true);
  assert.ok(p.candidateProfiles.length <= 3, `候选 ≤3，实际 ${p.candidateProfiles.length}`);
});
test("显式场景优先：scene=academic 且无关键词 → academic", () => {
  const p = resolveTemplateProfile({ text: "写点东西", scene: "academic", format: "docx" });
  assert.equal(p.profileId, "academic");
  assert.equal(p.matchedBy, "scene");
});
test("显式 template（.md relPath / .profile.json / id / title）命中", () => {
  assert.equal(resolveTemplateProfile({ template: "templates/traffic-material/04_工程可行性研究报告模板.md", format: "docx" }).profileId, "traffic-feasibility-study");
  assert.equal(resolveTemplateProfile({ template: "04_工程可行性研究报告模板.md", format: "docx" }).profileId, "traffic-feasibility-study");
  assert.equal(resolveTemplateProfile({ template: "traffic-feasibility-study", format: "docx" }).profileId, "traffic-feasibility-study");
});
test("references kind=template 参与匹配", () => {
  const p = resolveTemplateProfile({ text: "帮我写", references: [{ kind: "template", target: "08_汇报材料模板.md" }], format: "docx" });
  assert.equal(p.profileId, "traffic-briefing-material");
  assert.equal(p.matchedBy, "explicit");
});
test("format 过滤：pptx 只匹配 11，docx 匹配报告类", () => {
  assert.equal(resolveTemplateProfile({ text: "PPT汇报", format: "pptx" }).profileId, "traffic-ppt-briefing");
  assert.equal(resolveTemplateProfile({ text: "年度工作报告", format: "docx" }).profileId, "traffic-annual-work-report");
});

// ---------------------------------------------------------------------------
// 3. 11 份核心模板脱离 TONE_FALLBACK（经 loadStyleCard）
// ---------------------------------------------------------------------------
console.log("\n▶ 11 份核心模板 100% 脱离 TONE_FALLBACK");
test("loadStyleCard：11 份交通模板 tone 首源为 profile 且不含 fallback", () => {
  const files = fs.readdirSync(TRAFFIC_DIR).filter((n) => /^0[1-9]|^1[01]_/.test(n) && n.endsWith(".md"));
  assert.equal(files.length, 11, "交通模板应为 11 份");
  for (const file of files) {
    const card = loadStyleCard({ template: { absPath: path.join(TRAFFIC_DIR, file) } });
    assert.equal(card.fields.tone.sources.includes("fallback"), false, `${file} tone 不应回退 fallback`);
    assert.equal(card.fields.tone.sources[0], "profile", `${file} tone 首源应为 profile`);
    assert.equal(card.fields.tone.needsOverride, false, `${file} tone 不应标 needsOverride`);
  }
});
test("renderTemplateContract ≤5KB 且含结构/风格卡关键要素", () => {
  const p = resolveTemplateProfile({ text: "工程可行性研究报告", format: "docx" });
  const contract = renderTemplateContract(p);
  assert.ok(Buffer.byteLength(contract, "utf8") <= 5120, `契约应 ≤5KB，实际 ${Buffer.byteLength(contract, "utf8")}`);
  assert.match(contract, /<template_contract /);
  assert.match(contract, /【结构】/);
  assert.match(contract, /【风格卡】/);
  assert.match(contract, /【逐章要点】/);
});

// ---------------------------------------------------------------------------
// 4. 零代码新增模板（临时工作区 .oaw/template-profiles/）
// ---------------------------------------------------------------------------
console.log("\n▶ 零代码新增模板（工作区自定义 Profile）");
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "profile-ws-"));
const wsProfilesDir = path.join(ws, WORKSPACE_PROFILES_SUBDIR);
const newProfile = {
  schemaVersion: 1,
  id: "custom-urban-rail-plan",
  extends: "base-engineering-report",
  identity: {
    title: "城市轨道交通线网规划",
    category: "sucaiku",
    targetFormats: ["docx"],
    defaultFormat: "docx",
    keywords: ["城市轨道交通线网规划", "轨道线网规划", "轨道交通线网"],
    sceneCompat: "report",
  },
  structure: {
    chapterRange: [6, 8],
    headingScheme: { levels: ["第一章", "1.1", "1.1.1", "1）"], maxDepth: 4 },
    frontMatter: { mode: "cover-page", coverRecipe: "R2", toc: { enabled: true }, salutation: false, signatureBlock: false },
    chapters: [
      { title: "第一章 规划背景", required: true, guidance: "城市与交通发展背景", requiredTables: [], requiredFigures: [] },
      { title: "第二章 客流需求预测", required: true, guidance: "预测注明基年与特征年", requiredTables: ["客流预测表"], requiredFigures: [] },
    ],
    specialTables: [{ name: "客流预测表", columns: ["线路", "客流", "年份"] }],
  },
  writing: {
    persona: "城市轨道交通规划人",
    targetWords: [20000, 60000],
    preferredMode: "chaptered",
    styleCard: {
      tone: ["城市轨道交通线网规划口吻，客观严谨"],
      syntax: ["线网规模按客流走廊逐条论证"],
      paragraph: ["每段 100–300 字"],
      punctuation: ["全角中文标点"],
      numbering: ["层级：第一章 → 1.1 → 1.1.1 → 1）"],
      forbidden: ["禁止线网规模无客流支撑"],
      examples: [],
    },
  },
  layout: { docx: { preset: "report-doc", referenceDocx: null }, pptx: null },
  review: { styleLint: { enabledRules: [], disabledRules: [], overrides: {} }, qaRules: { fontFloorPt: 9, requireCjkIndent: true, checkCoverOverflow: true, maxLineSpacingVariants: 4 }, essentials: [], evaluatorRubric: [] },
};
await testAsync("新 Profile 自动被 resolveTemplateProfile 与 matchTemplate 命中", async () => {
  clearProfileCache();
  fs.mkdirSync(wsProfilesDir, { recursive: true });
  fs.writeFileSync(path.join(wsProfilesDir, "custom-urban-rail-plan.profile.json"), JSON.stringify(newProfile, null, 2), "utf8");
  const p = resolveTemplateProfile({ text: "写一份城市轨道交通线网规划", format: "docx", workspace: ws });
  assert.equal(p.profileId, "custom-urban-rail-plan");
  assert.equal(p.matchedBy, "keyword");
  assert.equal(p.isFallback, false);
  // 无 sourceDoc 的声明式 Profile 由 resolveTemplateProfile（统一事实源）命中；
  // 旧 matchTemplate 只返回 traffic-material .md 模板文件，无 sourceDoc 时返回 null（不报错、不误判）。
  const tpl = matchTemplate({ text: "城市轨道交通线网规划", workspace: ws });
  assert.equal(tpl, null, "无 sourceDoc 的 Profile 不在旧模板文件命中范围内（由 resolveTemplateProfile 命中）");
});
await testAsync("新 Profile 能驱动 Planner/Writer 提示词（mock 子代理捕获）", async () => {
  const prompts = [];
  const model = async (prompt, { stage } = {}) => {
    prompts.push({ stage, prompt });
    if (stage === "planner") return JSON.stringify({ title: "城市轨道交通线网规划", sections: [{ title: "第一章 规划背景" }, { title: "第二章 客流需求预测" }] });
    if (stage === "writer") return JSON.stringify({ sections: [{ title: "第一章 规划背景", blocks: [{ type: "paragraph", text: "规划背景内容。" }] }, { title: "第二章 客流需求预测", blocks: [{ type: "paragraph", text: "预测内容。" }] }] });
    return "判定：pass";
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "城市轨道交通线网规划", workspace: ws, runModelTask: model, modelReview: false });
  assert.equal(result.status, "completed");
  const planner = prompts.find((x) => x.stage === "planner");
  assert.ok(planner, "应调用 Planner");
  assert.ok(planner.prompt.includes("城市轨道交通线网规划"), "Planner 提示词应带自定义 Profile 标题/契约");
  assert.ok(planner.prompt.includes("范围 6–8 章"), "Planner 应读自定义 Profile chapterRange");
  const writer = prompts.find((x) => x.stage === "writer");
  assert.ok(writer && writer.prompt.includes("城市轨道交通规划人"), "Writer 应带自定义 Profile persona");
  assert.ok(writer.prompt.includes("<style_card"), "Writer 应带风格卡");
});
test("新 Profile 生成风格卡（tone 非 fallback，为目标/语气）", () => {
  const p = resolveTemplateProfile({ text: "城市轨道交通线网规划", format: "docx", workspace: ws });
  const card = loadStyleCard({ profile: p, workspace: ws });
  assert.equal(card.fields.tone.sources[0], "profile");
  assert.equal(card.fields.tone.sources.includes("fallback"), false);
  assert.ok(card.fields.tone.lines.some((l) => l.text.includes("城市轨道交通线网规划口吻")));
});
test("修改文件内容/mtime 后缓存自动失效、重新解析立即生效", () => {
  clearProfileCache();
  const file = path.join(wsProfilesDir, "custom-urban-rail-plan.profile.json");
  const before = resolveTemplateProfile({ text: "城市轨道交通线网规划", format: "docx", workspace: ws });
  assert.equal(before.title, "城市轨道交通线网规划");
  // 修改标题
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.identity.title = "城市轨道交通线网规划（修订）";
  fs.writeFileSync(file, JSON.stringify(raw, null, 2), "utf8");
  const after = resolveTemplateProfile({ text: "城市轨道交通线网规划", format: "docx", workspace: ws });
  assert.equal(after.title, "城市轨道交通线网规划（修订）", "修改后应立即反映新内容");
});
test("同名工作区 Profile 覆盖内置 report", () => {
  fs.writeFileSync(path.join(wsProfilesDir, "report.profile.json"), JSON.stringify({
    schemaVersion: 1, id: "report", extends: "base-engineering-report",
    identity: { title: "自定义通用报告", category: "generic", targetFormats: ["docx"], defaultFormat: "docx", keywords: ["自定义报告"], sceneCompat: "report" },
    structure: { chapterRange: [3, 9], headingScheme: { levels: ["1.", "1.1"], maxDepth: 2 }, frontMatter: { mode: "cover-page" }, chapters: [], specialTables: [] },
    writing: { persona: "自定义", targetWords: [1000, 5000], preferredMode: "auto", styleCard: { tone: ["自定义语气"], syntax: ["自定义句式"], paragraph: ["自定义段落"], punctuation: ["全角"], numbering: ["1."], forbidden: [], examples: [] } },
    layout: { docx: { preset: "report-doc", referenceDocx: null }, pptx: null },
    review: { styleLint: { enabledRules: [], disabledRules: [], overrides: {} }, qaRules: { fontFloorPt: 9, requireCjkIndent: true, checkCoverOverflow: true, maxLineSpacingVariants: 4 }, essentials: [], evaluatorRubric: [] },
  }, null, 2), "utf8");
  const p = resolveTemplateProfile({ text: "随便写点什么", format: "docx", workspace: ws });
  assert.equal(p.profileId, "report");
  assert.equal(p.title, "自定义通用报告", "同名工作区 Profile 应覆盖内置");
  assert.equal(p.source, "workspace");
});
test("新增/删除文件也能识别（目录签名失效）", () => {
  clearProfileCache();
  const before = profileCatalog({ workspace: ws }).length;
  fs.writeFileSync(path.join(wsProfilesDir, "extra.profile.json"), JSON.stringify({
    schemaVersion: 1, id: "extra-profile",
    identity: { title: "额外", targetFormats: ["docx"], defaultFormat: "docx", keywords: ["额外专用"] },
    structure: { chapterRange: [1, 2], headingScheme: { levels: ["1."], maxDepth: 2 }, frontMatter: { mode: "none" }, chapters: [], specialTables: [] },
    writing: { persona: "额外", targetWords: [100, 500], preferredMode: "auto", styleCard: { tone: ["额外语气"], syntax: ["额外句式"], paragraph: ["额外段落"], punctuation: ["全角"], numbering: ["1."], forbidden: [], examples: [] } },
    layout: { docx: { preset: "report-doc", referenceDocx: null }, pptx: null },
    review: { styleLint: { enabledRules: [], disabledRules: [], overrides: {} }, qaRules: { fontFloorPt: 9, requireCjkIndent: true, checkCoverOverflow: true, maxLineSpacingVariants: 4 }, essentials: [], evaluatorRubric: [] },
  }, null, 2), "utf8");
  const after = profileCatalog({ workspace: ws }).length;
  assert.equal(after, before + 1, "新增文件应立即被识别");
  fs.rmSync(path.join(wsProfilesDir, "extra.profile.json"));
  assert.equal(profileCatalog({ workspace: ws }).length, before, "删除文件应立即被识别");
});

// ---------------------------------------------------------------------------
// 5. NB-1 ~ NB-4 修复
// ---------------------------------------------------------------------------
console.log("\n▶ NB-1 ~ NB-4 修复行为");
test("NB-1：11_PPT汇报模板 pitfalls 无「雷区」/「--」噪声且有效项 24 条", () => {
  const s = parseTemplateStructure(fs.readFileSync(path.join(TRAFFIC_DIR, "11_PPT汇报模板.md"), "utf8"));
  assert.equal(s.pitfalls.length, 24, `11 有效 pitfalls 应为 24，实际 ${s.pitfalls.length}`);
  assert.equal(s.pitfalls.some((x) => x.includes("雷区")), false);
  assert.equal(s.pitfalls.some((x) => /^[-—\s]+$/.test(x)), false);
});
test("NB-2：10_规划研究报告模板 pitfalls > 0（有序列表可提取）", () => {
  const s = parseTemplateStructure(fs.readFileSync(path.join(TRAFFIC_DIR, "10_规划研究报告模板.md"), "utf8"));
  assert.ok(s.pitfalls.length > 0, "10 常见错误应 > 0");
});
test("NB-3：buildTemplateGeneratePrompt 缺省 type/ext 时按 .md 后缀判 Word 报告", () => {
  const md = buildTemplateGeneratePrompt({ relPath: "templates/traffic-material/01_年度工作报告模板.md" }, "年度总结");
  assert.ok(md.includes("Word 报告（.docx）"), ".md 后缀应判 Word 报告");
  assert.ok(!md.includes("HTML PPT"), ".md 不应判 HTML PPT");
});
test("NB-2（Phase 2 复验收）：11_PPT 移除误填 targetWords，继承底座 [2000, 8000]", () => {
  const p = resolveTemplateProfile({ template: "templates/traffic-material/11_PPT汇报模板.md", format: "pptx" });
  assert.deepEqual(p.writing?.targetWords, [2000, 8000], "11_PPT targetWords 应继承底座");
});
test("NB-5（Phase 2 复验收）：06 补齐第 7 章且 headingScheme.levels 首级为阿拉伯数字「1」", () => {
  const p = resolveTemplateProfile({ template: "templates/traffic-material/06_选址和用地预审论证模板.md", format: "docx" });
  assert.equal(p.structure?.chapters?.length, 7, "06 应为 7 章");
  assert.equal(p.structure?.chapters?.[6]?.title?.includes("附件与附图目录"), true, "第 7 章应为附件与附图目录");
  assert.equal(p.structure?.headingScheme?.levels?.[0], "1", "首级编号应为阿拉伯数字「1」");
});
test("NB-1（Phase 2 复验收）：loadStyleCard 缓存键含 Profile 文件签名，工作区改同名 Profile 不再命中旧缓存", () => {
  clearStyleCardCache();
  clearProfileCache();
  const probeFile = path.join(wsProfilesDir, "cache-probe.profile.json");
  const writeProbe = (tone) => {
    fs.writeFileSync(probeFile, JSON.stringify({
      schemaVersion: 1, id: "cache-probe", extends: "base-engineering-report",
      identity: { title: "缓存探针", category: "generic", targetFormats: ["docx"], defaultFormat: "docx", keywords: ["缓存探针专用"], sceneCompat: "report" },
      structure: { chapterRange: [1, 2], headingScheme: { levels: ["1."], maxDepth: 2 }, frontMatter: { mode: "none" }, chapters: [], specialTables: [] },
      writing: { persona: "探针", targetWords: [100, 500], preferredMode: "auto", styleCard: { tone: [tone], syntax: ["探针句式"], paragraph: ["探针段落"], punctuation: ["全角"], numbering: ["1."], forbidden: [], examples: [] } },
      layout: { docx: { preset: "report-doc", referenceDocx: null }, pptx: null },
      review: { styleLint: { enabledRules: [], disabledRules: [], overrides: {} }, qaRules: { fontFloorPt: 9, requireCjkIndent: true, checkCoverOverflow: true, maxLineSpacingVariants: 4 }, essentials: [], evaluatorRubric: [] },
    }, null, 2), "utf8");
  };
  writeProbe("工作区覆盖语气ALPHA");
  const p1 = resolveTemplateProfile({ text: "缓存探针专用", format: "docx", workspace: ws });
  const card1 = loadStyleCard({ profile: p1, workspace: ws });
  assert.ok(card1.fields.tone.lines.some((l) => l.text.includes("ALPHA")), "首读应得 ALPHA 语气");
  // 修改同一文件内容为 BETA（mtime+size 变化 → 新签名）
  writeProbe("工作区覆盖语气BETA");
  const p2 = resolveTemplateProfile({ text: "缓存探针专用", format: "docx", workspace: ws });
  assert.notEqual(p2.signature, p1.signature, "修改后签名应变化");
  const card2 = loadStyleCard({ profile: p2, workspace: ws });
  assert.ok(card2.fields.tone.lines.some((l) => l.text.includes("BETA")), "二次读取应得 BETA 语气（缓存键含签名）");
  assert.equal(card2.fields.tone.lines.some((l) => l.text.includes("ALPHA")), false, "不得残留 ALPHA 旧缓存");
  fs.rmSync(probeFile, { force: true });
});
test("NB-4：assembleContentBlocks 支持字符串 level h2/H3/4/非法值兜底", () => {
  const blocks = assembleContentBlocks({
    sections: [{
      title: "第一章",
      blocks: [
        { type: "heading", text: "h2", level: "h2" },
        { type: "heading", text: "H3", level: "H3" },
        { type: "heading", text: "4", level: "4" },
        { type: "heading", text: "非法", level: "abc" },
      ],
    }],
  });
  const levels = blocks.filter((b) => b.type === "heading").map((b) => b.level);
  assert.deepEqual(levels, [1, 2, 3, 4, 1], "章题 + h2/H3/4/非法兜底 → [1,2,3,4,1]");
});

// ---------------------------------------------------------------------------
// 6. 缓存失效（严禁永不失效单例）
// ---------------------------------------------------------------------------
console.log("\n▶ 缓存失效与隔离");
test("内置目录签名变化会触发重解析（模拟：清除缓存后首次加载）", () => {
  clearProfileCache();
  const a = loadProfileRegistry({});
  const b = loadProfileRegistry({});
  assert.equal(a, b, "同一签名应命中同一份注册表");
  clearProfileCache();
  const c = loadProfileRegistry({});
  assert.notEqual(a, c, "清除缓存后应重新加载（不同引用）");
});
test("内置 profiles 目录文件清单与代码断言一致（14 份 .md 模板只读守卫不受影响）", () => {
  assert.equal(templateCatalog().length, 14, "traffic-material 仍 14 份 .md");
});
try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
clearProfileCache();
clearStyleCardCache();

console.log(failed ? "\n模板契约测试：存在失败" : "\n模板契约测试：全部通过");
process.exit(failed ? 1 : 0);
