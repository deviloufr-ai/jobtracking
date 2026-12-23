// Server-side twin of autoApplyEligibility (src/services/autoApply.js) for api/agent.js.
// Import-only (the "_" folder is not a Vercel route). Differences, per the agent spec §5:
// no addedVia / createdAt gate (each Ama send is approved by the user first), the "day"
// is Europe/Paris (the server runs in UTC), and a fresh claim by anyone → `claimed`.
// Keep the daily cap / 90-day company rule in step with autoApply.js.
import { sameCompany } from '../../src/utils/companyMatch.js'

export const DAILY_APPLY_CAP = 10 // AUTO_APPLY_DAILY_CAP
export const COMPANY_COOLDOWN_DAYS = 90
export const STALE_MS = 30 * 60 * 1000 // AUTO_APPLY_STALE_MS
export const TIMEZONE = 'Europe/Paris'
export const LOW_MATCH_SCORE = 65 // LOW_MATCH_SCORE in autoApply.js

// Why a job is a weak match (spec-cv-verite-ciblage §2): a low CV↔job score, or a JD
// must-have the CV generator's fact check found no source fact for. [] = not low.
export function lowMatchReasons(job) {
  const reasons = typeof job.score === 'number' && job.score < LOW_MATCH_SCORE ? [`score: ${job.score}`] : []
  const warnings = Array.isArray(job.cvGeneration?.warnings) ? job.cvGeneration.warnings : []
  return reasons.concat(warnings.filter(w => String(w).startsWith('missing_requirement:')))
}

export const parisDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: TIMEZONE })

const wentOut = (a) => a?.status === 'submitted' || a?.afterSubmit === true
const isFreshClaim = (a, now) => a?.status === 'running' && now - new Date(a.startedAt) <= STALE_MS

export function countSubmittedToday(jobs, now) {
  const today = parisDay(now)
  return jobs.filter(j => wentOut(j.autoApply) && j.autoApply.finishedAt && parisDay(j.autoApply.finishedAt) === today).length
}

function appliedRecently(job, other, now) {
  if (other.id === job.id || !other.status || other.status === 'todo') return false
  // A recorded refusal restarts the 90 days from its own date (spec-regles-override §4).
  const age = (now - new Date(other.rejectedAt || other.sentAt || other.date)) / 86400000
  if (!(age <= COMPANY_COOLDOWN_DAYS)) return false
  return sameCompany(other.company, job.company)
}

// jobs: ALL of the user's jobs (app shape: id, company, status, date, url, sentAt, autoApply).
export function agentEligibility(job, jobs, now = new Date()) {
  if (!job.url) return { ok: false, reason: 'no_url' }
  if (job.status !== 'todo') return { ok: false, reason: 'not_todo' }
  if (wentOut(job.autoApply)) return { ok: false, reason: 'already_applied' }
  if (isFreshClaim(job.autoApply, now)) return { ok: false, reason: 'claimed' }
  // autoApplyRequestedAt (request-apply / the app's "Postuler automatiquement") = the user's explicit go.
  // …and applyOverride = the user's approval relayed by the agent (claim `override`), low_match only.
  if (!job.autoApplyRequestedAt && job.applyOverride?.type !== 'low_match' && lowMatchReasons(job).length) return { ok: false, reason: 'low_match' }
  if (countSubmittedToday(jobs, now) >= DAILY_APPLY_CAP) return { ok: false, reason: 'daily_cap' }
  const recent = jobs.find(o => appliedRecently(job, o, now))
  if (recent) return { ok: false, reason: 'company_cooldown', blockedBy: { id: recent.id, company: recent.company, status: recent.status } }
  return { ok: true, reason: null }
}
