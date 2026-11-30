import assert from "node:assert/strict";
import test from "node:test";
import { SOURCES } from "../src/sources/config";
import { EMPTY_FIRST_PAGE_ERROR, type RunResult } from "../src/sources/run";
import { shouldCollectInSeoul } from "../src/scraper/collection-route";
import { seoulCollectionFailure } from "../src/scraper/remote";
import { retryTransientSources, shouldRetrySource } from "../src/scraper/retry-sources";

test("한 차례 추가 수집은 일시적 연결 실패와 첫 페이지 0건에만 적용된다", async () => {
  const successful: RunResult = { source: "cse", total: 10, inserted: 1 };
  const hardFailure: RunResult = { source: "library", error: "HTTP 403", pending: true };
  const incomplete: RunResult = { source: "aic", total: 5, pending: true };
  const result = await retryTransientSources([
    successful,
    { source: "see", total: 12, inserted: 2, error: "fetch failed", retryable: true, pending: true },
    { source: "knu-haksa", total: 0, pages: 1, error: EMPTY_FIRST_PAGE_ERROR, pending: true },
    hardFailure,
    incomplete,
  ], async ids => {
    assert.deepEqual(ids, ["see", "knu-haksa"]);
    return [
      { source: "see", total: 25, inserted: 1, pending: false },
      { source: "knu-haksa", total: 0, pages: 1, error: EMPTY_FIRST_PAGE_ERROR, pending: true },
    ];
  });

  assert.equal(result[0], successful);
  assert.equal(result[1].inserted, 3);
  assert.equal(result[1].error, undefined);
  assert.equal(result[1].pending, false);
  assert.equal(result[2].error, EMPTY_FIRST_PAGE_ERROR);
  assert.equal(result[2].pending, true);
  assert.equal(result[3], hardFailure);
  assert.equal(result[4], incomplete);
});

test("재시도 시간이 부족해 건너뛰면 최초의 보류 결과를 유지한다", async () => {
  const first: RunResult = { source: "see", error: "fetch failed", retryable: true, pending: true };
  assert.deepEqual(await retryTransientSources([first], async () => []), [first]);
});

test("도서관과 전자공학부의 네트워크 장애는 반대 경로로 재수집한다", async () => {
  const cases = [
    { id: "library", seoulFirst: true, error: "The operation was aborted due to timeout" },
    { id: "see", seoulFirst: false, error: "fetch failed" },
  ];
  const first = cases.map(({ id, error }) => ({ source: id, error, pending: true }));
  const result = await retryTransientSources(first, async ids => {
    assert.deepEqual(ids, ["library", "see"]);
    return ids.map(id => {
      const { listUrl } = SOURCES.find(source => source.id === id)!;
      const { seoulFirst } = cases.find(entry => entry.id === id)!;
      assert.equal(shouldCollectInSeoul(listUrl, true, false), seoulFirst);
      assert.equal(shouldCollectInSeoul(listUrl, true, true), !seoulFirst);
      assert.equal(shouldCollectInSeoul(listUrl, false, true), false);
      return { source: id, total: 20, pending: false };
    });
  });
  assert.ok(result.every(entry => entry.total === 20 && !entry.error));
  for (const [id, expected] of [["knu-haksa", true], ["kosaf", false]] as const) {
    const { listUrl } = SOURCES.find(source => source.id === id)!;
    assert.equal(shouldCollectInSeoul(listUrl, true, false), expected);
    assert.equal(shouldCollectInSeoul(listUrl, true, true), expected);
  }
});

test("서울 서버 연결 시간 초과는 재시도하고 인증 오류는 그대로 보고한다", () => {
  const timeout = seoulCollectionFailure("library", new DOMException("Timed out", "TimeoutError"));
  assert.equal(shouldRetrySource(timeout), true);
  const unauthorized = seoulCollectionFailure("library", new Error("서울 수집 서버 HTTP 401"));
  assert.equal(shouldRetrySource(unauthorized), false);
  assert.equal(shouldRetrySource({ source: "library", error: "fetch failed", retryable: false }), false);
});
