// Pure eligibility / result rules for the auto-apply agent (no I/O).
import { localDateISO } from '../utils/localDate'
import { sameCompany } from '../utils/companyMatch'
import { compareVersions } from '../constants/extension'

export const AUTO_APPLY_DAILY_CAP = 10
export const AUTO_APPLY_STALE_MS = 30 * 60 * 1000 // > agent 12 min + user pauses 10 min + CV prep
const ALREADY_APPLIED_DAYS = 90
export const LOW_MATCH_SCORE = 65 // twin of api/_lib/agentEligibility.js

// The application went out: confirmed, or the send button was clicked (afterSubmit).
const wentOut = (r) => r?.status === 'submitted' || r?.afterSubmit === true

export function countSubmittedToday(jobs, now) {
  const today = localDateISO(now)
  return jobs.filter(j => wentOut(j.autoApply) && j.autoApply.finishedAt
    && localDateISO(new Date(j.autoApply.finishedAt)) === today).length
}

export function isStaleClaim(autoApply, now) {
  return autoApply?.status === 'running' && now - new Date(autoApply.startedAt) > AUTO_APPLY_STALE_MS
}

function appliedRecently(job, other, now) {
  if (other.id === job.id || !other.status || other.status === 'todo') return false
  const age = (now - new Date(other.rejectedAt || other.sentAt || other.date)) / 86400000
  if (!(age <= ALREADY_APPLIED_DAYS)) return false
  return sameCompany(other.company, job.company)
}

export function autoApplyEligibility(job, { enabledAt, jobs, now }) {
  if (!enabledAt) return { ok: false, reason: 'disabled' }
  // autoApplyRequestedAt: the user picked this job by hand (bulk bar) — any source, any age.
  if (!job.autoApplyRequestedAt) {
    if (!['manual', 'link', 'extension'].includes(job.addedVia)) return { ok: false, reason: 'source' }
    const created = new Date(job.createdAt || job.updated_at || job.date)
    if (!(created >= new Date(enabledAt))) return { ok: false, reason: 'old' }
  }
  if (!job.url) return { ok: false, reason: 'no_url' }
  if (job.status !== 'todo') return { ok: false, reason: 'status' }
  if (job.autoApply) return { ok: false, reason: 'done' }
  // Weak match: never sent on its own, only when the user picks it by hand.
  if (!job.autoApplyRequestedAt && typeof job.score === 'number' && job.score < LOW_MATCH_SCORE) return { ok: false, reason: 'low_match' }
  if (countSubmittedToday(jobs, now) >= AUTO_APPLY_DAILY_CAP) return { ok: false, reason: 'cap' }
  if (jobs.some(o => appliedRecently(job, o, now))) return { ok: false, reason: 'already_applied' }
  return { ok: true }
}

export function applyResultPatch(job, result, now) {
  const autoApply = { ...job.autoApply, ...result, finishedAt: now.toISOString() }
  // afterSubmit: the add-on clicked the send button but never saw a confirmation — still sent.
  if (result.status !== 'submitted' && !result.afterSubmit) return { autoApply }
  const date = localDateISO(now)
  const note = result.status === 'submitted' ? 'Candidature envoyée automatiquement' : 'Candidature envoyée automatiquement (non confirmée)'
  return {
    status: 'sent',
    sentAt: date,
    history: [...(job.history || []), { date, status: 'sent', note }],
    autoApply,
  }
}

// First add-on build with the agent (Chrome only: Firefox lacks chrome.debugger). An older or
// Firefox add-on never runs the job, so the app must not even tailor/download a CV for it.
export const AUTO_APPLY_MIN_ADDON = '1.8.0'
export const addonSupportsAutoApply = (version, userAgent) =>
  !!version && compareVersions(version, AUTO_APPLY_MIN_ADDON) >= 0 && !/firefox/i.test(userAgent || '')

// Eligible except for a recent application to the same company: marked blocked once, so it
// shows and is not re-evaluated (spec §1). No status change, no history entry.
export function alreadyAppliedPatches(jobs, { enabledAt, now }) {
  return jobs.filter(j => autoApplyEligibility(j, { enabledAt, jobs, now }).reason === 'already_applied')
    .map(j => ({ id: j.id, patch: { autoApply: { status: 'blocked', reason: 'already_applied', finishedAt: now.toISOString() } } }))
}

// By-hand request (drawer button / bulk bar): an open, linked job never tried, or one
// whose last try was blocked/failed (retry). Clearing autoApply re-opens it to the runner.
export const canRequestAutoApply = (job) => job.status === 'todo' && !!job.url
  && (!job.autoApply || ['blocked', 'failed'].includes(job.autoApply.status))
export const autoApplyRequestPatch = (now) => ({ autoApplyRequestedAt: now.toISOString(), autoApply: null })

const ENABLED_KEY = 'jobtrackr_auto_apply_enabled_at'
export const getAutoApplyEnabledAt = () => localStorage.getItem(ENABLED_KEY)
export function setAutoApplyEnabled(on) {
  if (on) localStorage.setItem(ENABLED_KEY, new Date().toISOString())
  else localStorage.removeItem(ENABLED_KEY)
}

// Next job to auto-apply to: the newest eligible one (by createdAt), or null.
export function nextAutoApplyJob(jobs, { enabledAt, now }) {
  const time = j => new Date(j.createdAt || j.updated_at || j.date).getTime() || 0
  return [...jobs].sort((a, b) => time(b) - time(a))
    .find(j => autoApplyEligibility(j, { enabledAt, jobs, now }).ok) || null
}

// A result from the add-on is applied once: to a running claim, or as a late
// "submitted" over a claim already failed as stale (the application did go out).
// Replays of an already-recorded result are ignored.
export function acceptsApplyResult(autoApply, result) {
  if (autoApply?.status === 'running') return true
  return wentOut(result) && autoApply?.status === 'failed' && autoApply.reason === 'stale'
}

// What to do with a result from the add-on: 'wait' (job not loaded yet — do NOT
// ack, the add-on keeps it and replays it on the next drain), 'apply', or 'ack'
// (already handled / replay — just let the add-on drop it). `handled` is the
// session Set of `${jobId}|${status}` already applied (live + drained copy in one tick).
export function classifyApplyResult(job, result, handled) {
  if (!job) return 'wait'
  if (handled.has(`${job.id}|${result.status}`)) return 'ack'
  return acceptsApplyResult(job.autoApply, result) ? 'apply' : 'ack'
}

// Per-device lock so two app tabs never hand the same (or a second) job to the add-on.
const LOCK_KEY = 'jobtrackr_auto_apply_lock'
export function tryAcquireApplyLock(jobId, now) {
  try {
    const lock = JSON.parse(localStorage.getItem(LOCK_KEY) || 'null')
    if (lock && now - new Date(lock.startedAt) < AUTO_APPLY_STALE_MS) return false
  } catch { /* corrupt lock: overwrite */ }
  localStorage.setItem(LOCK_KEY, JSON.stringify({ jobId, startedAt: now.toISOString() }))
  return true
}
export function releaseApplyLock(jobId) {
  try {
    if (JSON.parse(localStorage.getItem(LOCK_KEY) || 'null')?.jobId === jobId) localStorage.removeItem(LOCK_KEY)
  } catch { localStorage.removeItem(LOCK_KEY) }
}
