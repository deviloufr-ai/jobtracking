// Personal-key API for an external agent (spec: spec-api-smartjobtracker-ama.md).
// Served at /api/agent via a vercel.json rewrite into api/deduplicate.js (api/ is at the
// Hobby 12-function cap), routed by ?action=. Read actions: any key. Apply actions
// (claim / result / add-job / request-apply / generate-cv / mark-status / set-status): apply key only.
// Guards (low_match, cooldown, cap) protect BEFORE a send; they never block recording a fact
// that already happened (spec-regles-override-statuts-2026-12-23).
//
// SECURITY: every Supabase call uses the service role, which BYPASSES RLS. All user
// data goes through db(userId), which adds the user_id filter itself — never query
// a user table with rest() directly. No CORS: server-to-server only.
//
// SYNC: writes must survive the devices' poll (CLAUDE.md "Sync engine"): extras merged
// into the row's current blob, updated_at = now (the poll selects and LWW-compares on it),
// history UPSERTED on the app's own historyEntryKey, no DELETE ever. The LIVE `jobs` table
// has no version / device_id / last_modified_at (migration 001 declares them, prod never got
// them — asking for one is a PostgREST 400); job_history does have version / device_id.
import crypto from 'node:crypto'
import { rateLimit } from './http.js'
import { resolveAiCredentials } from './aiProvider.js'
import { runCvGeneration, cvFormatIssues, verifyCvClaims, GEN_MODEL } from './generateCv.js'
import { fetchJd } from './fetchJd.js'
import { agentEligibility, lowMatchReasons, parisDay, STALE_MS, DAILY_APPLY_CAP, COMPANY_COOLDOWN_DAYS, TIMEZONE } from './agentEligibility.js'

const STATUSES = ['todo', 'sent', 'reviewing', 'interview', 'done', 'waiting', 'offer', 'rejected', 'rejected_ats', 'cancelled', 'archived']
const READ_ACTIONS = ['capabilities', 'jobs', 'job', 'profile']
const APPLY_ACTIONS = ['claim', 'result', 'add-job', 'request-apply', 'generate-cv', 'mark-status', 'set-status']
const SOURCES = ['user', 'agent', 'email']
const REJECTION_REASONS = ['generic', 'role_filled', 'location', 'domain', 'seniority', 'salary', 'other']
// mark-status: an employer's answer received after the send (no claim involved).
const MARK_STATUSES = ['rejected', 'rejected_ats', 'cancelled']
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const CV_RUNNING_MS = 10 * 60_000
const RESULT_STATUSES = ['submitted', 'blocked', 'failed']
const RESULT_REASONS = ['closed', 'no_jd', 'missing_info', 'captcha', 'login_required', 'already_applied', 'timeout', 'other']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY_RE = /^sjt_(read|apply)_[A-Za-z0-9_-]{43}$/
const DEVICE = 'ama'

const fail = (res, status, code, message, extra) => res.status(status).json({ error: { code, message, ...extra } })
const err = (status, code, message, extra) => ({ error: [status, code, message, extra] })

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
  const f = `user_id=eq.${userId}`
  return {
    select: (table, query) => rest(cfg, `${table}?${f}&${query}`),
    update: (table, query, body) => rest(cfg, `${table}?${f}&${query}`, {
      method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ ...body, user_id: userId }),
    }),
    insert: (table, rows, onConflict) => rest(cfg, `${table}${onConflict ? `?on_conflict=${onConflict}` : ''}`, {
      method: 'POST',
      headers: { Prefer: `${onConflict ? 'resolution=merge-duplicates,' : ''}return=representation` },
      body: JSON.stringify([].concat(rows).map(r => ({ ...r, user_id: userId }))),
    }),
  }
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
const wentOut = (a) => a?.status === 'submitted' || a?.afterSubmit === true
const str = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max
const optText = (v, max) => v == null || (typeof v === 'string' && v.length <= max)

// A day (YYYY-MM-DD) or an ISO datetime → its Paris day; absent → today; null = unreadable or future.
function dayOf(v, now) {
  if (v == null) return parisDay(now)
  if (typeof v !== 'string' || isNaN(Date.parse(v))) return null
  const day = DAY_RE.test(v) ? v : parisDay(v)
  return day > parisDay(now) ? null : day
}

// The user's approval to send despite low_match, relayed by the agent. Only that type, and only
// with approvedBy:"user" — anything else behaves as no override (the agent cannot self-approve).
function parseOverride(o, now) {
  if (o == null) return {}
  if (typeof o !== 'object' || o.type !== 'low_match') return err(400, 'bad_request', 'override.type must be "low_match"')
  if (!optText(o.note, 500)) return err(400, 'bad_request', 'override.note: string of at most 500 chars')
  if (o.approvedAt != null && (typeof o.approvedAt !== 'string' || isNaN(Date.parse(o.approvedAt)))) return err(400, 'bad_request', 'override.approvedAt must be an ISO date')
  if (o.approvedBy !== 'user') return {}
  return { override: { type: 'low_match', approvedBy: 'user', approvedAt: o.approvedAt ?? now.toISOString(), note: (o.note || '').trim() || undefined, recordedAt: now.toISOString() } }
}

// Twin of useJobs.js historyEntryKey for a non-Gmail entry (drift-tested in useJobs.test.js):
// the app upserts its own copy of the entry under this key, so a different key = duplicate row.
export function historyKeyFor({ date, status, note }) {
  const n = (note || '').replace(/\s*✓\s*$/, '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 120)
  return `${String(date || '').split('T')[0]}||${status || ''}||${n}`
}

// Same posting = same host (minus www) + path + non-tracking query params.
export function normalizeJobUrl(raw) {
  try {
    const u = new URL(raw)
    const params = [...u.searchParams]
      .filter(([k]) => !/^(utm_.*|ref|refid|trk.*|tracking.*|source|src|from)$/i.test(k))
      .sort(([a], [b]) => a.localeCompare(b))
    const q = new URLSearchParams(params).toString()
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${q ? `?${q}` : ''}`
  } catch {
    return null
  }
}

// Light columns of every job (eligibility needs them all: daily cap, company rule).
// shortcut: relies on PostgREST max-rows (1000 on Supabase); paginate past that.
const LIGHT = [
  'id', 'company', 'position', 'url', 'status', 'date', 'created_at', 'updated_at',
  'location:extras->location', 'salaryMin:extras->salaryMin', 'salaryMax:extras->salaryMax',
  'score:extras->score', 'addedVia:extras->addedVia', 'createdAt:extras->createdAt',
  'autoApply:extras->autoApply', 'autoApplyRequestedAt:extras->autoApplyRequestedAt', 'sentAt:extras->sentAt',
  'applyOverride:extras->applyOverride', 'rejectedAt:extras->>rejectedAt',
  // savedAt is set on every cvSaved / letterSaved write: presence without the blob.
  'cvSavedAt:extras->cvSaved->>savedAt', 'cvAtsScore:extras->cvSaved->atsScore', 'cvGeneration:extras->cvGeneration', 'letterSavedAt:extras->letterSaved->>savedAt',
].join(',')

const allJobs = (u) => u.select('jobs', `select=${LIGHT}&order=date.desc,created_at.desc`)
const fetchRow = async (u, id) => (await u.select('jobs', `id=eq.${id}&select=id,status,url,updated_at,extras`))[0] || null

// none = to generate · running = poll · ready = apply with cvSaved · failed (+reason) = stop.
const cvStatus = (gen, savedAt) => (gen?.status === 'running' ? 'running' : savedAt ? 'ready' : gen?.status ?? 'none')

function listItem(j, all, now) {
  const e = agentEligibility(j, all, now)
  return {
    id: j.id, company: j.company, position: j.position, url: j.url || null,
    status: j.status, date: j.date, location: j.location ?? null,
    salaryMin: j.salaryMin ?? null, salaryMax: j.salaryMax ?? null,
    // Match first: the tailored CV's ATS score never stands in for the CV↔job fit.
    score: j.score ?? null, scoreVerdict: verdictOf(j.score),
    lowMatch: lowMatchReasons(j).length ? { reasons: lowMatchReasons(j) } : null,
    cvAtsScore: j.cvAtsScore ?? null, cvGenerationWarnings: j.cvGeneration?.warnings ?? [],
    hasTailoredCv: !!j.cvSavedAt, cvGenerationStatus: cvStatus(j.cvGeneration, j.cvSavedAt), hasLetter: !!j.letterSavedAt,
    addedVia: j.addedVia ?? null, createdAt: j.createdAt || isoZ(j.created_at),
    autoApply: j.autoApply ?? null, autoApplyRequestedAt: j.autoApplyRequestedAt ?? null,
    applyEligible: e.ok, ineligibleReason: e.reason,
    // Why, before the job is proposed: the override is asked upfront, not discovered after.
    ineligibleDetails: e.reason === 'low_match' ? lowMatchReasons(j) : e.blockedBy ?? null,
    override: j.applyOverride ?? null, rejectedAt: j.rejectedAt ?? null,
  }
}

// Union write of one job row, compare-and-swap on updated_at (exactly as read; every app
// write bumps it). false = the row changed since it was read.
async function writeJob(u, row, now, { columns = {}, extras = {} }) {
  const base = row.extras && typeof row.extras === 'object' && !Array.isArray(row.extras) ? row.extras : {}
  const unchanged = row.updated_at == null ? 'updated_at=is.null' : `updated_at=eq.${encodeURIComponent(row.updated_at)}`
  const out = await u.update('jobs', `id=eq.${row.id}&${unchanged}`, {
    ...columns,
    extras: { ...base, ...extras },
    updated_at: now.toISOString(),
  })
  return out.length > 0
}

const writeHistory = (u, jobId, entry) => u.insert('job_history', {
  job_id: jobId,
  entry_key: historyKeyFor(entry),
  date: entry.date,
  status: entry.status,
  note: entry.note,
  offer_url: entry.offerUrl || null,
  show_cv_button: !!entry.showCVButton,
  version: 1,
  device_id: DEVICE,
}, 'job_id,entry_key')

const CONCURRENT = err(409, 'conflict', 'the job changed while writing, retry')

async function listJobs(u, q, now) {
  if (q.status && !STATUSES.includes(q.status)) return err(400, 'bad_request', 'unknown status')
  const limit = Math.min(200, Math.max(1, parseInt(q.limit, 10) || 50))
  let since = null
  if (q.since) {
    since = Date.parse(q.since)
    if (isNaN(since)) return err(400, 'bad_request', 'since must be an ISO date')
  }
  const all = await allJobs(u)
  const jobs = all
    .filter(j => !q.status || j.status === q.status)
    .filter(j => since === null || Date.parse(isoZ(j.updated_at)) >= since)
    .slice(0, limit)
    .map(j => listItem(j, all, now))
  return { body: { jobs, count: jobs.length } }
}

async function jobDetail(u, id, now) {
  if (!UUID_RE.test(id || '')) return err(400, 'bad_request', 'id must be a uuid')
  const [all, rows, history] = await Promise.all([
    allJobs(u),
    u.select('jobs', `id=eq.${id}&select=id,company,position,url,status,date,notes,job_description,extras`),
    u.select('job_history', `job_id=eq.${id}&select=date,status,note&order=date.asc`),
  ])
  const row = rows[0]
  const light = all.find(j => j.id === id)
  if (!row || !light) return err(404, 'not_found', 'job not found')
  const x = row.extras && typeof row.extras === 'object' ? row.extras : {}
  return {
    body: {
      ...listItem(light, all, now),
      notes: row.notes ?? null,
      jobDescription: row.job_description ?? null,
      scoreDetails: x.scoreDetails ?? null,
      cvSaved: x.cvSaved ?? null,
      cvGeneration: x.cvGeneration ?? null,
      letterSaved: x.letterSaved ?? null,
      compensation: x.compensation ?? null,
      rejection: x.rejection ?? null,
      statusLog: x.statusLog ?? [],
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

async function claim(u, b, now) {
  if (!UUID_RE.test(b.jobId || '')) return err(400, 'bad_request', 'jobId must be a uuid')
  if (!str(b.idempotencyKey, 200)) return err(400, 'bad_request', 'idempotencyKey is required')
  const [row, all] = await Promise.all([fetchRow(u, b.jobId), allJobs(u)])
  const job = all.find(j => j.id === b.jobId)
  if (!row || !job) return err(404, 'not_found', 'job not found')
  const cur = row.extras?.autoApply
  // Replay of this very claim: same answer, no new write.
  if (cur?.status === 'running' && cur.idempotencyKey === b.idempotencyKey) return jobDetail(u, b.jobId, now)

  const ov = parseOverride(b.override, now)
  if (ov.error) return ov
  const reasons = lowMatchReasons(job)
  // Journaled once with the reasons shown to the user; then valid for this job until it is sent.
  const fresh = ov.override && reasons.length && !job.applyOverride ? { ...ov.override, reasons } : null
  const keep = fresh ? { applyOverride: fresh } : {}
  const e = agentEligibility({ ...job, applyOverride: fresh || job.applyOverride }, all, now)
  if (e.reason === 'claimed') return err(409, 'conflict', 'job already claimed', { claim: cur })
  if (fresh) await writeHistory(u, row.id, { date: parisDay(now), status: row.status, note: `Envoi approuvé malgré low_match (${reasons.join(' ; ')})${fresh.note ? ` — ${fresh.note}` : ''}` })
  if (!e.ok) {
    // Cooldown: same marker as the app's alreadyAppliedPatches (shows in the app, no status change).
    const blocked = e.reason === 'company_cooldown' ? { autoApply: { status: 'blocked', reason: 'already_applied', finishedAt: now.toISOString() } } : {}
    if (fresh || e.reason === 'company_cooldown') await writeJob(u, row, now, { extras: { ...keep, ...blocked } })
    return err(422, 'ineligible', `job is not eligible: ${e.reason}`, { ineligibleReason: e.reason, ineligibleDetails: e.reason === 'low_match' ? reasons : e.blockedBy ?? null })
  }

  const ok = await writeJob(u, row, now, {
    extras: { ...keep, autoApply: { status: 'running', deviceId: DEVICE, agent: DEVICE, startedAt: now.toISOString(), idempotencyKey: b.idempotencyKey } },
  })
  return ok ? jobDetail(u, b.jobId, now) : CONCURRENT
}

async function result(u, b, now) {
  if (!UUID_RE.test(b.jobId || '')) return err(400, 'bad_request', 'jobId must be a uuid')
  // Aliases of the 2026-12-23 spec body. A confirmed send is idempotent on the job itself.
  b = { ...b, status: b.status ?? b.outcome, evidence: b.evidence ?? b.confirmation, sentAt: b.sentAt ?? b.submittedAt }
  if (b.idempotencyKey == null && b.status === 'submitted') b.idempotencyKey = `submitted:${b.jobId}`
  if (!str(b.idempotencyKey, 200)) return err(400, 'bad_request', 'idempotencyKey is required')
  if (!RESULT_STATUSES.includes(b.status)) return err(400, 'bad_request', `status must be one of ${RESULT_STATUSES.join(', ')}`)
  if (b.reason != null && !RESULT_REASONS.includes(b.reason)) return err(400, 'bad_request', 'unknown reason')
  if (b.afterSubmit != null && typeof b.afterSubmit !== 'boolean') return err(400, 'bad_request', 'afterSubmit must be a boolean')
  if (b.note != null && !(typeof b.note === 'string' && b.note.length <= 500)) return err(400, 'bad_request', 'note: string of at most 500 chars')
  if (b.alreadySent != null && typeof b.alreadySent !== 'boolean') return err(400, 'bad_request', 'alreadySent must be a boolean')
  if (b.alreadySent && b.status !== 'submitted') return err(400, 'bad_request', 'alreadySent needs status "submitted"')

  const row = await fetchRow(u, b.jobId)
  if (!row) return err(404, 'not_found', 'job not found')
  const cur = row.extras?.autoApply
  // Replay: this result is already recorded → same answer, no double effect.
  if (cur?.idempotencyKey === b.idempotencyKey && cur.status !== 'running') {
    return { body: { jobId: row.id, status: row.status, autoApply: cur } }
  }
  // Already recorded as sent: same state back, the original send date is never moved.
  if (b.status === 'submitted' && (wentOut(cur) || (row.status !== 'todo' && row.extras?.sentAt))) {
    return { body: { jobId: row.id, status: row.status, autoApply: cur ?? null, sentAt: row.extras?.sentAt ?? null } }
  }
  if (b.alreadySent) return recordAlreadySent(u, row, b, now)

  const went = b.status === 'submitted' || b.afterSubmit === true
  const running = cur?.status === 'running'
  const stale = running && now - new Date(cur.startedAt) > STALE_MS
  // Our own claim, a claim nobody refreshed in 30 min, or (as in the app) a late send
  // over a claim already failed as stale.
  const accepts = (running && (cur.deviceId === DEVICE || stale)) ||
    (went && cur?.status === 'failed' && cur.reason === 'stale')
  // A confirmed send is a fact: recorded with or without a claim (low_match, cap, cooldown or not).
  if (!accepts && b.status === 'submitted') return recordAlreadySent(u, row, b, now)
  if (!accepts) return err(409, 'conflict', 'no active claim by ama on this job', { claim: cur ?? null })

  const date = parisDay(now)
  const note = (b.note || '').trim()
  const autoApply = {
    ...cur,
    status: b.status,
    reason: b.reason ?? undefined,
    afterSubmit: b.afterSubmit === true,
    note: note || undefined,
    idempotencyKey: b.idempotencyKey,
    finishedAt: now.toISOString(),
  }
  // History first: it is an idempotent upsert, so a retry after a failed job write is safe.
  if (went) {
    const text = `Candidature envoyée par Ama${b.afterSubmit ? ' (non confirmée)' : ''}${note ? ` — ${note}` : ''}`
    await writeHistory(u, row.id, { date, status: 'sent', note: text })
    const ok = await writeJob(u, row, now, { columns: { status: 'sent' }, extras: { autoApply, sentAt: date } })
    return ok ? { body: { jobId: row.id, status: 'sent', autoApply } } : CONCURRENT
  }
  if (note) await writeHistory(u, row.id, { date, status: row.status, note: `Ama (${b.status}${b.reason ? ` : ${b.reason}` : ''}) — ${note}` })
  const ok = await writeJob(u, row, now, { extras: { autoApply } })
  return ok ? { body: { jobId: row.id, status: row.status, autoApply } } : CONCURRENT
}

// An application that went out without a claim (cap or cooldown refused it, the user sent it
// by hand): recorded on its real send day, so it never counts against today's cap, with an
// audit trail. No eligibility check — the point is that nobody re-sends it to fix the status.
async function recordAlreadySent(u, row, b, now) {
  if (!str(b.evidence, 500)) return err(400, 'bad_request', 'a send without a claim needs its confirmation (evidence / confirmation, max 500 chars)')
  const day = dayOf(b.sentAt, now)
  if (!day) return err(400, 'bad_request', 'sentAt / submittedAt: a date, not in the future')
  const ov = parseOverride(b.override, now)
  if (ov.error) return ov
  const override = ov.override && !row.extras?.applyOverride ? { ...ov.override, reasons: lowMatchReasons(row.extras || {}) } : null
  const cur = row.extras?.autoApply
  if (cur?.status === 'running' && cur.deviceId !== DEVICE && now - new Date(cur.startedAt) <= STALE_MS) {
    return err(409, 'conflict', 'another device is applying to this job right now', { claim: cur })
  }
  const note = (b.note || '').trim()
  const autoApply = {
    status: 'submitted', agent: DEVICE, deviceId: DEVICE, alreadySent: true,
    evidence: b.evidence.trim(), recordedAt: now.toISOString(), note: note || undefined,
    idempotencyKey: b.idempotencyKey,
    // Midday Paris on the send day: countSubmittedToday reads finishedAt's Paris day.
    finishedAt: new Date(`${day}T10:00:00Z`).toISOString(),
  }
  await writeHistory(u, row.id, { date: day, status: 'sent', note: `Candidature envoyée (enregistrée par Ama)${override ? ' — envoi approuvé malgré low_match' : ''}${note ? ` — ${note}` : ''}` })
  // Never regress a job the employer already answered (reviewing, interview…).
  const status = row.status === 'todo' ? 'sent' : row.status
  const ok = await writeJob(u, row, now, { columns: { status }, extras: { autoApply, sentAt: day, ...(override ? { applyOverride: override } : {}) } })
  return ok ? { body: { jobId: row.id, status, autoApply } } : CONCURRENT
}

// Employer's answer after the send (refusal, withdrawn posting): status + dated history entry.
// The history upsert and the status write are both idempotent, so a replay is harmless.
async function markStatus(u, b, now) {
  if (!UUID_RE.test(b.jobId || '')) return err(400, 'bad_request', 'jobId must be a uuid')
  if (!MARK_STATUSES.includes(b.status)) return err(400, 'bad_request', `status must be one of ${MARK_STATUSES.join(', ')}`)
  if (b.note != null && !(typeof b.note === 'string' && b.note.length <= 500)) return err(400, 'bad_request', 'note: string of at most 500 chars')
  const day = b.date ?? parisDay(now)
  if (!DAY_RE.test(day) || isNaN(Date.parse(day)) || day > parisDay(now)) return err(400, 'bad_request', 'date: YYYY-MM-DD, not in the future')
  const row = await fetchRow(u, b.jobId)
  if (!row) return err(404, 'not_found', 'job not found')
  const note = (b.note || '').trim() || (b.status === 'cancelled' ? 'Offre fermée' : 'Réponse négative')
  await writeHistory(u, row.id, { date: day, status: b.status, note: `${note} (Ama)` })
  const ok = await writeJob(u, row, now, { columns: { status: b.status } })
  return ok ? { body: { jobId: row.id, status: b.status, date: day } } : CONCURRENT
}

// Status correction: records a fact (a send, a refusal, the user's decision), so NO eligibility
// guard applies, and it never triggers a send. Every transition is journaled: a history entry
// plus extras.statusLog (from, to, effective day, recording time, reason, source).
async function setStatus(u, b, now) {
  if (!UUID_RE.test(b.jobId || '')) return err(400, 'bad_request', 'jobId must be a uuid')
  if (!STATUSES.includes(b.status)) return err(400, 'bad_request', `status must be one of ${STATUSES.join(', ')}`)
  if (!optText(b.reason, 500) || !optText(b.rejectionNote, 2000)) return err(400, 'bad_request', 'reason: at most 500 chars, rejectionNote: at most 2000')
  if (b.source != null && !SOURCES.includes(b.source)) return err(400, 'bad_request', `source must be one of ${SOURCES.join(', ')}`)
  if (b.rejectionReason != null && !REJECTION_REASONS.includes(b.rejectionReason)) return err(400, 'bad_request', `rejectionReason must be one of ${REJECTION_REASONS.join(', ')}`)
  const rejected = b.status === 'rejected' || b.status === 'rejected_ats'
  const day = dayOf((rejected && b.rejectedAt) || b.effectiveAt, now)
  const sentDay = b.sentAt == null ? null : dayOf(b.sentAt, now)
  if (!day || (b.sentAt != null && !sentDay)) return err(400, 'bad_request', 'effectiveAt / rejectedAt / sentAt: a date, not in the future')
  const reason = (b.reason || '').trim()
  // Back to todo makes the job sendable again: only as an explicit correction.
  if (b.status === 'todo' && !reason) return err(400, 'bad_request', 'status "todo" needs a reason')

  const row = await fetchRow(u, b.jobId)
  if (!row) return err(404, 'not_found', 'job not found')
  const x = row.extras && typeof row.extras === 'object' && !Array.isArray(row.extras) ? row.extras : {}
  const log = Array.isArray(x.statusLog) ? x.statusLog : []
  const from = row.status
  const source = b.source || 'agent'
  const entry = { from, to: b.status, effectiveAt: day, recordedAt: now.toISOString(), reason: reason || undefined, source }
  const body = { jobId: row.id, status: b.status, from, effectiveAt: day }
  // Replay: this very correction is the last one recorded.
  const last = log[log.length - 1]
  if (from === b.status && last?.to === b.status && last.effectiveAt === day && (last.reason || '') === reason) return { body: { ...body, from: last.from } }

  const extras = { statusLog: [...log.slice(-19), entry] }
  if (rejected) {
    // A refusal on a job still todo but really sent keeps both facts, on their own days.
    const sent = x.sentAt || sentDay
    if (from === 'todo' && sent) {
      await writeHistory(u, row.id, { date: sent, status: 'sent', note: 'Candidature envoyée (statut corrigé par Ama)' })
      extras.sentAt = sent
    }
    extras.rejectedAt = day // starts the 90-day company cooldown (agentEligibility)
    // No rejectionReason sent = none stored: never invent a motive.
    extras.rejection = { reason: b.rejectionReason ?? null, note: (b.rejectionNote || '').trim() || undefined, source }
  }
  if (b.status === 'sent') extras.sentAt = day
  // null, not {}: same clearing as request-apply (a truthy autoApply reads as "already tried").
  if (b.status === 'todo') Object.assign(extras, { autoApply: null, sentAt: null })

  const why = (rejected && (b.rejectionNote || '').trim()) || reason
  await writeHistory(u, row.id, {
    date: day, status: b.status,
    note: `Statut corrigé (${from} → ${b.status})${why ? ` — ${why}` : ''}${rejected && b.rejectionReason ? ` [${b.rejectionReason}]` : ''} (${source})`,
  })
  const ok = await writeJob(u, row, now, { columns: { status: b.status }, extras })
  return ok ? { body } : CONCURRENT
}

async function addJob(u, userId, b, now) {
  if (!str(b.company, 255) || !str(b.position, 255)) return err(400, 'bad_request', 'company and position are required (max 255 chars)')
  const key = typeof b.url === 'string' && /^https?:\/\//i.test(b.url) ? normalizeJobUrl(b.url) : null
  if (!key) return err(400, 'bad_request', 'url must be an http(s) URL')
  if (b.location != null && !str(b.location, 255)) return err(400, 'bad_request', 'location: max 255 chars')
  if (b.jobDescription != null && !(typeof b.jobDescription === 'string' && b.jobDescription.length <= 100_000)) {
    return err(400, 'bad_request', 'jobDescription: string of at most 100000 chars')
  }
  if (b.source != null && b.source !== 'ama') return err(400, 'bad_request', 'source must be "ama"')
  if (b.generateCv != null && typeof b.generateCv !== 'boolean') return err(400, 'bad_request', 'generateCv must be a boolean')

  const existing = (await u.select('jobs', 'select=id,url&url=not.is.null')).find(j => normalizeJobUrl(j.url) === key)
  if (existing) return err(409, 'conflict', 'a job with this URL already exists', { jobId: existing.id })

  const id = crypto.randomUUID()
  const nowZ = now.toISOString()
  const date = parisDay(now)
  await u.insert('jobs', {
    id,
    company: b.company.trim(),
    position: b.position.trim(),
    url: b.url,
    status: 'todo',
    date,
    job_description: b.jobDescription ?? null,
    extras: { addedVia: DEVICE, createdAt: nowZ, ...(b.location ? { location: b.location.trim() } : {}) },
    updated_at: nowZ,
  })
  // Same first entry as the app's addJob for a todo with a link.
  await writeHistory(u, id, { date, status: 'todo', note: 'Offre trouvée — prête à postuler', offerUrl: b.url, showCVButton: true })
  if (b.generateCv === false) return { body: { id, status: 'todo', date, cvGeneration: { status: 'none' }, hasTailoredCv: false } }
  // The job exists whatever happens next: a generation failure is reported, never a failed add.
  let g = {}
  try {
    const gen = await generateCv(u, userId, { ...b, force: undefined, jobId: id, idempotencyKey: `add-job:${id}` }, now)
    g = gen.body || gen.error[3] || {}
  } catch (e) {
    console.error('agent add-job cv generation:', e?.message)
  }
  return { body: { id, status: 'todo', date, cvGeneration: g.cvGeneration ?? { status: 'none' }, hasTailoredCv: !!g.hasTailoredCv } }
}

async function requestApply(u, b, now) {
  if (!UUID_RE.test(b.jobId || '')) return err(400, 'bad_request', 'jobId must be a uuid')
  const row = await fetchRow(u, b.jobId)
  if (!row) return err(404, 'not_found', 'job not found')
  const cur = row.extras?.autoApply
  const reason = !row.url ? 'no_url'
    : row.status !== 'todo' ? 'not_todo'
      : wentOut(cur) ? 'already_applied'
        : cur?.status === 'running' && now - new Date(cur.startedAt) <= STALE_MS ? 'claimed'
          : null
  if (reason) return err(422, 'ineligible', `cannot request apply: ${reason}`, { ineligibleReason: reason })
  const at = now.toISOString()
  // autoApply: null, not {}: the app reads any truthy autoApply as "already tried".
  // The poll takes the newer row's keys as-is, so null clears it on every device.
  const ok = await writeJob(u, row, now, { extras: { autoApplyRequestedAt: at, autoApply: null } })
  return ok ? { body: { jobId: row.id, autoApplyRequestedAt: at } } : CONCURRENT
}

// The agent's own key pays when it sends one (same body fields as the app's withUserApiKey).
// The project key pays only for users the owner listed in AGENT_SHARED_AI_USERS: agent keys
// are self-serve, and the shared trial is metered per IP, which a server caller would not hit.
function agentAiCredentials(userId, b) {
  const cred = resolveAiCredentials({ body: b }, GEN_MODEL)
  if (!cred.usesSharedKey) return cred.missingKey ? null : cred
  const allowed = (process.env.AGENT_SHARED_AI_USERS || '').split(',').map(s => s.trim()).includes(userId)
  // usesSharedKey:false = no free-trial ATS-level cap for the owner's own listed users.
  return allowed && cred.apiKey ? { ...cred, usesSharedKey: false } : null
}

const parseJson = (v, fallback) => { try { return typeof v === 'string' ? JSON.parse(v) : fallback } catch { return fallback } }

// The app's CV generation settings (Settings → Mon CV), synced by profileSync.js into
// cv_profile_json.__aux as raw localStorage strings. Same reading as cvGeneration.js
// loadAtsLevel / loadRules / loadCustomRules / loadBaseCvId / enabledLearnedRulesText('cv').
export function cvSettingsFrom(aux) {
  const prefs = aux?.cvPrefs || {}
  const learned = parseJson(aux?.learnedRules, [])
  return {
    baseCvId: prefs.jobtrackr_cv_base_id || '',
    atsLevel: ['light', 'balanced', 'max'].includes(prefs.jobtrackr_cv_ats_level) ? prefs.jobtrackr_cv_ats_level : 'max',
    rules: parseJson(prefs.jobtrackr_cv_rules, null) || {},
    customRules: (prefs.jobtrackr_cv_custom_rules || '').trim(),
    learnedRules: (Array.isArray(learned) ? learned : [])
      .filter(r => r?.enabled && r.area === 'cv' && String(r.text || '').trim())
      .map(r => `- ${String(r.text).trim()}`)
      .join('\n'),
  }
}

// CAS write against a freshly read row: the app may have written while the AI ran.
async function writeFresh(u, jobId, now, patch) {
  for (let i = 0; i < 3; i++) {
    const row = await fetchRow(u, jobId)
    if (!row) return false
    if (await writeJob(u, row, now, patch)) return true
  }
  return false
}

const NO_CV_STATUS = { no_jd: 422, no_cv: 422, ai_error: 502, invalid_format: 502 }

// Tailored CV for one job, server-side (spec: docs/ama/spec-generation-cv-auto.md).
// Never writes a base CV in place of a tailored one, never generates without a JD.
async function generateCv(u, userId, b, now) {
  if (!UUID_RE.test(b.jobId || '')) return err(400, 'bad_request', 'jobId must be a uuid')
  if (!str(b.idempotencyKey, 200)) return err(400, 'bad_request', 'idempotencyKey is required')
  if (b.force != null && typeof b.force !== 'boolean') return err(400, 'bad_request', 'force must be a boolean')
  if (b.jobDescription != null && !(typeof b.jobDescription === 'string' && b.jobDescription.length <= 100_000)) {
    return err(400, 'bad_request', 'jobDescription: string of at most 100000 chars')
  }
  const row = (await u.select('jobs', `id=eq.${b.jobId}&select=id,company,position,url,status,notes,job_description,updated_at,extras`))[0]
  if (!row) return err(404, 'not_found', 'job not found')
  const x = row.extras && typeof row.extras === 'object' && !Array.isArray(row.extras) ? row.extras : {}
  const cur = x.cvGeneration
  const reply = (gen, hasCv) => ({ body: { jobId: row.id, cvGeneration: gen, cvGenerationWarnings: gen?.warnings ?? [], hasTailoredCv: hasCv } })

  // Replay of this very request: same answer, no AI call.
  if (cur?.idempotencyKey === b.idempotencyKey) {
    const st = cvStatus(cur, x.cvSaved?.savedAt)
    return st === 'failed' ? err(NO_CV_STATUS[cur.reason] || 502, cur.reason || 'ai_error', 'CV generation failed', reply(cur, false).body) : reply(cur, !!x.cvSaved?.savedAt)
  }
  if (cur?.status === 'running' && now - new Date(cur.startedAt) < CV_RUNNING_MS) {
    return err(409, 'conflict', 'a CV generation is already running for this job', reply(cur, !!x.cvSaved?.savedAt).body)
  }
  if (x.cvSaved?.markdown && b.force !== true) return reply({ status: 'ready', ...(cur?.status === 'ready' ? cur : {}) }, true)

  const base = { requestedBy: DEVICE, idempotencyKey: b.idempotencyKey, startedAt: now.toISOString() }
  const failWith = async (reason, detail) => {
    const gen = { ...base, status: 'failed', reason, ...(detail ? { detail: String(detail).slice(0, 300) } : {}), finishedAt: new Date().toISOString() }
    await writeFresh(u, row.id, new Date(), { extras: { cvGeneration: gen } })
    return err(NO_CV_STATUS[reason], reason === 'no_jd' ? 'no_job_description' : reason, `CV not generated: ${reason}`, reply(gen, !!x.cvSaved?.savedAt).body)
  }

  const cred = agentAiCredentials(userId, b)
  if (!cred) return failWith('ai_error', 'no AI key: send apiKey, or the owner adds this user to AGENT_SHARED_AI_USERS')
  if (!(await writeJob(u, row, now, { extras: { cvGeneration: { ...base, status: 'running' } } }))) return CONCURRENT

  try {
    // A JD sent by the agent (backfill of a job stored without one) wins over the stored one.
    const stored = (row.job_description || '').trim()
    const sent = (b.jobDescription || '').trim()
    let jd = sent.length >= 120 ? sent : stored
    let why = sent ? `sent jobDescription ${sent.length} chars < 120` : ''
    if (jd.length < 120 && row.url) {
      const r = await fetchJd(row.url)
      jd = r.status === 200 ? (r.body.text || '').trim() : ''
      why = r.status === 200 ? `fetched ${jd.length} chars < 120` : `fetch ${r.status} ${r.body.code || r.body.error || ''}`.trim()
    }
    // shortcut: same 120-char floor as fetchJd's JS-shell guard (LinkedIn title-only text is shorter).
    if (jd.length < 120) return failWith('no_jd', why || (row.url ? `stored ${jd.length} chars < 120` : 'no job_description and no url'))
    const persistJd = jd !== stored

    const [meta, cvs] = await Promise.all([
      u.select('user_metadata', 'select=cv_profile_json'),
      u.select('cvs', 'select=id,content_raw&order=updated_at.desc'),
    ])
    const p = meta[0]?.cv_profile_json || {}
    const settings = cvSettingsFrom(p.__aux)
    // The base CV chosen in the app, else the newest (as useAutoApply does).
    const cvText = ((cvs.find(c => c.id === settings.baseCvId) || cvs[0])?.content_raw || '').trim()
    if (!cvText) return failWith('no_cv')
    // Same authoritative contact as the app's loadProfileContact.
    const contact = { name: p.name || '', email: p.email || '', phone: p.phone || '', linkedin: p.linkedin || '', website: p.website || p.portfolio || '' }

    const out = await runCvGeneration(cred, {
      cvText, jobDescription: jd, company: row.company, position: row.position, language: 'auto',
      contact: contact.email || contact.phone || contact.linkedin || contact.website ? contact : null,
      tools: Array.isArray(p.tools) ? p.tools : [],
      atsLevel: settings.atsLevel, rules: settings.rules, customRules: settings.customRules, learnedRules: settings.learnedRules,
    })
    if (out.status !== 200 || !out.body.cv?.trim()) return failWith('ai_error', out.body?.error || `AI ${out.status}`)
    let md = out.body.cv
    const issues = cvFormatIssues(md, now)
    if (issues.length) return failWith('invalid_format', issues.join(','))
    // Fact check against the base CV: unsupported claims are removed (or flagged when the
    // cleaned CV is unusable) so Ama can refuse to send — spec-cv-verite-ciblage §1.3.
    let warnings = []
    try {
      const v = await verifyCvClaims(cred, { cvText, cv: md, jobDescription: jd, tools: p.tools, customRules: settings.customRules, contact })
      const cleanOk = v.cv && !cvFormatIssues(v.cv, now).length
      if (cleanOk) md = v.cv
      warnings = [
        ...v.unsupported.map(c => `${cleanOk ? 'removed_claim' : 'unsupported_claim'}: ${c}`),
        ...v.missingRequirements.map(c => `missing_requirement: ${c}`),
      ]
    } catch (e) {
      warnings = [`verification_failed: ${String(e?.message || e).slice(0, 120)}`]
    }

    const name = (md.match(/^#\s+(.+)$/m)?.[1] || contact.name || 'CV').trim()
    const finishedAt = new Date().toISOString()
    const gen = { ...base, status: 'ready', finishedAt, warnings }
    const cvSaved = { markdown: md, filename: `${name} - ${row.position}`, template: 'minimal', atsScore: out.body.atsScore ?? null, impactScore: out.body.impactScore ?? null, savedAt: finishedAt }
    const ok = await writeFresh(u, row.id, new Date(), { columns: persistJd ? { job_description: jd } : {}, extras: { cvSaved, cvGeneration: gen } })
    return ok ? reply(gen, true) : CONCURRENT
  } catch (e) {
    return failWith('ai_error', e?.message)
  }
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body
  try { return JSON.parse(req.body || '{}') } catch { return null }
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
    const body = isRead ? {} : parseBody(req)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'bad_request', 'body must be a JSON object')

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
          features: key.scope === 'apply' ? [...READ_ACTIONS.slice(1), ...APPLY_ACTIONS] : READ_ACTIONS.slice(1),
          limits: { dailyApplyCap: DAILY_APPLY_CAP, companyCooldownDays: COMPANY_COOLDOWN_DAYS },
          timezone: TIMEZONE,
        },
      }
    } else if (action === 'jobs') out = await listJobs(u, req.query, now)
    else if (action === 'job') out = await jobDetail(u, req.query.id, now)
    else if (action === 'profile') out = await profile(u)
    else if (action === 'claim') out = await claim(u, body, now)
    else if (action === 'result') out = await result(u, body, now)
    else if (action === 'add-job') out = await addJob(u, key.user_id, body, now)
    else if (action === 'generate-cv') out = await generateCv(u, key.user_id, body, now)
    else if (action === 'mark-status') out = await markStatus(u, body, now)
    else if (action === 'set-status') out = await setStatus(u, body, now)
    else out = await requestApply(u, body, now)
    await touch

    if (out.error) return fail(res, ...out.error)
    return res.status(200).json(out.body)
  } catch (e) {
    console.error('agent api error:', e?.message)
    return fail(res, 500, 'server_error', 'internal error')
  }
}
