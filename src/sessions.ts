/**
 * OpenCode session list for the `/acp-session` bridge command.
 *
 * Runs the command named by `SESSION_LIST_CMD` (default
 * `opencode session list --format json -n 10`) in the agent's working
 * directory (the list is per project) and formats the newest sessions as
 * a short Chinese report. The ids come back too, so `/acp-switch <n>` can
 * load the session index `n` listed. No LLM is involved, so the command
 * answers without spending an agent turn.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const DEFAULT_SESSION_LIST_CMD = "opencode session list --format json -n 10";
const CMD_TIMEOUT_MS = 20_000;
const TITLE_MAX_CHARS = 60;

/** One entry of `opencode session list --format json`. */
interface OpencodeSession {
  id: string;
  title: string;
  /** Last update, epoch milliseconds. */
  updated: number;
}

/** What `/acp-switch` needs to know about a listed session. */
export interface ListedSession {
  sessionId: string;
  title: string;
}

export interface SessionList {
  text: string;
  /** Newest first; index `n - 1` is what `/acp-switch n` loads. */
  sessions: ListedSession[];
}

/** ISO string in China Standard Time (no DST, so a fixed offset is exact). */
const cst = (d: Date) => new Date(d.getTime() + 8 * 3_600_000).toISOString();

/**
 * One `/acp-session` run: list the newest OpenCode sessions of `cwd` and
 * format them.
 */
export async function listOpencodeSessions(
  cwd: string,
  cmd: string = DEFAULT_SESSION_LIST_CMD,
): Promise<SessionList> {
  // shortcut: whitespace split, no quoting; upgrade if a path with spaces shows up.
  const [command, ...args] = (cmd.trim() || DEFAULT_SESSION_LIST_CMD).split(/\s+/);
  const { stdout } = await execFileAsync(command, args, {
    cwd,
    timeout: CMD_TIMEOUT_MS,
    // On Windows, shell mode avoids ENOENT for the `opencode` cmd shim.
    shell: process.platform === "win32",
    windowsHide: true,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `\`${cmd}\` 的输出不是 JSON 列表（SESSION_LIST_CMD 需要输出 JSON，例如加 --format json）`,
    );
  }
  const sessions = (parsed as OpencodeSession[])
    .filter((session) => typeof session?.id === "string" && session.id)
    .map((session) => ({
      sessionId: session.id,
      title: String(session.title ?? ""),
      updated: Number(session.updated),
    }));
  return {
    sessions: sessions.map(({ sessionId, title }) => ({ sessionId, title })),
    text: formatSessionList(cwd, sessions, new Date()),
  };
}

function formatSessionList(
  cwd: string,
  sessions: Array<ListedSession & { updated: number }>,
  now: Date,
): string {
  const lines = [
    sessions.length
      ? `📋 OpenCode 会话 · 最近 ${sessions.length} 个`
      : "📋 OpenCode 会话",
    "━━━━━━━━━━━━",
    "",
  ];
  if (sessions.length === 0) lines.push("该项目下还没有 OpenCode 会话。");
  sessions.forEach((session, index) => {
    const title = (session.title || "Untitled session").replace(/\s+/g, " ").trim();
    const shown = title.length > TITLE_MAX_CHARS ? `${title.slice(0, TITLE_MAX_CHARS)}…` : title;
    const updated = new Date(session.updated).getTime();
    const when = Number.isNaN(updated)
      ? ""
      : ` · ${cst(new Date(updated)).slice(5, 16).replace("T", " ")}`;
    lines.push(`${index + 1}. ${shown}${when}`);
  });
  lines.push(
    "",
    "━━━━━━━━━━━━",
    `📁 ${cwd}`,
    `⏱ ${cst(now).slice(11, 16)} 生成 · opencode session list`,
  );
  if (sessions.length > 0) lines.push("↳ 发 /acp-switch <序号> 切换到对应会话");
  return lines.join("\n");
}

export function formatSessionListError(message: string): string {
  return [
    "⚠️ 会话列表获取失败",
    "",
    message,
    "",
    "请确认 opencode 已安装并在 PATH 中，稍后重试。",
  ].join("\n");
}
