import "dotenv/config";
import { appendFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { runScrape, type RunResult } from "../sources/run";
import { endDb, setMetaTime } from "../lib/db";
import type { SourceConfig } from "../lib/types";
import { SOURCES } from "../sources/config";
import { shouldCollectInSeoul } from "./collection-route";
import { collectInSeoul, seoulCollectionFailure } from "./remote";
import { retryScrapeBusy } from "./retry-busy";
import { retryTransientSources, shouldRetrySource } from "./retry-sources";
import { log } from "../lib/logger";

// 사용법:
//   tsx src/scraper/scrape.ts --all            # enabled 인 모든 소스(순차, 정중)
//   tsx src/scraper/scrape.ts --source cse     # 특정 소스만
//   tsx src/scraper/scrape.ts --source cse --dry  # DB 저장 없이 파싱 결과만 출력

function parseArgs(argv: string[]) {
  const out: { source?: string; all?: boolean; dry?: boolean; since?: string; maxPages?: number } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--source") out.source = argv[++i];
    else if (a === "--all") out.all = true;
    else if (a === "--dry") out.dry = true;
    else if (a === "--since") out.since = argv[++i];
    else if (a === "--max-pages") {
      out.maxPages = Number(argv[++i]);
      if (!Number.isInteger(out.maxPages) || out.maxPages < 1 || out.maxPages > 200) throw new Error('max-pages는 1~200 정수여야 합니다');
    }
    else throw new Error(`알 수 없는 인자: ${a}`);
  }
  return out;
}

function workflowEscape(s: string): string {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function markdownCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

async function writeGithubSummary(results: RunResult[], totalNew: number): Promise<void> {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (!path) return;
  const failed = results.filter((r) => r.error || r.pending);
  const rows = results.map((r) =>
    `| ${r.source} | ${r.error ? `❌ ${markdownCell(r.error)}` : r.pending ? '⚠ 과거 글 보충 미완료' : "✅ 성공"} | ${r.pages ?? 0} | ${r.total ?? "-"} | ${r.inserted ?? 0} |`,
  );
  const body = [
    "# 공지 자동 수집 결과",
    "",
    `- 전체: **${results.length}개 소스**`,
    `- 성공: **${results.length - failed.length}개** / 실패: **${failed.length}개**`,
    `- 신규 공지: **${totalNew}건**`,
    "",
    "| 출처 | 상태 | 확인 페이지 | 수집 건수 | 신규 |",
    "|---|---|---:|---:|---:|",
    ...rows,
    "",
  ].join("\n");
  await appendFile(path, body, "utf8");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const started=Date.now();
  log.info(`수집 시작${args.dry ? " (dry-run)" : ""}`);
  const targets=SOURCES.filter(s=>s.enabled && (!args.source || s.id===args.source));
  if (!targets.length) throw new Error('수집 대상이 없습니다');
  const remoteOrigin=args.dry ? undefined : process.env.SCRAPER_REMOTE_ORIGIN;
  const report=(r:RunResult)=>{
    if (r.error || r.pending) {
      const message=r.error ?? '페이지 한도 도달 — 과거 글 보충 미완료';
      log.error(`[${r.source}] 수집 미완료 — ${message} (저장 ${r.total ?? 0}건)`);
      if (process.env.GITHUB_ACTIONS==='true') console.error(`::error title=공지 수집 실패 · ${r.source}::${workflowEscape(message)}`);
    } else {
      log.info(`[${r.source}] ${r.pages}페이지 / ${r.total}건 (신규 ${r.inserted ?? 0} / 갱신 ${r.updated ?? 0})`);
      if (args.dry) for(const item of r.samples ?? []) log.info(`  ${item.publishedDate ?? '날짜 없음'} ${item.title}`);
    }
    if (r.rejectedFutureDates) log.warn(`[${r.source}] 미래 게시일 ${r.rejectedFutureDates}건 차단`);
  };
  let repairedDates = 0;
  // Give a second pass enough room under the 15-minute Actions job limit.
  const retryCutoff = started + 8 * 60_000;
  async function collect(
    selected: SourceConfig[],
    { onResult, retrying = false }: { onResult?: (result: RunResult) => void; retrying?: boolean },
  ): Promise<RunResult[]> {
    const results: RunResult[] = [];
    const inSeoul = (source: SourceConfig) =>
      shouldCollectInSeoul(source.listUrl, Boolean(remoteOrigin), retrying);
    const local = selected.filter(source => !inSeoul(source));
    if (local.length) {
      if (retrying && remoteOrigin) {
        log.info(`GitHub 실행 서버에서 재수집 — ${local.map(source => source.id).join(", ")}`);
      }
      try {
        const localResult = await retryScrapeBusy(() => runScrape({
          sourceIds: local.map(source => source.id),
          dry: args.dry,
          since: args.since,
          maxPages: args.maxPages,
          budgetMs: retrying ? 60_000 : undefined,
        }, onResult), retrying ? { waitMs: 15_000 } : undefined);
        results.push(...localResult.results);
        repairedDates += localResult.repairedDates;
      } catch (error) {
        if (!retrying) throw error;
        for (const source of local) results.push({
          source: source.id, pending: true, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    for (const source of selected.filter(inSeoul)) {
      if (retrying && Date.now() >= retryCutoff) break;
      let result: RunResult;
      log.info(`[${source.id}] 서울 서버에서 ${retrying ? "재수집" : "수집"}`);
      try { result = await collectInSeoul(remoteOrigin!, source.id, args.since, args.maxPages); }
      catch (error) { result = seoulCollectionFailure(source.id, error); }
      results.push(result);
      onResult?.(result);
    }
    return results;
  }
  const first = await collect(targets, { onResult: result => {
    if (!args.dry && shouldRetrySource(result)) {
      log.warn(`[${result.source}] 첫 시도 실패 — ${result.error}. 나머지 게시판 수집 후 다시 확인합니다.`);
    } else report(result);
  } });
  const results = args.dry ? first : await retryTransientSources(first, async ids => {
    if (Date.now() + 10_000 >= retryCutoff) {
      log.warn("작업 시간 한도에 가까워 이번 실행의 추가 재시도를 건너뜁니다.");
      return [];
    }
    log.info(`일시 오류 게시판만 한 차례 재시도합니다 — ${ids.join(", ")}`);
    await setTimeout(10_000);
    return collect(targets.filter(source => ids.includes(source.id)), { retrying: true });
  });
  if (!args.dry) results.forEach((result, index) => {
    if (shouldRetrySource(first[index])) report(result);
  });
  const totalNew=results.reduce((sum,r)=>sum+(r.inserted??0),0);
  const rejectedFutureDates=results.reduce((sum,r)=>sum+(r.rejectedFutureDates??0),0);
  const ok=results.filter(r=>!r.error && !r.pending).length;
  if (!args.dry && !args.source && ok===targets.length) await setMetaTime('last_full_refresh',started);
  log.info(`완료 — 성공 ${ok}/${results.length} 소스, 신규 ${totalNew}건`);
  if (rejectedFutureDates || repairedDates) log.warn(`날짜 보호 — 유입 차단 ${rejectedFutureDates}건 / 기존 데이터 복구 ${repairedDates}건`);
  try { await writeGithubSummary(results,totalNew); }
  catch(error) { log.warn(`GitHub 실행 요약 작성 실패 — ${error instanceof Error ? error.message : String(error)}`); }
  if (ok<results.length) process.exitCode=1;
  await endDb();
}

main().catch(async error=>{
  log.error(error);
  await endDb().catch(()=>{});
  process.exit(1);
});
