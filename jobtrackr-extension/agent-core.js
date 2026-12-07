// Auto-apply agent — pure helpers. Plain script (no import/export): loaded by
// importScripts in the Chrome service worker, and by vitest for its side effect.
// The result store is `storage.local.autoApplyResults` = { [jobId]: result }.
;(function (root) {
  const RESULT_TTL_MS = 7 * 24 * 3600 * 1000

  // Drops results unacked for more than 7 days.
  function pruneExpired(store, now = Date.now()) {
    return Object.fromEntries(Object.entries(store || {}).filter(([, r]) => now - (r.storedAt || 0) <= RESULT_TTL_MS))
  }

  // One entry per jobId; stamped so unacked results can expire.
  function upsertResult(store, result, now = Date.now()) {
    return { ...pruneExpired(store, now), [result.jobId]: { ...result, storedAt: now } }
  }

  // Results are removed only when the app acks them.
  function ackResult(store, jobId) {
    const { [jobId]: _gone, ...rest } = store || {}
    return rest
  }

  function pendingResults(store, now = Date.now()) {
    return Object.values(pruneExpired(store, now))
  }

  const SNAPSHOT_MAX_ELEMENTS = 150
  const SNAPSHOT_MAX_TEXT = 3000

  // Page snapshot (AGENT_SNAPSHOT replies, one per frame) -> the prompt text.
  // Elements are addressed `[<frameId>:<n>]`. The 150 cap is ranked across ALL frames
  // (form controls, then buttons, then links) so frame 0's nav can't crowd out an
  // embedded iframe form; kept elements print grouped by frame in their own order.
  const roleRank = (e) => (e.role === 'link' ? 2 : e.role === 'button' ? 1 : 0)
  function serializeSnapshot(frames) {
    const lines = []
    const all = (frames || []).flatMap(f => f.elements || [])
    const kept = new Set(all.map((e, i) => [e, i]).sort((a, b) => roleRank(a[0]) - roleRank(b[0]) || a[1] - b[1])
      .slice(0, SNAPSHOT_MAX_ELEMENTS).map(([e]) => e))
    for (const f of frames || []) {
      lines.push(`--- frame ${f.frameId} ${f.url || ''}`)
      for (const e of (f.elements || []).filter(e => kept.has(e))) {
        let line = `[${f.frameId}:${e.n}] ${e.role} ${JSON.stringify(e.label || '')} type=${e.type || ''}`
        if (e.required) line += ' required'
        if (e.value) line += ` value=${JSON.stringify(String(e.value))}`
        if (e.options?.length) line += ` options=${JSON.stringify(e.options)}`
        lines.push(line)
      }
      const text = (f.text || '').slice(0, SNAPSHOT_MAX_TEXT)
      if (text) lines.push('text:', text)
    }
    return lines.join('\n')
  }

  root.JTAgent = { upsertResult, ackResult, pendingResults, pruneExpired, RESULT_TTL_MS, serializeSnapshot }
})(globalThis)
