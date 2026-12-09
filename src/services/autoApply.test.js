import { describe, it, expect, beforeEach } from 'vitest'
import {
  autoApplyEligibility, countSubmittedToday, isStaleClaim, applyResultPatch,
  nextAutoApplyJob, acceptsApplyResult, classifyApplyResult, tryAcquireApplyLock, releaseApplyLock,
  AUTO_APPLY_DAILY_CAP, addonSupportsAutoApply, alreadyAppliedPatches,
  canRequestAutoApply, autoApplyRequestPatch,
} from './autoApply'

const now = new Date('2026-12-07T12:00:00')
const enabledAt = '2026-12-01T00:00:00'
const daysAgo = n => new Date(now.getTime() - n * 86400000)
const job = (o = {}) => ({
  id: 'j1', company: 'Acme', addedVia: 'manual', url: 'https://x', status: 'todo',
  createdAt: '2026-12-05T10:00:00', history: [], ...o,
})
const submitted = (n, at) => Array.from({ length: n }, (_, i) => ({
  id: `s${i}`, company: `Co${i}`, status: 'sent',
  autoApply: { status: 'submitted', finishedAt: at.toISOString() },
}))
const check = (j, jobs = [], ea = enabledAt) => autoApplyEligibility(j, { enabledAt: ea, jobs, now })

describe('autoApplyEligibility', () => {
  it('accepts an eligible job', () => expect(check(job())).toEqual({ ok: true }))
  it('rejects each ineligible case', () => {
    expect(check(job(), [], null).reason).toBe('disabled')
    expect(check(job({ addedVia: undefined })).reason).toBe('source')
    expect(check(job({ createdAt: '2026-11-20T00:00:00' })).reason).toBe('old')
    expect(check(job({ url: '' })).reason).toBe('no_url')
    expect(check(job({ status: 'sent' })).reason).toBe('status')
    expect(check(job({ autoApply: { status: 'blocked' } })).reason).toBe('done')
  })
  it('lets a by-hand request retry a blocked/failed job, not a running or sent one', () => {
    expect(canRequestAutoApply(job())).toBe(true)
    expect(canRequestAutoApply(job({ autoApply: { status: 'blocked', reason: 'no_jd' } }))).toBe(true)
    expect(canRequestAutoApply(job({ autoApply: { status: 'running' } }))).toBe(false)
    expect(canRequestAutoApply(job({ status: 'sent' }))).toBe(false)
    expect(canRequestAutoApply(job({ url: '' }))).toBe(false)
    const retried = job({ addedVia: undefined, autoApply: { status: 'failed' }, ...autoApplyRequestPatch(now) })
    expect(check(retried).ok).toBe(true)
  })
  it('accepts add-on imports, and a by-hand request of any source or age', () => {
    expect(check(job({ addedVia: 'extension' })).ok).toBe(true)
    const asked = { autoApplyRequestedAt: now.toISOString() }
    expect(check(job({ addedVia: undefined, createdAt: '2026-11-20T00:00:00', ...asked })).ok).toBe(true)
    expect(check(job({ status: 'sent', ...asked })).reason).toBe('status')
  })
  it('falls back to updated_at then date for age', () => {
    expect(check(job({ createdAt: undefined, updated_at: '2026-11-01T00:00:00Z' })).reason).toBe('old')
    expect(check(job({ createdAt: undefined, date: '2026-11-01' })).reason).toBe('old')
  })
  it('caps at 10 submissions today only', () => {
    expect(check(job(), submitted(AUTO_APPLY_DAILY_CAP, now)).reason).toBe('cap')
    expect(check(job(), submitted(10, daysAgo(1))).ok).toBe(true)
  })
  it('blocks the same company applied within 90 days', () => {
    const other = d => [{ id: 'o', company: 'Doctolib SAS', status: 'sent', date: localISO(daysAgo(d)) }]
    const j = job({ company: 'Doctolib' })
    expect(check(j, other(30)).reason).toBe('already_applied')
    expect(check(j, other(120)).ok).toBe(true)
  })
  it('ignores todo leads and itself for already_applied', () => {
    const j = job({ company: 'Doctolib' })
    expect(check(j, [{ id: 'o', company: 'Doctolib', status: 'todo', date: '2026-12-01' }]).ok).toBe(true)
    expect(check(j, [{ ...j, status: 'sent', date: '2026-12-01' }]).ok).toBe(true)
  })
})

const localISO = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

describe('countSubmittedToday', () => {
  it('counts only submitted today', () => {
    const jobs = [...submitted(2, now), ...submitted(3, daysAgo(1)), { id: 'b', autoApply: { status: 'blocked', finishedAt: now.toISOString() } }]
    expect(countSubmittedToday(jobs, now)).toBe(2)
  })
  it('counts afterSubmit sends (unconfirmed) today', () => {
    const jobs = [...submitted(1, now), { id: 'u', autoApply: { status: 'failed', reason: 'max_steps', afterSubmit: true, finishedAt: now.toISOString() } },
      { id: 'y', autoApply: { status: 'failed', afterSubmit: true, finishedAt: daysAgo(1).toISOString() } }]
    expect(countSubmittedToday(jobs, now)).toBe(2)
  })
})

describe('isStaleClaim', () => {
  it('is stale after 30 minutes running', () => {
    expect(isStaleClaim({ status: 'running', startedAt: new Date(now - 31 * 60000).toISOString() }, now)).toBe(true)
    expect(isStaleClaim({ status: 'running', startedAt: new Date(now - 25 * 60000).toISOString() }, now)).toBe(false)
    expect(isStaleClaim({ status: 'submitted', startedAt: new Date(now - 60 * 60000).toISOString() }, now)).toBe(false)
  })
})

describe('applyResultPatch', () => {
  it('marks submitted jobs as sent with a history entry', () => {
    const p = applyResultPatch(job({ history: [{ date: '2026-12-01', status: 'todo', note: 'n' }] }), { status: 'submitted' }, now)
    expect(p.status).toBe('sent')
    expect(p.sentAt).toBe('2026-12-07')
    expect(p.history).toHaveLength(2)
    expect(p.history.at(-1)).toEqual({ date: '2026-12-07', status: 'sent', note: 'Candidature envoyée automatiquement' })
    expect(p.autoApply.status).toBe('submitted')
  })
  it('only records autoApply for other outcomes', () => {
    const p = applyResultPatch(job(), { status: 'blocked', reason: 'closed' }, now)
    expect(p).not.toHaveProperty('status')
    expect(p).not.toHaveProperty('history')
    expect(p.autoApply.reason).toBe('closed')
  })
  it('treats afterSubmit results as sent (unconfirmed), keeping the reported autoApply status', () => {
    const p = applyResultPatch(job(), { status: 'failed', reason: 'max_steps', afterSubmit: true }, now)
    expect(p.status).toBe('sent')
    expect(p.sentAt).toBe('2026-12-07')
    expect(p.history.at(-1)).toEqual({ date: '2026-12-07', status: 'sent', note: 'Candidature envoyée automatiquement (non confirmée)' })
    expect(p.autoApply).toMatchObject({ status: 'failed', reason: 'max_steps', afterSubmit: true })
  })
})

describe('nextAutoApplyJob', () => {
  it('picks the newest eligible job', () => {
    const jobs = [
      job({ id: 'old', createdAt: '2026-12-02T10:00:00' }),
      job({ id: 'new', createdAt: '2026-12-06T10:00:00' }),
      job({ id: 'done', createdAt: '2026-12-07T10:00:00', autoApply: { status: 'failed' } }),
    ]
    expect(nextAutoApplyJob(jobs, { enabledAt, now }).id).toBe('new')
  })
  it('returns null when nothing is eligible', () => {
    expect(nextAutoApplyJob([job({ addedVia: 'gmail' })], { enabledAt, now })).toBeNull()
    expect(nextAutoApplyJob([job()], { enabledAt: null, now })).toBeNull()
  })
})

describe('acceptsApplyResult', () => {
  it('applies to a running claim only once', () => {
    expect(acceptsApplyResult({ status: 'running' }, { status: 'failed' })).toBe(true)
    expect(acceptsApplyResult({ status: 'submitted' }, { status: 'submitted' })).toBe(false)
    expect(acceptsApplyResult({ status: 'blocked', reason: 'closed' }, { status: 'blocked' })).toBe(false)
    expect(acceptsApplyResult(undefined, { status: 'submitted' })).toBe(false)
  })
  it('lets a late submission override a stale failure', () => {
    expect(acceptsApplyResult({ status: 'failed', reason: 'stale' }, { status: 'submitted' })).toBe(true)
    expect(acceptsApplyResult({ status: 'failed', reason: 'stale' }, { status: 'failed' })).toBe(false)
    expect(acceptsApplyResult({ status: 'failed', reason: 'stale' }, { status: 'failed', reason: 'timeout', afterSubmit: true })).toBe(true)
    expect(acceptsApplyResult({ status: 'failed', reason: 'timeout', afterSubmit: true }, { status: 'failed', afterSubmit: true })).toBe(false)
  })
})

describe('classifyApplyResult', () => {
  const running = job({ autoApply: { status: 'running' } })
  it('waits (no ack) when the job is not loaded yet', () => {
    expect(classifyApplyResult(undefined, { status: 'submitted' }, new Set())).toBe('wait')
  })
  it('applies once, then acks the duplicate copy', () => {
    const handled = new Set()
    expect(classifyApplyResult(running, { status: 'submitted' }, handled)).toBe('apply')
    handled.add('j1|submitted')
    expect(classifyApplyResult(running, { status: 'submitted' }, handled)).toBe('ack')
  })
  it('acks a replay of an already-recorded result', () => {
    expect(classifyApplyResult(job({ autoApply: { status: 'submitted' } }), { status: 'submitted' }, new Set())).toBe('ack')
  })
})

describe('apply lock', () => {
  beforeEach(() => localStorage.clear())
  it('is exclusive until released', () => {
    expect(tryAcquireApplyLock('a', now)).toBe(true)
    expect(tryAcquireApplyLock('b', now)).toBe(false)
    releaseApplyLock('b') // not the holder: no-op
    expect(tryAcquireApplyLock('b', now)).toBe(false)
    releaseApplyLock('a')
    expect(tryAcquireApplyLock('b', now)).toBe(true)
  })
  it('expires after the stale window', () => {
    expect(tryAcquireApplyLock('a', daysAgo(1))).toBe(true)
    expect(tryAcquireApplyLock('b', now)).toBe(true)
  })
})

describe('addonSupportsAutoApply', () => {
  const chrome = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'
  it('needs a Chrome add-on >= 1.8.0', () => {
    expect(addonSupportsAutoApply('1.8.0', chrome)).toBe(true)
    expect(addonSupportsAutoApply('1.10.0', chrome)).toBe(true)
    expect(addonSupportsAutoApply('1.7.1', chrome)).toBe(false)
    expect(addonSupportsAutoApply(null, chrome)).toBe(false) // unknown version
    expect(addonSupportsAutoApply('1.8.0', 'Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/133.0')).toBe(false)
  })
})

describe('alreadyAppliedPatches', () => {
  it('blocks an otherwise eligible job whose company was applied to recently', () => {
    const jobs = [job(), job({ id: 'prev', status: 'sent', sentAt: daysAgo(10).toISOString(), autoApply: undefined }), job({ id: 'other', company: 'Globex' })]
    expect(alreadyAppliedPatches(jobs, { enabledAt, now })).toEqual([
      { id: 'j1', patch: { autoApply: { status: 'blocked', reason: 'already_applied', finishedAt: now.toISOString() } } },
    ])
  })
  it('leaves jobs ineligible for other reasons alone', () => {
    const prev = job({ id: 'prev', status: 'sent', sentAt: daysAgo(10).toISOString() })
    expect(alreadyAppliedPatches([job({ addedVia: 'gmail' }), prev], { enabledAt, now })).toEqual([])
    expect(alreadyAppliedPatches([job({ autoApply: { status: 'blocked' } }), prev], { enabledAt, now })).toEqual([])
  })
})
