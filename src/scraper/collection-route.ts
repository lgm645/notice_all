const SEOUL_FIRST_HOSTS = new Set(["www.knu.ac.kr", "home.knu.ac.kr", "kudos.knu.ac.kr"]);
const REGION_FALLBACK_HOSTS = new Set(["kudos.knu.ac.kr", "see.knu.ac.kr"]);

export function shouldCollectInSeoul(
  listUrl: string,
  hasSeoulCollector: boolean,
  retrying: boolean,
): boolean {
  if (!hasSeoulCollector) return false;
  const host = new URL(listUrl).hostname;
  const seoulFirst = SEOUL_FIRST_HOSTS.has(host);
  return retrying && REGION_FALLBACK_HOSTS.has(host) ? !seoulFirst : seoulFirst;
}
