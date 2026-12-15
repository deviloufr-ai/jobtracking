import { applyCors, getClientIp, rateLimit } from './_lib/http.js'
import { fetchJd } from './_lib/fetchJd.js'

// The scraping logic (LinkedIn guest fragment, JS-shell guard) lives in _lib/fetchJd.js.
export default async function handler(req, res) {
  if (applyCors(req, res, 'POST, OPTIONS')) return
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return }

  // SSRF-guarded, but still a server-side fetcher of user URLs — throttle per IP so
  // it can't be used as an unbounded URL-probing oracle (matches check-position.js).
  const { ok, retryAfter } = rateLimit({ key: `fetch-jd:${getClientIp(req)}`, limit: 30, windowMs: 60_000 })
  if (!ok) {
    res.setHeader('Retry-After', String(retryAfter))
    res.status(429).json({ error: 'Too many requests. Please slow down.' })
    return
  }

  const out = await fetchJd(req.body?.url)
  res.status(out.status).json(out.body)
}
