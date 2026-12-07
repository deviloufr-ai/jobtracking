// Auto-apply agent — pure helpers. Plain script (no import/export): loaded by
// importScripts in the Chrome service worker, and by vitest for its side effect.
// The result store is `storage.local.autoApplyResults` = { [jobId]: result }.
;(function (root) {
  const RESULT_TTL_MS = 7 * 24 * 3600 * 1000

  // One entry per jobId; stamped so unacked results can expire.
  function upsertResult(store, result, now = Date.now()) {
    return { ...(store || {}), [result.jobId]: { ...result, storedAt: now } }
  }

  // Results are removed only when the app acks them.
  function ackResult(store, jobId) {
    const { [jobId]: _gone, ...rest } = store || {}
    return rest
  }

  function pendingResults(store, now = Date.now()) {
    return Object.values(store || {}).filter(r => now - (r.storedAt || 0) <= RESULT_TTL_MS)
  }

  root.JTAgent = { upsertResult, ackResult, pendingResults, RESULT_TTL_MS }
})(globalThis)
