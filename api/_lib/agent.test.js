// @vitest-environment node
import crypto from 'node:crypto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import handler from './agent.js'
import { agentEligibility, countSubmittedToday } from './agentEligibility.js'

const USER_A = '11111111-1111-4111-8111-111111111111'
const READ_KEY = 'sjt_read_' + 'a'.repeat(43)
const APPLY_KEY = 'sjt_apply_' + 'b'.repeat(43)
const REVOKED_KEY = 'sjt_read_' + 'c'.repeat(43)
const sha = (k) => crypto.createHash('sha256').update(k).digest('hex')
const KEYS = {
  [sha(READ_KEY)]: { id: 'k-read', user_id: USER_A, scope: 'read', revoked_at: null },
  [sha(APPLY_KEY)]: { id: 'k-apply', user_id: USER_A, scope: 'apply', revoked_at: null },
  [sha(REVOKED_KEY)]: { id: 'k-rev', user_id: USER_A, scope: 'read', revoked_at: '2026-12-01T00:00:00' },
}

let calls
beforeEach(() => {
  process.env.SUPABASE_URL = 'https://db.test'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service'
  calls = []
  globalThis.fetch = vi.fn(async (url, init = {}) => {
    calls.push(url)
    const u = new URL(url)
    const json = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => '' })
    if (u.pathname.endsWith('/agent_api_keys') && (init.method || 'GET') === 'GET') {
      const hash = u.searchParams.get('key_hash').slice(3)
      return json(KEYS[hash] ? [{ ...KEYS[hash], key_hash: hash }] : [])
    }
    if (init.method === 'PATCH') return { ok: true, status: 204, json: async () => null, text: async () => '' }
    if (u.pathname.endsWith('/jobs')) {
      return json([{ id: 'j1', company: 'Acme', position: 'PM', url: 'https://x', status: 'todo', date: '2026-12-10', created_at: '2026-12-10T08:00:00', updated_at: '2026-12-10T08:00:00', score: 72 }])
    }
    return json([])
  })
})

function call(method, query, key) {
  const res = { statusCode: 0, headers: {}, body: null }
  res.status = (c) => { res.statusCode = c; return res }
  res.json = (b) => { res.body = b; return res }
  res.setHeader = (k, v) => { res.headers[k] = v }
  return handler({ method, query, headers: key ? { authorization: `Bearer ${key}` } : {} }, res).then(() => res)
}

describe('api/agent auth', () => {
  it('401 without a key, with a malformed key, and with a revoked key', async () => {
    expect((await call('GET', { action: 'jobs' })).statusCode).toBe(401)
    expect((await call('GET', { action: 'jobs' }, 'sjt_read_short')).statusCode).toBe(401)
    expect((await call('GET', { action: 'jobs' }, REVOKED_KEY)).statusCode).toBe(401)
  })

  it('403 for a read key on an apply action, 501 for an apply key (phase 1)', async () => {
    const r = await call('POST', { action: 'claim' }, READ_KEY)
    expect(r.statusCode).toBe(403)
    expect(r.body.error.code).toBe('forbidden_scope')
    expect((await call('POST', { action: 'claim' }, APPLY_KEY)).statusCode).toBe(501)
  })

  it('every user-data query is filtered by the key owner', async () => {
    const r = await call('GET', { action: 'jobs', status: 'todo' }, READ_KEY)
    expect(r.statusCode).toBe(200)
    expect(r.body.jobs[0]).toMatchObject({ id: 'j1', scoreVerdict: 'good', applyEligible: true, createdAt: '2026-12-10T08:00:00Z' })
    const dataCalls = calls.filter(c => /\/(jobs|job_history|cvs|user_metadata)\?/.test(c))
    expect(dataCalls.length).toBeGreaterThan(0)
    for (const c of dataCalls) expect(c).toContain(`user_id=eq.${USER_A}`)
  })

  it('rejects a non-uuid job id before querying', async () => {
    const r = await call('GET', { action: 'job', id: '1,user_id.neq.x' }, READ_KEY)
    expect(r.statusCode).toBe(400)
  })

  it('rate-limits at 60 requests per minute per key', async () => {
    let last
    for (let i = 0; i < 61; i++) last = await call('GET', { action: 'capabilities' }, APPLY_KEY)
    expect(last.statusCode).toBe(429)
  })
})

describe('agentEligibility', () => {
  const now = new Date('2026-12-15T10:00:00Z')
  const job = { id: 'a', company: 'Acme SAS', url: 'https://x', status: 'todo' }

  it('daily cap counts sends of the Paris day', () => {
    const sent = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, company: `Other${i}`, status: 'sent', date: '2026-12-15',
      autoApply: { status: 'submitted', finishedAt: '2026-12-15T08:00:00Z' } }))
    expect(countSubmittedToday(sent, now)).toBe(10)
    expect(agentEligibility(job, [job, ...sent], now).reason).toBe('daily_cap')
    // 23:30 UTC on the 14th is already the 15th in Paris
    expect(countSubmittedToday([{ autoApply: { status: 'submitted', finishedAt: '2026-12-14T23:30:00Z' } }], now)).toBe(1)
  })

  it('90-day company cooldown', () => {
    const other = { id: 'b', company: 'Acme', status: 'sent', date: '2026-11-01' }
    expect(agentEligibility(job, [job, other], now).reason).toBe('company_cooldown')
    expect(agentEligibility(job, [job, { ...other, date: '2026-08-01' }], now).ok).toBe(true)
  })

  it('fresh claim blocks, stale claim is retakeable, submitted is final', () => {
    const fresh = { ...job, autoApply: { status: 'running', startedAt: '2026-12-15T09:50:00Z' } }
    const stale = { ...job, autoApply: { status: 'running', startedAt: '2026-12-15T09:00:00Z' } }
    expect(agentEligibility(fresh, [fresh], now).reason).toBe('claimed')
    expect(agentEligibility(stale, [stale], now).ok).toBe(true)
    expect(agentEligibility({ ...job, autoApply: { status: 'submitted' } }, [], now).reason).toBe('already_applied')
    expect(agentEligibility({ ...job, url: '' }, [], now).reason).toBe('no_url')
    expect(agentEligibility({ ...job, status: 'sent' }, [], now).reason).toBe('not_todo')
  })
})
