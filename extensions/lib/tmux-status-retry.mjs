/**
 * One-retry helper for driving the tmux status script.
 *
 * pi.exec resolves with { code, killed?, ... } when the child exits (a timeout
 * resolves with killed: true and code 143/1, not a rejection). The status
 * script exits nonzero on lock timeout, so a single contention must not drop
 * the update: retry once on a resolved nonzero exit. A killed result (timeout)
 * or a rejected call is never retried: the script may still run.
 */
export async function runWithOneRetry(execFn) {
  const first = await execFn();
  if (first && first.killed) return first;
  if (first && Number.isInteger(first.code) && first.code !== 0) return execFn();
  return first;
}
