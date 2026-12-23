// @vitest-environment node
import crypto from 'node:crypto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import handler, { historyKeyFor, normalizeJobUrl } from './agent.js'
import { agentEligibility, countSubmittedToday } from './agentEligibility.js'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const JOB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const JOB_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const JOB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const READ_KEY = 'sjt_read_' + 'a'.repeat(43)
const APPLY_KEY = 'sjt_apply_' + 'b'.repeat(43)
const REVOKED_KEY = 'sjt_read_' + 'c'.repeat(43)
const RATE_KEY = 'sjt_read_' + 'd'.repeat(43)
const sha = (k) => crypto.createHash('sha256').update(k).digest('hex')

// Minimal in-memory PostgREST: eq / is.null / not.is.null filters, `alias:col->a->>b`
// selects, PATCH returning the matched rows, POST with on_conflict merge.
let store
// Columns of the LIVE tables (information_schema, 2026-12-15) — not migration 001, which
// declares version / device_id / last_modified_at on jobs that prod never got. Any other
// column → 400, as PostgREST does.
const COLUMNS = {
  jobs: ['id', 'user_id', 'company', 'position', 'status', 'date', 'notes', 'history', 'positionlinks', 'positionchecks',
    'favorite', 'enrichedat', 'updated_at', 'created_at', 'url', 'sentat', 'cvsaved', 'interview_sessions', 'job_description', 'extras'],
  job_history: ['id', 'job_id', 'user_id', 'date', 'status', 'note', 'gmail_id', 'gmail_ids', 'from_me', 'source', 'created_at',
    'meeting_link', 'offer_url', 'show_cv_button', 'from_email', 'email_body', 'email_subject', 'received_by', 'version',
    'device_id', 'last_modified_at', 'entry_key'],
}
function unknownColumn(table, params, bodyRows) {
  const cols = COLUMNS[table]
  if (!cols) return null
  const used = [
    ...[...params.keys()].filter(k => !['select', 'order', 'on_conflict'].includes(k)),
    ...(params.get('select') || '').split(',').filter(Boolean).map(i => (i.includes(':') ? i.split(':')[1] : i).split('->')[0]),
    ...(params.get('order') || '').split(',').filter(Boolean).map(o => o.split('.')[0]),
    ...(params.get('on_conflict') || '').split(',').filter(Boolean),
    ...bodyRows.flatMap(r => Object.keys(r)),
  ]
  return used.find(c => c !== '*' && !cols.includes(c)) || null
}
function matches(row, params) {
  for (const [k, v] of params) {
    if (['select', 'order', 'on_conflict'].includes(k)) continue
    if (v === 'is.null' && row[k] != null) return false
    if (v === 'not.is.null' && row[k] == null) return false
    if (v.startsWith('eq.') && String(row[k]) !== v.slice(3)) return false
  }
  return true
}
function project(row, select) {
  if (!select || select === '*') return structuredClone(row)
  const out = {}
  for (const item of select.split(',')) {
    const [alias, expr] = item.includes(':') ? item.split(':') : [item, item]
    const [col, ...path] = expr.split(/->>?/)
    out[alias] = path.reduce((v, p) => (v == null ? null : v[p] ?? null), row[col] ?? null)
  }
  return structuredClone(out)
}
async function fakeFetch(url, init = {}) {
  const u = new URL(url)
  const table = u.pathname.split('/').pop()
  const rows = store[table]
  const method = init.method || 'GET'
  const reply = (b, status = 200) => ({ ok: true, status, json: async () => b, text: async () => '' })
  const bad = unknownColumn(table, u.searchParams, init.body ? [].concat(JSON.parse(init.body)) : [])
  if (bad) return { ok: false, status: 400, json: async () => ({}), text: async () => `column jobs.${bad} does not exist` }
  if (method === 'GET') return reply(rows.filter(r => matches(r, u.searchParams)).map(r => project(r, u.searchParams.get('select'))))
  if (method === 'PATCH') {
    const hit = rows.filter(r => matches(r, u.searchParams))
    hit.forEach(r => Object.assign(r, JSON.parse(init.body)))
    return init.headers?.Prefer?.includes('minimal') ? reply(null, 204) : reply(structuredClone(hit))
  }
  const conflict = u.searchParams.get('on_conflict')?.split(',')
  for (const r of JSON.parse(init.body)) {
    const dup = conflict && rows.find(x => conflict.every(c => x[c] === r[c]))
    if (dup) Object.assign(dup, r)
    else rows.push(r)
  }
  return reply([])
}

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)

beforeEach(() => {
  process.env.SUPABASE_URL = 'https://db.test'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service'
  store = {
    agent_api_keys: [
      { id: 'k-read', user_id: USER_A, scope: 'read', key_hash: sha(READ_KEY), revoked_at: null },
      { id: 'k-apply', user_id: USER_A, scope: 'apply', key_hash: sha(APPLY_KEY), revoked_at: null },
      { id: 'k-rev', user_id: USER_A, scope: 'read', key_hash: sha(REVOKED_KEY), revoked_at: '2026-12-01T00:00:00' },
      { id: 'k-rate', user_id: USER_A, scope: 'read', key_hash: sha(RATE_KEY), revoked_at: null },
    ],
    jobs: [
      { id: JOB_A, user_id: USER_A, company: 'Acme', position: 'PM', url: 'https://jobs.acme.com/1?utm_source=x', status: 'todo',
        date: daysAgo(2), created_at: '2026-12-10T08:00:00', updated_at: '2026-12-10T08:00:00.123456+00:00',
        extras: { score: 72, cvSaved: { markdown: '# CV', savedAt: '2026-12-10T09:00:00Z' }, contacts: [{ name: 'Sam' }] } },
      { id: JOB_A2, user_id: USER_A, company: 'Globex', position: 'PO', url: 'https://globex.io/j', status: 'todo',
        date: daysAgo(1), created_at: '2026-12-11T08:00:00', updated_at: '2026-12-11T08:00:00+00:00', extras: null },
      { id: JOB_B, user_id: USER_B, company: 'Initech', position: 'PM', url: 'https://initech.com/j', status: 'todo',
        date: daysAgo(1), created_at: '2026-12-11T08:00:00', updated_at: '2026-12-11T08:00:00+00:00', extras: null },
    ],
    job_history: [],
    user_metadata: [],
    cvs: [],
  }
  globalThis.fetch = vi.fn(fakeFetch)
})

function call(method, query, key, body) {
  const res = { statusCode: 0, headers: {}, body: null }
  res.status = (c) => { res.statusCode = c; return res }
  res.json = (b) => { res.body = b; return res }
  res.setHeader = (k, v) => { res.headers[k] = v }
  return handler({ method, query, body, headers: key ? { authorization: `Bearer ${key}` } : {} }, res).then(() => res)
}
const post = (action, body) => call('POST', { action }, APPLY_KEY, body)
const jobA = () => store.jobs.find(j => j.id === JOB_A)

describe('api/agent auth + isolation', () => {
  it('401 without a key, with a malformed key, and with a revoked key', async () => {
    expect((await call('GET', { action: 'jobs' })).statusCode).toBe(401)
    expect((await call('GET', { action: 'jobs' }, 'sjt_read_short')).statusCode).toBe(401)
    expect((await call('GET', { action: 'jobs' }, REVOKED_KEY)).statusCode).toBe(401)
  })

  it('403 for a read key on an apply action', async () => {
    const r = await call('POST', { action: 'claim' }, READ_KEY, { jobId: JOB_A, idempotencyKey: 'k' })
    expect(r.statusCode).toBe(403)
    expect(r.body.error.code).toBe('forbidden_scope')
    expect(jobA().extras.autoApply).toBeUndefined()
  })

  it("lists only the key owner's jobs, and never touches another user's job", async () => {
    const r = await call('GET', { action: 'jobs', status: 'todo' }, READ_KEY)
    expect(r.body.jobs.map(j => j.id).sort()).toEqual([JOB_A, JOB_A2].sort())
    expect(r.body.jobs.find(j => j.id === JOB_A)).toMatchObject({ scoreVerdict: 'good', hasTailoredCv: true, applyEligible: true })
    for (const c of fetch.mock.calls.map(([u]) => u).filter(u => /\/(jobs|job_history)\?/.test(u))) {
      expect(c).toContain(`user_id=eq.${USER_A}`)
    }
    expect((await call('GET', { action: 'job', id: JOB_B }, READ_KEY)).statusCode).toBe(404)
    expect((await post('claim', { jobId: JOB_B, idempotencyKey: 'k' })).statusCode).toBe(404)
    expect(store.jobs.find(j => j.id === JOB_B).extras).toBeNull()
  })

  it('rejects a non-uuid job id before querying', async () => {
    expect((await call('GET', { action: 'job', id: '1,user_id.neq.x' }, READ_KEY)).statusCode).toBe(400)
  })
})

describe('claim', () => {
  it('claims with a sync-compatible union write, replays idempotently, 409s a second claimer', async () => {
    const r = await post('claim', { jobId: JOB_A, idempotencyKey: 'c1' })
    expect(r.statusCode).toBe(200)
    expect(r.body.cvSaved.markdown).toBe('# CV')
    const row = jobA()
    expect(row.extras.autoApply).toMatchObject({ status: 'running', deviceId: 'ama', idempotencyKey: 'c1' })
    expect(row.extras.contacts).toEqual([{ name: 'Sam' }]) // union: untouched keys survive
    // only columns the live jobs table has (no version / device_id / last_modified_at)
    expect(Object.keys(row).filter(k => ['version', 'device_id', 'last_modified_at'].includes(k))).toEqual([])
    expect(row.updated_at).toMatch(/Z$/)
    const claimedAt = row.updated_at

    expect((await post('claim', { jobId: JOB_A, idempotencyKey: 'c1' })).statusCode).toBe(200)
    expect(jobA().updated_at).toBe(claimedAt) // replay: no second write
    const again = await post('claim', { jobId: JOB_A, idempotencyKey: 'c2' })
    expect(again.statusCode).toBe(409)
    expect(again.body.error.claim.idempotencyKey).toBe('c1')
  })

  it('retakes a stale claim from another device', async () => {
    jobA().extras.autoApply = { status: 'running', deviceId: 'laptop', startedAt: new Date(Date.now() - 31 * 60000).toISOString() }
    expect((await post('claim', { jobId: JOB_A, idempotencyKey: 'c1' })).statusCode).toBe(200)
    expect(jobA().extras.autoApply.deviceId).toBe('ama')
  })

  it('company cooldown → 422 and the app\'s blocked marker, status untouched', async () => {
    store.jobs.push({ id: 'old', user_id: USER_A, company: 'Acme', status: 'sent', date: daysAgo(10), extras: { sentAt: daysAgo(10) } })
    const r = await post('claim', { jobId: JOB_A, idempotencyKey: 'c1' })
    expect(r.statusCode).toBe(422)
    expect(r.body.error.ineligibleReason).toBe('company_cooldown')
    expect(jobA().extras.autoApply).toMatchObject({ status: 'blocked', reason: 'already_applied' })
    expect(jobA().status).toBe('todo')
  })

  it('a racing writer (updated_at moved) gets 409, not a lost update', async () => {
    const real = globalThis.fetch
    globalThis.fetch = vi.fn(async (url, init) => {
      if (init?.method === 'PATCH' && url.includes('/jobs?')) jobA().updated_at = '2026-12-15T11:11:11+00:00'
      return real(url, init)
    })
    expect((await post('claim', { jobId: JOB_A, idempotencyKey: 'c1' })).statusCode).toBe(409)
    expect(jobA().extras.autoApply).toBeUndefined()
  })
})

describe('result', () => {
  it('submitted → sent + history keyed like the app; replay has no double effect', async () => {
    await post('claim', { jobId: JOB_A, idempotencyKey: 'c1' })
    const body = { jobId: JOB_A, idempotencyKey: 'r1', status: 'submitted', afterSubmit: true }
    const r = await post('result', body)
    expect(r.statusCode).toBe(200)
    const row = jobA()
    expect(row.status).toBe('sent')
    expect(row.extras).toMatchObject({ sentAt: expect.any(String), cvSaved: { markdown: '# CV' }, autoApply: { status: 'submitted', afterSubmit: true, finishedAt: expect.any(String) } })
    expect(store.job_history).toHaveLength(1)
    const h = store.job_history[0]
    expect(h).toMatchObject({ user_id: USER_A, status: 'sent', note: 'Candidature envoyée par Ama (non confirmée)', device_id: 'ama' })
    expect(h.entry_key).toBe(historyKeyFor(h))

    const writtenAt = row.updated_at
    const replay = await post('result', body)
    expect(replay.body).toEqual(r.body)
    expect(jobA().updated_at).toBe(writtenAt)
    expect(store.job_history).toHaveLength(1)
    // counted in today's cap
    const list = await call('GET', { action: 'jobs' }, READ_KEY)
    expect(countSubmittedToday(list.body.jobs, new Date())).toBe(1)
  })

  it('blocked keeps the job todo; history only with a note', async () => {
    await post('claim', { jobId: JOB_A, idempotencyKey: 'c1' })
    await post('result', { jobId: JOB_A, idempotencyKey: 'r1', status: 'blocked', reason: 'captcha' })
    expect(jobA().status).toBe('todo')
    expect(jobA().extras.autoApply).toMatchObject({ status: 'blocked', reason: 'captcha' })
    expect(store.job_history).toHaveLength(0)
  })

  it('no claim: blocked → 409, submitted without confirmation → 400; 400 on a bad status', async () => {
    expect((await post('result', { jobId: JOB_A, idempotencyKey: 'r1', status: 'blocked' })).statusCode).toBe(409)
    expect((await post('result', { jobId: JOB_A, idempotencyKey: 'r1', status: 'submitted' })).statusCode).toBe(400)
    expect((await post('result', { jobId: JOB_A, idempotencyKey: 'r1', status: 'sent' })).statusCode).toBe(400)
    expect(jobA().status).toBe('todo')
  })

  it('alreadySent records a confirmed send without claim, on its real day, outside today\'s cap', async () => {
    const body = { jobId: JOB_A, idempotencyKey: 'r1', status: 'submitted', alreadySent: true, sentAt: daysAgo(1), evidence: 'HelloWork confirmation mail' }
    expect((await post('result', { ...body, evidence: undefined })).statusCode).toBe(400)
    expect((await post('result', { ...body, sentAt: '2999-01-01' })).statusCode).toBe(400)
    const r = await post('result', body)
    expect(r.statusCode).toBe(200)
    expect(jobA()).toMatchObject({ status: 'sent', extras: { sentAt: daysAgo(1), autoApply: { status: 'submitted', alreadySent: true, evidence: 'HelloWork confirmation mail', recordedAt: expect.any(String) } } })
    expect(store.job_history[0]).toMatchObject({ date: daysAgo(1), status: 'sent' })
    const list = await call('GET', { action: 'jobs' }, READ_KEY)
    expect(countSubmittedToday(list.body.jobs, new Date())).toBe(0)
    expect((await post('result', body)).body).toEqual(r.body) // replay
    const again = await post('result', { ...body, idempotencyKey: 'r2', sentAt: daysAgo(0) }) // already sent
    expect(again.statusCode).toBe(200)
    expect(jobA().extras.sentAt).toBe(daysAgo(1))
    expect(store.job_history).toHaveLength(1)
  })

  it('submitted without claim on a low_match job: sent on its real day, override journaled, idempotent', async () => {
    jobA().extras.score = 40
    const body = { jobId: JOB_A, outcome: 'submitted', submittedAt: `${daysAgo(1)}T12:00:00+01:00`, confirmation: 'Page de confirmation vue',
      override: { type: 'low_match', approvedBy: 'user', note: 'vu avec Alex' } }
    expect((await post('result', body)).statusCode).toBe(200)
    expect(jobA()).toMatchObject({ status: 'sent', extras: { score: 40, sentAt: daysAgo(1), applyOverride: { type: 'low_match', reasons: ['score: 40'], note: 'vu avec Alex' } } })
    const again = await post('result', { ...body, submittedAt: undefined })
    expect(again.body).toMatchObject({ status: 'sent' })
    expect(jobA().extras.sentAt).toBe(daysAgo(1)) // not moved to today
    expect(store.job_history).toHaveLength(1)
  })

  it('claim on a low_match job: 422 without a user override, claimed and journaled with one', async () => {
    jobA().extras.score = 40
    const c = { jobId: JOB_A, idempotencyKey: 'c1' }
    expect((await post('claim', c)).body.error).toMatchObject({ ineligibleReason: 'low_match', ineligibleDetails: ['score: 40'] })
    expect((await post('claim', { ...c, override: { type: 'low_match', approvedBy: 'agent' } })).statusCode).toBe(422)
    expect((await post('claim', { ...c, override: { type: 'daily_cap', approvedBy: 'user' } })).statusCode).toBe(400)
    const r = await post('claim', { ...c, override: { type: 'low_match', approvedBy: 'user', note: 'ok Alex' } })
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ score: 40, override: { type: 'low_match', approvedBy: 'user', reasons: ['score: 40'] } })
    expect(jobA().extras.autoApply.status).toBe('running')
    expect(store.job_history[0].note).toContain('low_match (score: 40) — ok Alex')
  })

  it('a low_match override does not lift the company cooldown, but stays on the job', async () => {
    jobA().extras.score = 40
    store.jobs.push({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', user_id: USER_A, company: 'Acme', position: 'X', url: 'https://a.co/3', status: 'sent', date: daysAgo(5), updated_at: '2026-12-11T08:00:00+00:00', extras: null })
    const r = await post('claim', { jobId: JOB_A, idempotencyKey: 'c1', override: { type: 'low_match', approvedBy: 'user' } })
    expect(r.body.error).toMatchObject({ ineligibleReason: 'company_cooldown', ineligibleDetails: { company: 'Acme' } })
    expect(jobA().extras.applyOverride.type).toBe('low_match')
  })

  it('set-status: no eligibility guard, journaled, todo needs a reason, replay writes nothing', async () => {
    jobA().extras.score = 40
    expect((await call('POST', { action: 'set-status' }, READ_KEY, { jobId: JOB_A, status: 'sent' })).statusCode).toBe(403)
    expect((await post('set-status', { jobId: JOB_A, status: 'sent', effectiveAt: '2999-01-01' })).statusCode).toBe(400)
    const b = { jobId: JOB_A, status: 'sent', effectiveAt: `${daysAgo(1)}T12:00:00+01:00`, reason: 'Envoyée, restée todo (low_match)', source: 'user' }
    expect((await post('set-status', b)).body).toMatchObject({ status: 'sent', from: 'todo', effectiveAt: daysAgo(1) })
    expect(jobA()).toMatchObject({ status: 'sent', extras: { sentAt: daysAgo(1), statusLog: [{ from: 'todo', to: 'sent', effectiveAt: daysAgo(1), source: 'user', recordedAt: expect.any(String) }] } })
    expect(store.job_history[0]).toMatchObject({ date: daysAgo(1), status: 'sent', note: 'Statut corrigé (todo → sent) — Envoyée, restée todo (low_match) (user)' })
    await post('set-status', b)
    expect(jobA().extras.statusLog).toHaveLength(1)
    expect(store.job_history).toHaveLength(1)
    expect((await post('set-status', { jobId: JOB_A, status: 'todo' })).statusCode).toBe(400)
    expect((await post('set-status', { jobId: JOB_A, status: 'todo', reason: 'erreur' })).statusCode).toBe(200)
    expect(jobA()).toMatchObject({ status: 'todo', extras: { autoApply: null, sentAt: null } })
  })

  it('set-status rejected on a todo job really sent: both facts kept, cooldown from the refusal day', async () => {
    const r = await post('set-status', { jobId: JOB_A, status: 'rejected', sentAt: daysAgo(100), rejectedAt: daysAgo(3), rejectionReason: 'generic', rejectionNote: 'Nous ne donnons pas suite', source: 'email' })
    expect(r.statusCode).toBe(200)
    expect(store.job_history.map(h => [h.date, h.status])).toEqual([[daysAgo(100), 'sent'], [daysAgo(3), 'rejected']])
    expect(jobA()).toMatchObject({ status: 'rejected', extras: { sentAt: daysAgo(100), rejectedAt: daysAgo(3), rejection: { reason: 'generic', note: 'Nous ne donnons pas suite', source: 'email' } } })
    // sent 100 days ago, refused 3 days ago: another Acme job is still in cooldown
    const list = (await call('GET', { action: 'jobs' }, READ_KEY)).body.jobs
    const other = { id: 'x', company: 'Acme', url: 'https://x', status: 'todo' }
    expect(agentEligibility(other, [other, ...list], new Date()).reason).toBe('company_cooldown')
  })

  it('mark-status records an employer refusal with a dated history entry', async () => {
    jobA().status = 'reviewing'
    expect((await post('mark-status', { jobId: JOB_A, status: 'sent' })).statusCode).toBe(400)
    expect((await call('POST', { action: 'mark-status' }, READ_KEY, { jobId: JOB_A, status: 'rejected' })).statusCode).toBe(403)
    const r = await post('mark-status', { jobId: JOB_A, status: 'rejected', date: daysAgo(1), note: 'Profil ne correspondant pas précisément' })
    expect(r.statusCode).toBe(200)
    expect(jobA().status).toBe('rejected')
    expect(store.job_history).toHaveLength(1)
    expect(store.job_history[0]).toMatchObject({ date: daysAgo(1), status: 'rejected', note: 'Profil ne correspondant pas précisément (Ama)' })
    await post('mark-status', { jobId: JOB_A, status: 'rejected', date: daysAgo(1), note: 'Profil ne correspondant pas précisément' })
    expect(store.job_history).toHaveLength(1)
  })

  it('a late submitted overrides a claim the app failed as stale', async () => {
    jobA().extras.autoApply = { status: 'failed', reason: 'stale', deviceId: 'ama' }
    expect((await post('result', { jobId: JOB_A, idempotencyKey: 'r1', status: 'submitted' })).statusCode).toBe(200)
    expect(jobA().status).toBe('sent')
  })
})

describe('add-job / request-apply', () => {
  it('adds a todo job from ama with its first history entry, dedups by normalized URL', async () => {
    const r = await post('add-job', { company: 'Hooli', position: 'PM', url: 'https://www.hooli.com/jobs/7/?utm_campaign=z', source: 'ama' })
    expect(r.statusCode).toBe(200)
    const row = store.jobs.find(j => j.id === r.body.id)
    expect(row).toMatchObject({ user_id: USER_A, status: 'todo', extras: { addedVia: 'ama' } })
    expect(row.version).toBeUndefined()
    expect(store.job_history[0]).toMatchObject({ job_id: r.body.id, status: 'todo', show_cv_button: true })

    const dup = await post('add-job', { company: 'Hooli', position: 'PM', url: 'https://hooli.com/jobs/7' })
    expect(dup.statusCode).toBe(409)
    expect(dup.body.error.jobId).toBe(r.body.id)
    expect((await post('add-job', { company: 'X', position: 'Y', url: 'javascript:alert(1)' })).statusCode).toBe(400)
  })

  it('sets autoApplyRequestedAt and clears a failed autoApply', async () => {
    jobA().extras.autoApply = { status: 'failed', reason: 'timeout' }
    const r = await post('request-apply', { jobId: JOB_A })
    expect(r.statusCode).toBe(200)
    expect(jobA().extras.autoApply).toBeNull()
    expect(jobA().extras.autoApplyRequestedAt).toBe(r.body.autoApplyRequestedAt)
    jobA().status = 'sent'
    expect((await post('request-apply', { jobId: JOB_A })).body.error.ineligibleReason).toBe('not_todo')
  })
})

it('rate-limits at 60 requests per minute per key', async () => {
  let last
  for (let i = 0; i < 61; i++) last = await call('GET', { action: 'capabilities' }, RATE_KEY)
  expect(last.statusCode).toBe(429)
})

it('normalizeJobUrl keeps id params, drops tracking', () => {
  expect(normalizeJobUrl('https://www.x.com/a/?utm_source=1&gh_jid=5')).toBe('x.com/a?gh_jid=5')
  expect(normalizeJobUrl('https://x.com/a?gh_jid=6')).not.toBe(normalizeJobUrl('https://x.com/a?gh_jid=5'))
})

describe('agentEligibility', () => {
  const now = new Date('2026-12-15T10:00:00Z')
  const job = { id: 'a', company: 'Acme SAS', url: 'https://x', status: 'todo' }

  it('daily cap counts sends of the Paris day', () => {
    const sent = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, company: `Other${i}`, status: 'sent', date: '2026-12-15',
      autoApply: { status: 'submitted', finishedAt: '2026-12-15T08:00:00Z' } }))
    expect(agentEligibility(job, [job, ...sent], now).reason).toBe('daily_cap')
    // 23:30 UTC on the 14th is already the 15th in Paris
    expect(countSubmittedToday([{ autoApply: { status: 'submitted', finishedAt: '2026-12-14T23:30:00Z' } }], now)).toBe(1)
  })

  it('90-day company cooldown', () => {
    const other = { id: 'b', company: 'Acme', status: 'sent', date: '2026-11-01' }
    expect(agentEligibility(job, [job, other], now).reason).toBe('company_cooldown')
    expect(agentEligibility(job, [job, { ...other, date: '2026-08-01' }], now).ok).toBe(true)
  })

  it('cooldown compares whole company names: Team.is is not Devoteam', () => {
    const teamis = { ...job, company: 'Team.is' }
    const devoteam = { id: 'd', company: 'Devoteam', status: 'rejected', date: '2026-12-15' }
    expect(agentEligibility(teamis, [teamis, devoteam], now).ok).toBe(true)
    expect(agentEligibility({ ...job, company: 'Devoteam France' }, [devoteam], now).reason).toBe('company_cooldown')
  })

  it('score < 65 is low_match unless the user requested the apply', () => {
    expect(agentEligibility({ ...job, score: 52 }, [], now).reason).toBe('low_match')
    expect(agentEligibility({ ...job, score: 52, autoApplyRequestedAt: '2026-12-15T09:00:00Z' }, [], now).ok).toBe(true)
    expect(agentEligibility({ ...job, score: 70 }, [], now).ok).toBe(true)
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

describe('generate-cv', () => {
  const JD = 'Product Manager B2B SaaS. Roadmap, discovery, delivery with engineering, KPIs, stakeholder management. '.repeat(3)
  const CV = '# Jane Doe\nParis · old@mail.com\n\n## Profil\n\nPM.\n\n### PM\n\nAcme | 2020 – 2024 | Paris\n* Led 15+ apps'
  let aiCalls, factCheck
  beforeEach(() => {
    factCheck = '<<<JSON>>>\n{"unsupported":[],"missingRequirements":[]}\n<<<CV>>>\nUNCHANGED'
    process.env.AGENT_SHARED_AI_USERS = USER_A
    process.env.ANTHROPIC_API_KEY = 'sk-test'
    store.cvs.push({ id: 'cv1', user_id: USER_A, content_raw: 'Jane Doe base CV', updated_at: '2026-12-01T00:00:00' })
    store.user_metadata.push({ user_id: USER_A, cv_profile_json: { name: 'Jane Doe', email: 'jane@apply.io', phone: '0600000000' } })
    Object.assign(store.jobs.find(j => j.id === JOB_A2), { job_description: JD })
    aiCalls = 0
    const db = globalThis.fetch
    globalThis.fetch = vi.fn(async (url, init) => {
      if (!String(url).includes('anthropic.com')) return db(url, init)
      aiCalls++
      const prompt = JSON.parse(init.body).messages[0].content
      const text = /ATS\) keyword screener/.test(prompt) ? '{"score":95,"verdict":"strong","gaps":[],"impactScore":80,"impactGaps":[]}'
        : /strict fact checker/.test(prompt) ? factCheck : CV
      return { ok: true, status: 200, json: async () => ({ content: [{ text }] }), text: async () => '' }
    })
  })
  const a2 = () => store.jobs.find(j => j.id === JOB_A2)

  it('generates, saves a repaired CV with the authoritative contact, then is idempotent', async () => {
    const r = await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1' })
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ jobId: JOB_A2, hasTailoredCv: true, cvGeneration: { status: 'ready' } })
    const { cvSaved } = a2().extras
    expect(cvSaved).toMatchObject({ template: 'minimal', atsScore: 95, filename: 'Jane Doe - PO', savedAt: expect.any(String) })
    expect(cvSaved.markdown).toContain('Paris · jane@apply.io · 0600000000\n')
    expect(cvSaved.markdown).toContain('\n- Led 15+ apps')
    const used = aiCalls

    const list = await call('GET', { action: 'jobs' }, READ_KEY)
    expect(list.body.jobs.find(j => j.id === JOB_A2)).toMatchObject({ hasTailoredCv: true, cvGenerationStatus: 'ready' })
    expect((await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g2' })).body.cvGeneration.status).toBe('ready')
    expect((await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1' })).statusCode).toBe(200)
    expect(aiCalls).toBe(used)
    await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g3', force: true })
    expect(aiCalls).toBeGreaterThan(used)
  })

  it('uses the app\'s CV generation settings: base CV, rules, ATS level, learned rules', async () => {
    store.cvs.push({ id: 'cv0', user_id: USER_A, content_raw: 'CHOSEN BASE CV', updated_at: '2025-01-01T00:00:00' })
    store.user_metadata[0].cv_profile_json.__aux = {
      cvPrefs: {
        jobtrackr_cv_base_id: 'cv0', jobtrackr_cv_ats_level: 'light',
        jobtrackr_cv_custom_rules: 'Toujours mentionner le japonais', jobtrackr_cv_rules: '{"noFabrication":false}',
      },
      learnedRules: JSON.stringify([{ area: 'cv', enabled: true, text: 'Chiffrer chaque bullet' }, { area: 'cv', enabled: false, text: 'OFF RULE' }]),
    }
    const prompts = []
    const ai = globalThis.fetch
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('anthropic.com')) prompts.push(JSON.parse(init.body).messages[0].content)
      return ai(url, init)
    })
    expect((await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1' })).statusCode).toBe(200)
    const gen = prompts[0]
    expect(gen).toContain('CHOSEN BASE CV')
    expect(gen).toContain('Toujours mentionner le japonais')
    expect(gen).toContain('Chiffrer chaque bullet')
    expect(gen).not.toContain('OFF RULE')
    expect(gen).toContain('ATS OPTIMIZATION LEVEL — LIGHT')
    expect(gen).not.toContain('Never invent experience, skills, employers, dates or metrics')
  })

  it('fact check: unsupported claims removed + reported, a missing must-have makes it low_match', async () => {
    factCheck = '<<<JSON>>>\n{"unsupported":["manufacturing"],"missingRequirements":["POS terminals"]}\n<<<CV>>>\n' +
      CV.replace('PM.', 'PM, no factory claim.')
    const r = await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1' })
    expect(r.statusCode).toBe(200)
    expect(r.body.cvGenerationWarnings).toEqual(['removed_claim: manufacturing', 'missing_requirement: POS terminals'])
    expect(a2().extras.cvSaved.markdown).toContain('no factory claim')
    const item = (await call('GET', { action: 'jobs' }, READ_KEY)).body.jobs.find(j => j.id === JOB_A2)
    expect(item).toMatchObject({ applyEligible: false, ineligibleReason: 'low_match', lowMatch: { reasons: ['missing_requirement: POS terminals'] } })
    // the user's explicit go (request-apply) lifts it
    await post('request-apply', { jobId: JOB_A2 })
    expect((await post('claim', { jobId: JOB_A2, idempotencyKey: 'c1' })).statusCode).toBe(200)
  })

  it('an unreadable fact check keeps the CV and flags verification_failed', async () => {
    factCheck = 'sure, looks fine'
    const r = await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1' })
    expect(r.statusCode).toBe(200)
    expect(r.body.cvGenerationWarnings[0]).toMatch(/^verification_failed/)
  })

  it('no JD → 422 no_job_description, failed state visible, no cvSaved', async () => {
    Object.assign(a2(), { job_description: null, url: null })
    const r = await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1' })
    expect(r.statusCode).toBe(422)
    expect(r.body.error.code).toBe('no_job_description')
    expect(a2().extras.cvSaved).toBeUndefined()
    expect(a2().extras.cvGeneration.detail).toBe('no job_description and no url')
    expect(JSON.stringify(r.body)).toContain('no job_description and no url')
    expect((await call('GET', { action: 'job', id: JOB_A2 }, READ_KEY)).body.cvGeneration).toMatchObject({ status: 'failed', reason: 'no_jd' })
    expect(aiCalls).toBe(0)
  })

  it('a jobDescription in the body backfills a job stored without one, then generates', async () => {
    Object.assign(a2(), { job_description: null, url: null })
    const short = await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g0', jobDescription: 'too short' })
    expect(short.statusCode).toBe(422)
    expect(a2().extras.cvGeneration.detail).toBe('sent jobDescription 9 chars < 120')
    const r = await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1', jobDescription: ` ${JD} ` })
    expect(r.statusCode).toBe(200)
    expect(a2().job_description).toBe(JD.trim())
    expect(a2().extras.cvSaved.markdown).toBeTruthy()
    expect(store.jobs.filter(j => j.id === JOB_A2)).toHaveLength(1)
  })

  it('a fresh running generation → 409; a stale one is retaken', async () => {
    a2().extras = { cvGeneration: { status: 'running', startedAt: new Date().toISOString(), idempotencyKey: 'x' } }
    expect((await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1' })).statusCode).toBe(409)
    a2().extras.cvGeneration.startedAt = new Date(Date.now() - 11 * 60000).toISOString()
    expect((await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1' })).statusCode).toBe(200)
  })

  it('without an AI key it fails as ai_error and never saves the base CV', async () => {
    process.env.AGENT_SHARED_AI_USERS = ''
    const r = await post('generate-cv', { jobId: JOB_A2, idempotencyKey: 'g1' })
    expect(r.statusCode).toBe(502)
    expect(a2().extras).toMatchObject({ cvGeneration: { status: 'failed', reason: 'ai_error' } })
    expect(a2().extras.cvSaved).toBeUndefined()
  })

  it('read key → 403; add-job generates by default and honours generateCv:false', async () => {
    expect((await call('POST', { action: 'generate-cv' }, READ_KEY, { jobId: JOB_A2, idempotencyKey: 'g' })).statusCode).toBe(403)
    const r = await post('add-job', { company: 'Hooli', position: 'PM', url: 'https://hooli.com/jobs/8', jobDescription: JD })
    expect(r.body).toMatchObject({ hasTailoredCv: true, cvGeneration: { status: 'ready' } })
    const off = await post('add-job', { company: 'Hooli', position: 'PO', url: 'https://hooli.com/jobs/9', generateCv: false })
    expect(off.body.cvGeneration.status).toBe('none')
  })
})

describe('CV markdown contract', async () => {
  const { repairCvMarkdown, cvFormatIssues } = await import('./generateCv.js')
  it('repairs headings, bullets and underline; flags what it cannot fix', () => {
    const md = repairCvMarkdown('# A\nParis\n## Profil\nText <u>x</u>.\n### PM\n* a')
    expect(md).toBe('# A\nParis\n\n## Profil\n\nText x.\n\n### PM\n\n- a\n')
    expect(cvFormatIssues(md, new Date('2026-12-15'))).toEqual([])
    expect(cvFormatIssues('# A\nMarié, 2 enfants\n| a | b |\nfin. ## Exp\n2030', new Date('2026-12-15')))
      .toEqual(['table', 'heading_glued', 'future_date', 'personal_info'])
  })
})
