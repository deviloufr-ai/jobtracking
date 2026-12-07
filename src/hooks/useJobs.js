import { useState, useEffect, useMemo, useRef } from 'react'
import { loadSettings } from './useSettings'
import { localDateISO } from '../utils/localDate'
import { extractUrlsFromEmail, rankUrlsByJobRelevance, checkPositionUrl } from '../services/positionChecker'
import { indexeddb } from '../services/indexeddb'
import { syncManager, EXTRA_FIELDS } from '../services/syncManager'
import { getSyncCoordinator } from '../services/syncCoordinator'
import { supabase, isSupabaseConfigured, resolveAuthUserId } from '../services/supabase'
import { enqueueRemoteTombstone, clearRemoteTombstones, enqueueHistoryTombstone } from '../services/tombstoneService'
import { deduplicateJobsViaEdgeFunction, formatDeduplicateResult } from '../services/deduplicateService'
import { GENERIC_POSITIONS_SET, isGenericPosition } from '../constants/positions'
import { isJobBoard } from '../constants/jobBoards'
import { runAtsCandidatureFix, debugAtsRecovery } from '../services/fixAtsCandidatures'
import { trackApplicationTracked, trackOfferReceived } from '../services/analytics'

const ENRICH_TTL_DAYS = 30

export function isEnriched(job) {
  if (!job?.enrichedAt) return false
  const age = (Date.now() - new Date(job.enrichedAt).getTime()) / (1000 * 60 * 60 * 24)
  return age < ENRICH_TTL_DAYS
}

export function needsEnrichment(job) {
  return !isEnriched(job)
}

export const ATS_DOMAINS = [
  // Greenhouse sends every customer's candidate mail from a regional
  // <region>.greenhouse-mail.io address (e.g. no-reply@us.greenhouse-mail.io),
  // NOT greenhouse.io. Listing only greenhouse.io made isSharedSenderDomain treat
  // that shared per-tenant address as company-specific, so ONE archived Greenhouse
  // application anchored the sender and a fresh confirmation from a DIFFERENT
  // employer (Mozilla "Thank you for applying") was skipped as "closed-candidature"
  // and never reached the parser. Same multi-tenant class as Teamtailor/Oracle —
  // the shared mail infra must be recognized.
  'ashbyhq.com', 'greenhouse.io', 'greenhouse-mail.io', 'lever.co', 'workable.com',
  'recruitee.com', 'bamboohr.com', 'smartrecruiters.com', 'taleo.net',
  'successfactors.com', 'jobvite.com', 'icims.com', 'myworkdayjobs.com',
  // Teamtailor sends every customer's candidate mail from <tenant>.teamtailor-mail.com
  // (e.g. no-reply@epicompany.teamtailor-mail.com), NOT teamtailor.com. Listing only
  // teamtailor.com made isSharedSenderDomain treat that per-tenant address as
  // company-specific, so an archived Epi Company application swallowed fresh Epi mail
  // as "closed-candidature" and a re-application never reached the parser. Same
  // multi-tenant class as Oracle/Workday — the shared infra must be recognized.
  'teamtailor.com', 'teamtailor-mail.com', 'breezy.hr', 'pinpoint.com', 'dover.com',
  'comeet.com', 'jazz.co', 'rippling.com', 'notion.so'
]

export function isAtsRejection(notes = '', fromEmail = '') {
  const atsMatch = ATS_DOMAINS.some(d => fromEmail.toLowerCase().includes(d))
  const rejectionKeywords = ['not be moving forward', 'not moving forward', 'not selected',
    'we regret', 'regret to inform', 'nous avons le regret', 'no longer being considered',
    'decided to move forward with other', 'forward with other candidate', 'forward with other applicant',
    'not an ideal fit', 'filled the position', 'candidature non retenue', 'un autre candidat']
  const isRejection = rejectionKeywords.some(k => notes.toLowerCase().includes(k))
  return atsMatch || isRejection
}

// Calendar-day key (YYYY-MM-DD) — string slice avoids timezone parsing pitfalls
const historyDayKey = (d) => String(d || '').slice(0, 10)

// Canonical history comparator (ascending / chronological).
// Same-day tiebreak precedence:
//   1. Pipeline stage — on the SAME calendar day, an earlier stage (todo) sorts
//      before a later one (reviewing → interview → …). Without this, a `todo`
//      seed ("Offre trouvée") could land AFTER a same-day `reviewing` email
//      ("Candidature reçue"), so the reversed timeline showed "À faire" on top
//      and the status pill read todo even though the job is under review. Stage
//      order also survives duplicate-merges that interleave history by updated_at.
//   2. addedAt — within the same stage, a manually-added entry (carries
//      `addedAt`) sorts AFTER same-day entries that lack it, so in the reversed
//      display a freshly-recorded note still appears on top.
export function compareHistoryEntries(a, b) {
  const ta = new Date(a.date).getTime()
  const tb = new Date(b.date).getTime()
  if (historyDayKey(a.date) === historyDayKey(b.date)) {
    const ra = TOPIC_STATUS_ORDER.indexOf(a.status)
    const rb = TOPIC_STATUS_ORDER.indexOf(b.status)
    if (ra !== -1 && rb !== -1 && ra !== rb) return ra - rb
    const aa = a.addedAt ? new Date(a.addedAt).getTime() : null
    const ba = b.addedAt ? new Date(b.addedAt).getTime() : null
    if (aa !== null || ba !== null) {
      const ka = aa ?? 0, kb = ba ?? 0
      if (ka !== kb) return ka - kb
    }
  }
  return ta - tb
}

// Helper: ensure history is always sorted by date (chronological order)
export function sortJobHistory(job) {
  if (!job?.history?.length) return job
  // Check if already sorted to avoid unnecessary copies
  const isSorted = job.history.every((a, i, arr) => i === 0 || compareHistoryEntries(arr[i-1], a) <= 0)
  if (isSorted) return job
  // Create new sorted array only if needed
  return {
    ...job,
    history: [...job.history].sort(compareHistoryEntries)
  }
}

export const STATUSES = [
  { key: 'todo',         label: 'To do',         color: 'bg-slate-100 text-slate-600',   dot: 'bg-slate-400' },
  { key: 'sent',         label: 'Sent',           color: 'bg-blue-100 text-blue-700',     dot: 'bg-blue-500' },
  { key: 'reviewing',    label: 'Reviewing',  color: 'bg-yellow-100 text-yellow-700', dot: 'bg-yellow-500' },
  { key: 'interview',    label: 'Interview',  color: 'bg-purple-100 text-purple-700', dot: 'bg-purple-500' },
  { key: 'done',         label: 'Done',              color: 'bg-teal-100 text-teal-700',     dot: 'bg-teal-500' },
  { key: 'waiting',      label: 'Waiting',          color: 'bg-orange-100 text-orange-700', dot: 'bg-orange-500' },
  { key: 'offer',        label: 'Offer received',         color: 'bg-green-100 text-green-700',   dot: 'bg-green-500' },
  { key: 'rejected',     label: 'Rejected',             color: 'bg-red-100 text-red-700',       dot: 'bg-red-400' },
  { key: 'rejected_ats', label: 'Rejected (ATS)',           color: 'bg-rose-100 text-rose-600',     dot: 'bg-rose-400' },
  { key: 'cancelled',    label: 'Cancelled',             color: 'bg-gray-100 text-gray-500',     dot: 'bg-gray-400' },
  { key: 'archived',    label: 'Archived',            color: 'bg-slate-100 text-slate-400',   dot: 'bg-slate-300' },
]

export function getStatus(key) {
  return STATUSES.find(s => s.key === key) || STATUSES[0]
}

export function getStatusLabel(key, t = (key) => key) {
  const status = getStatus(key)
  return t(`status.${key}`) || status.label
}

// Job status follows the most recent meaningful timeline entry ("latest wins")
// instead of a monotonic max, so a job reflects where it actually stands now.
// Manual edits win naturally — updateStatus saves them as a dated history entry.
// "Latest" is defined by compareHistoryEntries, so this stays in lock-step with
// the rendered timeline order: the derived status is exactly the status of the
// entry that sorts last (same-day ties break by pipeline stage, then addedAt).
// Returns null when history has no usable entry, so callers keep the current status.
// Auto-archiving still has the final say: it runs after this and re-archives stale jobs.
// A "discovery seed" is the auto-created lead entry addJob writes when an offer is
// found/added ("Offre trouvée — prête à postuler", showCVButton:true). It records
// WHEN the offer was found, not a real status transition. When an offer already
// applied-to is (re-)discovered via job search on a later date, this seed lands on
// top of the timeline and drags the job back to `todo` — so a job you've already
// sent reads "to apply". A seed must therefore never determine the effective status
// once the job has advanced, and a seed that POST-dates a real application is a
// spurious re-discovery to hide from the timeline. A manual status→todo change
// (updateStatus) carries no showCVButton, so it is not treated as a seed.
export const isDiscoverySeed = (h) =>
  !!h && h.status === 'todo' && (h.showCVButton === true || /offre\s+(trouv|ajout)/i.test(h.note || ''))

// A logged interview resolves to "done" (completed) only when it falls on an EARLIER
// calendar day. A same-day interview — one added or scheduled for today — must stay
// "interview": comparing full timestamps (`new Date(date) < new Date()`) flipped a
// today entry to "done" the instant its clock time (or midnight, for a date-only entry)
// slipped behind "now", so an interview you just added for today showed up as "Terminée".
export function resolveInterviewStatus(status, date) {
  if (status !== 'interview') return status
  return historyDayKey(date) < historyDayKey(new Date().toISOString()) ? 'done' : status
}

export function deriveStatusFromHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return null
  const known = new Set(STATUSES.map(s => s.key))
  const candidates = history.filter(h => h && h.date && known.has(h.status))
  if (candidates.length === 0) return null
  // Discovery seeds never win the status race when any real (non-seed) entry exists —
  // you can't un-apply. If the only entries are seeds, the job is a genuine lead (todo).
  const nonSeed = candidates.filter(h => !isDiscoverySeed(h))
  const pool = nonSeed.length ? nonSeed : candidates
  let best = pool[0]
  for (const h of pool) {
    if (compareHistoryEntries(h, best) > 0) best = h
  }
  return best.status
}

// A candidature "has/had an interview process" — the filter behind the dedicated
// Interviews board. True when the timeline ever reached the interview stage (an
// `interview` entry, or its resolved-past form `done`), when the current
// effective status is interview / done / offer (an offer implies the process
// advanced past interviews), or when the user has practised a mock interview for
// it (interviewSessions). Plain sent/reviewing leads and pre-interview ATS/early
// rejections are excluded — they never reached an interview.
const INTERVIEW_HISTORY_STAGES = new Set(['interview', 'done'])
const INTERVIEW_EFFECTIVE_STATUSES = new Set(['interview', 'done', 'offer'])
export function hasInterviewProcess(job) {
  if (!job) return false
  const history = Array.isArray(job.history) ? job.history : []
  if (history.some(h => INTERVIEW_HISTORY_STAGES.has(h?.status))) return true
  const effective = deriveStatusFromHistory(history) || job.status
  if (INTERVIEW_EFFECTIVE_STATUSES.has(effective)) return true
  if (Array.isArray(job.interviewSessions) && job.interviewSessions.length > 0) return true
  return false
}

// An interview candidature that has LEFT the active pipeline — won (offer/hired),
// lost (rejected/cancelled), or shelved (archived). `done` is NOT resolved: the
// interview happened but the verdict is pending — the process is still live and
// it's precisely the moment a follow-up matters. Everything else with an
// interview process is still in progress.
const INTERVIEW_RESOLVED_STATUSES = new Set(['offer', 'rejected', 'rejected_ats', 'cancelled', 'archived'])

// A candidature that reached an interview AND is still IN PROGRESS — mirrors the
// "En cours" bucket on the Interviews board (SECTION_OF === 'active'). Drives the
// Interviews tab badge, so its number means "N interview processes still live"
// (an interview coming up / awaiting the next round), NOT "N interviews ever" —
// past, rejected and offer-closed candidatures still list in the board but don't
// inflate the badge.
export function isActiveInterview(job) {
  if (!hasInterviewProcess(job)) return false
  const effective = deriveStatusFromHistory(job?.history) || job?.status
  return !INTERVIEW_RESOLVED_STATUSES.has(effective)
}

function normalizeCompany(name = '') {
  return name.toLowerCase()
    .replace(/\s+(sas|sasu|sarl|sa|srl|inc|ltd|llc|gmbh|bv|nv|ag|spa|oy|ab)\.?\s*$/i, '')
    .replace(/\.(io|com|fr|co|net|org|eu|de|uk|be|ch|ca|us|tech|dev)\s*$/i, '')
    .replace(/\b(technologies|digital|solutions|group|labs|studio|hq|services|consulting|innovation|ventures|project|projects)\b/gi, '')
    .replace(/[^a-z0-9]/g, '')
}

const STATUS_PRIORITY = {
  cancelled: 0, sent: 1, reviewing: 2, waiting: 3,
  interview: 4, done: 4, offer: 5, rejected: 6, rejected_ats: 6
}

// French inclusive-writing gender markers glue a short parenthesized suffix onto
// the end of a word: "Chef(fe)", "Chargé(e)", "Développeur(se)", "Technicien(ne)",
// "Directeur(trice)". They denote the SAME role as the base word, so an import
// carrying the marker must compare equal to one without it — otherwise the same
// application splits into a visible doublon ("Chef(fe) de Projet Senior" vs
// "Chef de Projet Senior"). We drop the "(suffix)" and keep the base word.
// Guards against false hits: the paren must abut a non-space char (so a spaced
// parenthetical like " (Remote)" or " (H/F)" is left untouched) and the suffix
// must be ≤5 letters (excludes real words like "remote"/"senior"). Accents included.
const GENDER_SUFFIX_RE = /(\S)\([a-zà-ÿ]{1,5}\)/gi
export function stripGenderSuffix(pos = '') {
  return (pos || '').replace(GENDER_SUFFIX_RE, '$1')
}

// Common job-title abbreviations that denote the SAME role as their expansion.
// Applied token-by-token (whole word only) so a title that was abbreviated on one
// import ("Senior PM", typically from a parsed email) compares equal to the full
// posting title ("Senior Product Manager (H/F) - CDI") and the two rows collapse
// into one candidature instead of showing as a doublon. Each abbreviation expands
// to the LONGER canonical form so positionsSameFamily's word-boundary prefix match
// does the rest ("senior product manager" ⊂ "senior product manager cdi"). Keep
// entries unambiguous in this app's product/tech context.
const POSITION_ABBREVIATIONS = {
  pm: 'product manager',
  po: 'product owner',
}

// Canonical position string: lowercased, h/f + French gender markers stripped,
// ALL punctuation flattened to single spaces, and known abbreviations expanded.
// Makes hyphenation/spacing/gender/abbreviation variants compare equal — e.g.
// "No-Code" === "No Code", "Product Manager (H/F)" === "Product Manager",
// "Chef(fe)" === "Chef", "PM" === "Product Manager".
export function canonicalizePosition(pos = '') {
  return (pos || '')
    .toLowerCase()
    .replace(/\(?[hf]\/[hf]\)?/gi, ' ')
    .replace(GENDER_SUFFIX_RE, '$1')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map(t => POSITION_ABBREVIATIONS[t] || t)
    .join(' ')
    .trim()
}

// Two positions are the SAME role family when their canonical forms are equal, or
// one is a word-boundary prefix of the other ("Product Builder IA et No Code" ⊂
// "Product Builder IA et No Code - Tech"). This is what lets the render-time dedup
// collapse the same application whose title drifted across imports (Claude
// variance, a trailing suffix, hyphenation) — the doublon the user still saw.
// Deliberately prefix-only (not arbitrary substring) so genuinely-distinct roles
// that merely share a head word ("Product Manager Mobile" vs "Product Manager Web")
// stay separate.
export function positionsSameFamily(a, b) {
  const ca = canonicalizePosition(a)
  const cb = canonicalizePosition(b)
  if (!ca || !cb) return false
  if (ca === cb) return true
  const [short, long] = ca.length <= cb.length ? [ca, cb] : [cb, ca]
  return long.startsWith(short + ' ')
}

// Import all the deduplication/processing functions from original useJobs
// (These are pure functions, no changes needed)
export function deduplicateJobs(jobs) {
  // Early exit: if few jobs, deduplication is cheap
  if (jobs.length <= 2) return jobs

  const normPos = p => stripGenderSuffix((p || '').toLowerCase()).replace(/\s*\(?[hf]\/[hf]\)?\s*/gi, '').trim()
  const isGenericPos = p => isGenericPosition(normPos(p))

  const groups = new Map()
  for (const job of jobs) {
    const co = normalizeCompany(job.company)
    const pos = normPos(job.position)
    // For job-board-named companies (Jobgether, Indeed, LinkedIn… = employer hidden),
    // NEVER collapse by company alone: distinct positions are distinct applications.
    // Only same-company + same-position entries may merge. Real employers keep the
    // normal generic-position-collapses-into-company behavior.
    const key = (isGenericPos(job.position) && !isJobBoard(job.company)) ? co : `${co}|||${pos}`
    if (!groups.has(key)) {
      groups.set(key, [job])
    } else {
      groups.get(key).push(job)
    }
  }

  let realGroups = new Map()
  const genericByCompany = new Map()
  for (const [key, group] of groups) {
    if (key.includes('|||')) {
      realGroups.set(key, group)
    } else {
      const existing = genericByCompany.get(key)
      genericByCompany.set(key, existing ? [...existing, ...group] : group)
    }
  }

  // Consolidate real-position groups of the SAME company whose positions are the
  // same role family (punctuation/suffix drift like "No Code" vs "No-Code - Tech").
  // Without this, a title that varies slightly across imports spawns a parallel
  // group that the exact-key grouping above never reunites → visible doublon.
  const consolidatedReal = new Map()
  for (const [key, group] of realGroups) {
    const sep = key.indexOf('|||')
    const co = key.slice(0, sep)
    const pos = key.slice(sep + 3)
    let target = null
    for (const existingKey of consolidatedReal.keys()) {
      const eSep = existingKey.indexOf('|||')
      if (existingKey.slice(0, eSep) !== co) continue
      if (positionsSameFamily(pos, existingKey.slice(eSep + 3))) { target = existingKey; break }
    }
    if (target) {
      consolidatedReal.get(target).push(...group)
    } else {
      consolidatedReal.set(key, group)
    }
  }
  realGroups = consolidatedReal

  for (const [co, genericJobs] of genericByCompany) {
    let merged = false
    for (const [key, realJobs] of realGroups) {
      if (key.startsWith(co + '|||')) {
        realJobs.push(...genericJobs)
        merged = true
        break
      }
    }
    if (!merged) {
      realGroups.set(co, genericJobs)
    }
  }
  groups.clear()
  for (const [key, group] of realGroups) {
    groups.set(key, group)
  }

  const result = []
  for (const [, group] of groups) {
    if (group.length === 1) {
      result.push(group[0])
      continue
    }

    group.sort((a, b) => {
      // Prefer most recently updated (manual edits)
      const timeA = new Date(a.updated_at || a.date).getTime()
      const timeB = new Date(b.updated_at || b.date).getTime()
      if (timeA !== timeB) return timeB - timeA

      // If same time, prefer higher priority status
      const pa = STATUS_PRIORITY[a.status] ?? 1
      const pb = STATUS_PRIORITY[b.status] ?? 1
      if (pb !== pa) return pb - pa

      return new Date(b.date) - new Date(a.date)
    })

    const realPositions = [...new Set(group.map(j => normPos(j.position)).filter(p => !GENERIC_POSITIONS_SET.has(p)))]
    // Collapse punctuation/suffix variants into role families before deciding the
    // group holds genuinely-distinct roles. Two same-family titles ("No Code" /
    // "No-Code - Tech") count as ONE, so they merge instead of splitting back out.
    const families = []
    for (const p of realPositions) {
      if (!families.some(f => positionsSameFamily(f, p))) families.push(p)
    }
    if (families.length > 1) {
      group.forEach(j => result.push(j))
      continue
    }

    // ── Re-application boundary ──────────────────────────────────────────────
    // Two rows for the same company+role are DISTINCT candidatures — not one
    // timeline — when one has already CLOSED (rejected / archived / cancelled) and
    // the other is a genuine RE-APPLICATION that only begins after that closure.
    // Merging those folds a fresh "à faire" lead into a dead application and shows
    // the whole thing under the new status (Bug: a new Nextep HR lead swallowed the
    // archived June candidature). Note 'archived' is NOT in TERMINAL below — the old
    // span heuristic never treated it as closed and a ~60-day gap slid under the
    // 90-day threshold, so the two merged. Compare each job's own first/last activity
    // (history dates, falling back to job.date) so the split is exact rather than
    // relying on a fixed day count.
    //
    // But timing alone is not enough. A re-application OPENS a new pipeline — it
    // carries at least one ACTIVE stage (todo / sent / reviewing / interview /
    // waiting / offer): someone applying again. A row whose ONLY events are terminal
    // (a lone rejection) is NOT a new application — it's the tail of the SAME cycle
    // that got split into its own row, e.g. the refusal email that landed a few days
    // after the confirmation. Folding that back in is the merge the user expects
    // (Bug: two "Rejetée" rows for one Revolut / Product Owner (Crypto) application,
    // dates 5 days apart, stayed split because the late rejection looked like a "new
    // start"). So only treat the later row as a re-application when it actually opens
    // a new active cycle.
    if (group.length > 1) {
      const CLOSED = new Set(['rejected', 'rejected_ats', 'cancelled', 'archived'])
      const activity = group.map(j => {
        const times = (j.history || []).map(h => new Date(h.date).getTime()).filter(t => !isNaN(t))
        const fallback = new Date(j.date).getTime()
        const histStatuses = (j.history || []).map(h => h.status)
        // Does this row represent a real application attempt (an active stage), or
        // only terminal events? No history → fall back to the job's own status.
        const hasActiveStage = histStatuses.length
          ? histStatuses.some(s => !CLOSED.has(s))
          : !CLOSED.has(j.status)
        return {
          status: j.status,
          first: times.length ? Math.min(...times) : fallback,
          last: times.length ? Math.max(...times) : fallback,
          hasActiveStage,
        }
      })
      const reapplication = activity.some(a =>
        CLOSED.has(a.status) &&
        activity.some(b => b !== a && b.first > a.last && b.hasActiveStage))
      if (reapplication) {
        group.forEach(j => result.push(j))
        continue
      }
    }

    const TERMINAL = ['rejected', 'rejected_ats', 'cancelled']
    const hasTerminal = group.some(j => TERMINAL.includes(j.status))
    if (group.length > 1) {
      const dates = group.map(j => new Date(j.date).getTime())
      const span = (Math.max(...dates) - Math.min(...dates)) / (1000 * 60 * 60 * 24)
      const threshold = hasTerminal ? 60 : 90
      if (span > threshold) {
        group.forEach(j => result.push(j))
        continue
      }
    }

    const primary = group[0]

    const bestPosition = group
      .map(j => j.position || '')
      .find(p => !isGenericPosition(p))
      || primary.position

    const allHistory = group.flatMap(j => j.history || [])
    // Sort with the canonical comparator (not raw date) so same-day entries keep
    // pipeline order after a merge — otherwise the flatMap's updated_at ordering
    // can leave an earlier stage (todo) sitting after a later one (reviewing).
    allHistory.sort(compareHistoryEntries)

    const seenHistory = new Set()
    const mergedHistory = allHistory.filter(h => {
      const normNote = (h.note || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 100)
      const k = `${h.date}_${normNote}`
      if (seenHistory.has(k)) return false
      seenHistory.add(k)
      return true
    })

    const allNotes = mergeNotes(...group.map(j => j.notes))

    const latestEnrichedAt = group
      .map(j => j.enrichedAt)
      .filter(Boolean)
      .sort()
      .pop()

    const merged = { ...primary }
    for (const job of group.slice(1)) {
      for (const [key, value] of Object.entries(job)) {
        if (['id', 'position', 'notes', 'history', 'enrichedAt', 'updatedAt'].includes(key)) continue
        if (!merged[key] && value) {
          merged[key] = value
        }
      }
    }

    result.push({
      ...merged,
      position: bestPosition,
      notes: allNotes || primary.notes,
      history: mergedHistory,
      enrichedAt: latestEnrichedAt || primary.enrichedAt,
      _merged: group.length > 1 ? group.length : undefined,
      _mergedIds: group.length > 1 ? group.map(g => g.id) : undefined
    })
  }

  return result
}

// ─── Manual candidature merge ─────────────────────────────────────────────────
// Explicit user action (≠ deduplicateJobs' render-time heuristic grouping):
// the user picked a primary keeper and one or more secondaries to fold into it.
// Unlike a dedup, this NEVER drops data — it keeps the primary's identity
// (id/company/position/date) but unions everything else so nothing is lost:
//   • history  — both timelines concatenated, deduped + sorted canonically
//   • notes    — merged (idempotent, deduped)
//   • CV / cover letter / use case / links / company address / interview
//     sessions / any other field — back-filled from the secondaries wherever the
//     keeper is empty, so e.g. a CV that lived only on the secondary survives.
//   • favorite — OR of all (a star on any side is kept)
// `statusFromId` lets the caller pick whose status the keeper adopts (defaults to
// the primary's). Returns the merged keeper object; the secondary rows are removed
// by the caller (useJobs.mergeJobs).
export function mergeJobsData(jobs, primaryId, { statusFromId } = {}) {
  if (!Array.isArray(jobs) || jobs.length === 0) return null
  const primary = jobs.find(j => j.id === primaryId) || jobs[0]
  const others = jobs.filter(j => j.id !== primary.id)

  // History: concat both sides, then run the canonical dedup + sort pipeline so
  // same-day / re-imported entries collapse instead of piling up after a merge.
  const allHistory = jobs.flatMap(j => j.history || [])
  const dedupedHistory = deduplicateHistory([{ ...primary, history: allHistory }])[0].history
  const history = sortJobHistory({ history: dedupedHistory }).history

  // Back-fill every non-identity field the keeper lacks, freshest secondary first.
  const IDENTITY = new Set(['id', 'company', 'position', 'date', 'status', 'history',
    'notes', 'favorite', 'interviewSessions', 'positionLinks', 'positionChecks', 'updated_at'])
  const isEmpty = (v) => v === undefined || v === null || v === '' ||
    (Array.isArray(v) && v.length === 0) ||
    (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)

  const merged = { ...primary }
  const orderedOthers = [...others].sort((a, b) =>
    new Date(b.updated_at || b.date || 0) - new Date(a.updated_at || a.date || 0))
  for (const job of orderedOthers) {
    for (const [key, value] of Object.entries(job)) {
      if (IDENTITY.has(key) || key.startsWith('_')) continue
      if (isEmpty(merged[key]) && !isEmpty(value)) merged[key] = value
    }
  }

  // Union the collection-shaped fields across ALL jobs (primary first wins ties).
  merged.favorite = jobs.some(j => j.favorite)
  const links = []
  const seenLink = new Set()
  for (const url of jobs.flatMap(j => j.positionLinks || [])) {
    if (url && !seenLink.has(url)) { seenLink.add(url); links.push(url) }
  }
  if (links.length) merged.positionLinks = links
  const checks = {}
  for (const job of [...others, primary]) Object.assign(checks, job.positionChecks || {})
  if (Object.keys(checks).length) merged.positionChecks = checks
  const sessions = jobs.flatMap(j => j.interviewSessions || [])
  if (sessions.length) merged.interviewSessions = sessions

  // Status: keep the primary's unless the caller chose another source job.
  if (statusFromId) {
    const src = jobs.find(j => j.id === statusFromId)
    if (src) merged.status = src.status
  }

  merged.history = history
  merged.notes = mergeNotes(...jobs.map(j => j.notes))
  merged.updated_at = new Date().toISOString()
  delete merged._merged
  delete merged._mergedIds
  return merged
}

// Physically reconcile duplicate jobs. deduplicateJobs() only hides duplicates
// at render time — the loser rows live on in IndexedDB + Supabase and get
// re-fetched on every poll, so they keep coming back (Bug: doublon). This merges
// the group (losers' history is already folded into the keeper by
// deduplicateJobs), then DELETES the loser rows everywhere and tombstones their
// IDs so polling can't resurrect them. Returns the deduped, _merged-stripped list.
export function reconcileDuplicateJobs(jobs) {
  const deduped = deduplicateJobs(jobs)
  const keptIds = new Set(deduped.map(j => j.id))
  const droppedIds = jobs.filter(j => !keptIds.has(j.id)).map(j => j.id)

  if (droppedIds.length > 0) {
    const coordinator = getSyncCoordinator()
    droppedIds.forEach(id => {
      markJobIdAsDeleted(id)
      if (coordinator) {
        coordinator.mutate('jobs', 'delete', { id })
          .catch(err => console.error('Failed to delete merged duplicate from Supabase:', err))
      } else {
        indexeddb.deleteJob(id).catch(err => console.warn('Failed to delete merged duplicate locally:', err))
      }
    })
    // Re-sync keepers that absorbed history so the merge is durable remotely.
    if (coordinator) {
      deduped.forEach(job => {
        if (job._merged) {
          const { _merged, _mergedIds, ...clean } = job
          coordinator.mutate('jobs', 'update', clean, { syncHistory: true })
            .catch(err => console.error('Failed to sync merged keeper:', err))
        }
      })
    }
    console.log(`🧹 Reconciled ${droppedIds.length} duplicate job(s) — removed loser rows`)
  }

  return deduped.map(({ _merged, _mergedIds, ...j }) => j)
}

// Timer-safe reconcile: physically removes ONLY exact-duplicate rows (identical
// company + position + date + status), never the fuzzy family/generic merges that
// deduplicateJobs performs for display. Running the fuzzy merge destructively on a
// poll timer could permanently delete + remote-tombstone genuinely DISTINCT roles
// at one employer — e.g. "Product Manager" vs "Product Manager Web" (prefix match)
// or a generic title collapsed into the company — and the tombstone means the lost
// row (with its unique CV / letter / score) can never resync to any device. Fuzzy
// merging stays available, but only through the explicit user action
// (mergeDuplicates / mergeJobs / server dedup). Returns the deduped list.
export function reconcileExactDuplicateJobs(jobs) {
  const deduped = deduplicateExactMatches(jobs)
  const keptIds = new Set(deduped.map(j => j.id))
  const dropped = jobs.filter(j => !keptIds.has(j.id))
  if (dropped.length === 0) return deduped

  const coordinator = getSyncCoordinator()
  const exactKey = (j) => `${normalizeCompany(j.company)}|||${(j.position || '').toLowerCase().trim()}|||${j.date}|||${j.status}`
  const keeperByKey = new Map(deduped.map(j => [exactKey(j), j]))
  const touchedKeepers = new Set()

  dropped.forEach(loser => {
    markJobIdAsDeleted(loser.id)
    if (coordinator) {
      coordinator.mutate('jobs', 'delete', { id: loser.id })
        .catch(err => console.error('Failed to delete exact-duplicate from Supabase:', err))
    } else {
      indexeddb.deleteJob(loser.id).catch(err => console.warn('Failed to delete exact-duplicate locally:', err))
    }
    const keeper = keeperByKey.get(exactKey(loser))
    if (keeper) touchedKeepers.add(keeper)
  })

  // Re-sync only the keepers that actually absorbed a loser's notes/history.
  if (coordinator) {
    touchedKeepers.forEach(job => {
      coordinator.mutate('jobs', 'update', job, { syncHistory: true })
        .catch(err => console.error('Failed to sync exact-dup keeper:', err))
    })
  }
  console.log(`🧹 Reconciled ${dropped.length} exact-duplicate job(s)`)
  return deduped
}

function splitPipeNotes(jobs) {
  return jobs.map(j => {
    if (!j.history) return j
    const expanded = []
    for (const entry of j.history) {
      if (entry.note && entry.note.includes(' | ')) {
        const parts = entry.note.split(' | ').map(p => p.trim()).filter(Boolean)
        const allMeaningful = parts.every(p => p.length >= 10)
        if (allMeaningful && parts.length >= 2) {
          parts.forEach(part => expanded.push({ ...entry, note: part }))
        } else {
          expanded.push(entry)
        }
      } else {
        expanded.push(entry)
      }
    }
    return { ...j, history: expanded }
  })
}

// A confirmed interview/meeting is keyed by the EMAIL's received date by the parser,
// not by the date it actually takes place. So an email — or two same-day emails —
// confirming interviews on different dates collapses onto one date, e.g.
// "Entretien confirmé 18/06 à 16h00 | visio | Entretien confirmé 19/06 à 12h00 | visio".
// This re-dates each meeting segment to the day it refers to so distinct meetings
// render as separate timeline events. Handles both the still-merged note (perfect
// attribution: dateless segments follow the preceding dated one) and the already
// pipe-split single-note entry (re-dates it to the mentioned date).
const MEETING_KW = /entretien|entrevue|rendez-?vous|\brdv\b|confirm|visio|interview|\bcall\b|meeting/i
const MEETING_DATE_RE = /\b(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?\b/
const MEETING_TIME_RE = /\b\d{1,2}\s*[h:]\s*\d{0,2}\b/

function meetingDateFromPart(part, baseDate, baseYear, baseTime) {
  const m = part.match(MEETING_DATE_RE)
  if (!m) return null
  // Only trust a date that sits next to meeting context (keyword or a time) — avoids
  // false hits like "1/2" in "test technique partie 1/2".
  if (!MEETING_KW.test(part) && !MEETING_TIME_RE.test(part)) return null
  const day = parseInt(m[1], 10)
  const month = parseInt(m[2], 10)
  if (day < 1 || day > 31 || month < 1 || month > 12) return null
  let year = m[3] ? (m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10)) : baseYear
  const iso = (y) => `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  // Year rollover: a bare day/month landing well before the email belongs to next year
  // (e.g. email 28/12, meeting "03/01").
  if (!m[3] && new Date(iso(year) + 'T00:00:00').getTime() < baseTime - 60 * 86400000) year += 1
  return iso(year)
}

export function splitMeetingDatesInHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return history

  const out = []
  for (const entry of history) {
    const note = entry?.note || ''
    // Calendar entries are already correctly dated; only touch notes that name a meeting + date.
    if (entry?.source === 'calendar' || !MEETING_KW.test(note) || !MEETING_DATE_RE.test(note)) {
      out.push(entry)
      continue
    }

    const baseDate = String(entry.date || '').split('T')[0]
    const baseYear = parseInt(baseDate.slice(0, 4), 10) || new Date().getFullYear()
    const baseTime = new Date(baseDate + 'T00:00:00').getTime()

    const parts = note.split(' | ').map(p => p.trim()).filter(Boolean)
    const groups = new Map() // dateKey → [parts]
    const order = []
    let currentDate = baseDate
    for (const part of parts) {
      const found = meetingDateFromPart(part, baseDate, baseYear, baseTime)
      if (found) currentDate = found
      if (!groups.has(currentDate)) { groups.set(currentDate, []); order.push(currentDate) }
      groups.get(currentDate).push(part)
    }

    // Nothing to re-date if every segment stayed on the email's own date.
    if (order.length === 1 && order[0] === baseDate) {
      out.push(entry)
      continue
    }

    order.forEach((dateKey, idx) => {
      const isBase = dateKey === baseDate
      const next = { ...entry, date: isBase ? entry.date : dateKey, note: groups.get(dateKey).join(' | ') }
      // Only the FIRST segment keeps the email's identity (gmailId) and meeting link.
      // historyEntryKey() keys email entries by `gmail:<id>` regardless of date, so
      // letting every segment share one gmailId makes collapseByCanonicalKey merge
      // them straight back together (and oscillate across refreshes). Secondary
      // segments instead fall back to a stable date+status+note key — like calendar
      // entries — so dedup/tombstones treat them as independent events. The primary
      // still carries gmailId, so the already-imported filter never re-parses the email.
      if (idx > 0) {
        delete next.gmailId
        delete next.gmailIds
        delete next.meetingLink
        delete next.meetingPlatform
        delete next.meetingEmoji
      }
      out.push(next)
    })
  }

  return out
}

function splitMeetingDatesInJobs(jobs) {
  return jobs.map(j => (j.history ? { ...j, history: splitMeetingDatesInHistory(j.history) } : j))
}

function deduplicateMeetings(meetings) {
  if (meetings.length <= 1) return meetings

  const normTitle = (note = '') => {
    const clean = note
      .toLowerCase()
      .replace(/^📅\s*/, '')
      .replace(/\(à venir\)|upcoming|today|aujourd'hui|demain|tomorrow/gi, '')
      .replace(/—.*$/, '')
      .replace(/[^a-z0-9\s]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    return clean
  }

  const byDateTitle = new Map()
  for (const meeting of meetings) {
    const key = `${meeting.date}_${normTitle(meeting.note)}`
    if (!byDateTitle.has(key)) {
      byDateTitle.set(key, [meeting])
    } else {
      byDateTitle.get(key).push(meeting)
    }
  }

  const deduped = []
  for (const [, group] of byDateTitle) {
    if (group.length === 1) {
      deduped.push(group[0])
      continue
    }

    const primary = group[0]
    const gmailIds = []
    let bestLink = primary.meetingLink

    for (const m of group) {
      if (m.gmailId && !gmailIds.includes(m.gmailId)) gmailIds.push(m.gmailId)
      if (!bestLink && m.meetingLink) bestLink = m.meetingLink
    }

    deduped.push({
      ...primary,
      meetingLink: bestLink || primary.meetingLink,
      gmailId: gmailIds[0] || primary.gmailId,
      gmailIds: gmailIds.length > 1 ? gmailIds : primary.gmailIds,
    })
  }

  return deduped
}

function mergeSameDateEntries(jobs) {
  return jobs.map(j => {
    if (!j.history || j.history.length <= 1) return j

    // Check if entry is a real meeting (has meetingLink or is calendar event)
    const isRealMeeting = h => h.meetingLink || h.source === 'calendar' || (h.note && h.note.includes('📅'))

    // Group entries by date
    const byDate = new Map()
    for (const entry of j.history) {
      if (!byDate.has(entry.date)) {
        byDate.set(entry.date, [])
      }
      byDate.get(entry.date).push(entry)
    }

    // Merge entries with same date
    const merged = []
    for (const [date, entries] of byDate) {
      if (entries.length === 1) {
        merged.push(entries[0])
        continue
      }

      // Separate real meetings from regular entries
      const meetings = entries.filter(isRealMeeting)
      const regularEntries = entries.filter(e => !isRealMeeting(e))

      // Keep meetings separate, deduplicate if needed
      if (meetings.length > 0) {
        const deduped = deduplicateMeetings(meetings)
        merged.push(...deduped)
      }

      // Merge regular entries with same date into one
      if (regularEntries.length > 0) {
        const primary = regularEntries[0]
        const allNotes = regularEntries
          .map(e => e.note)
          .filter(Boolean)
          .join(' | ')

        merged.push({
          ...primary,
          note: allNotes || primary.note
        })
      }
    }

    return { ...j, history: merged.sort((a, b) => new Date(a.date) - new Date(b.date)) }
  })
}

function normalizeForComparison(text = '') {
  return (text || '')
    .toLowerCase()
    .replace(/[àâäæéèêëïîôöùûüœç]/g, c => {
      const map = { 'à': 'a', 'â': 'a', 'ä': 'a', 'æ': 'ae', 'é': 'e', 'è': 'e', 'ê': 'e', 'ë': 'e', 'ï': 'i', 'î': 'i', 'ô': 'o', 'ö': 'o', 'ù': 'u', 'û': 'u', 'ü': 'u', 'œ': 'oe', 'ç': 'c' }
      return map[c] || c
    })
    .split(/[\s|,.-]+/)
    .filter(w => w.length > 3)
}

function notesAreSimilar(wordsA, wordsB) {
  if (wordsA.length === 0 || wordsB.length === 0) return false
  const setB = new Set(wordsB)
  const shared = wordsA.filter(w => setB.has(w))
  const matches = shared.length
  if (matches === 0) return false
  const minLength = Math.min(wordsA.length, wordsB.length)
  // Strong token overlap → the two notes clearly say the same thing.
  if (matches / minLength > 0.3) return true
  // Weaker overlap still counts as "almost the same content" when the notes
  // share a distinctive topic word (≥6 chars, e.g. "relance", "entretien") and
  // at least a quarter of the shorter note's significant words. This catches
  // near-duplicate same-day beats ("Email de relance envoyé…" / "Relance
  // candidature soumise…") that a pure overlap ratio misses, without merging
  // entries that share nothing meaningful.
  const hasDistinctiveShared = shared.some(w => w.length >= 6)
  return hasDistinctiveShared && matches / minLength >= 0.25
}

// Merge a list of notes into a single ' | '-joined note WITHOUT nesting.
// Notes are split into atomic parts first, so re-merging an already-joined
// note ("A | B") with one of its parts ("A") yields "A | B" — not "A | B | A".
// This makes note merging idempotent and stops history notes from growing.
function dedupeNoteParts(notes) {
  const parts = []
  const seen = new Set()
  for (const note of notes) {
    for (const raw of (note || '').split(' | ')) {
      const part = raw.trim()
      const norm = part.toLowerCase()
      if (part && !seen.has(norm)) {
        seen.add(norm)
        parts.push(part)
      }
    }
  }
  return parts.join(' | ')
}

// Collapse entries that share a canonical identity (same gmailId, or same
// date+status+note) regardless of where they sit in the timeline. This runs
// BEFORE the same-date clustering below so that re-imported emails whose notes
// were mutated (e.g. a trailing "✓") or whose status changed (reviewing→done)
// no longer survive as separate repeated entries. When two copies collide we
// keep the richer one (more populated fields) and merge their gmailIds.
function collapseByCanonicalKey(history) {
  const byKey = new Map()
  for (const entry of history) {
    const key = historyEntryKey(entry)
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, entry)
      continue
    }
    // Prefer the entry carrying more metadata (meetingLink/from/body/longer note)
    const score = e => (e.meetingLink ? 2 : 0) + (e.from ? 1 : 0) + (e.body ? 1 : 0) + (e.note || '').length / 1000
    const winner = score(entry) > score(existing) ? entry : existing
    const loser = winner === entry ? existing : entry
    // Preserve any gmailIds from the discarded copy
    const ids = new Set([
      ...(winner.gmailIds || (winner.gmailId ? [winner.gmailId] : [])),
      ...(loser.gmailIds || (loser.gmailId ? [loser.gmailId] : [])),
    ])
    const mergedWinner = { ...winner }
    if (ids.size > 1) mergedWinner.gmailIds = [...ids]
    byKey.set(key, mergedWinner)
  }
  return [...byKey.values()]
}

// Calendar/meeting entries describing the SAME event can survive canonical-key
// dedup when their `date` differs only in time granularity — e.g. an all-day
// "Interview with Yubo" copy at 2026-06-15 vs the timed instance at
// 2026-06-15T10:30:00 — or when the same event is synced from two Google
// accounts (different event ids). Because historyEntryKey embeds the full date
// string, those collapse to DIFFERENT keys and both survive, producing the
// visible doublon in the timeline. This pass collapses meetings that share the
// same calendar DAY + normalized title regardless of time component, keeping
// the richest copy (timed date + meetingLink), and merging gmailIds. Idempotent.
function meetingDayTitleKey(note = '') {
  return (note || '')
    .toLowerCase()
    .replace(/📅|🗓️?/g, '')
    .replace(/\(à venir\)|upcoming|today|aujourd'hui|demain|tomorrow/gi, '')
    .replace(/—.*$/, '')            // drop trailing location/time suffix
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function collapseMeetingsByDayTitle(history) {
  const isMeeting = h => h.meetingLink || h.source === 'calendar' || (h.note || '').includes('📅')
  const groups = new Map()    // dayTitleKey -> index into result
  const result = []
  // Prefer the copy with a time component in its date, then a meetingLink, then
  // the most advanced status (done > interview > upcoming), then a longer note.
  const score = e =>
    ((e.date || '').toString().includes('T') ? 8 : 0) +
    (e.meetingLink ? 4 : 0) +
    (e.status === 'done' ? 2 : 0) +
    (e.note || '').length / 1000

  for (const entry of history) {
    if (!isMeeting(entry)) { result.push(entry); continue }
    const day = (entry.date || '').toString().split('T')[0]
    const titleKey = meetingDayTitleKey(entry.note)
    if (!titleKey) { result.push(entry); continue }
    const key = `${day}|||${titleKey}`
    const idx = groups.get(key)
    if (idx === undefined) {
      groups.set(key, result.length)
      result.push(entry)
      continue
    }
    const existing = result[idx]
    const winner = score(entry) >= score(existing) ? entry : existing
    const loser = winner === entry ? existing : entry
    const merged = { ...winner }
    if (!merged.meetingLink && loser.meetingLink) {
      merged.meetingLink = loser.meetingLink
      merged.meetingPlatform = loser.meetingPlatform
      merged.meetingEmoji = loser.meetingEmoji
    }
    const ids = new Set([
      ...(merged.gmailIds || (merged.gmailId ? [merged.gmailId] : [])),
      ...(loser.gmailIds || (loser.gmailId ? [loser.gmailId] : [])),
    ])
    if (ids.size > 1) merged.gmailIds = [...ids]
    result[idx] = merged
  }
  return result
}

export function deduplicateHistory(jobs) {
  return jobs.map(j => {
    if (!j.history || j.history.length <= 1) return j

    // Pass 0: global collapse by canonical key (gmailId-first). Idempotent.
    // Pass 0b: collapse calendar/meeting duplicates that differ only in date
    // time-granularity or originate from a second Google account.
    const collapsed = collapseMeetingsByDayTitle(collapseByCanonicalKey(j.history))

    // Group by date
    const byDate = new Map()
    for (const entry of collapsed) {
      if (!byDate.has(entry.date)) {
        byDate.set(entry.date, [])
      }
      byDate.get(entry.date).push(entry)
    }

    const deduped = []

    // Process each date group
    for (const [date, entries] of byDate) {
      if (entries.length === 1) {
        deduped.push(entries[0])
        continue
      }

      // First pass: remove exact duplicates
      const seen = new Map()
      const withoutExactDupes = []
      for (const entry of entries) {
        const normNote = (entry.note || '').trim().toLowerCase()
        if (!seen.has(normNote)) {
          seen.set(normNote, entry)
          withoutExactDupes.push(entry)
        }
      }

      // If all were exact dupes, just keep the first one
      if (withoutExactDupes.length === 1) {
        deduped.push(withoutExactDupes[0])
        continue
      }

      // Second pass: cluster similar entries on same date WITH SAME STATUS.
      // Runs for pairs too — two same-day entries that are "almost the same
      // content" (e.g. two follow-up notes) are exactly what we want to collapse.
      // Never merge entries with different statuses—they're different events
      const clusters = []
      const used = new Set()
      const normalizedCache = new Map()

      for (let i = 0; i < withoutExactDupes.length; i++) {
        if (used.has(i)) continue

        const cluster = [i]
        used.add(i)
        const baseEntry = withoutExactDupes[i]
        const baseWords = normalizedCache.get(i) || normalizeForComparison(baseEntry.note)
        normalizedCache.set(i, baseWords)
        const baseStatus = baseEntry.status

        for (let j = i + 1; j < withoutExactDupes.length; j++) {
          if (used.has(j)) continue
          const compareEntry = withoutExactDupes[j]
          // Only cluster if same status AND similar notes
          if (compareEntry.status !== baseStatus) continue

          const compareWords = normalizedCache.get(j) || normalizeForComparison(compareEntry.note)
          normalizedCache.set(j, compareWords)

          if (notesAreSimilar(baseWords, compareWords)) {
            cluster.push(j)
            used.add(j)
          }
        }

        clusters.push(cluster)
      }

      // Merge similar entries in each cluster (idempotent: parts are de-nested).
      for (const cluster of clusters) {
        const members = cluster.map(idx => withoutExactDupes[idx])
        // Keep the richest member as the surviving entry so a merge never drops a
        // gmailId ("Open email" link), meetingLink or email body onto the floor.
        const score = e =>
          (e.meetingLink ? 4 : 0) + (e.body ? 2 : 0) + (e.from ? 1 : 0) +
          (e.gmailId || e.gmailIds ? 1 : 0) + (e.note || '').length / 1000
        const primary = members.reduce((a, b) => (score(b) > score(a) ? b : a))
        const note = dedupeNoteParts(members.map(m => m.note))
        // Reuse the primary object when nothing changed to avoid needless re-renders;
        // also cleans up previously-nested notes on single entries ("A | B | A" → "A | B").
        if (members.length === 1 && note === (primary.note || '')) {
          deduped.push(primary)
          continue
        }
        // Union the gmailIds of every merged member so each "Open email" link is kept.
        const ids = new Set([
          ...(primary.gmailIds || (primary.gmailId ? [primary.gmailId] : [])),
        ])
        for (const m of members) {
          if (m.gmailId) ids.add(m.gmailId)
          for (const id of m.gmailIds || []) ids.add(id)
        }
        const merged = { ...primary, note }
        if (ids.size > 1) { merged.gmailIds = [...ids]; delete merged.gmailId }
        else if (ids.size === 1) { merged.gmailId = [...ids][0]; delete merged.gmailIds }
        deduped.push(merged)
      }
    }

    return { ...j, history: deduped.sort(compareHistoryEntries) }
  })
}

// ─── Same-day topic consolidation ─────────────────────────────────────────────
// deduplicateHistory only merges entries that share the SAME date AND status.
// This collapses entries on the SAME DATE that describe the SAME TOPIC even when
// their status or sender differs (e.g. several emails about the "test technique"
// or a back-and-forth about "négociation salariale" on one day). Calendar/meeting
// entries are never merged. Topic similarity uses 5-char stem prefixes of
// significant words so morphological variants (salaire/salarial/salariale) still
// cluster. Idempotent: re-running on already-merged history is stable.
const TOPIC_STOPWORDS = new Set([
  'pour', 'avec', 'dans', 'vous', 'nous', 'votre', 'notre', 'cette', 'etre',
  'sont', 'elle', 'plus', 'tout', 'tous', 'mais', 'donc', 'cela', 'leur', 'sans',
  'this', 'that', 'with', 'your', 'have', 'from', 'will', 'would', 'about',
  'offre', 'poste', 'email', 'mail', 'recu', 'recue',
])

function topicStems(note = '') {
  const stems = new Set()
  for (const w of normalizeForComparison(note)) {
    if (TOPIC_STOPWORDS.has(w)) continue
    stems.add(w.slice(0, 5))
  }
  return stems
}

function sharedStemCount(a, b) {
  let n = 0
  for (const s of a) if (b.has(s)) n++
  return n
}

// Join notes into one ' · '-separated string with no duplicate/nested parts.
// Splits on existing ' · ' / ' | ' separators first so re-merging stays idempotent.
function combineTopicNotes(notes) {
  const parts = []
  const seen = new Set()
  for (const note of notes) {
    for (const raw of (note || '').split(/ · | \| /)) {
      const part = raw.trim()
      const norm = part.toLowerCase()
      if (part && !seen.has(norm)) { seen.add(norm); parts.push(part) }
    }
  }
  return parts.join(' · ')
}

const TOPIC_STATUS_ORDER = ['todo', 'sent', 'reviewing', 'interview', 'waiting', 'done', 'offer', 'rejected', 'rejected_ats', 'cancelled', 'archived']
// Statuses that mark a decisive event, first match wins inside a same-day merge.
const TOPIC_EVENT_PRIORITY = ['rejected_ats', 'rejected', 'offer', 'interview']

// Hide a discovery seed that POST-dates a real application. In the normal flow the
// seed is the oldest entry (found → applied → …) and is kept as useful context. But
// when an already-applied offer is re-discovered via job search on a later date, the
// seed rides on top of the timeline and contradicts it ("Offre trouvée — prête à
// postuler" above an earlier "Candidature envoyée"). Display-only: rawJobs keep the
// entry, so nothing is lost from storage. A seed that precedes the application stays.
export function dropMisplacedSeeds(history) {
  if (!Array.isArray(history) || history.length < 2) return history
  const application = history.filter(h => !isDiscoverySeed(h) && TOPIC_STATUS_ORDER.indexOf(h.status) > 0)
  if (!application.length) return history
  return history.filter(h => {
    if (!isDiscoverySeed(h)) return true
    const seedT = new Date(h.date).getTime()
    // Drop only when a real application entry is dated STRICTLY earlier than the seed.
    return !application.some(a => new Date(a.date).getTime() < seedT)
  })
}

function mergeTopicGroup(group) {
  // Representative = entry carrying the most metadata, then the longest note.
  const score = e => (e.body ? 2 : 0) + (e.from ? 1 : 0) + (e.note || '').length / 1000
  const rep = group.reduce((a, b) => (score(b) > score(a) ? b : a))
  const note = combineTopicNotes(group.map(e => e.note))

  // Per-entry status is NOT cosmetic: the job's status is derived from its latest
  // history entry (deriveStatusFromHistory). So a one-off event in the group —
  // a rejection, an offer, an interview invite — must win over same-day noise
  // (follow-ups, "under review" acks); a frequency vote let two follow-ups outvote
  // a rejection and left the job "waiting". Without such an event, fall back to
  // the most frequent status (the dominant stage), tie-broken by the most advanced.
  const event = TOPIC_EVENT_PRIORITY.find(s => group.some(e => e.status === s))
  let status = event || group[0].status
  if (!event) {
    const counts = new Map()
    for (const e of group) counts.set(e.status, (counts.get(e.status) || 0) + 1)
    let bestN = -1
    for (const [s, n] of counts) {
      if (n > bestN || (n === bestN && TOPIC_STATUS_ORDER.indexOf(s) > TOPIC_STATUS_ORDER.indexOf(status))) {
        status = s; bestN = n
      }
    }
  }

  const ids = new Set()
  for (const e of group) {
    if (e.gmailId) ids.add(e.gmailId)
    for (const id of e.gmailIds || []) ids.add(id)
  }
  const merged = { ...rep, note, status }
  if (ids.size > 1) merged.gmailIds = [...ids]
  else if (ids.size === 1) { merged.gmailId = [...ids][0]; delete merged.gmailIds }
  return merged
}

export function mergeHistoryBySameDayTopic(history) {
  if (!Array.isArray(history) || history.length <= 1) return history
  const isMeeting = h => h.meetingLink || h.source === 'calendar' || (h.note || '').includes('📅')

  const byDate = new Map()
  for (const e of history) {
    const d = e.date || 'unknown'
    if (!byDate.has(d)) byDate.set(d, [])
    byDate.get(d).push(e)
  }

  const out = []
  for (const [, entries] of byDate) {
    // Meetings are always preserved untouched.
    const meetings = entries.filter(isMeeting)
    const regular = entries.filter(e => !isMeeting(e))
    out.push(...meetings)

    if (regular.length <= 1) { out.push(...regular); continue }

    // Transitively cluster entries that share >= 2 topic stems.
    const stems = regular.map(e => topicStems(e.note))
    const cluster = new Array(regular.length).fill(-1)
    let next = 0
    for (let i = 0; i < regular.length; i++) {
      if (cluster[i] !== -1) continue
      cluster[i] = next
      let grew = true
      while (grew) {
        grew = false
        for (let j = 0; j < regular.length; j++) {
          if (cluster[j] !== -1) continue
          for (let k = 0; k < regular.length; k++) {
            if (cluster[k] !== next) continue
            if (sharedStemCount(stems[j], stems[k]) >= 2) { cluster[j] = next; grew = true; break }
          }
        }
      }
      next++
    }

    const groups = new Map()
    regular.forEach((e, i) => {
      if (!groups.has(cluster[i])) groups.set(cluster[i], [])
      groups.get(cluster[i]).push(e)
    })
    for (const [, group] of groups) {
      out.push(group.length === 1 ? group[0] : mergeTopicGroup(group))
    }
  }

  return out.sort((a, b) => new Date(a.date) - new Date(b.date))
}

function revalidateArchives(jobs) {
  const settings = loadSettings()
  const daysSince = (date) => (Date.now() - new Date(date).getTime()) / (1000 * 60 * 60 * 24)

  // The archive countdown runs from the last activity (most recent history entry),
  // not the application date. "X days without response" = since last contact, and
  // "X days after rejection" = since the rejection arrived — both are the latest
  // history entry. Falls back to j.date when there's no history.
  const lastActivityDate = (j) => {
    const dates = (j.history || []).map(h => h.date).filter(Boolean)
    if (dates.length === 0) return j.date
    return dates.reduce((latest, d) => (new Date(d) > new Date(latest) ? d : latest), dates[0])
  }

  return jobs.map(j => {
    if (j.status === 'archived') return j

    // `done` = interview happened, no verdict yet — silence after N days is the
    // same "no response" as a sent/reviewing candidature and archives the same way.
    const isSent = ['sent', 'reviewing', 'waiting', 'done'].includes(j.status)
    const isRejected = ['rejected', 'rejected_ats', 'cancelled'].includes(j.status)
    const ref = lastActivityDate(j)

    if (isSent && daysSince(ref) > settings.archiveSentDays) {
      return { ...j, status: 'archived' }
    }
    if (isRejected && daysSince(ref) > settings.archiveRejectedDays) {
      return { ...j, status: 'archived' }
    }

    return j
  })
}

// Notes accumulate ` | `-joined segments across repeated auto-refresh merges.
// Split, trim, dedupe (case-insensitive) and cap total length so a job's notes
// field can't grow unbounded across syncs (was reaching 200k+ tokens).
const MAX_NOTES_LEN = 2000
export function mergeNotes(...noteStrings) {
  const seen = new Set()
  const segments = []
  for (const ns of noteStrings) {
    if (!ns) continue
    for (const seg of String(ns).split(' | ')) {
      const s = seg.trim()
      if (!s) continue
      const k = s.toLowerCase()
      if (seen.has(k)) continue
      seen.add(k)
      segments.push(s)
    }
  }
  let out = segments.join(' | ')
  if (out.length > MAX_NOTES_LEN) {
    out = out.slice(0, MAX_NOTES_LEN).replace(/\s*\|[^|]*$/, '').trim() + ' …'
  }
  return out
}

// Fields carried over from an exact-duplicate loser onto its keeper when the keeper
// lacks them: every jobs.extras field plus the posting text/link.
// Built lazily: syncManager imports this module (circular), so EXTRA_FIELDS is still
// undefined while useJobs.js evaluates — spreading it at module load crashed the app
// on boot ("can't access property Symbol.iterator").
const richMergeFields = () => [...EXTRA_FIELDS, 'url', 'jobDescription', 'description']
const isBlankField = (v) =>
  v == null || v === '' ||
  (Array.isArray(v) && v.length === 0) ||
  (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)

function deduplicateExactMatches(jobs) {
  const seen = new Map()
  const result = []

  for (const job of jobs) {
    const co = normalizeCompany(job.company)
    const pos = (job.position || '').toLowerCase().trim()
    const date = job.date
    const status = job.status

    const key = `${co}|||${pos}|||${date}|||${status}`

    if (seen.has(key)) {
      // Merge with existing: combine notes and history
      const existing = seen.get(key)
      if (job.notes) {
        existing.notes = mergeNotes(existing.notes, job.notes)
      }
      if (job.history && job.history.length > 0) {
        const existingHistoryKeys = new Set(
          (existing.history || []).map(h => `${h.date}_${(h.note || '').slice(0, 50)}`)
        )
        const newEntries = job.history.filter(h => {
          const k = `${h.date}_${(h.note || '').slice(0, 50)}`
          return !existingHistoryKeys.has(k)
        })
        existing.history = [...(existing.history || []), ...newEntries].sort((a, b) => new Date(a.date) - new Date(b.date))
      }
      // Rich per-job data (generated CV/letter, score, contacts, interview sessions,
      // compensation… — everything that rides jobs.extras) plus the JD/URL must
      // survive the merge too. reconcileExactDuplicateJobs deletes + tombstones the
      // loser right after this, so anything only the loser held was lost on every
      // device. Keeper-wins per field: only fill what the keeper doesn't have.
      for (const field of richMergeFields()) {
        if (isBlankField(existing[field]) && !isBlankField(job[field])) existing[field] = job[field]
      }
      if (job.favorite && !existing.favorite) existing.favorite = true
    } else {
      // Normalize notes on first insert so existing bloated data gets cleaned,
      // not just jobs that happen to merge this pass.
      const normalized = job.notes ? { ...job, notes: mergeNotes(job.notes) } : job
      seen.set(key, normalized)
      result.push(normalized)
    }
  }

  return result
}

function autoStale(jobs) {
  return revalidateArchives(deduplicateExactMatches(jobs))
}

// Helper to check if a job was previously deleted by ID (prevents re-sync from remote)
const DELETED_JOB_IDS_KEY = 'jobtrackr_deleted_job_ids'
const DELETED_HISTORY_ENTRIES_KEY = 'jobtrackr_deleted_history_entries'

export function isDeletedJobId(jobId) {
  const deleted = JSON.parse(localStorage.getItem(DELETED_JOB_IDS_KEY) || '[]')
  return deleted.includes(jobId)
}

// Local-only tombstone write (no remote propagation). Used by the poll consumer
// when applying a tombstone that ALREADY came from remote — re-enqueuing it would
// be a redundant network round-trip and a feedback loop.
export function markJobIdAsDeletedLocal(jobId) {
  const deleted = JSON.parse(localStorage.getItem(DELETED_JOB_IDS_KEY) || '[]')
  if (!deleted.includes(jobId)) {
    deleted.push(jobId)
    localStorage.setItem(DELETED_JOB_IDS_KEY, JSON.stringify(deleted))
  }
}

function markJobIdAsDeleted(jobId) {
  markJobIdAsDeletedLocal(jobId)
  // Propagate to the user's other devices via the remote tombstone table.
  // Fire-and-forget + offline-safe (queues locally, retried on the next poll).
  enqueueRemoteTombstone(jobId)
}

// Partition jobs by a set of tombstoned ids. Pure + side-effect-free so the poll
// consumer can be unit-tested without a network. Returns { kept, removed }.
// A job lands in `removed` ONLY when its id is explicitly in the tombstone set —
// never inferred from absence — so an unsynced local job can never be dropped.
export function partitionJobsByTombstones(jobs, tombstoneIds) {
  const set = tombstoneIds instanceof Set ? tombstoneIds : new Set(tombstoneIds || [])
  const kept = []
  const removed = []
  for (const job of jobs || []) {
    if (job && set.has(job.id)) removed.push(job)
    else kept.push(job)
  }
  return { kept, removed }
}

// ─── Canonical history-entry identity ─────────────────────────────────────────
// ONE key used by every dedup + tombstone path. Previously each path keyed
// differently (date_note(100), date_status, date||status||note, date_note(80)),
// so an entry deduped by one path was re-admitted by another. A Gmail email is
// uniquely identified by its gmailId; everything else falls back to a normalized
// date+status+note. Note normalization strips the trailing "✓" that
// autoCompletePastMeetings used to append, so a re-imported email and its
// auto-completed copy collapse to the same key.
export function normalizeNoteForKey(note = '') {
  return (note || '')
    .replace(/\s*✓\s*$/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .slice(0, 120)
}

export function historyEntryKey(entry) {
  if (!entry) return ''
  if (entry.gmailId) return `gmail:${entry.gmailId}`
  // Key on the DAY, not the full timestamp. Manual/extension imports now carry a
  // full ISO datetime in `date` (so fresh rows sort to the top by time-of-day),
  // but the same event can arrive twice the same day (URL ?add import + Supabase
  // sync) with slightly different timestamps. Normalizing to the date portion
  // makes those collapse again. Backward-compatible: a date-only string is its
  // own day. The surviving entry keeps its full timestamp for sorting.
  const date = (entry.date || '').toString().split('T')[0]
  return `${date}||${entry.status || ''}||${normalizeNoteForKey(entry.note)}`
}

// Track deleted history entries so they can never be re-imported from Supabase
// or re-added by the additive poll merge. Keyed by jobId + canonical entry key.
export function isDeletedHistoryEntry(jobId, entry) {
  const deleted = JSON.parse(localStorage.getItem(DELETED_HISTORY_ENTRIES_KEY) || '[]')
  return deleted.includes(`${jobId}::${historyEntryKey(entry)}`)
}

// Canonical keys of the entries deleted on THIS device for a job — the server rows
// syncManager.writeJobHistory removes alongside its upsert (migration 016).
export function deletedHistoryKeysFor(jobId) {
  try {
    const deleted = JSON.parse(localStorage.getItem(DELETED_HISTORY_ENTRIES_KEY) || '[]')
    const prefix = `${jobId}::`
    return deleted.filter(k => typeof k === 'string' && k.startsWith(prefix)).map(k => k.slice(prefix.length)).filter(Boolean)
  } catch { return [] }
}

export function markHistoryEntryAsDeleted(jobId, entry) {
  const deleted = JSON.parse(localStorage.getItem(DELETED_HISTORY_ENTRIES_KEY) || '[]')
  const entryKey = historyEntryKey(entry)
  const key = `${jobId}::${entryKey}`
  if (!deleted.includes(key)) {
    deleted.push(key)
    // Keep only last 1000 deletions to prevent localStorage overflow
    if (deleted.length > 1000) deleted.splice(0, 100)
    localStorage.setItem(DELETED_HISTORY_ENTRIES_KEY, JSON.stringify(deleted))
  }
  // Propagate the entry deletion to the user's other devices (migration 013). Best-
  // effort / offline-safe; no-ops gracefully if the remote table isn't present yet.
  enqueueHistoryTombstone(jobId, entryKey)
}

// Local-only writer used by the poll consumer when applying history-entry tombstones
// that ALREADY came from remote — no re-enqueue (that would be a redundant round-trip
// / feedback loop). Composite keys are `${jobId}::${entryKey}`.
export function markHistoryEntryKeysDeletedLocal(compositeKeys) {
  if (!Array.isArray(compositeKeys) || compositeKeys.length === 0) return
  const set = new Set(JSON.parse(localStorage.getItem(DELETED_HISTORY_ENTRIES_KEY) || '[]'))
  let changed = false
  for (const k of compositeKeys) {
    if (k && !set.has(k)) { set.add(k); changed = true }
  }
  if (!changed) return
  let arr = [...set]
  if (arr.length > 2000) arr = arr.slice(arr.length - 2000)
  localStorage.setItem(DELETED_HISTORY_ENTRIES_KEY, JSON.stringify(arr))
}

// Drop any tombstoned entries from a history array (used in every merge path).
export function filterDeletedHistory(jobId, history) {
  if (!Array.isArray(history) || history.length === 0) return history
  const deleted = JSON.parse(localStorage.getItem(DELETED_HISTORY_ENTRIES_KEY) || '[]')
  if (deleted.length === 0) return history
  const deletedSet = new Set(deleted)
  return history.filter(entry => !deletedSet.has(`${jobId}::${historyEntryKey(entry)}`))
}

// Keep old functions for backwards compatibility with auto-refresh
export function isDeletedJob(company, position) {
  // Company/position-based deletion guard for Gmail re-import.
  //
  // Tombstones are stored as `${normalizeCompany(company)}_${position}`.
  // normalizeCompany strips every non-alphanumeric char, so its output never
  // contains '_' — the FIRST '_' is therefore the company/position separator.
  //
  // Matching must be as fuzzy as findExisting() in useAutoRefresh, otherwise a
  // deleted job re-parsed from Gmail with a slightly different position string
  // (Claude is non-deterministic) slips past the exact-key check and gets
  // re-added. We treat a tombstone as a match when the normalized company is
  // the same AND the positions are compatible: either side generic/empty, an
  // exact match, or one title being a substring of the other (same role family).
  const deleted = JSON.parse(localStorage.getItem('jobtrackr_deleted_jobs') || '[]')
  if (deleted.length === 0) return false

  const targetCo = normalizeCompany(company)
  const targetPos = (position || '').toLowerCase().trim()
  const targetGeneric = isGenericPosition(targetPos)

  for (const tomb of deleted) {
    const sep = tomb.indexOf('_')
    const tombCo = sep === -1 ? tomb : tomb.slice(0, sep)
    const tombPos = sep === -1 ? '' : tomb.slice(sep + 1)
    if (tombCo !== targetCo) continue

    if (
      tombPos === targetPos ||
      targetGeneric ||
      isGenericPosition(tombPos) ||
      (targetPos && tombPos && (targetPos.includes(tombPos) || tombPos.includes(targetPos)))
    ) {
      return true
    }
  }
  return false
}

function markJobAsDeleted(company, position) {
  const deleted = JSON.parse(localStorage.getItem('jobtrackr_deleted_jobs') || '[]')
  const normalized = `${normalizeCompany(company)}_${(position || '').toLowerCase().trim()}`
  if (!deleted.includes(normalized)) {
    deleted.push(normalized)
    localStorage.setItem('jobtrackr_deleted_jobs', JSON.stringify(deleted))
  }
}

// Lift the company/position tombstones that would swallow this candidature. The
// fuzzy guard above is deliberately broad for Gmail re-imports, but nothing ever
// cleared it: after deleting a stale "Acme / Product Manager", a later REAL
// application at Acme (any title matching the same role family) was silently
// "⏭️ Skipped deleted job" on every refresh, forever. A deliberate manual add is
// the user saying "track this one" — drop the tombstones it matches.
export function unmarkJobAsDeleted(company, position) {
  let deleted
  try { deleted = JSON.parse(localStorage.getItem('jobtrackr_deleted_jobs') || '[]') } catch { return }
  if (!Array.isArray(deleted) || deleted.length === 0) return
  const targetCo = normalizeCompany(company)
  const targetPos = (position || '').toLowerCase().trim()
  const kept = deleted.filter(tomb => {
    const sep = tomb.indexOf('_')
    const tombCo = sep === -1 ? tomb : tomb.slice(0, sep)
    const tombPos = sep === -1 ? '' : tomb.slice(sep + 1)
    if (tombCo !== targetCo) return true
    // Same compatibility rule as isDeletedJob — whatever would block it, lift it.
    return !(tombPos === targetPos || isGenericPosition(targetPos) || isGenericPosition(tombPos) ||
      (targetPos && tombPos && (targetPos.includes(tombPos) || tombPos.includes(targetPos))))
  })
  if (kept.length !== deleted.length) {
    localStorage.setItem('jobtrackr_deleted_jobs', JSON.stringify(kept))
  }
}

// Check if a job with same company+position already exists (for form validation)
export function findDuplicateJob(jobs, company, position) {
  const targetCo = normalizeCompany(company)
  const targetPos = (position || '').toLowerCase().trim()

  for (const job of jobs) {
    const jobCo = normalizeCompany(job.company)
    if (jobCo !== targetCo) continue

    const jobPos = (job.position || '').toLowerCase().trim()
    if (jobPos === targetPos) return job

    // Also check for generic positions (if both are generic, consider it same)
    if (GENERIC_POSITIONS_SET.has(targetPos) && GENERIC_POSITIONS_SET.has(jobPos)) return job
  }

  return null
}

// NOTE: The legacy syncLocalJobsToSupabase() full fetch+upload was retired in
// favour of a single sync path: SyncCoordinator → pollManager.poll() (fetch+merge,
// first poll is a full sync) + syncManager (per-mutation push + one-time
// pushAllJobs bulk upload on coordinator init). Running both paths in parallel
// caused the races behind the doublon / deleted-history bugs.

// Main hook
export function useJobs() {
  const [rawJobs, setJobs] = useState([])
  const [settingsKey, setSettingsKey] = useState(0)
  const [loading, setLoading] = useState(true)
  const saveTimeoutRef = useRef(null)
  const jobsRef = useRef([])

  // Load from IndexedDB on mount + when synced from other devices
  useEffect(() => {
    const loadJobs = async () => {
      try {
        // Clear old/broken deletion tracking on first load to prevent stale deletions
        const deletedKey = DELETED_HISTORY_ENTRIES_KEY
        const stored = localStorage.getItem(deletedKey)
        if (stored) {
          try {
            const parsed = JSON.parse(stored)
            if (!Array.isArray(parsed) || parsed.length === 0) {
              localStorage.removeItem(deletedKey)
              console.log('🧹 Cleared empty/invalid deleted entries tracking')
            }
          } catch (e) {
            localStorage.removeItem(deletedKey)
            console.log('🧹 Cleared corrupted deleted entries tracking')
          }
        }

        await indexeddb.init()
        const cachedJobs = await indexeddb.getAllJobs()

        // Validate jobs don't contain corrupted oversized data
        // (prevents allocation overflow from huge notes/history)
        const isValidJob = (job) => {
          try {
            const notes = job.notes || ''
            const history = job.history || []
            // Reject jobs with notes > 1MB or history > 5000 entries (very conservative)
            // These are extreme thresholds that only catch truly corrupted data
            if (notes.length > 1048576) {
              console.warn(`Job ${job.id} has oversized notes (${notes.length} chars), clearing`)
              return false
            }
            if (history.length > 5000) {
              console.warn(`Job ${job.id} has oversized history (${history.length} entries), clearing`)
              return false
            }
            return true
          } catch {
            return false
          }
        }

        const validJobs = (cachedJobs || []).filter(isValidJob)
        if (validJobs.length < (cachedJobs?.length || 0)) {
          console.warn(`Filtered out corrupted jobs. Before: ${cachedJobs?.length}, After: ${validJobs.length}`)
          console.warn('⚠️ IMPORTANT: Corrupted data detected. Force syncing to Supabase before clearing...')

          // Back up ALL cached jobs (including corrupted ones) to Supabase before
          // clearing, so corrupted records aren't lost permanently.
          try {
            const syncUserId = await resolveAuthUserId()
            if (syncUserId && cachedJobs && cachedJobs.length > 0) {
              console.log('📤 Backing up', cachedJobs.length, 'jobs to Supabase before clearing...')
              await syncManager.pushAllJobs(syncUserId, cachedJobs)
            }
          } catch (e) {
            console.warn('Failed to backup to Supabase:', e)
          }

          // NOW clear the corrupted data from IndexedDB after sync attempt. Jobs
          // only — indexeddb.clear() also wipes the sync QUEUE, silently discarding
          // every pending offline write because one job was oversized.
          try {
            await indexeddb.clearJobs()
          } catch (e) {
            console.warn('Failed to clear IndexedDB:', e)
          }
        }

        // Ensure all loaded jobs have sorted history
        let sortedJobs = validJobs.map(job => sortJobHistory(job))

        // Drop tombstoned entries, then deduplicate semantic duplicates
        sortedJobs = sortedJobs.map(job => {
          if (!job.history || job.history.length <= 1) return job

          const filtered = filterDeletedHistory(job.id, job.history)
          const deduped = deduplicateHistory([{ ...job, history: filtered }])[0].history
          if (deduped.length < job.history.length) {
            console.log(`📊 Deduped ${job.company}: ${job.history.length} → ${deduped.length} entries`)
          }
          return { ...job, history: deduped }
        })

        setJobs(sortedJobs)
      } catch (err) {
        console.error('Failed to load jobs from IndexedDB:', err)
        // On allocation error, clear IndexedDB and retry
        if (err.message?.includes('allocation') || err.name === 'RangeError') {
          console.warn('⚠ Allocation error detected, clearing IndexedDB...')
          try {
            await indexeddb.clearJobs() // keep the sync queue (pending offline writes)
          } catch (e) {
            console.error('Failed to clear IndexedDB:', e)
          }
        }
        setJobs([])
      } finally {
        setLoading(false)
      }
    }
    loadJobs()

    // Listen for data sync events from polling (multi-device sync)
    const handleSync = (event) => {
      console.log('Data synced from Supabase, reloading...', event.detail)
      loadJobs().then(() => {
        // Auto-reconcile after sync, but ONLY exact duplicates (same company +
        // position + date + status). The fuzzy family/generic merge is display-only
        // here and must NEVER run destructively on a timer — see
        // reconcileExactDuplicateJobs. Fuzzy physical merges happen only when the
        // user explicitly triggers mergeDuplicates / mergeJobs / server dedup.
        console.log('🔄 Auto-reconciling EXACT duplicate jobs after sync...')
        setJobs(prev => reconcileExactDuplicateJobs(prev))
      })
    }
    window.addEventListener('jobtrackr:datasync', handleSync)

    // Remote fetch + upload is owned entirely by the SyncCoordinator
    // (initialized in App.jsx once the user is logged in): its first poll does a
    // full fetch+merge and fires `jobtrackr:datasync`, which loadJobs() above
    // reacts to. No separate sync kick-off needed here anymore.

    return () => window.removeEventListener('jobtrackr:datasync', handleSync)
  }, [])

  // One-time cleanup: consolidate same-day same-topic history entries on already
  // stored jobs and re-sync the merged result to Supabase. Guarded by a version
  // flag so it runs once. Future refreshes keep history clean via useAutoRefresh.
  useEffect(() => {
    if (loading || rawJobs.length === 0) return
    const FLAG = 'jobtrackr_topic_merge_v1'
    if (localStorage.getItem(FLAG)) return
    localStorage.setItem(FLAG, '1')

    const coordinator = getSyncCoordinator()
    const merged = []
    for (const job of rawJobs) {
      if (!job.history || job.history.length <= 1) continue
      const newHistory = mergeHistoryBySameDayTopic(job.history)
      if (newHistory.length >= job.history.length) continue
      const updated = { ...job, history: newHistory, updated_at: new Date().toISOString() }
      merged.push(updated)
      indexeddb.saveJob(updated).catch(err => console.warn('topic-merge local save failed:', err))
      if (coordinator) {
        coordinator.mutate('jobs', 'update', updated, { syncHistory: true })
          .catch(err => console.error('topic-merge re-sync failed:', err))
      }
    }
    if (merged.length > 0) {
      const byId = new Map(merged.map(j => [j.id, j]))
      setJobs(prev => prev.map(j => byId.get(j.id) || j))
      console.log(`🧹 Topic-merge cleanup: consolidated history for ${merged.length} job(s)`)
    }
  }, [loading, rawJobs])

  // Apply processing pipeline: dedup jobs first, then history, then archive validation
  const jobs = useMemo(() => {
    try {
      const processed = deduplicateJobs(deduplicateHistory(autoStale(rawJobs)))
      // Drop tombstoned history entries at render time too. deduplicateJobs merges
      // the histories of duplicate job rows (flatMap) — so when the user deletes an
      // entry from the displayed (merged) row, a *duplicate* row still carrying that
      // entry re-introduces it on the very next render. The tombstone filter only
      // ran on load/poll, never here, so a deleted entry "never disappeared" while a
      // duplicate candidature existed. This also keeps the debounced saveJobs(jobs)
      // from persisting the resurrected copy back to IndexedDB.
      return processed.map(job =>
        job.history?.length
          ? { ...job, history: dropMisplacedSeeds(filterDeletedHistory(job.id, job.history)) }
          : job
      )
    } catch (err) {
      console.error('❌ Error in jobs processing pipeline:', err)
      // If allocation error during processing, return raw jobs unprocessed
      if (err.message?.includes('allocation') || err.name === 'RangeError') {
        console.warn('⚠ Allocation error in pipeline, returning unprocessed jobs')
        return rawJobs
      }
      throw err
    }
  }, [rawJobs, settingsKey])

  // Debounce IndexedDB saves to avoid blocking on every mutation.
  //
  // Persist rawJobs (the source of truth) — NOT the derived `jobs` view. `jobs`
  // is the render-time pipeline output: it collapses duplicate rows into a single
  // keeper carrying flatMapped history plus transient `_merged` / `_mergedIds`
  // markers, and applies auto-archive. Writing that back baked render-time dedup
  // decisions into durable storage (so an over-merge became permanent and the
  // keeper's row kept the combined history while loser rows lingered) and leaked
  // the `_*` markers into IndexedDB. Dedup, archive and tombstone filtering are
  // all recomputed from rawJobs on every load and render, so storage only needs
  // the raw rows; physical reconciliation still happens explicitly via
  // reconcileDuplicateJobs / mergeJobs.
  useEffect(() => {
    if (loading) return

    clearTimeout(saveTimeoutRef.current)
    saveTimeoutRef.current = setTimeout(() => {
      // Strip any transient render markers before persisting (rawJobs shouldn't
      // carry them, but be defensive so they can never reach storage).
      const clean = rawJobs.map(({ _merged, _mergedIds, ...j }) => j)
      if (clean.length === 0) return // clearAllJobs clears IndexedDB directly
      indexeddb.saveJobs(clean).catch(err => console.error('Failed to save jobs:', err))
    }, 500)

    return () => clearTimeout(saveTimeoutRef.current)
  }, [rawJobs, loading])

  // Listen for settings changes to re-evaluate archives
  useEffect(() => {
    const handleSettingsChange = () => {
      setSettingsKey(k => k + 1)
    }
    window.addEventListener('jobtrackr-settings-changed', handleSettingsChange)
    return () => window.removeEventListener('jobtrackr-settings-changed', handleSettingsChange)
  }, [])

  // Mutations using syncManager for offline support
  const addJob = (data) => {
    const status = (data.status === 'rejected' && isAtsRejection(data.notes || '', data._fromEmail || ''))
      ? 'rejected_ats'
      : data.status

    let historyNote = data.notes || 'Offre ajoutée'
    if (status === 'todo') {
      historyNote = data.url
        ? `Offre trouvée — prête à postuler`
        : 'Offre ajoutée — à postuler'
    }

    let positionLinks = []
    if (data._emailBody) {
      const allUrls = extractUrlsFromEmail(data._emailBody)
      const ranked = rankUrlsByJobRelevance(allUrls)
      positionLinks = ranked.slice(0, 3)
    }

    const job = {
      ...data,
      status,
      id: crypto.randomUUID(),
      createdAt: data.createdAt || new Date().toISOString(),
      updated_at: new Date().toISOString(),
      sentAt: ['sent','reviewing','waiting'].includes(status) ? (data.date || localDateISO()) : undefined,
      positionLinks: positionLinks || [],
      positionChecks: {},
      history: data._history || [{
        date: data.date,
        status,
        note: historyNote,
        offerUrl: status === 'todo' ? (data.url || '') : undefined,
        showCVButton: status === 'todo',
        gmailId: data._gmailId || undefined,
        from: data._fromEmail || undefined,
        fromMe: data._fromMe || false,
        source: data._gmailId ? 'email' : undefined,
      }]
    }
    delete job._gmailId
    delete job._fromEmail
    delete job._fromMe
    delete job._history
    delete job._emailBody

    // A deliberate (non-Gmail) add lifts any company/position tombstone that
    // would otherwise re-skip this candidature on every refresh.
    if (!data._gmailId && !data._history && !data._fromEmail) {
      unmarkJobAsDeleted(job.company, job.position)
    }

    setJobs(prev => [job, ...prev])

    // Analytics — funnel: the first tracked application (event fires only on the
    // 0→1 transition). Source is inferred from the incoming payload's Gmail markers.
    try {
      const applicationSource = (data._gmailId || data._fromEmail || data._history) ? 'gmail_sync' : 'manual'
      trackApplicationTracked({ applicationSource })
      // A candidature created directly in the "offer" state is a recorded offer.
      if (status === 'offer') {
        trackOfferReceived({ applicationId: job.id, offerStatus: 'received', trackedApplicationsCount: jobs.length + 1 })
      }
    } catch { /* analytics must never break job creation */ }

    // Sync to coordinator if available, otherwise will sync on next batch
    const coordinator = getSyncCoordinator()
    if (coordinator) {
      coordinator.mutate('jobs', 'insert', job).catch(err => console.error('Failed to sync job:', err))
    } else {
      // Fallback: save to IndexedDB immediately so it syncs on next auto-sync
      indexeddb.saveJob(job).catch(err => console.warn('Failed to save job to IndexedDB:', err))
    }
    return job
  }

  const updateJob = (id, data) => {
    // Read the CURRENT job from jobsRef, not the render closure: useAutoRefresh
    // captures one updateJob for a whole run and calls it several times for the
    // same job (calendar link, then lastSyncTime…). With the closure, the second
    // call rebuilt `final` from the pre-first-call snapshot and silently reverted
    // the first (meeting link flip-flopping every hour). jobsRef is written
    // through below so back-to-back calls in one tick see each other.
    const job = (jobsRef.current || jobs).find(j => j.id === id) || jobs.find(j => j.id === id)
    if (!job) return

    // If history shrank, tombstone the removed entries so the additive poll
    // merge / Supabase re-fetch can never resurrect them. Without this, a
    // deleted timeline entry reappears on the next sync (Bug: "deleted on
    // historic not working").
    if (data.history && Array.isArray(job.history)) {
      const newKeys = new Set(data.history.map(historyEntryKey))
      for (const oldEntry of job.history) {
        if (!newKeys.has(historyEntryKey(oldEntry))) {
          markHistoryEntryAsDeleted(id, oldEntry)
        }
      }
    }

    const updated = { ...job, ...data, updated_at: new Date().toISOString() }
    const final = data.history ? sortJobHistory(updated) : updated

    // Analytics — offer recorded via a status update (e.g. a Gmail import that
    // detected an offer). Only on the transition into 'offer'.
    try {
      if (data.status === 'offer' && job.status !== 'offer') {
        trackOfferReceived({ applicationId: id, offerStatus: 'received', trackedApplicationsCount: jobs.length })
      }
    } catch { /* ignore */ }

    // Update local state (+ write-through to jobsRef so a second updateJob for the
    // same job in this tick builds on this result, not on the stale render).
    setJobs(prev => prev.map(j => j.id !== id ? j : final))
    if (Array.isArray(jobsRef.current)) jobsRef.current = jobsRef.current.map(j => j.id !== id ? j : final)

    // Save to IndexedDB immediately (fallback if coordinator not ready)
    indexeddb.saveJob(final).catch(err => console.warn('Failed to save job:', err))

    // Sync to Supabase. Only rewrite remote history when this update actually
    // touched history — otherwise we needlessly delete+reinsert the whole timeline.
    const coordinator = getSyncCoordinator()
    if (coordinator) {
      coordinator.mutate('jobs', 'update', final, { syncHistory: !!data.history })
        .catch(err => console.error('Failed to sync job:', err))
    }
  }

  const deleteJob = (id) => {
    const job = jobs.find(j => j.id === id)
    const coordinator = getSyncCoordinator()
    // A merged display row folds in physical duplicate rows (_mergedIds). Delete +
    // tombstone those too, otherwise deduplicateJobs re-promotes one of them into a
    // visible candidature on the next render and the "deleted" job reappears.
    const mergedIds = (job?._mergedIds || []).filter(mid => mid && mid !== id)
    if (job) {
      // Track deletion by ID to prevent re-sync from remote
      markJobIdAsDeleted(id)
      // Also track by company/position for Gmail re-import prevention
      markJobAsDeleted(job.company, job.position)
      mergedIds.forEach(mid => {
        markJobIdAsDeleted(mid)
        if (coordinator) coordinator.mutate('jobs', 'delete', { id: mid }).catch(err => console.error('Failed to sync merged deletion:', err))
        else indexeddb.deleteJob(mid).catch(() => {})
      })
    }
    setJobs(prev => prev.filter(j => j.id !== id && !mergedIds.includes(j.id)))
    if (coordinator) {
      coordinator.mutate('jobs', 'delete', { id }).catch(err => console.error('Failed to sync deletion:', err))
    }
  }

  const updateStatus = (id, status) => {
    const job = jobs.find(j => j.id === id)
    if (!job) return
    // The list's status pill shows the status of the LAST timeline entry (latest-wins),
    // which can differ from the raw job.status field: job.status is only re-derived from
    // history on load/refresh (reprocessJobs), so the two drift after an in-session parse.
    // Guarding on raw job.status silently dropped a click whose target happened to equal
    // the STALE job.status — the pill (showing a different value) never moved. Compare
    // against the same value the pill displays so a manual change always lands.
    const displayed = (job.history?.length ? job.history[job.history.length - 1].status : null) || job.status
    if (displayed === status) return

    const st = STATUSES.find(s => s.key === status)
    const newJob = sortJobHistory({
      ...job,
      status,
      updated_at: new Date().toISOString(),
      history: [...(job.history || []), {
        date: localDateISO(),
        status,
        note: st ? `Statut mis à jour → ${st.label}` : 'Statut mis à jour',
      }]
    })

    setJobs(prev => prev.map(j => j.id !== id ? j : newJob))

    // Analytics — offer recorded via the status chip (job.status guard above
    // guarantees this is a real transition into 'offer').
    try {
      if (status === 'offer') {
        trackOfferReceived({ applicationId: id, offerStatus: 'received', trackedApplicationsCount: jobs.length })
      }
    } catch { /* ignore */ }

    const coordinator = getSyncCoordinator()
    if (coordinator) {
      coordinator.mutate('jobs', 'update', newJob).catch(err => console.error('Failed to sync status:', err))
    }
  }

  const addHistoryEntry = (id, entry) => {
    const job = jobs.find(j => j.id === id)
    if (!job) return

    // Resolve a PAST-DAY interview entry to "done" (a same-day interview stays
    // "interview"); job status itself is left unchanged.
    const entryStatusResolved = resolveInterviewStatus(entry.status, entry.date)

    const newJob = sortJobHistory({
      ...job,
      updated_at: new Date().toISOString(),
      // addedAt records when the entry was recorded (not the event date), so a
      // freshly-added note sorts above older same-day items in the timeline.
      history: [...(job.history || []), { ...entry, status: entryStatusResolved, addedAt: entry.addedAt || new Date().toISOString() }]
    })

    setJobs(prev => prev.map(j => j.id !== id ? j : newJob))

    const coordinator = getSyncCoordinator()
    if (coordinator) {
      coordinator.mutate('jobs', 'update', newJob).catch(err => console.error('Failed to sync history:', err))
    }
  }

  const markEnriched = (id) => {
    const job = jobs.find(j => j.id === id)
    if (!job) return

    const updated = { ...job, enrichedAt: new Date().toISOString() }
    setJobs(prev => prev.map(j => j.id === id ? updated : j))

    const coordinator = getSyncCoordinator()
    if (coordinator) {
      coordinator.mutate('jobs', 'update', updated, { syncHistory: false }).catch(err => console.error('Failed to sync enrichment:', err))
    }
  }

  const clearEnriched = (id) => {
    const job = jobs.find(j => j.id === id)
    if (!job) return

    const updated = { ...job, enrichedAt: undefined }
    setJobs(prev => prev.map(j => j.id === id ? updated : j))

    const coordinator = getSyncCoordinator()
    if (coordinator) {
      coordinator.mutate('jobs', 'update', updated, { syncHistory: false }).catch(err => console.error('Failed to sync enrichment clear:', err))
    }
  }

  const mergeDuplicates = () => {
    setJobs(prev => reconcileDuplicateJobs(prev))
  }

  // Apply a manual merge: persist the keeper (history rewritten) and physically
  // remove the folded-in secondary rows. We tombstone secondaries by ID ONLY
  // (not by company/position like deleteJob) — the keeper retains that same
  // company/position, so a company/position tombstone would wrongly block future
  // Gmail re-imports into the keeper. `mergedJob` comes from mergeJobsData().
  const mergeJobs = (mergedJob, secondaryIds = []) => {
    if (!mergedJob?.id) return
    const final = sortJobHistory({ ...mergedJob, updated_at: new Date().toISOString() })
    const ids = secondaryIds.filter(id => id && id !== final.id)

    setJobs(prev => prev
      .filter(j => !ids.includes(j.id))
      .map(j => (j.id === final.id ? final : j)))

    const coordinator = getSyncCoordinator()
    indexeddb.saveJob(final).catch(err => console.warn('merge: save keeper failed', err))
    if (coordinator) {
      coordinator.mutate('jobs', 'update', final, { syncHistory: true })
        .catch(err => console.error('merge: sync keeper failed', err))
    }
    ids.forEach(id => {
      markJobIdAsDeleted(id)
      if (coordinator) coordinator.mutate('jobs', 'delete', { id }).catch(err => console.error('merge: delete secondary failed', err))
      else indexeddb.deleteJob(id).catch(() => {})
    })
    console.log(`🔗 Merged ${ids.length + 1} candidature(s) → "${final.company}" (${final.history?.length || 0} history entries)`)
  }

  const toggleFavorite = (id) => {
    const currentJob = jobs.find(j => j.id === id)
    if (!currentJob) return

    const newFavoriteValue = !currentJob.favorite
    const updated = { ...currentJob, favorite: newFavoriteValue, updated_at: new Date().toISOString() }

    setJobs(prev => prev.map(j => j.id === id ? updated : j))

    console.log('Toggling favorite:', id, 'new value:', updated.favorite)
    const coordinator = getSyncCoordinator()
    if (coordinator) {
      coordinator.mutate('jobs', 'update', updated, { syncHistory: false }).catch(err => console.error('Failed to sync favorite:', err))
    }
  }

  const clearAllJobs = async () => {
    // Mark all current jobs as deleted to prevent re-sync
    rawJobs.forEach(job => {
      markJobIdAsDeleted(job.id)
      markJobAsDeleted(job.company, job.position)
    })

    // Clear IndexedDB immediately (before Supabase to prevent re-sync from restoring)
    try {
      await indexeddb.clearJobs()
      console.log('✓ Cleared IndexedDB')
    } catch (err) {
      console.error('Failed to clear IndexedDB:', err.message)
    }

    // Clear local state
    setJobs([])

    // Delete all jobs from Supabase for this user
    try {
      const syncUserId = await resolveAuthUserId()
      if (syncUserId && isSupabaseConfigured()) {
        console.log('Deleting all jobs from Supabase for user:', syncUserId)
        const { error, count } = await supabase
          .from('jobs')
          .delete()
          .eq('user_id', syncUserId)

        if (error) {
          console.error('Failed to delete jobs from Supabase:', error)
        } else {
          console.log('✓ All jobs deleted from Supabase (count:', count, ')')
        }
      }
    } catch (err) {
      console.error('Failed to delete jobs from Supabase:', err.message)
    }
  }

  const reprocessJobs = () => {
    setJobs(prev => {
      const revalidated = revalidateArchives(prev)
      // Skip mergeSameDateEntries - it was causing pipe concatenation of history entries
      // Keep history entries separate per date/status combination
      const cleaned = deduplicateJobs(splitPipeNotes(splitMeetingDatesInJobs(deduplicateHistory(revalidated))))
      // Self-heal: status follows the latest meaningful timeline entry. autoStale
      // (which runs revalidateArchives last) then re-archives anything gone stale.
      const restated = cleaned.map(j => {
        const s = deriveStatusFromHistory(j.history)
        return s && s !== j.status ? { ...j, status: s } : j
      })
      const processed = autoStale(restated)

      return processed.map(job => {
        const hasHelloWorkResponse = (job.notes || '').includes('Réponse reçue de l\'entreprise via HelloWork') ||
                                     (job.notes || '').includes('Response received from company')
        const hasPositiveKeywords = /entretien|interview|call|visio|meeting|next steps|interested|pleased/i.test(job.notes || '')

        if (hasHelloWorkResponse && !hasPositiveKeywords && job.status === 'reviewing') {
          return { ...job, status: 'rejected' }
        }
        return job
      })
    })
  }

  const checkPosition = async (jobId, url, opts = {}) => {
    const job = jobs.find(j => j.id === jobId)
    if (!job) return null

    const result = await checkPositionUrl(url)

    let historyChanged = false
    let updatedJob = {
      ...job,
      positionChecks: {
        ...(job.positionChecks || {}),
        [url]: result
      },
      updated_at: new Date().toISOString()
    }

    // Auto-reject ONLY on an explicit (user-triggered) check. The automatic
    // background checker (useAutoCheckPositions) must NEVER flip a live application
    // to `rejected` off a heuristic page-text match — a stray "position filled" in a
    // footer / another listing / a 404 would silently kill an open candidature and
    // sync that everywhere. In auto mode we just record the signal in positionChecks.
    if (!opts.auto && result.available === false && !['rejected', 'rejected_ats', 'cancelled', 'archived'].includes(job.status)) {
      historyChanged = true
      updatedJob = sortJobHistory({
        ...updatedJob,
        status: 'rejected',
        history: [
          ...(job.history || []),
          {
            date: localDateISO(),
            status: 'rejected',
            note: `🔍 Poste fermé — détecté: ${result.reason || 'Position not available'}`,
          }
        ]
      })
    }

    setJobs(prev => prev.map(j => j.id !== jobId ? j : updatedJob))

    // Save to IndexedDB immediately (fallback if coordinator not ready / mutate fails)
    indexeddb.saveJob(updatedJob).catch(err => console.warn('Failed to save position check:', err))

    // Sync to Supabase. Only rewrite remote history when this check actually
    // added a history entry (the auto-reject path).
    const coordinator = getSyncCoordinator()
    if (coordinator) {
      coordinator.mutate('jobs', 'update', updatedJob, { syncHistory: historyChanged })
        .catch(err => console.error('Failed to sync position check:', err))
    }

    return result
  }

  const checkAllPositions = async (jobId, topN = 1, opts = {}) => {
    const job = jobs.find(j => j.id === jobId)
    if (!job || !job.positionLinks?.length) return []

    const urlsToCheck = job.positionLinks.slice(0, topN)
    const results = []
    for (const url of urlsToCheck) {
      const result = await checkPosition(jobId, url, opts)
      results.push(result)
    }
    return results
  }

  const clearDeletedJobs = async () => {
    localStorage.removeItem(DELETED_JOB_IDS_KEY)
    // The fuzzy company/position guard (Gmail re-import) must go too — it was the
    // one list "clear deleted jobs" never touched, so re-imports stayed blocked.
    localStorage.removeItem('jobtrackr_deleted_jobs')
    // Also erase the remote tombstones + reset the poll watermark, otherwise the
    // next poll re-applies them and the re-imported jobs vanish again.
    try {
      const userId = await resolveAuthUserId()
      if (userId) await clearRemoteTombstones(userId)
      await indexeddb.setMetadata('last_tombstone_sync', null)
    } catch (err) {
      console.warn('Failed to clear remote tombstones:', err?.message)
    }
    console.log('✓ Cleared deleted jobs list — auto-refresh will re-import them')
  }

  const cleanupHistoryDuplicates = () => {
    console.log('🧹 Starting history cleanup for all jobs...')
    let cleanedCount = 0
    // Collect only the jobs that actually changed so we re-sync the CLEANED
    // result (not the stale pre-cleanup closure value of `jobs`).
    const changed = []

    setJobs(prev => {
      const cleaned = prev.map(job => {
        if (!job.history || job.history.length <= 1) return job

        const originalLength = job.history.length
        const deduped = deduplicateHistory([job])[0].history

        if (deduped.length < originalLength) {
          cleanedCount++
          console.log(`  ✓ ${job.company}: ${originalLength} → ${deduped.length} entries`)
          const updated = { ...job, history: deduped, updated_at: new Date().toISOString() }
          changed.push(updated)
          return updated
        }
        return job
      })

      console.log(`✓ Cleanup complete: ${cleanedCount} jobs cleaned`)
      return cleaned
    })

    // Re-sync only the cleaned jobs to Supabase.
    const coordinator = getSyncCoordinator()
    if (coordinator && changed.length > 0) {
      setTimeout(() => {
        console.log(`📤 Re-syncing ${changed.length} cleaned job(s) to Supabase...`)
        changed.forEach(job => {
          coordinator.mutate('jobs', 'update', job, { syncHistory: true }).catch(err => console.error('Failed to sync:', err))
        })
      }, 500)
    }
  }

  const deduplicateViaServer = async () => {
    try {
      console.log('📤 Calling server-side deduplication...')
      const result = await deduplicateJobsViaEdgeFunction()
      console.log(formatDeduplicateResult(result))

      // Reload jobs after server-side dedup
      const coordinator = getSyncCoordinator()
      if (coordinator) {
        setTimeout(() => coordinator.poll(), 1000)
      }

      return result
    } catch (error) {
      console.error('Server deduplication failed:', error)
      throw error
    }
  }

  // Durable apply for the ATS-candidature repair (window.fixAtsCandidatures).
  // Splits one merged ATS job (e.g. "Jobgether") into several distinct candidatures
  // by position. The primary group keeps the original row id (preserving CV / favorite
  // / links); the rest become new jobs. Any underlying duplicate rows the display job
  // absorbed (_mergedIds) are deleted + tombstoned so the next poll can't resurrect
  // the merge, and entries that leave the primary are history-tombstoned.
  const applyAtsSplit = (originalJob, groups) => {
    if (!originalJob || !Array.isArray(groups) || groups.length < 1) return
    const coordinator = getSyncCoordinator()
    const primaryId = originalJob.id
    const extraIds = (originalJob._mergedIds || []).filter(id => id && id !== primaryId)

    // Single group → relabel only: fix the mis-named company / position, keep the
    // status, date, notes and timeline exactly as they are.
    if (groups.length === 1) {
      const g = groups[0]
      const relabeled = { ...originalJob, company: g.company, position: g.position, updated_at: new Date().toISOString() }
      delete relabeled._merged
      delete relabeled._mergedIds
      setJobs(prev => {
        const kept = prev.filter(j => j.id === primaryId || !extraIds.includes(j.id))
        return kept.map(j => (j.id === primaryId ? relabeled : j))
      })
      extraIds.forEach(id => {
        markJobIdAsDeleted(id)
        if (coordinator) coordinator.mutate('jobs', 'delete', { id }).catch(err => console.error('relabel: delete extra row failed', err))
        else indexeddb.deleteJob(id).catch(() => {})
      })
      if (coordinator) coordinator.mutate('jobs', 'update', relabeled, { syncHistory: false }).catch(err => console.error('relabel: update failed', err))
      else indexeddb.saveJob(relabeled).catch(() => {})
      console.log(`🏷️ Relabeled "${originalJob.company}" → "${g.company}" / ${g.position}`)
      return
    }

    const [primaryGroup, ...rest] = groups

    const primaryJob = sortJobHistory({
      ...originalJob,
      company: primaryGroup.company,
      position: primaryGroup.position,
      status: primaryGroup.status,
      date: primaryGroup.date,
      notes: mergeNotes(primaryGroup.notes),
      history: primaryGroup.history,
      updated_at: new Date().toISOString(),
    })
    delete primaryJob._merged
    delete primaryJob._mergedIds

    // Tombstone entries that moved off the primary so they can't be re-merged.
    const primaryKeys = new Set(primaryGroup.history.map(historyEntryKey))
    for (const e of (originalJob.history || [])) {
      if (!primaryKeys.has(historyEntryKey(e))) markHistoryEntryAsDeleted(primaryId, e)
    }

    const newJobs = rest.map(g => sortJobHistory({
      id: crypto.randomUUID(),
      company: g.company,
      position: g.position,
      status: g.status,
      date: g.date,
      url: '',
      notes: mergeNotes(g.notes),
      favorite: false,
      positionLinks: [],
      positionChecks: {},
      sentAt: ['sent', 'reviewing', 'waiting'].includes(g.status) ? g.date : undefined,
      updated_at: new Date().toISOString(),
      history: g.history,
    }))

    setJobs(prev => {
      const kept = prev.filter(j => j.id === primaryId || !extraIds.includes(j.id))
      const replaced = kept.map(j => (j.id === primaryId ? primaryJob : j))
      return [...newJobs, ...replaced]
    })

    extraIds.forEach(id => {
      markJobIdAsDeleted(id)
      if (coordinator) coordinator.mutate('jobs', 'delete', { id }).catch(err => console.error('split: delete extra row failed', err))
      else indexeddb.deleteJob(id).catch(() => {})
    })
    if (coordinator) {
      coordinator.mutate('jobs', 'update', primaryJob, { syncHistory: true }).catch(err => console.error('split: update primary failed', err))
      newJobs.forEach(j => coordinator.mutate('jobs', 'insert', j).catch(err => console.error('split: insert new job failed', err)))
    } else {
      indexeddb.saveJob(primaryJob).catch(() => {})
      newJobs.forEach(j => indexeddb.saveJob(j).catch(() => {}))
    }

    console.log(`✂️ Split "${originalJob.company}" → ${groups.length} candidatures (${newJobs.length} new)`)
  }

  // Keep a live ref of the processed jobs so the console helper always sees the
  // current list, and expose window.fixAtsCandidatures(). Dry run by default;
  // call with { dryRun: false } to apply.
  useEffect(() => { jobsRef.current = jobs }, [jobs])
  useEffect(() => {
    window.fixAtsCandidatures = (opts = {}) =>
      runAtsCandidatureFix(jobsRef.current, {
        dryRun: opts.dryRun !== false,
        applySplit: applyAtsSplit,
        onProgress: opts.onProgress,
      })
    // Diagnostic: window.debugAtsRecovery('Head of Operations') — find a job by id
    // or company/position substring and dump what recovery actually receives.
    window.debugAtsRecovery = (query = '') => {
      const q = String(query).toLowerCase()
      const job = jobsRef.current.find(j => j.id === query) ||
        jobsRef.current.find(j => `${j.company} ${j.position}`.toLowerCase().includes(q))
      if (!job) { console.warn('debugAtsRecovery: no job matching', query); return }
      return debugAtsRecovery(job)
    }
    return () => { delete window.fixAtsCandidatures; delete window.debugAtsRecovery }
  }, [])

  // One-time heal for candidatures merged BEFORE the re-application boundary fix.
  // reconcileDuplicateJobs used to physically fold a fresh `todo` lead into an
  // already-CLOSED candidature at the same company+role (keeping the newest row and
  // absorbing the archived timeline), so it can't be undone by deduplicateJobs —
  // it's one persisted row now. Detect rows whose timeline crosses a closed → to-apply
  // boundary and split them back into two: the fresh lead keeps the row id (and its
  // CV / links), the closed history becomes its own candidature. `todo` after a
  // closed status only ever arises from that merge (addJob seeds a todo as a NEW
  // row; refresh never appends todo to an archived job), so the trigger is precise.
  // Guarded by a version flag so it runs once. reapplication in deduplicateJobs now
  // keeps the two apart, so a later poll won't re-merge them.
  useEffect(() => {
    if (loading || rawJobs.length === 0) return
    const FLAG = 'jobtrackr_reapply_split_v1'
    if (localStorage.getItem(FLAG)) return

    const CLOSED = new Set(['rejected', 'rejected_ats', 'cancelled', 'archived'])
    const plans = []
    for (const job of rawJobs) {
      const h = [...(job.history || [])].sort(compareHistoryEntries)
      if (h.length < 2) continue
      // Boundary = first `todo` entry preceded (chronologically) by a closed one.
      let boundary = -1, sawClosed = false
      for (let i = 0; i < h.length; i++) {
        if (CLOSED.has(h[i].status)) sawClosed = true
        else if (h[i].status === 'todo' && sawClosed) { boundary = i; break }
      }
      if (boundary <= 0) continue
      plans.push({ job, oldHistory: h.slice(0, boundary), freshHistory: h.slice(boundary) })
    }

    localStorage.setItem(FLAG, '1')
    if (plans.length === 0) return

    const joinNotes = entries => entries.map(e => e.note).filter(Boolean).join(' | ')
    for (const { job, oldHistory, freshHistory } of plans) {
      // groups[0] keeps the original row id (the still-open fresh lead, plus its CV /
      // links / favorite); groups[1] spins the closed history off into its own row.
      applyAtsSplit(job, [
        {
          company: job.company, position: job.position,
          status: deriveStatusFromHistory(freshHistory) || 'todo',
          date: freshHistory[0].date, history: freshHistory, notes: joinNotes(freshHistory),
        },
        {
          company: job.company, position: job.position,
          status: deriveStatusFromHistory(oldHistory) || 'archived',
          date: oldHistory[0].date, history: oldHistory, notes: joinNotes(oldHistory),
        },
      ])
    }
    console.log(`🩹 Re-application heal: separated ${plans.length} merged candidature(s)`)
  }, [loading, rawJobs, applyAtsSplit])

  return { jobs, addJob, updateJob, deleteJob, clearAllJobs, updateStatus, addHistoryEntry, mergeDuplicates, mergeJobs, toggleFavorite, markEnriched, clearEnriched, reprocessJobs, checkPosition, checkAllPositions, clearDeletedJobs, cleanupHistoryDuplicates, deduplicateViaServer, applyAtsSplit, loading, findDuplicateInList: (co, pos) => findDuplicateJob(jobs, co, pos) }
}
