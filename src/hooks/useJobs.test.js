import { describe, it, expect, beforeEach, vi } from 'vitest'

// useJobs.js transitively imports services/supabase.js, which calls createClient()
// at module load and throws when no credentials are configured (as in CI/tests).
// Stub it so we can exercise the pure business-rule functions in isolation.
vi.mock('../services/supabase', () => ({
  supabase: {},
  isSupabaseConfigured: () => false,
  resolveAuthUserId: () => Promise.resolve(null),
}))

import {
  getStatus,
  getStatusLabel,
  STATUSES,
  isAtsRejection,
  isEnriched,
  needsEnrichment,
  normalizeNoteForKey,
  historyEntryKey,
  mergeNotes,
  findDuplicateJob,
  deduplicateJobs,
  sortJobHistory,
  markHistoryEntryAsDeleted,
  isDeletedHistoryEntry,
  filterDeletedHistory,
  partitionJobsByTombstones,
  deriveStatusFromHistory,
  mergeHistoryBySameDayTopic,
  isDiscoverySeed,
  dropMisplacedSeeds,
  deduplicateHistory,
  reconcileExactDuplicateJobs,
  resolveInterviewStatus,
} from './useJobs'

const daysAgo = n => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString()
const todayKey = new Date().toISOString().split('T')[0]

describe('resolveInterviewStatus — same-day interview stays interview', () => {
  it('keeps a same-day interview as "interview" (not "done")', () => {
    // Regression: adding an "Entretien" step for today wrote "Terminée" because a
    // date-only (midnight) entry compared "before now".
    expect(resolveInterviewStatus('interview', todayKey)).toBe('interview')
    expect(resolveInterviewStatus('interview', `${todayKey}T09:00:00`)).toBe('interview')
  })
  it('resolves an EARLIER-day interview to "done"', () => {
    expect(resolveInterviewStatus('interview', '2026-01-05')).toBe('done')
  })
  it('keeps a future interview as "interview"', () => {
    expect(resolveInterviewStatus('interview', '2999-01-01')).toBe('interview')
  })
  it('passes non-interview statuses through untouched', () => {
    expect(resolveInterviewStatus('sent', '2026-01-05')).toBe('sent')
    expect(resolveInterviewStatus('done', todayKey)).toBe('done')
  })
})

describe('getStatus / getStatusLabel', () => {
  it('returns the matching status object', () => {
    expect(getStatus('interview').key).toBe('interview')
    expect(getStatus('offer').label).toBe('Offer received')
  })

  it('falls back to the first status for unknown keys', () => {
    expect(getStatus('does-not-exist')).toBe(STATUSES[0])
  })

  it('uses the translation when present, and falls back to the default label when the translator returns nothing', () => {
    expect(getStatusLabel('sent', k => ({ 'status.sent': 'Envoyé' }[k]))).toBe('Envoyé')
    // When the translator returns a falsy value, the hard-coded label is used.
    expect(getStatusLabel('sent', () => undefined)).toBe('Sent')
  })
})

describe('isAtsRejection', () => {
  it('detects rejection by ATS sender domain', () => {
    expect(isAtsRejection('thanks for applying', 'no-reply@greenhouse.io')).toBe(true)
    expect(isAtsRejection('', 'jobs@ashbyhq.com')).toBe(true)
  })

  it('detects rejection by keyword in the notes (case-insensitive)', () => {
    expect(isAtsRejection('We regret to inform you...')).toBe(true)
    expect(isAtsRejection('not moving forward with your application')).toBe(true)
    expect(isAtsRejection('we have made the decision to move forward with other candidates')).toBe(true)
    expect(isAtsRejection('Nous avons le regret de...')).toBe(true)
  })

  it('returns false for neutral content from a non-ATS sender', () => {
    expect(isAtsRejection('Looking forward to our interview', 'recruiter@stripe.com')).toBe(false)
  })
})

describe('isEnriched / needsEnrichment', () => {
  it('treats jobs without enrichedAt as not enriched', () => {
    expect(isEnriched({})).toBe(false)
    expect(needsEnrichment({})).toBe(true)
  })

  it('considers a recently enriched job as enriched (within 30-day TTL)', () => {
    const job = { enrichedAt: daysAgo(5) }
    expect(isEnriched(job)).toBe(true)
    expect(needsEnrichment(job)).toBe(false)
  })

  it('considers a stale enrichment (older than TTL) as needing enrichment', () => {
    const job = { enrichedAt: daysAgo(40) }
    expect(isEnriched(job)).toBe(false)
    expect(needsEnrichment(job)).toBe(true)
  })
})

describe('normalizeNoteForKey', () => {
  it('strips trailing checkmark, lowercases, and collapses whitespace', () => {
    expect(normalizeNoteForKey('Interview   scheduled ✓')).toBe('interview scheduled')
  })

  it('handles empty/undefined input', () => {
    expect(normalizeNoteForKey()).toBe('')
    expect(normalizeNoteForKey('')).toBe('')
  })

  it('truncates to 120 chars', () => {
    expect(normalizeNoteForKey('a'.repeat(200)).length).toBe(120)
  })
})

describe('historyEntryKey', () => {
  it('prefers gmailId when present', () => {
    expect(historyEntryKey({ gmailId: 'abc', date: '2026-01-01', note: 'x' })).toBe('gmail:abc')
  })

  it('builds a composite key from date, status and normalized note otherwise', () => {
    expect(historyEntryKey({ date: '2026-01-01', status: 'sent', note: 'Applied ✓' }))
      .toBe('2026-01-01||sent||applied')
  })

  it('is stable across cosmetic note differences (whitespace/case/checkmark)', () => {
    const a = historyEntryKey({ date: '2026-01-01', status: 'sent', note: 'Applied  online' })
    const b = historyEntryKey({ date: '2026-01-01', status: 'sent', note: 'applied online ✓' })
    expect(a).toBe(b)
  })

  it('returns empty string for falsy entry', () => {
    expect(historyEntryKey(null)).toBe('')
  })
})

describe('mergeNotes', () => {
  it('joins distinct segments with the pipe separator', () => {
    expect(mergeNotes('Applied', 'Phone screen')).toBe('Applied | Phone screen')
  })

  it('de-duplicates segments case-insensitively', () => {
    expect(mergeNotes('Applied | Phone screen', 'applied')).toBe('Applied | Phone screen')
  })

  it('ignores empty/falsy inputs', () => {
    expect(mergeNotes('', null, undefined, 'Only one')).toBe('Only one')
  })
})

describe('findDuplicateJob', () => {
  const jobs = [
    { id: '1', company: 'Stripe Inc.', position: 'Backend Engineer' },
    { id: '2', company: 'Figma', position: 'unknown' },
  ]

  it('matches on normalized company + exact position', () => {
    // "Stripe Inc." normalizes to "stripe", matching "Stripe"
    expect(findDuplicateJob(jobs, 'Stripe', 'Backend Engineer')?.id).toBe('1')
  })

  it('matches two generic positions at the same company', () => {
    expect(findDuplicateJob(jobs, 'Figma', 'unknown position')?.id).toBe('2')
  })

  it('returns null when nothing matches', () => {
    expect(findDuplicateJob(jobs, 'Notion', 'Designer')).toBeNull()
  })
})

describe('deduplicateJobs', () => {
  it('returns the input unchanged when there are 2 or fewer jobs (early exit)', () => {
    const jobs = [{ id: '1', company: 'A', position: 'X' }]
    expect(deduplicateJobs(jobs)).toBe(jobs)
  })

  it('preserves distinct jobs', () => {
    const jobs = [
      { id: '1', company: 'Stripe', position: 'Backend Engineer', status: 'sent', date: '2026-01-01', history: [] },
      { id: '2', company: 'Figma', position: 'Product Engineer', status: 'sent', date: '2026-01-02', history: [] },
      { id: '3', company: 'Notion', position: 'Frontend Engineer', status: 'todo', date: '2026-01-03', history: [] },
    ]
    expect(deduplicateJobs(jobs)).toHaveLength(3)
  })

  it('collapses two entries for the same company + position', () => {
    const jobs = [
      { id: '1', company: 'Stripe', position: 'Backend Engineer', status: 'sent', date: '2026-01-01', history: [] },
      { id: '2', company: 'Stripe', position: 'Backend Engineer', status: 'reviewing', date: '2026-01-05', history: [] },
      { id: '3', company: 'Figma', position: 'Product Engineer', status: 'todo', date: '2026-01-02', history: [] },
    ]
    const result = deduplicateJobs(jobs)
    expect(result.length).toBeLessThan(jobs.length)
    expect(result.filter(j => j.company === 'Stripe')).toHaveLength(1)
    expect(result.some(j => j.company === 'Figma')).toBe(true)
  })

  it('collapses same-company positions that differ only by punctuation/suffix drift', () => {
    const jobs = [
      { id: '1', company: 'Ecole Européenne du Numérique', position: 'Product Builder IA et No Code', status: 'reviewing', date: '2026-06-26', history: [] },
      { id: '2', company: 'Ecole Européenne du Numérique', position: 'Product Builder IA et No-Code - Tech', status: 'reviewing', date: '2026-06-26', history: [] },
      { id: '3', company: 'Figma', position: 'Product Engineer', status: 'todo', date: '2026-01-02', history: [] },
    ]
    const result = deduplicateJobs(jobs)
    expect(result.filter(j => j.company.startsWith('Ecole'))).toHaveLength(1)
  })

  it('collapses same-company positions that differ only by a French gender marker', () => {
    const jobs = [
      { id: '1', company: 'Source.paris', position: 'Chef(fe) de Projet Senior', status: 'rejected', date: '2026-07-31', history: [] },
      { id: '2', company: 'Source.paris', position: 'Chef de Projet Senior', status: 'rejected', date: '2026-07-31', history: [] },
      { id: '3', company: 'Figma', position: 'Product Engineer', status: 'todo', date: '2026-01-02', history: [] },
    ]
    const result = deduplicateJobs(jobs)
    expect(result.filter(j => j.company === 'Source.paris')).toHaveLength(1)
    expect(result.some(j => j.company === 'Figma')).toBe(true)
  })

  it('collapses an abbreviated title into the full one at the same company ("PM" = "Product Manager")', () => {
    const jobs = [
      { id: '1', company: 'Weglot', position: 'Senior Product Manager (H/F) - CDI', status: 'reviewing', date: '2026-08-10',
        history: [
          { date: '2026-08-10', status: 'sent', note: 'Candidature envoyée' },
          { date: '2026-08-12', status: 'reviewing', note: 'Candidature bien reçue, profil en cours d\'examen' },
        ] },
      { id: '2', company: 'Weglot', position: 'Senior PM', status: 'rejected', date: '2026-08-20',
        history: [
          { date: '2026-08-20', status: 'rejected', note: 'Refus explicite après étude de candidature' },
        ] },
      { id: '3', company: 'Figma', position: 'Designer', status: 'todo', date: '2026-08-01', history: [] },
    ]
    const result = deduplicateJobs(jobs)
    expect(result.filter(j => j.company === 'Weglot')).toHaveLength(1)
    expect(result.some(j => j.company === 'Figma')).toBe(true)
  })

  it('keeps genuinely-distinct roles at the same company separate', () => {
    const jobs = [
      { id: '1', company: 'Datadog', position: 'Product Manager Mobile', status: 'sent', date: '2026-06-01', history: [] },
      { id: '2', company: 'Datadog', position: 'Product Manager Web', status: 'sent', date: '2026-06-02', history: [] },
      { id: '3', company: 'Figma', position: 'Designer', status: 'todo', date: '2026-06-03', history: [] },
    ]
    const result = deduplicateJobs(jobs)
    expect(result.filter(j => j.company === 'Datadog')).toHaveLength(2)
  })

  it('merges a late lone-rejection row back into the same closed candidature (not a re-application)', () => {
    const jobs = [
      { id: '1', company: 'Revolut', position: 'Product Owner (Crypto)', status: 'rejected', date: '2026-08-12',
        history: [
          { date: '2026-08-10', status: 'sent', note: 'Candidature envoyée' },
          { date: '2026-08-12', status: 'rejected', note: 'Email de remerciement envoyé' },
        ] },
      { id: '2', company: 'Revolut', position: 'Product Owner (Crypto)', status: 'rejected', date: '2026-08-17',
        history: [
          { date: '2026-08-17', status: 'rejected', note: 'Refus explicite — won\'t be moving forward' },
        ] },
      { id: '3', company: 'Figma', position: 'Designer', status: 'todo', date: '2026-08-01', history: [] },
    ]
    const result = deduplicateJobs(jobs)
    const revolut = result.filter(j => j.company === 'Revolut')
    expect(revolut).toHaveLength(1)
    // Both timelines survive on the single merged candidature.
    expect(revolut[0].history.map(h => h.status)).toEqual(expect.arrayContaining(['sent', 'rejected']))
  })

  it('keeps a genuine re-application (fresh active lead after a closed cycle) separate', () => {
    const jobs = [
      { id: '1', company: 'Nextep HR', position: 'Product Manager', status: 'archived', date: '2026-06-01',
        history: [
          { date: '2026-06-01', status: 'sent', note: 'Candidature envoyée' },
          { date: '2026-06-10', status: 'reviewing', note: 'En cours de revue' },
        ] },
      { id: '2', company: 'Nextep HR', position: 'Product Manager', status: 'todo', date: '2026-08-15',
        history: [
          { date: '2026-08-15', status: 'todo', note: 'Nouvelle offre trouvée' },
        ] },
      { id: '3', company: 'Figma', position: 'Designer', status: 'todo', date: '2026-08-01', history: [] },
    ]
    const result = deduplicateJobs(jobs)
    expect(result.filter(j => j.company.startsWith('Nextep'))).toHaveLength(2)
  })
})

describe('deriveStatusFromHistory — discovery seeds never regress an applied job', () => {
  it('ignores a discovery seed dated after a real application (pill stays applied)', () => {
    // Hublo case: Indeed send-confirmation on Aug 21, then the offer re-discovered
    // (todo seed) on Aug 27. Latest-wins would pick todo; the seed must be ignored.
    const history = [
      { date: '2026-08-21', status: 'sent', note: 'Confirmation Indeed : candidature envoyée à Hublo' },
      { date: '2026-08-27', status: 'todo', note: 'Offre trouvée — prête à postuler', showCVButton: true },
    ]
    expect(deriveStatusFromHistory(history)).toBe('sent')
  })

  it('still returns todo when the only entries are discovery seeds (genuine lead)', () => {
    const history = [
      { date: '2026-08-27', status: 'todo', note: 'Offre trouvée — prête à postuler', showCVButton: true },
    ]
    expect(deriveStatusFromHistory(history)).toBe('todo')
  })

  it('honors a manual status→todo change (no showCVButton) as a real transition', () => {
    const history = [
      { date: '2026-08-21', status: 'sent', note: 'Candidature envoyée' },
      { date: '2026-08-27', status: 'todo', note: 'Statut mis à jour → To do' },
    ]
    expect(isDiscoverySeed(history[1])).toBe(false)
    expect(deriveStatusFromHistory(history)).toBe('todo')
  })
})

describe('dropMisplacedSeeds — timeline', () => {
  it('hides a seed that post-dates a real application', () => {
    const history = [
      { date: '2026-08-21', status: 'sent', note: 'Candidature envoyée' },
      { date: '2026-08-27', status: 'todo', note: 'Offre trouvée — prête à postuler', showCVButton: true },
    ]
    expect(dropMisplacedSeeds(history).map(h => h.status)).toEqual(['sent'])
  })

  it('keeps a seed that precedes the application (normal lead → apply flow)', () => {
    const history = [
      { date: '2026-07-23', status: 'todo', note: 'Offre trouvée — prête à postuler', showCVButton: true },
      { date: '2026-07-23', status: 'reviewing', note: 'Candidature enregistrée' },
      { date: '2026-08-05', status: 'reviewing', note: 'Relance' },
    ]
    expect(dropMisplacedSeeds(history)).toHaveLength(3)
  })
})

describe('deduplicateHistory — same-day near-duplicate merge', () => {
  it('merges two same-date, same-status entries that share a distinctive topic word', () => {
    const job = { id: 'j1', history: [
      { date: '2026-06-23', status: 'waiting', note: 'Email de relance envoyé à remi@publidata.io' },
      { date: '2026-06-23', status: 'waiting', note: 'Relance candidature soumise il y a plusieurs semaines, en attente mise à jour', gmailId: 'g123' },
    ] }
    const [out] = deduplicateHistory([job])
    expect(out.history).toHaveLength(1)
    // The surviving entry keeps the gmailId so its "Open email" link is not lost.
    expect(out.history[0].gmailId || out.history[0].gmailIds?.[0]).toBe('g123')
    // Both notes are preserved in the merged note.
    expect(out.history[0].note).toContain('Email de relance')
    expect(out.history[0].note).toContain('Relance candidature soumise')
  })

  it('keeps two same-date, same-status entries that share no significant words', () => {
    const job = { id: 'j2', history: [
      { date: '2026-06-08', status: 'done', note: 'Préparation avant meeting — onepager du projet partagé' },
      { date: '2026-06-08', status: 'done', note: 'Test produit en cours — améliorations à apporter, rendez-vous reporté au 10 juin' },
    ] }
    const [out] = deduplicateHistory([job])
    expect(out.history).toHaveLength(2)
  })

  it('never merges same-date entries with different statuses', () => {
    const job = { id: 'j3', history: [
      { date: '2026-06-23', status: 'waiting', note: 'Relance envoyée au recruteur' },
      { date: '2026-06-23', status: 'rejected', note: 'Relance sans réponse, candidature refusée' },
    ] }
    const [out] = deduplicateHistory([job])
    expect(out.history).toHaveLength(2)
  })

  it('is idempotent — re-running on merged history is stable', () => {
    const job = { id: 'j4', history: [
      { date: '2026-06-23', status: 'waiting', note: 'Email de relance envoyé à remi@publidata.io' },
      { date: '2026-06-23', status: 'waiting', note: 'Relance candidature soumise, en attente mise à jour', gmailId: 'g9' },
    ] }
    const once = deduplicateHistory([job])
    const twice = deduplicateHistory(once)
    expect(twice[0].history).toHaveLength(1)
    expect(twice[0].history[0].note).toBe(once[0].history[0].note)
  })
})

describe('sortJobHistory', () => {
  it('sorts history chronologically by date', () => {
    const job = { history: [
      { date: '2026-03-01', note: 'c' },
      { date: '2026-01-01', note: 'a' },
      { date: '2026-02-01', note: 'b' },
    ] }
    expect(sortJobHistory(job).history.map(h => h.note)).toEqual(['a', 'b', 'c'])
  })

  it('returns the same reference when already sorted (no needless copy)', () => {
    const job = { history: [{ date: '2026-01-01' }, { date: '2026-02-01' }] }
    expect(sortJobHistory(job)).toBe(job)
  })

  it('returns the job untouched when there is no history', () => {
    const job = { history: [] }
    expect(sortJobHistory(job)).toBe(job)
  })
})

describe('deleted-history tombstones (localStorage-backed)', () => {
  beforeEach(() => localStorage.clear())

  it('records and recognizes a deleted entry by its canonical key', () => {
    const entry = { date: '2026-01-01', status: 'sent', note: 'Applied' }
    expect(isDeletedHistoryEntry('job1', entry)).toBe(false)
    markHistoryEntryAsDeleted('job1', entry)
    expect(isDeletedHistoryEntry('job1', entry)).toBe(true)
  })

  it('matches tombstones across cosmetic note differences', () => {
    markHistoryEntryAsDeleted('job1', { date: '2026-01-01', status: 'sent', note: 'Applied online' })
    // Same canonical key (checkmark + case + spacing differ) → still considered deleted
    expect(isDeletedHistoryEntry('job1', { date: '2026-01-01', status: 'sent', note: 'applied  online ✓' })).toBe(true)
  })

  it('is scoped per jobId', () => {
    const entry = { date: '2026-01-01', status: 'sent', note: 'Applied' }
    markHistoryEntryAsDeleted('job1', entry)
    expect(isDeletedHistoryEntry('job2', entry)).toBe(false)
  })

  it('filterDeletedHistory drops tombstoned entries only', () => {
    const keep = { date: '2026-02-01', status: 'interview', note: 'Onsite' }
    const drop = { date: '2026-01-01', status: 'sent', note: 'Applied' }
    markHistoryEntryAsDeleted('job1', drop)
    expect(filterDeletedHistory('job1', [keep, drop])).toEqual([keep])
  })
})

describe('partitionJobsByTombstones (cross-device deletion consumer)', () => {
  const jobs = [
    { id: 'a', company: 'Stripe' },
    { id: 'b', company: 'Figma' },
    { id: 'c', company: 'Notion' },
  ]

  it('removes only jobs whose id is in the tombstone set, keeps the rest', () => {
    const { kept, removed } = partitionJobsByTombstones(jobs, new Set(['b']))
    expect(removed.map(j => j.id)).toEqual(['b'])
    expect(kept.map(j => j.id)).toEqual(['a', 'c'])
  })

  it('accepts a plain array of ids as well as a Set', () => {
    const { removed } = partitionJobsByTombstones(jobs, ['a', 'c'])
    expect(removed.map(j => j.id)).toEqual(['a', 'c'])
  })

  it('is a no-op for an empty tombstone set (nothing removed)', () => {
    const { kept, removed } = partitionJobsByTombstones(jobs, [])
    expect(removed).toEqual([])
    expect(kept).toHaveLength(3)
  })

  it('ignores tombstone ids that match no local job (never removes by inference)', () => {
    const { kept, removed } = partitionJobsByTombstones(jobs, ['does-not-exist'])
    expect(removed).toEqual([])
    expect(kept).toHaveLength(3)
  })

  it('tolerates empty/missing job lists', () => {
    expect(partitionJobsByTombstones([], ['a'])).toEqual({ kept: [], removed: [] })
    expect(partitionJobsByTombstones(undefined, ['a'])).toEqual({ kept: [], removed: [] })
  })
})

describe('reconcileExactDuplicateJobs — timer-safe dedup never deletes distinct roles', () => {
  // The automatic post-sync reconcile must only fold EXACT duplicates (same
  // company + position + date + status). It must never fuzzy-merge (and thus
  // hard-delete + tombstone) genuinely distinct rows, which is unrecoverable.
  it('keeps two distinct roles at one employer (a fuzzy family/prefix match)', () => {
    const jobs = [
      { id: 'a', company: 'Acme', position: 'Product Manager', date: '2026-01-01', status: 'sent', history: [] },
      { id: 'b', company: 'Acme', position: 'Product Manager Web', date: '2026-01-01', status: 'sent', history: [] },
    ]
    const out = reconcileExactDuplicateJobs(jobs)
    expect(out.map(j => j.id).sort()).toEqual(['a', 'b'])
  })

  it('keeps a re-application (same company+position, different date/status)', () => {
    const jobs = [
      { id: 'a', company: 'Acme', position: 'PM', date: '2026-01-01', status: 'rejected', history: [] },
      { id: 'b', company: 'Acme', position: 'PM', date: '2026-06-01', status: 'sent', history: [] },
    ]
    const out = reconcileExactDuplicateJobs(jobs)
    expect(out).toHaveLength(2)
  })

  it('collapses true exact duplicates into one', () => {
    const jobs = [
      { id: 'a', company: 'Acme', position: 'PM', date: '2026-01-01', status: 'sent', history: [] },
      { id: 'b', company: 'Acme', position: 'PM', date: '2026-01-01', status: 'sent', history: [] },
    ]
    const out = reconcileExactDuplicateJobs(jobs)
    expect(out).toHaveLength(1)
  })

  // The loser is hard-deleted + tombstoned right after the merge, so any rich data
  // only IT held (generated CV, score, contacts, JD…) used to vanish on every device.
  it('carries the loser\'s extras/JD/URL onto the keeper, keeper-wins per field', () => {
    const jobs = [
      { id: 'a', company: 'Acme', position: 'PM', date: '2026-01-01', status: 'sent', history: [], score: 80, contacts: [] },
      {
        id: 'b', company: 'Acme', position: 'PM', date: '2026-01-01', status: 'sent', history: [],
        cvSaved: { markdown: '# CV' }, score: 55, contacts: [{ name: 'Sam' }],
        jobDescription: 'the JD', url: 'https://acme.example/job', favorite: true,
      },
    ]
    const [keeper] = reconcileExactDuplicateJobs(jobs)
    expect(keeper.id).toBe('a')
    expect(keeper.cvSaved).toEqual({ markdown: '# CV' })   // filled from loser
    expect(keeper.score).toBe(80)                          // keeper wins
    expect(keeper.contacts).toEqual([{ name: 'Sam' }])     // empty [] counts as blank
    expect(keeper.jobDescription).toBe('the JD')
    expect(keeper.url).toBe('https://acme.example/job')
    expect(keeper.favorite).toBe(true)
  })
})

describe('mergeHistoryBySameDayTopic — outcome survives the merge', () => {
  // Real case (Mozza): the candidate's follow-up and the company's reply rejecting
  // them land the same day on the same topic. The merged entry's status drives the
  // job status (latest-entry-wins), so a rejection outvoted by follow-up noise left
  // the job "waiting" — and NextAction suggested following up with a company that
  // had already said no.
  const day = '2026-09-18'
  const rejection = { date: day, status: 'rejected', source: 'email', gmailId: 'g-rej', note: 'Refus explicite candidature Product Builder — profils BtoC et AI native privilégiés' }
  const followUp = (id) => ({ date: day, status: 'waiting', source: 'email', gmailId: id, note: 'Relance candidature Product Builder après plusieurs semaines — statut en attente' })

  it('keeps the rejection when follow-ups outnumber it', () => {
    const out = mergeHistoryBySameDayTopic([followUp('g-1'), rejection, followUp('g-2')])
    expect(out).toHaveLength(1)
    expect(out[0].status).toBe('rejected')
    expect(deriveStatusFromHistory(out)).toBe('rejected')
  })

  it('keeps an interview over same-day review noise', () => {
    const review = (id) => ({ date: day, status: 'reviewing', source: 'email', gmailId: id, note: 'Candidature Product Builder en cours examen équipe' })
    const invite = { date: day, status: 'interview', source: 'email', gmailId: 'g-int', note: 'Invitation entretien candidature Product Builder équipe' }
    const out = mergeHistoryBySameDayTopic([review('g-a'), review('g-b'), invite])
    expect(out).toHaveLength(1)
    expect(out[0].status).toBe('interview')
  })

  it('still uses the dominant stage when no outcome is in the group', () => {
    const r = (id) => ({ date: day, status: 'reviewing', source: 'email', gmailId: id, note: 'Candidature Product Builder en cours examen' })
    const w = { date: day, status: 'waiting', source: 'email', gmailId: 'g-w', note: 'Candidature Product Builder examen en attente' }
    const out = mergeHistoryBySameDayTopic([r('g-a'), r('g-b'), w])
    expect(out).toHaveLength(1)
    expect(out[0].status).toBe('reviewing')
  })
})

// api/_lib/agent.js writes history rows server-side under its own twin of the key; a
// drift would make the app upsert a second copy of every entry the agent API wrote.
describe('agent API history key twin', () => {
  it('matches historyEntryKey for non-Gmail entries', async () => {
    const { historyKeyFor } = await import('../../api/_lib/agent.js')
    for (const e of [
      { date: '2026-12-15', status: 'sent', note: 'Candidature envoyée par Ama (non confirmée) — Lien  OK ✓' },
      { date: '2026-12-15T10:20:00Z', status: 'todo', note: 'Offre trouvée — prête à postuler' },
      { date: '2026-12-15', status: 'todo', note: 'x'.repeat(300) },
    ]) expect(historyKeyFor(e)).toBe(historyEntryKey(e))
  })
})
