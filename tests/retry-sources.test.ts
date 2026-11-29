import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_FIRST_PAGE_ERROR, type RunResult } from "../src/sources/run";
import { retryTransientSources } from "../src/scraper/retry-sources";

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
