export type ParsedInput =
  | { readonly _tag: "New"; readonly target: string | null }
  | { readonly _tag: "Resume"; readonly sessionId: string | null }
  | { readonly _tag: "Close" }
  | { readonly _tag: "Stop" }
  | { readonly _tag: "Followup"; readonly message: string }
  | { readonly _tag: "Status" }
  | { readonly _tag: "Model"; readonly spec: string | null }
  | { readonly _tag: "Thinking"; readonly level: string | null }
  | { readonly _tag: "Compact"; readonly instructions: string | null }
  | { readonly _tag: "Help" }
  | { readonly _tag: "Prompt"; readonly text: string };

export const parseUserInput = (raw: string): ParsedInput => {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) {
    return { _tag: "Prompt", text: trimmed };
  }

  const spaceIdx = trimmed.search(/\s/);
  const head = (
    spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
  ).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx).trim();

  switch (head) {
    case "/new":
      return { _tag: "New", target: rest.length > 0 ? rest : null };
    case "/resume":
      return { _tag: "Resume", sessionId: rest.length > 0 ? rest : null };
    case "/close":
      return { _tag: "Close" };
    case "/stop":
      return { _tag: "Stop" };
    case "/followup":
      return rest.length > 0
        ? { _tag: "Followup", message: rest }
        : { _tag: "Help" };
    case "/status":
      return { _tag: "Status" };
    case "/model":
      return { _tag: "Model", spec: rest.length > 0 ? rest : null };
    case "/thinking":
      return { _tag: "Thinking", level: rest.length > 0 ? rest : null };
    case "/compact":
      return { _tag: "Compact", instructions: rest.length > 0 ? rest : null };
    case "/help":
      return { _tag: "Help" };
    default:
      // Forward unrecognized slash commands (e.g. OMP native commands / skills) directly to OMP.
      return { _tag: "Prompt", text: trimmed };
  }
};

export const HELP_TEXT = [
  "**omp-qq-bot 命令列表**",
  "",
  "- `/new [目录名或路径]` — 在指定目录开启新 OMP 会话",
  "- `/resume [session_id]` — 恢复最近或指定的 OMP 会话",
  "- `/close` — 关闭当前会话绑定（保留历史文件）",
  "- `/stop` — 中止当前运行中的任务并清空排队",
  "- `/followup <消息>` — 显式排入下一轮任务队列",
  "- `/status` — 查看当前工作区、会话、模型与运行状态",
  "- `/model [provider/model]` — 查看或切换模型",
  "- `/thinking [level]` — 查看或切换思考等级",
  "- `/compact [说明]` — 压缩当前会话上下文",
  "- `/help` — 显示本帮助信息",
  "",
  "直接发送普通消息即可开始对话；任务运行期间发送普通消息会实时引导（steer）当前任务。",
].join("\n");
