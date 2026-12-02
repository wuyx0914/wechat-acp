/**
 * GitHub trending repos for the `/acp-repos` bridge command.
 *
 * Searches the GitHub REST API for repositories created in the last 14
 * days with at least 500 stars, sorted by stars — the star-floored form
 * of the query `github_trending_top100.py` uses — so there is no page
 * scraping. One Messages-API call adds a Chinese one-liner per repo; no
 * step spins up an agent turn. Every run prunes the record of sent repos
 * first (30-day expiry), replays the last report while it is under 23
 * hours old, and otherwise searches, records and reports up to the day's
 * remaining quota of 10.
 */

import { readFile, writeFile } from "node:fs/promises";

const GITHUB_TIMEOUT_MS = 20_000;
const LLM_TIMEOUT_MS = 30_000;
const SEARCH_WINDOW_DAYS = 14;
/**
 * Default star floor for the search (`MIN_STARS` in the environment
 * overrides it). Without a floor the 14-day creation window spans
 * millions of repos and GitHub's sort times out with a 502; at 500 the
 * window holds ~90 repos, so quiet days send fewer than 10.
 */
export const DEFAULT_MIN_STARS = 500;
const DAY_MS = 24 * 3_600_000;
const PICK_PER_DAY = 10;
const EXPIRE_DAYS = 30;
/** Just under a day, so a call at the same time tomorrow gets a fresh report. */
const CACHE_TTL_MS = 23 * 3_600_000;
/** Search allows 10 unauthenticated calls per minute; 5 pages (500 repos) leaves headroom. */
const MAX_PAGES = 5;
const DEFAULT_LLM_MODEL = "glm-5.3-flash";

export interface ReposOptions {
  /** GitHub PAT; lifts the search quota from 10 to 30 requests per minute. */
  githubToken?: string;
  /** Star floor for the search; defaults to {@link DEFAULT_MIN_STARS}. */
  minStars?: number;
  /** Anthropic-compatible endpoint writing the Chinese commentary. Omit to skip it. */
  llm?: { baseUrl: string; token: string; model?: string };
}

/** One sent repo, keyed by lowercase `owner/repo`. */
interface SentRecord {
  full_name: string;
  sent_at: string;
  stars?: number;
}
type SentRecords = Record<string, SentRecord>;

/** The last report, replayed until `expires_at` so repeat calls cost nothing. */
interface CachedReport {
  expires_at: string;
  text: string;
}

/** Subset of a repository item in GitHub's search response. */
interface GitHubRepo {
  full_name: string;
  description: string | null;
  language: string | null;
  stargazers_count: number;
  created_at: string;
}

interface ReportContext {
  picked: GitHubRepo[];
  comments: Array<string | undefined>;
  fetched: number;
  recordCount: number;
  capped: boolean;
  note?: string;
}

/** ISO string in China Standard Time (no DST, so a fixed offset is exact). */
const cst = (d: Date) => new Date(d.getTime() + 8 * 3_600_000).toISOString();

async function searchPage(
  since: string,
  page: number,
  token: string | undefined,
  minStars: number,
): Promise<GitHubRepo[]> {
  const url =
    "https://api.github.com/search/repositories" +
    `?q=${encodeURIComponent(`created:>${since} stars:>${minStars}`)}` +
    `&sort=stars&order=desc&per_page=100&page=${page}`;
  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "wechat-acp",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  } catch (err) {
    const reason =
      err instanceof Error && err.name === "TimeoutError"
        ? "请求超时"
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`api.github.com 请求失败（${reason}）`);
  }
  if (!res.ok) {
    // 403 is how GitHub reports an exhausted search quota.
    const hint =
      res.status === 403 ? "（限流：未登录 10 次/分钟，配置 GITHUB_TOKEN 可提到 30 次/分钟）" : "";
    throw new Error(`api.github.com 返回 HTTP ${res.status}${hint}`);
  }
  return ((await res.json()) as { items?: GitHubRepo[] }).items ?? [];
}

/**
 * One Chinese one-liner per repo through the Anthropic-compatible
 * Messages API. Entries the model skipped stay `undefined`.
 */
async function commentRepos(
  repos: GitHubRepo[],
  llm: NonNullable<ReposOptions["llm"]>,
): Promise<Array<string | undefined>> {
  const listing = repos
    .map(
      (repo, index) =>
        `${index + 1}. ${repo.full_name} | ${repo.language ?? "—"} | ⭐${repo.stargazers_count} | ${repo.description ?? ""}`,
    )
    .join("\n");
  const res = await fetch(`${llm.baseUrl.replace(/\/+$/, "")}/v1/messages`, {
    method: "POST",
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      Authorization: `Bearer ${llm.token}`,
    },
    body: JSON.stringify({
      model: llm.model ?? DEFAULT_LLM_MODEL,
      max_tokens: 1024,
      temperature: 0.3,
      // GLM models think by default and spend the whole budget before answering.
      thinking: { type: "disabled" },
      system:
        "你是「GitHub 热门仓库」栏目的编辑。用户会给出一个仓库列表，请为每个仓库写一句中文点评（不超过 40 个字）：" +
        "说清它解决什么问题、亮点在哪、适合谁用。描述为空时根据仓库名和语言合理推测，不要编造事实。" +
        `严格按格式输出：每个序号各一行、共 ${repos.length} 行，不能遗漏或合并，以「序号. 」开头，` +
        "只写点评，不要重复仓库名，不要标题、总结或 Markdown。",
      messages: [{ role: "user", content: listing }],
    }),
  });
  if (!res.ok) throw new Error(`LLM 返回 HTTP ${res.status}`);
  const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
  const text = (data.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  const comments: Array<string | undefined> = repos.map(() => undefined);
  for (const [, index, body] of text.matchAll(/^\s*\**(\d{1,2})[.、．)：:]\**\s*(.+?)\s*$/gm)) {
    const i = Number(index) - 1;
    const repo = repos[i];
    if (!repo) continue;
    let comment = body.replace(/\*\*/g, "").trim();
    const name = repo.full_name.toLowerCase();
    if (comment.toLowerCase().startsWith(name)) {
      comment = comment.slice(name.length).replace(/^[\s:：\-—·|]+/, "").trim();
    }
    comments[i] = comment || undefined;
  }
  return comments;
}

async function loadRecords(file: string): Promise<SentRecords> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  // A corrupt record must fail loudly: an empty one would re-send every repo.
  return JSON.parse(text) as SentRecords;
}

/**
 * Drop entries older than {@link EXPIRE_DAYS}. A broken timestamp restarts
 * the clock instead of expiring so a damaged record never re-sends.
 */
function prune(records: SentRecords, now: Date): SentRecords {
  const kept: SentRecords = {};
  for (const [key, rec] of Object.entries(records)) {
    const sentAt = new Date(rec.sent_at).getTime();
    if (Number.isNaN(sentAt)) rec.sent_at = now.toISOString();
    else if (now.getTime() - sentAt > EXPIRE_DAYS * DAY_MS) continue;
    kept[key] = rec;
  }
  return kept;
}

async function saveRecords(file: string, records: SentRecords): Promise<void> {
  const sorted = Object.fromEntries(
    Object.entries(records).sort(([a], [b]) => a.localeCompare(b)),
  );
  await writeFile(file, `${JSON.stringify(sorted, null, 2)}\n`, "utf8");
}

const cacheFileOf = (recordFile: string) => `${recordFile.replace(/\.json$/, "")}.cache.json`;

/** The last report while it is under {@link CACHE_TTL_MS} old. */
async function loadCachedReport(file: string, now: Date): Promise<string | undefined> {
  try {
    const cached = JSON.parse(await readFile(file, "utf8")) as CachedReport;
    return new Date(cached.expires_at).getTime() > now.getTime() ? cached.text : undefined;
  } catch {
    return undefined; // A missing or damaged cache only costs a fresh run.
  }
}

/**
 * One `/acp-repos` run: prune the record, replay the cached report if it
 * is still fresh, otherwise search GitHub, comment, record and cache.
 */
export async function fetchTrendingRepos(
  recordFile: string,
  opts: ReposOptions = {},
): Promise<string> {
  const now = new Date();
  const records = prune(await loadRecords(recordFile), now);
  await saveRecords(recordFile, records);

  const cacheFile = cacheFileOf(recordFile);
  const cached = await loadCachedReport(cacheFile, now);
  if (cached) return cached;

  const today = cst(now).slice(0, 10);
  const sentToday = Object.values(records).filter(
    (rec) => cst(new Date(rec.sent_at)).slice(0, 10) === today,
  ).length;
  const quota = PICK_PER_DAY - sentToday;

  const picked: GitHubRepo[] = [];
  const seen = new Set<string>();
  if (quota > 0) {
    const minStars = opts.minStars ?? DEFAULT_MIN_STARS;
    const since = new Date(now.getTime() - SEARCH_WINDOW_DAYS * DAY_MS)
      .toISOString()
      .slice(0, 10);
    for (let page = 1; page <= MAX_PAGES && picked.length < quota; page++) {
      for (const repo of await searchPage(since, page, opts.githubToken, minStars)) {
        const key = repo.full_name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        if (!(key in records)) picked.push(repo);
        if (picked.length === quota) break;
      }
    }
  }
  if (picked.length === 0) {
    return formatReport(now, {
      picked,
      comments: [],
      fetched: seen.size,
      recordCount: Object.keys(records).length,
      capped: quota <= 0,
    });
  }

  let comments: Array<string | undefined> = [];
  let note: string | undefined;
  if (!opts.llm) {
    note = "⚠️ 未配置 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN，跳过中文点评";
  } else {
    try {
      comments = await commentRepos(picked, opts.llm);
    } catch (err) {
      note = `⚠️ 中文点评生成失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // Record only once the report is final, so a crash before this point loses nothing.
  const stamp = now.toISOString();
  for (const repo of picked) {
    records[repo.full_name.toLowerCase()] = {
      full_name: repo.full_name,
      sent_at: stamp,
      stars: repo.stargazers_count,
    };
  }
  await saveRecords(recordFile, records);
  const text = formatReport(now, {
    picked,
    comments,
    fetched: seen.size,
    recordCount: Object.keys(records).length,
    capped: false,
    note,
  });
  await writeFile(
    cacheFile,
    JSON.stringify({
      expires_at: new Date(now.getTime() + CACHE_TTL_MS).toISOString(),
      text,
    }),
    "utf8",
  );
  return text;
}

function formatReport(now: Date, ctx: ReportContext): string {
  const lines = [
    `🚀 GitHub 近 ${SEARCH_WINDOW_DAYS} 天新晋热门 · ${cst(now).slice(0, 10)}`,
    "━━━━━━━━━━━━",
    "",
  ];
  if (ctx.picked.length === 0) {
    lines.push(
      ctx.capped
        ? `今日已推送 ${PICK_PER_DAY} 个，达到每日上限，明天再来。`
        : `近 ${SEARCH_WINDOW_DAYS} 天新建的高星仓库都已推送过，今日无新上榜。`,
    );
  }
  ctx.picked.forEach((repo, index) => {
    const age = Math.floor((now.getTime() - new Date(repo.created_at).getTime()) / DAY_MS);
    lines.push(
      `${index + 1}. ${repo.full_name} · ${repo.language ?? "—"} · ⭐ ${repo.stargazers_count}` +
        ` · ${age < 1 ? "今天" : `${age} 天前`}新建`,
    );
    const detail = ctx.comments[index] ?? repo.description?.trim().slice(0, 200);
    if (detail) lines.push(`   ${detail}`);
  });
  lines.push(
    "",
    "━━━━━━━━━━━━",
    `📊 抓取 ${ctx.fetched} 个 / 过滤已推送 ${ctx.fetched - ctx.picked.length} 个 / 记录库共 ${ctx.recordCount} 条（${EXPIRE_DAYS} 天自动过期）`,
    `⏱ ${cst(now).slice(11, 16)} 生成 · 数据 GitHub Search API`,
  );
  if (ctx.note) lines.push(ctx.note);
  return lines.join("\n");
}

export function formatReposError(message: string): string {
  return [
    "⚠️ 今日抓取失败",
    "",
    message,
    "",
    "请稍后重试；若一直失败，检查网络、GITHUB_TOKEN 或 GitHub API 限流。",
  ].join("\n");
}
