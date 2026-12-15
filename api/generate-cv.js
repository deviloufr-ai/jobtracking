import { applyCors, getClientIp, rateLimit, enforceSharedKeyQuota } from './_lib/http.js'
import { resolveAiCredentials, missingKeyMessage } from './_lib/aiProvider.js'
import { runCvGeneration, GEN_MODEL, CV_CHARS, JD_CHARS } from './_lib/generateCv.js'

// The app's CV generator. The prompt / scoring / refine loop lives in _lib/generateCv.js
// (shared with the agent API's generate-cv action).
export default async function handler(req, res) {
  if (applyCors(req, res, 'POST, OPTIONS')) return
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return }

  const { ok, retryAfter } = rateLimit({ key: `generate-cv:${getClientIp(req)}`, limit: 20, windowMs: 60_000 })
  if (!ok) { res.setHeader('Retry-After', String(retryAfter)); res.status(429).json({ error: 'Too many requests. Please slow down.' }); return }

  const cred = resolveAiCredentials(req, GEN_MODEL)
  if (cred.missingKey) { res.status(401).json({ error: missingKeyMessage(cred) }); return }

  const { cvText, jobDescription } = req.body
  if (!cvText || !jobDescription || typeof cvText !== 'string' || typeof jobDescription !== 'string') {
    res.status(400).json({ error: 'cvText and jobDescription required' }); return
  }
  // Shared (free-trial) key: bound the prompt inputs so a tampered client can't
  // run up the owner's bill with a huge CV/JD. Own-key callers pay for their own
  // tokens and are left unclamped. Checked BEFORE the quota so a rejected request
  // doesn't burn a trial credit.
  if (cred.usesSharedKey && (cvText.length > CV_CHARS || jobDescription.length > JD_CHARS)) {
    res.status(413).json({ error: `Input too large for the free trial (CV max ${CV_CHARS} chars, job description max ${JD_CHARS} chars). Shorten it or add your own AI key in Settings.` }); return
  }
  // Every mode — including 'suggest' ("Points manquants") — counts against the
  // shared-key trial: it is a real AI call, and an unmetered mode would be a
  // free-trial bypass for anyone hitting it directly.
  if (cred.usesSharedKey) {
    const quota = await enforceSharedKeyQuota(req)
    if (!quota.ok) { res.status(402).json({ error: 'Free trial used up. Add your own AI key (Claude, Gemini or OpenAI) in Settings to keep using the AI features.', code: 'TRIAL_EXHAUSTED' }); return }
  }

  const out = await runCvGeneration(cred, req.body)
  res.status(out.status).json(out.body)
}
