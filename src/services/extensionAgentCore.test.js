import { describe, it, expect } from 'vitest'
import '../../jobtrackr-extension/agent-core.js'

const { upsertResult, ackResult, pendingResults, pruneExpired, RESULT_TTL_MS } = globalThis.JTAgent

describe('JTAgent result store', () => {
  it('upserts one entry per jobId, acks it away', () => {
    let s = upsertResult({}, { jobId: 'a', status: 'failed' }, 1000)
    s = upsertResult(s, { jobId: 'a', status: 'submitted' }, 2000)
    expect(Object.keys(s)).toEqual(['a'])
    expect(s.a).toMatchObject({ status: 'submitted', storedAt: 2000 })
    expect(pendingResults(s, 3000)).toHaveLength(1)
    s = ackResult(s, 'a')
    expect(pendingResults(s, 3000)).toEqual([])
  })

  it('keeps other jobs on ack and tolerates an empty store', () => {
    const s = ackResult(upsertResult(upsertResult({}, { jobId: 'a' }, 1), { jobId: 'b' }, 1), 'a')
    expect(Object.keys(s)).toEqual(['b'])
    expect(pendingResults(undefined)).toEqual([])
  })

  it('expires results older than 7 days', () => {
    const s = upsertResult(upsertResult({}, { jobId: 'old' }, 0), { jobId: 'new' }, RESULT_TTL_MS)
    expect(pendingResults(s, RESULT_TTL_MS + 1).map(r => r.jobId)).toEqual(['new'])
  })

  it('prunes entries stored 8 days ago (not pending, not duplicate, dropped on next upsert)', () => {
    const day = 24 * 3600 * 1000
    const now = 100 * day
    const s = { old: { jobId: 'old', storedAt: now - 8 * day } }
    expect(pendingResults(s, now)).toEqual([])
    expect(pruneExpired(s, now).old).toBeUndefined()
    expect(Object.keys(upsertResult(s, { jobId: 'n' }, now))).toEqual(['n'])
  })
})
