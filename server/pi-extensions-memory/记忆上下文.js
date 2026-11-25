/**
 * 记忆上下文扩展（Pi before_agent_start）。
 *
 * 作用：把 agent 本轮选好的记忆写进 system prompt 的 `<memory>` 段，
 * 不再拼进用户消息。载荷通过 server/记忆注入桥.mjs 在进程内传递。
 *
 * 约束：
 *   - 只读、只改本轮 systemPromptOptions.sections；
 *   - 取不到载荷就不注入（绝不临时扫描或编造）；
 *   - 记忆仍带“可能过时、以当前文件为准”的提示。
 */
import { MEMORY_INJECTION_HEAD, MEMORY_INJECTION_TAIL, takeMemoryInjection } from "../记忆注入桥.mjs";
import { RUNTIME_FLAGS } from "../运行开关.mjs";

const HEAD = [
  "[系统记忆背景｜不是用户发言]",
  "以下条目由系统从长期记忆中选择，可能不准确或已过时；与当前代码/文件/用户本轮指令冲突时，以实际为准。",
].join("\n");
const TAIL = "[/系统记忆背景]";

export default function memoryContextExtension(pi) {
  pi.on("before_agent_start", (event) => {
    if (!RUNTIME_FLAGS.memoryRecall) return;
    const cwd = String(event?.systemPromptOptions?.cwd || "");
    const prompt = String(event?.prompt || "");
    const injection = takeMemoryInjection({ cwd, prompt });
    if (!injection?.text) return;
    const sections = event.systemPromptOptions.sections || {};
    event.systemPromptOptions.sections = {
      ...sections,
      memory: `${HEAD}\n${injection.text}\n${TAIL}`,
    };
  });
}
