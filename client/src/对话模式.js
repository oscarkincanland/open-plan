/**
 * 对话工作模式元数据（Chat / Work / Review）。
 *
 * 2026-12-08：从 ChatPanel 抽到独立模块，供输入区/侧栏品牌行/顶栏兜底共用，
 * 避免模式文案、图标与提示词前缀出现第二份事实源。
 */
export const MODE_META = {
  chat: {
    label: "Chat",
    shortLabel: "Chat",
    icon: "search",
    title: "Chat：只读检索知识库、Skills 和工作区资料，不修改文件",
    hint: "只读检索",
    prefix: "[模式: Chat] 只进行知识库、Skills 和工作区资料检索；不要修改文件、执行脚本或生成产物。若用户要求修改，请转为 Agent 任务。\n",
  },
  agent: {
    label: "Work",
    shortLabel: "Work",
    icon: "tool",
    title: "Work：调用工具执行分析、编辑并生成工作产物，实际权限由运行环境决定",
    hint: "执行与产出",
    prefix: "[模式: Work] 可以调用完整 skills 和工具执行分析、修改并生成新文件（文档/HTML/PPT 等），Office CLI 会按任务需要自动选择；实际写入和联网能力以运行环境预检结果为准。\n",
  },
  review: {
    label: "Review",
    shortLabel: "Review",
    icon: "shield",
    title: "Review：依据实际读取的规范生成审查报告与批注副本，确认后才写回原文",
    hint: "审查与副本",
    prefix: "[模式: Review] 先识别材料并读取规范库中的实际依据，生成审查报告和批注副本；用户明确确认前不得修改原文件。\n",
  },
};

export const CONVERSATION_MODES = Object.freeze(["chat", "agent", "review"]);
