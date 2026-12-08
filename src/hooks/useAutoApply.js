import { useEffect, useRef, useState } from 'react'
import { useCVs } from './useCVs'
import { getAiProvider, getProviderKey } from '../services/apiKey'
import {
  getAutoApplyEnabledAt, isStaleClaim, applyResultPatch, nextAutoApplyJob, classifyApplyResult,
  tryAcquireApplyLock, releaseApplyLock, addonSupportsAutoApply, alreadyAppliedPatches,
} from '../services/autoApply'
import { parseExtVersion } from '../constants/extension'
import {
  fetchJobDescription, generateCVForJob, loadBaseCvId, loadTemplate, loadBatchLang, loadSkillsMode,
} from '../services/cvGeneration'
import { renderCV } from '../components/CVGenerator'
import { cvPdfBlob, blobToDataUrl } from '../services/cvPdf'
import { deliverFile } from '../services/fileSave'
import { loadLocalProfile } from '../services/profileSync'

// Own Claude key only — the per-device toggle can outlive a removed key. And a Chrome add-on
// >= 1.8.0 (version from content.js's data-jobtrackr-ext): an old/Firefox one never answers.
const canRun = () => !!getAutoApplyEnabledAt()
  && getAiProvider() === 'anthropic' && !!getProviderKey('anthropic')
  && addonSupportsAutoApply(parseExtVersion(document.documentElement.getAttribute('data-jobtrackr-ext')), navigator.userAgent)

// The sync device id key (read by migration.js); created here if this device never set it.
function deviceId() {
  let id = localStorage.getItem('device_id')
  if (!id) { id = crypto.randomUUID(); localStorage.setItem('device_id', id) }
  return id
}

// The add-on reads the posting in a background tab with the user's own session — for
// sites that refuse our server (LinkedIn 429s /api/fetch-jd). Resolves null if no answer.
function readJobViaAddon(url, ms = 60000) {
  return new Promise((resolve) => {
    const reqId = crypto.randomUUID()
    const done = (v) => { clearTimeout(timer); window.removeEventListener('jobtrackr-readjob-response', onRes); resolve(v) }
    const onRes = (e) => { const r = parseDetail(e.detail); if (r?.reqId === reqId) done(r.error ? null : r) }
    const timer = setTimeout(() => done(null), ms)
    window.addEventListener('jobtrackr-readjob-response', onRes)
    window.dispatchEvent(new CustomEvent('jobtrackr-readjob-request', { detail: JSON.stringify({ reqId, url }) }))
  })
}

const parseDetail = (d) => { try { return typeof d === 'string' ? JSON.parse(d) : d } catch { return null } }

function resultMessage(company, { status, reason }) {
  if (status === 'submitted') return `${company} — candidature envoyée automatiquement`
  const what = status === 'blocked' ? 'bloquée' : 'échouée'
  return `${company} — candidature automatique ${what}${reason ? ` (${reason})` : ''}`
}

/**
 * Auto-apply runner: hands one eligible candidature at a time to the add-on
 * (`jobtrackr-apply-request`) with a tailored CV PDF, and records the add-on's
 * `jobtrackr-apply-result` on `job.autoApply`. Returns the latest progress event.
 */
export function useAutoApply({ jobs, updateJob, pushNotif, extensionInstalled }) {
  const { cvs } = useCVs()
  const [progress, setProgress] = useState(null)
  const inFlightRef = useRef(null) // jobId handed out by this tab, until its result arrives
  const handledRef = useRef(new Set()) // `${jobId}|${status}` applied this session
  const drainedRef = useRef(false)
  // Callbacks/jobs through refs: the window listeners below outlive any one render.
  const updateRef = useRef(updateJob)
  const notifRef = useRef(pushNotif)
  const jobsRef = useRef(jobs)
  // Declared first so it runs before the effects below in each commit.
  useEffect(() => {
    updateRef.current = updateJob
    notifRef.current = pushNotif
    jobsRef.current = jobs
  })

  // Results / progress from the add-on.
  useEffect(() => {
    if (!extensionInstalled) return
    const onResult = (e) => {
      const r = parseDetail(e.detail)
      if (!r?.jobId) return
      const { jobId, ...result } = r
      const job = jobsRef.current.find(j => j.id === jobId)
      const action = classifyApplyResult(job, result, handledRef.current)
      if (action === 'wait') return // jobs not loaded: no ack, the add-on keeps it for the next drain
      if (action === 'apply') {
        handledRef.current.add(`${jobId}|${result.status}`)
        updateRef.current(jobId, applyResultPatch(job, result, new Date()))
        notifRef.current('info', resultMessage(job.company, result), { company: job.company, position: job.position, jobId })
      }
      releaseApplyLock(jobId)
      if (inFlightRef.current === jobId) { inFlightRef.current = null; setProgress(null) }
      window.dispatchEvent(new CustomEvent('jobtrackr-apply-ack', { detail: JSON.stringify({ jobId }) }))
    }
    const onProgress = (e) => { const p = parseDetail(e.detail); if (p?.jobId) setProgress(p) }
    window.addEventListener('jobtrackr-apply-result', onResult)
    window.addEventListener('jobtrackr-apply-progress', onProgress)
    return () => {
      window.removeEventListener('jobtrackr-apply-result', onResult)
      window.removeEventListener('jobtrackr-apply-progress', onProgress)
    }
  }, [extensionInstalled])

  // Drain results stored while the app was closed — once, after jobs have loaded
  // (a result for a job not yet in memory would be left un-applied).
  useEffect(() => {
    if (!extensionInstalled || !jobs?.length || drainedRef.current) return
    drainedRef.current = true
    window.dispatchEvent(new CustomEvent('jobtrackr-apply-results-request'))
  }, [extensionInstalled, jobs])

  useEffect(() => {
    if (!extensionInstalled || !jobs?.length || !cvs?.length || !canRun()) return
    const now = new Date()

    for (const j of jobs) {
      if (!isStaleClaim(j.autoApply, now)) continue
      updateRef.current(j.id, applyResultPatch(j, { status: 'failed', reason: 'stale' }, now))
      if (inFlightRef.current === j.id) inFlightRef.current = null
    }
    if (inFlightRef.current) return

    const enabledAt = getAutoApplyEnabledAt()
    for (const { id, patch } of alreadyAppliedPatches(jobs, { enabledAt, now })) updateRef.current(id, patch)
    let job = nextAutoApplyJob(jobs, { enabledAt, now })
    if (!job) return
    if (!tryAcquireApplyLock(job.id, now)) return // another tab on this device has a job out
    const autoApply = { status: 'running', deviceId: deviceId(), startedAt: now.toISOString() }
    inFlightRef.current = job.id
    updateRef.current(job.id, { autoApply })

    // Local outcome (no add-on run): record it and free the slot for the next job.
    const finish = (result) => {
      updateRef.current(job.id, applyResultPatch({ ...job, autoApply }, result, new Date()))
      notifRef.current('info', resultMessage(job.company, result), { company: job.company, position: job.position, jobId: job.id })
      releaseApplyLock(job.id)
      inFlightRef.current = null
    }

    ;(async () => {
      let jd = (await fetchJobDescription(job) || '').trim()
      if (!job.jobDescription && (!jd || jd === (job.notes || '').trim())) {
        const page = await readJobViaAddon(job.url)
        if ((page?.description || '').trim().length > 200) jd = page.description.trim()
        if (!job.company && page?.company) { job = { ...job, company: page.company }; updateRef.current(job.id, { company: page.company }) }
      }
      if (!jd) return finish({ status: 'blocked', reason: 'no_jd' })
      // Persist a scraped JD like the auto-scorer does (not the notes fallback).
      const fetched = !job.jobDescription && jd !== (job.notes || '').trim()

      let cvSaved = job.cvSaved
      if (!cvSaved) {
        const sorted = [...cvs].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        const baseCV = sorted.find(c => c.id === loadBaseCvId()) || sorted[0]
        try {
          const r = await generateCVForJob({
            job: { ...job, jobDescription: jd }, cvText: baseCV.text,
            language: loadBatchLang(), template: loadTemplate(), skillsMode: loadSkillsMode(),
          })
          cvSaved = {
            markdown: r.markdown, template: r.template, filename: r.filename,
            savedAt: new Date().toISOString(), atsScore: r.atsScore ?? null, impactScore: r.impactScore ?? null,
          }
        } catch (err) {
          return finish(err?.code === 'NO_JD' ? { status: 'blocked', reason: 'no_jd' } : { status: 'failed', reason: 'cv_generation' })
        }
        updateRef.current(job.id, { cvSaved, ...(fetched && { jobDescription: jd }) })
      } else if (fetched) {
        updateRef.current(job.id, { jobDescription: jd })
      }

      let dataUrl
      try {
        const html = renderCV(cvSaved.markdown, cvSaved.template, localStorage.getItem('cv_profile_picture'))
        const blob = await cvPdfBlob(html, cvSaved.filename, { imageTimeout: 10000, letterRendering: true })
        await deliverFile(blob, `${cvSaved.filename}.pdf`, 'application/pdf') // copy on disk
        dataUrl = await blobToDataUrl(blob)
      } catch {
        return finish({ status: 'failed', reason: 'cv_pdf' })
      }

      window.dispatchEvent(new CustomEvent('jobtrackr-apply-request', {
        detail: JSON.stringify({
          jobId: job.id, url: job.url, company: job.company, position: job.position,
          jobDescription: jd, compensation: job.compensation || null,
          salaryExpectation: loadLocalProfile()?.salaryExpectation || null,
          cv: { name: `${cvSaved.filename}.pdf`, dataUrl },
          letter: job.letterSaved?.content || '', // the saved letter's field is `content`
        }),
      }))
    })().catch(() => finish({ status: 'failed', reason: 'error' }))
  }, [jobs, cvs, extensionInstalled])

  return { progress }
}
