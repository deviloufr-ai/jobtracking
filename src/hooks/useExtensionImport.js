import { useEffect, useRef } from 'react'
import { scorePatchFromExtension } from '../utils/scoreMatch'

// updateJob (optional): when an import matches an already-tracked job that has
// no job description yet, the incoming JD is patched onto it instead of the
// import being dropped as a duplicate — otherwise a job first saved without a JD
// (e.g. WTTJ, which the server-side /api/fetch-jd can't read: HTTP 202 bot wall)
// could never get one from the extension.
// ready: jobs loaded. Importing before that ran with an empty duplicate list and an
// addJob whose setJobs the initial IndexedDB load then overwrote.
export function useExtensionImport(addJob, showToast, findDuplicate, updateJob, ready = true) {
  const doneRef = useRef(false)
  useEffect(() => {
    if (!ready || doneRef.current) return
    doneRef.current = true
    // The add-on's content script (document_idle) can still be loading when this runs:
    // re-ask every 500 ms until answered (stop()) or the caller's timeout.
    const ask = (name, detail) => {
      const send = () => window.dispatchEvent(new CustomEvent(name, { detail }))
      send()
      const t = setInterval(send, 500)
      return () => clearInterval(t)
    }
    // Returns true when the existing job was missing a JD and got this one.
    const backfillJd = (existing, jd) => {
      const text = (jd || '').trim()
      if (!updateJob || !existing || (existing.jobDescription || '').trim() || text.length < 50) return false
      updateJob(existing.id, { jobDescription: text })
      return true
    }

    const params = new URLSearchParams(window.location.search)

    // ── Batch import from the extension's listing scan (?addBatch=1&batchKey=…) ──
    // The extension stored the selected offers in its own storage under batchKey;
    // it hands them over via the jobtrackr-batch-request/response event bridge
    // (same mechanism as the single-job jdKey bridge below).
    if (params.get('addBatch') === '1') {
      handleBatchImport(params.get('batchKey'))
      return
    }

    if (params.get('add') !== '1') return
    const company = params.get('company') || ''
    const position = params.get('position') || ''
    if (!company || !position) return

    const jdKey = params.get('jdKey')
    const jdFromUrl = params.get('jd') || ''

    // If jdKey is present, request full JD from extension storage
    if (jdKey) {
      let responseReceived = false

      const handleJdResponse = (e) => {
        // Parse JSON string from extension (serialized to avoid cross-origin security errors)
        let data = {}
        try {
          data = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail
        } catch (err) {
          return
        }
        if (data.jdKey === jdKey) {
          if (responseReceived) return
          responseReceived = true
          stopAsking()
          window.removeEventListener('jobtrackr-jd-response', handleJdResponse)
          // `score` rides along when the pill/popup already scored this posting
          // (older add-on builds send only the text).
          createJob(data.text || '', data.score || null)
        }
      }

      window.addEventListener('jobtrackr-jd-response', handleJdResponse)
      const stopAsking = ask('jobtrackr-jd-request', { jdKey })

      // Timeout fallback: if extension doesn't respond in 6 seconds, proceed without JD
      setTimeout(() => {
        stopAsking()
        if (!responseReceived) {
          window.removeEventListener('jobtrackr-jd-response', handleJdResponse)
          createJob('')
        }
      }, 6000)
    } else {
      // Use JD from URL param if no jdKey (backward compatibility)
      createJob(jdFromUrl)
    }

    function handleBatchImport(batchKey) {
      if (!batchKey) return
      let responseReceived = false

      const handleBatchResponse = (e) => {
        let data = {}
        try {
          data = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail
        } catch (err) {
          return
        }
        if (data.batchKey !== batchKey || responseReceived) return
        responseReceived = true
        stopAsking()
        window.removeEventListener('jobtrackr-batch-response', handleBatchResponse)
        importBatch(Array.isArray(data.jobs) ? data.jobs : [])
      }

      window.addEventListener('jobtrackr-batch-response', handleBatchResponse)
      const stopAsking = ask('jobtrackr-batch-request', { batchKey })

      // Timeout fallback: if the extension doesn't answer, just clear the URL.
      setTimeout(() => {
        stopAsking()
        if (!responseReceived) {
          window.removeEventListener('jobtrackr-batch-response', handleBatchResponse)
          window.history.replaceState({}, '', window.location.pathname)
        }
      }, 8000)

      function importBatch(jobs) {
        let added = 0
        let skipped = 0
        let filled = 0
        for (const j of jobs) {
          const c = (j.company || '').trim()
          const pos = (j.position || j.title || '').trim()
          if (!c && !pos) continue
          const existing = findDuplicate && findDuplicate(c, pos)
          if (existing) {
            if (backfillJd(existing, j.description || j.snippet)) filled++
            else skipped++
            continue
          }
          const job = {
            company: c,
            position: pos,
            url: j.url || '',
            status: j.status || 'todo',
            date: j.date || new Date().toISOString(),
            notes: '',
            jobDescription: j.description || j.snippet || '',
          }
          // Keep the listing-scan score the add-on already paid for (flagged
          // provisional: it only saw the card). useAutoScore leaves it alone
          // until a fuller JD changes the signature.
          addJob({ ...job, addedVia: 'extension', ...(scorePatchFromExtension(job, j.score) || {}) })
          added++
        }
        if (showToast) {
          const fill = filled ? ` · ${filled} description${filled > 1 ? 's' : ''} complétée${filled > 1 ? 's' : ''}` : ''
          if (added) {
            const dup = skipped ? ` · ${skipped} doublon${skipped > 1 ? 's' : ''} ignoré${skipped > 1 ? 's' : ''}` : ''
            showToast(`✅ ${added} offre${added > 1 ? 's' : ''} ajoutée${added > 1 ? 's' : ''} depuis l'extension${dup}${fill}`)
          } else if (filled) {
            showToast(`✅ ${filled} description${filled > 1 ? 's' : ''} de poste complétée${filled > 1 ? 's' : ''}`)
          } else if (skipped) {
            showToast(`ℹ️ ${skipped} offre${skipped > 1 ? 's' : ''} déjà dans SmartJobTracker`)
          }
        }
        window.history.replaceState({}, '', window.location.pathname)
      }
    }

    function createJob(jobDescription, extScore = null) {
      // Skip if this posting is already tracked — the extension import path
      // bypasses the Add-modal's duplicate check, so without this the same
      // posting imported twice would create a doublon.
      if (findDuplicate) {
        const existing = findDuplicate(company, position)
        if (existing) {
          if (backfillJd(existing, jobDescription)) {
            if (showToast) showToast(`✅ Description du poste ajoutée à ${company}`)
          } else if (showToast) showToast(`ℹ️ ${company} est déjà dans SmartJobTracker`)
          window.history.replaceState({}, '', window.location.pathname)
          return
        }
      }

      const job = {
        company,
        position,
        url: params.get('url') || '',
        status: params.get('status') || 'todo',
        // Keep the full ISO timestamp (with time) so a fresh import sorts to the
        // top among same-day rows. The "date" sort keys off the latest history
        // timestamp; a date-only value (midnight) would lose the tiebreak to any
        // Gmail entry imported earlier today that carries a real time-of-day.
        date: params.get('date') || new Date().toISOString(),
        notes: params.get('notes') || '',
        jobDescription: jobDescription, // store full JD for CV generator
      }

      // Carry the score the add-on's pill/popup already computed on this JD.
      addJob({ ...job, addedVia: 'extension', ...(scorePatchFromExtension(job, extScore) || {}) })
      if (showToast) showToast(`✅ ${company} importé depuis l'extension !`)
      window.history.replaceState({}, '', window.location.pathname)
    }
  }, [ready]) // eslint-disable-line
}
