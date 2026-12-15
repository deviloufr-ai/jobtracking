// Server-side twin of autoApplyEligibility (src/services/autoApply.js) for api/agent.js.
// Import-only (the "_" folder is not a Vercel route). Differences, per the agent spec §5:
// no addedVia / createdAt gate (each Ama send is approved by the user first), the "day"
// is Europe/Paris (the server runs in UTC), and a fresh claim by anyone → `claimed`.
// Keep the daily cap / 90-day company rule in step with autoApply.js.
import { distinctiveCompanyToken, textMatchesCompany } from '../../src/utils/companyMatch.js'

export const DAILY_APPLY_CAP = 10 // AUTO_APPLY_DAILY_CAP
export const COMPANY_COOLDOWN_DAYS = 90
export const STALE_MS = 30 * 60 * 1000 // AUTO_APPLY_STALE_MS
export const TIMEZONE = 'Europe/Paris'

export const parisDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: TIMEZONE })

const wentOut = (a) => a?.status === 'submitted' || a?.afterSubmit === true
const isFreshClaim = (a, now) => a?.status === 'running' && now - new Date(a.startedAt) <= STALE_MS

export function countSubmittedToday(jobs, now) {
  const today = parisDay(now)
  return jobs.filter(j => wentOut(j.autoApply) && j.autoApply.finishedAt && parisDay(j.autoApply.finishedAt) === today).length
}

function appliedRecently(job, other, now) {
  if (other.id === job.id || !other.status || other.status === 'todo') return false
  const age = (now - new Date(other.sentAt || other.date)) / 86400000
  if (!(age <= COMPANY_COOLDOWN_DAYS)) return false
  return textMatchesCompany(other.company, distinctiveCompanyToken(job.company))
}

// jobs: ALL of the user's jobs (app shape: id, company, status, date, url, sentAt, autoApply).
export function agentEligibility(job, jobs, now = new Date()) {
  if (!job.url) return { ok: false, reason: 'no_url' }
  if (job.status !== 'todo') return { ok: false, reason: 'not_todo' }
  if (wentOut(job.autoApply)) return { ok: false, reason: 'already_applied' }
  if (isFreshClaim(job.autoApply, now)) return { ok: false, reason: 'claimed' }
  if (countSubmittedToday(jobs, now) >= DAILY_APPLY_CAP) return { ok: false, reason: 'daily_cap' }
  if (jobs.some(o => appliedRecently(job, o, now))) return { ok: false, reason: 'company_cooldown' }
  return { ok: true, reason: null }
}
