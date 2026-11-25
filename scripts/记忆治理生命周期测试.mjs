#!/usr/bin/env node
/**
 * 记忆治理生命周期回归（2026-11-23 三批落地）。
 *
 * 覆盖：
 *  1. 候选库隔离/归档：pending 不因 300 条上限被淘汰，终态归档到独立目录；
 *  2. 损坏保护：JSON 损坏时拒绝写入、保留原文件并留备份；
 *  3. pending 14 天过期；
 *  4. 新布局：完整条目写分类文件、MEMORY.md 只写索引；
 *  5. 复核/撤回/取代；
 *  6. 旧布局迁移（幂等 + 备份）；
 *  7. 全局用户记忆（scope=user）；
 *  8. 条目级召回；
 *  9. 长输入截断记账。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const 临时根 = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-memory-lifecycle-"));
process.env.OAW_MEMORY_PROPOSALS_FILE = path.join(临时根, "proposals.json");
process.env.OAW_MEMORY_ARCHIVE_DIR = path.join(临时根, "archive");
process.env.OAW_MEMORY_USER_FILE = path.join(临时根, "global", "USER.md");

const memory = await import("../server/记忆管理.mjs");
const recall = await import("../server/记忆召回.mjs");
const { buildContextSections } = await import("../server/上下文段落.mjs");
const { formatMemoryEntry } = await import("../server/记忆元数据.mjs");
const { acquireWriteLock, releaseWriteLock } = await import("../server/写入协调.mjs");

let failed = 0;
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    results.push(`  ✗ ${name}: ${error.message}`);
  }
}

function workspace(name) {
  const dir = path.join(临时根, name);
  fs.mkdirSync(path.join(dir, "memory"), { recursive: true });
  return dir;
}

function readProposals() {
  return JSON.parse(fs.readFileSync(process.env.OAW_MEMORY_PROPOSALS_FILE, "utf8"));
}

function writeProposals(items) {
  fs.writeFileSync(process.env.OAW_MEMORY_PROPOSALS_FILE, JSON.stringify(items), "utf8");
}

const 今天 = new Date().toISOString().slice(0, 10);

await test("候选库超限：pending 不淘汰，最旧终态归档", async () => {
  const ws = workspace("archive-ws");
  const nowIso = new Date().toISOString();
  const seeded = Array.from({ length: 299 }, (_, index) => ({
    id: `memory_pending_${index}`,
    category: "lesson",
    content: `待审条目 ${index}`,
    status: "pending",
    workspace: ws,
    createdAt: nowIso,
  }));
  seeded.push({
    id: "memory_old_approved",
    category: "lesson",
    content: "最旧已批准",
    status: "approved",
    workspace: ws,
    createdAt: "2025-01-01T00:00:00.000Z",
  });
  writeProposals(seeded);
  memory.createMemoryProposal({ workspace: ws, category: "经验教训", content: "第 301 条", source: { label: "测试" } });
  const after = readProposals();
  assert.equal(after.length, 300);
  assert.equal(after.some((item) => item.id === "memory_old_approved"), false, "最旧终态应被归档");
  assert.equal(after.filter((item) => item.status === "pending").length, 300, "pending 不应被淘汰");
  const archivedFiles = fs.readdirSync(process.env.OAW_MEMORY_ARCHIVE_DIR);
  assert.equal(archivedFiles.length, 1);
  const archived = JSON.parse(fs.readFileSync(path.join(process.env.OAW_MEMORY_ARCHIVE_DIR, archivedFiles[0]), "utf8"));
  assert.equal(archived.items[0].id, "memory_old_approved");
});

await test("候选库损坏：拒绝写入、保留原文件并留备份", async () => {
  writeProposals([{ id: "keep", status: "pending", content: "保留我", workspace: workspace("corrupt-ws") }]);
  const before = fs.readFileSync(process.env.OAW_MEMORY_PROPOSALS_FILE, "utf8");
  fs.writeFileSync(process.env.OAW_MEMORY_PROPOSALS_FILE, "{ 这不是合法 JSON", "utf8");
  assert.throws(
    () => memory.createMemoryProposal({ workspace: workspace("corrupt-ws"), category: "经验教训", content: "新条目", source: {} }),
    (error) => error.code === "MEMORY_STORE_CORRUPT",
  );
  assert.equal(fs.readFileSync(process.env.OAW_MEMORY_PROPOSALS_FILE, "utf8"), "{ 这不是合法 JSON", "损坏文件不应被覆盖");
  const backups = fs.readdirSync(临时根).filter((name) => name.includes("proposals.json.corrupt-"));
  assert.ok(backups.length >= 1, "应留损坏备份");
  writeProposals(JSON.parse(before));
});

await test("pending 超过 14 天自动过期", async () => {
  const ws = workspace("expire-ws");
  writeProposals([{
    id: "memory_expired",
    category: "lesson",
    content: "很久没审",
    status: "pending",
    workspace: ws,
    createdAt: "2025-01-01T00:00:00.000Z",
  }]);
  const list = memory.listMemoryProposals({ workspace: ws, status: "all" });
  assert.equal(list[0].status, "expired");
  assert.ok(readProposals()[0].history.some((item) => item.action === "expired"));
});

await test("新布局：完整条目写分类文件，MEMORY.md 只写索引", async () => {
  const ws = workspace("layout-ws");
  const written = memory.writeMemoryEntry({ workspace: ws, category: "项目事实", content: "默认坐标系 WGS84", scope: "project", confidence: 0.9 });
  assert.equal(written.ok, true);
  assert.match(written.id, /^mem_[0-9a-f]{8}$/);
  const category = fs.readFileSync(path.join(ws, "memory", "project_fact.md"), "utf8");
  const index = fs.readFileSync(path.join(ws, "memory", "MEMORY.md"), "utf8");
  assert.match(category, /默认坐标系 WGS84（置信度 0\.9 · 核验 \d{4}-\d{2}-\d{2} · 适用 project · id mem_[0-9a-f]{8}）/);
  assert.match(index, /\[mem_[0-9a-f]{8}\] 默认坐标系 WGS84（→ project_fact\.md）/);
  assert.ok(!/默认坐标系 WGS84（置信度/.test(index), "索引不应复制完整元数据");
  const health = memory.memoryHealth(ws);
  assert.equal(health.total, 1);
  assert.equal(health.withId, 1);
  assert.equal(health.entries[0].id, written.id);
  assert.ok(health.files.some((item) => item.file === "memory/project_fact.md"));
});

await test("复核/撤回/取代", async () => {
  const ws = workspace("entry-ws");
  const first = memory.writeMemoryEntry({ workspace: ws, category: "经验教训", content: "旧规则：先写大纲", scope: "project" });
  const verified = memory.verifyMemoryEntry({ workspace: ws, id: first.id });
  assert.equal(verified.ok, true);
  const inspected = memory.inspectMemoryEntries(ws);
  assert.equal(inspected.find((entry) => entry.id === first.id)?.lastVerified, 今天);
  const second = memory.writeMemoryEntry({ workspace: ws, category: "经验教训", content: "新规则：直接成稿", scope: "project", supersedes: first.id });
  assert.equal(second.ok, true);
  assert.equal(memory.inspectMemoryEntries(ws).some((entry) => entry.id === first.id), false, "旧条目应被取代");
  assert.ok(!fs.readFileSync(path.join(ws, "memory", "MEMORY.md"), "utf8").includes(first.id), "取代后不应留下死索引");
  const revoked = memory.revokeMemoryEntry({ workspace: ws, id: second.id, reason: "测试撤回" });
  assert.equal(revoked.ok, true);
  assert.equal(memory.inspectMemoryEntries(ws).some((entry) => entry.id === second.id), false);
  assert.ok(!fs.readFileSync(path.join(ws, "memory", "MEMORY.md"), "utf8").includes(second.id), "撤回后不应留下死索引");
});

await test("审批链不能绕过准入：敏感/超长候选被拒绝", async () => {
  const ws = workspace("admission-ws");
  const sensitive = memory.createMemoryProposal({ workspace: ws, category: "经验教训", content: "接口 Key 是 sk-abcdef1234567890abcd", scope: "project" });
  const sensitiveResult = memory.approveMemoryProposal(sensitive.id, {});
  assert.equal(sensitiveResult.ok, false);
  assert.equal(sensitiveResult.code, "MEMORY_ADMISSION_REJECTED");
  assert.equal(memory.inspectMemoryEntries(ws).some((entry) => entry.content.includes("sk-abcdef")), false);
  const longText = "原子事实".repeat(80);
  const longProposal = memory.createMemoryProposal({ workspace: ws, category: "经验教训", content: longText, scope: "project" });
  const longResult = memory.approveMemoryProposal(longProposal.id, {});
  assert.equal(longResult.ok, false);
  assert.equal(longResult.admission, "TOO_LONG");
  const future = memory.createMemoryProposal({ workspace: ws, category: "项目事实", content: "到期的原子事实", scope: "project", expiresAt: "2099-01-01" });
  assert.equal(future.expiresAt, "2099-01-01", "expiresAt 必须能通过提案路径往返");
  const old = memory.writeMemoryEntry({ workspace: ws, category: "项目事实", content: "OD 口径按早晚高峰", scope: "project" });
  const replacement = memory.createMemoryProposal({ workspace: ws, category: "项目事实", content: "OD 口径按早晚高峰与周末", scope: "project", supersedes: old.id });
  const replaced = memory.approveMemoryProposal(replacement.id, {});
  assert.equal(replaced.ok, true, "取代声明不应被自身旧条目的重复检测拦住");
  assert.equal(memory.inspectMemoryEntries(ws).some((entry) => entry.id === old.id), false);
});

await test("审批写冲突返回 409 可重试，候选保持 pending", async () => {
  const ws = workspace("conflict-ws");
  const proposal = memory.createMemoryProposal({ workspace: ws, category: "经验教训", content: "冲突测试条目", scope: "project" });
  const lock = acquireWriteLock({ workspace: ws, targetPath: path.join(ws, "memory", "lesson.md"), runId: "run-hold-lock" });
  try {
    const result = memory.approveMemoryProposal(proposal.id, {});
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(result.code, "MEMORY_WRITE_CONFLICT");
    assert.equal(result.retryable, true);
  } finally {
    releaseWriteLock(lock);
  }
  assert.equal(memory.listMemoryProposals({ workspace: ws, status: "pending" }).some((item) => item.id === proposal.id), true);
});

await test("旧布局迁移：幂等 + 备份 + 索引", async () => {
  const ws = workspace("migrate-ws");
  fs.writeFileSync(
    path.join(ws, "memory", "MEMORY.md"),
    ["# 记忆索引", "", "## 项目事实", "- 旧条目A", "- 旧条目B", formatMemoryEntry({ content: "带元数据D", confidence: 0.8, lastVerified: "2026-01-01", scope: "user", expiresAt: "2027-01-01" }), "", "## 经验教训", "- 旧经验C"].join("\n"),
    "utf8",
  );
  const first = memory.migrateMemoryLayout(ws);
  assert.equal(first.ok, true);
  assert.equal(first.migrated, 4);
  assert.ok(first.backup && fs.existsSync(path.join(ws, "memory", first.backup)));
  const index = fs.readFileSync(path.join(ws, "memory", "MEMORY.md"), "utf8");
  assert.match(index, /旧条目A（→ project_fact\.md）/);
  assert.match(index, /旧经验C（→ lesson\.md）/);
  const migratedCategory = fs.readFileSync(path.join(ws, "memory", "project_fact.md"), "utf8");
  assert.match(migratedCategory, /旧条目A/);
  assert.match(migratedCategory, /带元数据D（置信度 0.8 · 核验 2026-01-01 · 适用 user · id (?:mem_|legacy_)[0-9a-f]{8} · 到期 2027-01-01）/);
  const migratedEntry = memory.memoryHealth(ws).entries.find((entry) => entry.content.includes("带元数据D"));
  assert.equal(migratedEntry.lastVerified, "2026-01-01");
  assert.equal(migratedEntry.scope, "user");
  assert.equal(migratedEntry.expiresAt, "2027-01-01");
  const second = memory.migrateMemoryLayout(ws);
  assert.equal(second.migrated, 0, "重复迁移应幂等");
});

await test("全局用户记忆（scope=user）可跨工作区召回，且不被工作区同内容吞掉", async () => {
  const ws = workspace("global-ws");
  // 先在工作区写同内容（workspace scope），再要求存为用户级；user scope 不能被工作区重复判重吞掉。
  memory.writeMemoryEntry({ workspace: ws, category: "用户偏好", content: "默认中文、结论先行", scope: "workspace" });
  const written = memory.writeMemoryEntry({ workspace: ws, category: "用户偏好", content: "默认中文、结论先行", scope: "user", confidence: 0.8 });
  assert.equal(written.ok, true);
  assert.equal(written.written, true);
  assert.ok(fs.existsSync(process.env.OAW_MEMORY_USER_FILE));
  assert.match(fs.readFileSync(process.env.OAW_MEMORY_USER_FILE, "utf8"), /适用 user/);
  assert.match(fs.readFileSync(process.env.OAW_MEMORY_USER_FILE, "utf8"), /默认中文、结论先行/);
  const entries = recall.scanMemoryEntries(ws);
  const globalEntry = entries.find((entry) => entry.source === "global.memory" && entry.content.includes("默认中文"));
  assert.ok(globalEntry, "全局用户记忆应参与召回");
});

await test("跨 scope supersede 不会删除全局用户记忆", async () => {
  const ws = workspace("supersede-scope-ws");
  const globalEntry = memory.writeMemoryEntry({ workspace: ws, category: "用户偏好", content: "跨 scope 旧偏好", scope: "user" });
  const workspaceEntry = memory.writeMemoryEntry({ workspace: ws, category: "用户偏好", content: "跨 scope 新偏好", scope: "workspace", supersedes: globalEntry.id });
  assert.equal(workspaceEntry.ok, true);
  assert.equal(workspaceEntry.superseded, 0, "工作区写入不应跨 scope 删除全局条目");
  assert.ok(recall.scanMemoryEntries(ws).some((entry) => entry.source === "global.memory" && entry.content.includes("跨 scope 旧偏好")));
});

await test("条目级召回：只注入命中条目", async () => {
  const ws = workspace("recall-ws");
  memory.writeMemoryEntry({ workspace: ws, category: "项目事实", content: "OD 数据口径按早晚高峰统计", scope: "project" });
  memory.writeMemoryEntry({ workspace: ws, category: "项目事实", content: "汇报模板放在 templates/traffic-material", scope: "project" });
  memory.writeMemoryEntry({ workspace: ws, category: "经验教训", content: "长任务先做进度小结", scope: "project" });
  const result = recall.buildRecallContextSync({ workspace: ws, query: "OD 数据怎么统计" });
  assert.ok(result.items.some((item) => item.content.includes("OD 数据口径")));
  assert.ok(!result.text.includes("汇报模板放在"), "不相关条目不应注入");
  assert.ok(result.text.includes("条待复核") || result.items.every((item) => !item.stale));
});

await test("注入记账：段预算/字符闸触发时 dropped/truncated 可见", async () => {
  const injection = recall.composeMemoryInjection({
    memCtx: "字".repeat(2000),
    recall: { injectedBytes: 9000, truncated: false, selected: ["MEMORY.md"] },
    mode: "agent",
    fixedText: "x".repeat(2500),
    sectionBudget: 3000,
  });
  assert.ok(injection.metrics.droppedChars > 0);
  assert.equal(injection.metrics.truncated, true);
  assert.ok(injection.metrics.injectedBytes <= 3000 - 2500 - 64 + 3);
  assert.ok(injection.text.length < 2000);
});

await test("到期条目不再参与召回，但仍可被健康度列出", async () => {
  const ws = workspace("expiry-entry-ws");
  memory.writeMemoryEntry({ workspace: ws, category: "项目事实", content: "已经过期的口径", scope: "project", expiresAt: "2020-01-01" });
  const result = recall.buildRecallContextSync({ workspace: ws, query: "过期口径" });
  assert.equal(result.items.some((item) => item.content.includes("已经过期的口径")), false);
  const health = memory.memoryHealth(ws);
  assert.ok(health.expired >= 1);
  assert.ok(health.entries.some((entry) => entry.content.includes("已经过期的口径") && entry.expired));
});

await test("记忆注入桥：载荷只被取一次，扩展写入 system sections.memory", async () => {
  const bridge = await import("../server/记忆注入桥.mjs");
  const extension = (await import("../server/pi-extensions-memory/记忆上下文.js")).default;
  bridge.clearMemoryInjections();
  const prompt = "桥接测试提示词";
  const cwd = "C:/tmp/bridge-ws";
  assert.equal(bridge.putMemoryInjection({ cwd, prompt, text: "记忆条目X", metrics: { injectedChars: 5 } }), true);
  assert.equal(bridge.takeMemoryInjection({ cwd, prompt })?.text, "记忆条目X");
  assert.equal(bridge.takeMemoryInjection({ cwd, prompt }), null, "取后应删除");
  const handlers = {};
  extension({ on: (name, handler) => { handlers[name] = handler; } });
  bridge.putMemoryInjection({ cwd, prompt, text: "记忆条目Y" });
  const event = { prompt, systemPromptOptions: { cwd, sections: { existing: "x" } } };
  handlers.before_agent_start(event);
  assert.match(event.systemPromptOptions.sections.memory, /记忆条目Y/);
  assert.match(event.systemPromptOptions.sections.memory, /不是用户发言/);
  assert.equal(event.systemPromptOptions.sections.existing, "x");
  const second = { prompt, systemPromptOptions: { cwd, sections: {} } };
  handlers.before_agent_start(second);
  assert.equal(second.systemPromptOptions.sections.memory, undefined, "无载荷不应注入");
});

await test("长输入截断：droppedBytes 可记账", async () => {
  const longText = "规".repeat(10000);
  const sections = buildContextSections({ userText: longText });
  const user = sections.find((section) => section.id === "user-input");
  assert.equal(user.truncated, true);
  assert.ok(user.droppedBytes > 0);
  assert.ok(user.keptBytes < user.originalBytes);
});

try { fs.rmSync(临时根, { recursive: true, force: true }); } catch {}

console.log("\n记忆治理生命周期：");
for (const line of results) console.log(line);
if (failed) {
  console.error("\n记忆治理生命周期：存在失败");
  process.exit(1);
}
console.log("\n记忆治理生命周期：全部通过");
