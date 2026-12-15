// Personal-key API for an external agent (spec: spec-api-smartjobtracker-ama.md).
// Served at /api/agent via a vercel.json rewrite into api/deduplicate.js (api/ is at the
// Hobby 12-function cap), routed by ?action=. Phase 1 = read actions;
// the apply-scope POST actions (claim/result/add-job/request-apply) are not built yet.
//
// SECURITY: every Supabase call uses the service role, which BYPASSES RLS. All user
// data goes through db(userId), which adds the user_id filter itself — never query
// a user table with rest() directly. No CORS: server-to-server only.
import crypto from 'node:crypto'
import { rateLimit } from './http.js'
import { agentEligibility, DAILY_APPLY_CAP, COMPANY_COOLDOWN_DAYS, TIMEZONE } from './agentEligibility.js'

const STATUSES = ['todo', 'sent', 'reviewing', 'interview', 'done', 'waiting', 'offer', 'rejected', 'rejected_ats', 'cancelled', 'archived']
const READ_ACTIONS = ['capabilities', 'jobs', 'job', 'profile']
const APPLY_ACTIONS = ['claim', 'result', 'add-job', 'request-apply']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY_RE = /^sjt_(read|apply)_[A-Za-z0-9_-]{43}$/

const fail = (res, status, code, message, extra) => res.status(status).json({ error: { code, message, ...extra } })

function config() {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '')
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  return url && key ? { url, key } : null
}

async function rest(cfg, path, init = {}) {
  const r = await fetch(`${cfg.url}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', ...init.headers },
  })
  if (!r.ok) throw new Error(`supabase ${r.status}: ${(await r.text()).slice(0, 200)}`)
  return r.status === 204 ? null : r.json()
}

// The only door to user data: the user_id filter is imposed here, not by callers.
function db(cfg, userId) {
  if (!UUID_RE.test(userId)) throw new Error('bad user id')
  return { select: (table, query) => rest(cfg, `${table}?user_id=eq.${userId}&${query}`) }
}

async function authenticate(cfg, req) {
  const m = /^Bearer\s+(\S+)$/.exec(req.headers?.authorization || '')
  if (!m || !KEY_RE.test(m[1])) return null
  const hash = crypto.createHash('sha256').update(m[1]).digest('hex')
  const rows = await rest(cfg, `agent_api_keys?key_hash=eq.${hash}&select=id,user_id,scope,key_hash,revoked_at`)
  const row = rows[0]
  if (!row || row.revoked_at) return null
  if (!crypto.timingSafeEqual(Buffer.from(row.key_hash, 'hex'), Buffer.from(hash, 'hex'))) return null
  return row
}

// Postgres `timestamp` (no tz) comes back offset-less; it is stored as UTC.
const isoZ = (t) => (t ? (/[Zz]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t}Z`) : null)
const verdictOf = (s) => (typeof s !== 'number' ? null : s >= 80 ? 'strong' : s >= 60 ? 'good' : s >= 40 ? 'partial' : 'weak')

// Light columns of every job (eligibility needs them all: daily cap, company rule).
// shortcut: relies on PostgREST max-rows (1000 on Supabase); paginate past that.
const LIGHT = [
  'id', 'company', 'position', 'url', 'status', 'date', 'created_at', 'updated_at',
  'location:extras->location', 'salaryMin:extras->salaryMin', 'salaryMax:extras->salaryMax',
  'score:extras->score', 'addedVia:extras->addedVia', 'createdAt:extras->createdAt',
  'autoApply:extras->autoApply', 'autoApplyRequestedAt:extras->autoApplyRequestedAt', 'sentAt:extras->sentAt',
  // savedAt is set on every cvSaved / letterSaved write: presence without the blob.
  'cvSavedAt:extras->cvSaved->>savedAt', 'letterSavedAt:extras->letterSaved->>savedAt',
].join(',')

function listItem(j, all, now) {
  const e = agentEligibility(j, all, now)
  return {
    id: j.id, company: j.company, position: j.position, url: j.url || null,
    status: j.status, date: j.date, location: j.location ?? null,
    salaryMin: j.salaryMin ?? null, salaryMax: j.salaryMax ?? null,
    score: j.score ?? null, scoreVerdict: verdictOf(j.score),
    hasTailoredCv: !!j.cvSavedAt, hasLetter: !!j.letterSavedAt,
    addedVia: j.addedVia ?? null, createdAt: j.createdAt || isoZ(j.created_at),
    autoApply: j.autoApply ?? null, autoApplyRequestedAt: j.autoApplyRequestedAt ?? null,
    applyEligible: e.ok, ineligibleReason: e.reason,
  }
}

async function listJobs(u, q, now) {
  if (q.status && !STATUSES.includes(q.status)) return { error: [400, 'bad_request', 'unknown status'] }
  const limit = Math.min(200, Math.max(1, parseInt(q.limit, 10) || 50))
  let since = null
  if (q.since) {
    since = Date.parse(q.since)
    if (isNaN(since)) return { error: [400, 'bad_request', 'since must be an ISO date'] }
  }
  const all = await u.select('jobs', `select=${LIGHT}&order=date.desc,created_at.desc`)
  const jobs = all
    .filter(j => !q.status || j.status === q.status)
    .filter(j => since === null || Date.parse(isoZ(j.updated_at)) >= since)
    .slice(0, limit)
    .map(j => listItem(j, all, now))
  return { body: { jobs, count: jobs.length } }
}

async function jobDetail(u, id, now) {
  if (!UUID_RE.test(id || '')) return { error: [400, 'bad_request', 'id must be a uuid'] }
  const [all, rows, history] = await Promise.all([
    u.select('jobs', `select=${LIGHT}`),
    u.select('jobs', `id=eq.${id}&select=id,company,position,url,status,date,notes,job_description,extras`),
    u.select('job_history', `job_id=eq.${id}&select=date,status,note&order=date.asc`),
  ])
  const row = rows[0]
  if (!row) return { error: [404, 'not_found', 'job not found'] }
  const x = row.extras && typeof row.extras === 'object' ? row.extras : {}
  const light = all.find(j => j.id === id)
  return {
    body: {
      ...listItem(light, all, now),
      notes: row.notes ?? null,
      jobDescription: row.job_description ?? null,
      scoreDetails: x.scoreDetails ?? null,
      cvSaved: x.cvSaved ?? null,
      letterSaved: x.letterSaved ?? null,
      compensation: x.compensation ?? null,
      history,
    },
  }
}

async function profile(u) {
  const [meta, cvs] = await Promise.all([
    u.select('user_metadata', 'select=cv_profile_json'),
    u.select('cvs', 'select=id,name,content_raw,updated_at&order=updated_at.desc'),
  ])
  // __aux = the app's portable UI prefs, not candidate data.
  const { __aux, ...p } = meta[0]?.cv_profile_json || {}
  return { body: { profile: p, salaryExpectation: p.salaryExpectation ?? null, cvs: cvs.map(({ id, name, content_raw }) => ({ id, name, content_raw })) } }
}

export default async function handler(req, res) {
  const cfg = config()
  if (!cfg) return fail(res, 500, 'server_error', 'Supabase not configured')
  const action = String(req.query?.action || '')
  const isRead = READ_ACTIONS.includes(action)
  if (!isRead && !APPLY_ACTIONS.includes(action)) return fail(res, 400, 'bad_request', 'unknown action')
  if (req.method !== (isRead ? 'GET' : 'POST')) return fail(res, 405, 'method_not_allowed', `${action} expects ${isRead ? 'GET' : 'POST'}`)

  try {
    const key = await authenticate(cfg, req)
    if (!key) return fail(res, 401, 'unauthorized', 'missing, unknown or revoked key')
    const rl = rateLimit({ key: `agent:${key.id}`, limit: 60, windowMs: 60_000 })
    if (!rl.ok) {
      res.setHeader('Retry-After', String(rl.retryAfter))
      return fail(res, 429, 'rate_limited', 'more than 60 requests per minute')
    }
    if (!isRead && key.scope !== 'apply') return fail(res, 403, 'forbidden_scope', `${action} needs an apply key`)

    // Best effort; awaited with the work so the platform doesn't drop it after the response.
    const touch = rest(cfg, `agent_api_keys?id=eq.${key.id}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ last_used_at: new Date().toISOString() }),
    }).catch(() => {})

    const u = db(cfg, key.user_id)
    const now = new Date()
    let out
    if (action === 'capabilities') {
      out = {
        body: {
          name: 'SmartJobTracker', apiVersion: '1.0', scope: key.scope,
          features: READ_ACTIONS.slice(1),
          limits: { dailyApplyCap: DAILY_APPLY_CAP, companyCooldownDays: COMPANY_COOLDOWN_DAYS },
          timezone: TIMEZONE,
        },
      }
    } else if (action === 'jobs') out = await listJobs(u, req.query, now)
    else if (action === 'job') out = await jobDetail(u, req.query.id, now)
    else if (action === 'profile') out = await profile(u)
    else out = { error: [501, 'not_implemented', `${action} is not available yet`] }
    await touch

    if (out.error) return fail(res, ...out.error)
    return res.status(200).json(out.body)
  } catch (err) {
    console.error('agent api error:', err?.message)
    return fail(res, 500, 'server_error', 'internal error')
  }
}
