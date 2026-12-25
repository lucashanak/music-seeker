// mixjobs.js — what the jobs list says about the mix downloads the page shows as
// "Downloading…". Pure: no DOM, no imports (tests/js/mix_jobs.test.mjs).

const ACTIVE = new Set(['queued', 'running']);

/**
 * Bring `started` (Map: mix url -> { id, missed }) in line with one poll of GET /api/jobs.
 * Returns the urls that began here (a Retry in the Downloads panel, another tab, a page
 * reload) and the ones that ended, as { url, status: 'done' | 'failed' | 'cancelled' | 'gone' }.
 *
 * Matching is by job id: an older failed job of the same url says nothing about the new one.
 * `id` is '' while the POST is still out. A job missing from two polls in a row was cleared
 * from the history before it was seen to end ('gone'); one miss can be a poll that left
 * before the job was made. `user`: an admin's list holds everybody's jobs.
 */
export function settleStarted(started, jobs, user = '') {
  const began = [];
  const ended = [];
  const byId = new Map((jobs || []).map((j) => [j.id, j]));
  for (const [url, s] of [...started]) {
    if (!s.id) continue;
    const j = byId.get(s.id);
    if (j && ACTIVE.has(j.status)) { s.missed = 0; continue; }
    if (!j && ++s.missed < 2) continue;
    started.delete(url);
    ended.push({ url, status: j ? j.status : 'gone' });
  }
  for (const j of jobs || []) {
    if (j.type !== 'mix' || !j.url || !ACTIVE.has(j.status) || started.has(j.url)) continue;
    if (user && j.username && j.username !== user) continue;
    started.set(j.url, { id: j.id, missed: 0 });
    began.push(j.url);
  }
  // Retried within one poll: it both ended and began, and is on its way.
  return { began, ended: ended.filter((e) => !started.has(e.url)) };
}
