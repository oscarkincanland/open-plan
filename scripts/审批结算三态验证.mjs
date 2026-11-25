// 2026-11-23-002 v2 行为验证：直接调用 resolveToolApproval，覆盖三态。
// 用临时 OAW 目录隔离，不触碰真实 .oaw。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const approvalModulePath = path.resolve(here, "..", "server", "审批策略.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "approval-v2-"));
process.env.OAW_PENDING_APPROVALS_FILE = path.join(tmp, "pending-approvals.json");
process.env.OAW_PERMISSIONS_FILE = path.join(tmp, "permissions.json");

const mod = await import(pathToFileURL(approvalModulePath).href);
const { resolveToolApproval, requireToolApproval, listPendingApprovals } = mod;

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

// ---------- 1. 本地持有：应真正 resolve ----------
const emitted = [];
const emit = (type, payload) => emitted.push({ type, payload });

const waitApproval = requireToolApproval({
  entry: { activeRunId: "run_t", threadId: "thread_t", clientId: "c1" },
  tool: "canvas_delete",
  input: "board-x",
  runId: "run_t",
  threadId: "thread_t",
  emit,
});
// 取出这次产生的 approval id
const pendingList = listPendingApprovals();
check("1a. requireToolApproval 产生了一条 pending", pendingList.length === 1, `count=${pendingList.length}`);
const localId = pendingList[0]?.id;

const r1 = resolveToolApproval(localId, "allow");
check("1b. 本地持有 → via=local", r1.ok === true && r1.via === "local", JSON.stringify(r1));
let settled = false;
await Promise.race([waitApproval.then(() => (settled = true)).catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
check("1c. 被阻塞的 Promise 真的被唤醒", settled === true, `settled=${settled}`);

// ---------- 2. 重复提交：幂等，不改写终态 ----------
const before = JSON.parse(fs.readFileSync(process.env.OAW_PENDING_APPROVALS_FILE, "utf8"));
const rec = before.find((x) => x.id === localId);
const r2 = resolveToolApproval(localId, "deny");
const after = JSON.parse(fs.readFileSync(process.env.OAW_PENDING_APPROVALS_FILE, "utf8"));
const rec2 = after.find((x) => x.id === localId);
check("2a. 重复提交 → via=idempotent", r2.ok === true && r2.via === "idempotent", JSON.stringify(r2));
check("2b. 终态未被改写（approved 不被 deny 覆盖）", rec2.status === rec.status && rec2.decision === rec.decision,
  `before=${rec.status}/${rec.decision} after=${rec2.status}/${rec2.decision}`);

// ---------- 3. 磁盘有 pending 但无本地 Promise → 409 ----------
const orphanId = "approval_orphan_" + Date.now();
const items = JSON.parse(fs.readFileSync(process.env.OAW_PENDING_APPROVALS_FILE, "utf8"));
items.push({ id: orphanId, tool: "canvas_delete", input: "x", runId: null, threadId: null, status: "pending", createdAt: new Date().toISOString() });
fs.writeFileSync(process.env.OAW_PENDING_APPROVALS_FILE, JSON.stringify(items, null, 2));

const r3 = resolveToolApproval(orphanId, "allow");
check("3a. 无本地持有 → ok=false", r3.ok === false, JSON.stringify(r3));
check("3b. code=APPROVAL_LOST", r3.code === "APPROVAL_LOST", r3.code);
const after3 = JSON.parse(fs.readFileSync(process.env.OAW_PENDING_APPROVALS_FILE, "utf8"));
const rec3 = after3.find((x) => x.id === orphanId);
check("3c. 不擅自把 pending 改写成 expired/approved", rec3.status === "pending", `status=${rec3.status}`);

// ---------- 4. 不存在的 id ----------
const r4 = resolveToolApproval("approval_does_not_exist", "allow");
check("4a. 不存在 → APPROVAL_NOT_FOUND", r4.ok === false && r4.code === "APPROVAL_NOT_FOUND", JSON.stringify(r4));

fs.rmSync(tmp, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
console.log(`\n== ${results.length - failed.length}/${results.length} passed ==`);
process.exit(failed.length ? 1 : 0);
