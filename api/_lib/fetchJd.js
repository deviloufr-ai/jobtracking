// URL → job-description text, shared by /api/fetch-jd (the app) and the agent API.
import { assertSafeUrl, safeFetch } from './http.js'

// A JavaScript-rendered SPA (Welcome to the Jungle, LinkedIn, many ATS portals)
// returns only a bootstrap shell to a plain server-side fetch — a "you need to
// enable JavaScript" notice, a cookie/consent wall, or a near-empty <div id=root>.
// That text is NOT the job posting. Feeding it downstream is actively harmful:
// Claude then refuses to write a CV/letter ("the description is just a JS error"),
// and that refusal gets stored as the result. Detect it here so every caller can
// fall back to the stored notes or prompt the user to paste the description.
function looksUnusable(text) {
  const t = (text || '').trim()
  // Too thin to be a real posting — a genuine JD yields far more after tag-strip.
  if (t.length < 120) return true
  const low = t.toLowerCase()
  const markers = [
    'enable javascript',
    'javascript to run this app',
    'please enable javascript',
    'activer javascript',
    'javascript est désactivé',
    'javascript is disabled',
    'requires javascript',
    'veuillez activer javascript',
  ]
  return markers.some(m => low.includes(m))
}

// Strip tags + decode the handful of entities we care about, collapse whitespace.
function cleanText(html) {
  return (html || '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'").replace(/&#x2F;/g, '/').replace(/&#\d+;/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s{3,}/g, '\n\n')
    .trim()
}

// ── LinkedIn share links ─────────────────────────────────────────────────────
// The LinkedIn app/website "Share" action produces a canonical job URL of the
// form https://www.linkedin.com/jobs/view/<jobId>/ (the numeric jobId is the
// only stable identifier). Collections/search pages instead carry the id as a
// ?currentJobId=<jobId> query param. A plain fetch of either only returns the JS
// shell (see looksUnusable above) — but LinkedIn exposes a public, auth-free,
// server-rendered fragment for each posting at /jobs-guest/jobs/api/jobPosting/
// <jobId>, which carries the title, company, location and description. We read
// that instead so a shared link becomes a real candidature.
function isLinkedInHost(host) {
  return /(^|\.)linkedin\.com$/i.test(host || '')
}

function linkedInJobId(rawUrl) {
  let u
  try { u = new URL(rawUrl) } catch { return null }
  if (!isLinkedInHost(u.hostname)) return null
  // /jobs/view/<id> or /jobs/view/<slug>-<id> (the slug ends in "-<digits>").
  const view = u.pathname.match(/\/jobs\/view\/(?:[^/]*-)?(\d{6,})/i)
  if (view) return view[1]
  // ?currentJobId=<id> on collections/search result pages.
  const cur = u.searchParams.get('currentJobId')
  if (cur && /^\d{6,}$/.test(cur)) return cur
  // Last resort: a long run of digits anywhere in the path.
  const tail = u.pathname.match(/(\d{8,})/)
  return tail ? tail[1] : null
}

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml',
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
}

// Grab the text inside the first element carrying `cls` on its class list. The
// \1 backref matches the same tag name, so it stops at that element's own close
// (fine for the non-nesting title/company/location nodes we target).
function textByClass(html, cls) {
  const re = new RegExp(`<([a-z0-9]+)[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/\\1>`, 'i')
  const m = html.match(re)
  return m ? cleanText(m[2]) : ''
}

// The description markup nests <div>/<ul>/<strong>, so a same-tag backref would
// truncate it. Slice from the markup node to the "show more" button that always
// follows it instead.
function descriptionFromGuest(html) {
  const start = html.search(/class="[^"]*show-more-less-html__markup/i)
  if (start === -1) return ''
  const open = html.indexOf('>', start)
  if (open === -1) return ''
  let body = html.slice(open + 1)
  const end = body.search(/show-more-less-html__button|<\/section>/i)
  if (end > 0) body = body.slice(0, end)
  return cleanText(body)
}

// og:title on a LinkedIn job page reads "<Company> hiring <Position> in <Location>".
function parseOgTitle(html) {
  const m = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
         || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)
  if (!m) return null
  const cleaned = cleanText(m[1]).replace(/\s*\|\s*LinkedIn\s*$/i, '')
  const hire = cleaned.match(/^(.*?)\s+hiring\s+(.*?)(?:\s+in\s+(.+))?$/i)
  if (hire) return { company: hire[1].trim(), position: hire[2].trim(), location: (hire[3] || '').trim() }
  return null
}

// Pull structured job fields out of LinkedIn guest/job HTML. Returns null when
// nothing recognisable is present (a login wall or a redesigned page).
function parseLinkedInHtml(html) {
  const position = textByClass(html, 'top-card-layout__title') || textByClass(html, 'topcard__title')
  const company  = textByClass(html, 'topcard__org-name-link') || textByClass(html, 'topcard__flavor--black-link')
  const location = textByClass(html, 'topcard__flavor--bullet')
  const description = descriptionFromGuest(html)
  if (company || position) {
    return { company, position, location, description }
  }
  // The guest fragment failed — fall back to the page's own og:title.
  return parseOgTitle(html)
}

// Fetch + parse the public guest fragment for a job id. Never throws — returns
// null on any failure so the caller can fall back to a generic scrape.
async function fetchLinkedInJob(jobId) {
  try {
    const res = await safeFetch(
      `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${jobId}`,
      { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(8000) },
    )
    if (!res.ok) return null
    const html = await res.text()
    return parseLinkedInHtml(html)
  } catch {
    return null
  }
}

// Build the { text, url, meta } response for a resolved LinkedIn posting.
function linkedInResponse(meta, url) {
  const parts = [meta.position, meta.company].filter(Boolean).join(' — ')
  const text = (meta.description && meta.description.length >= 40)
    ? meta.description.slice(0, 8000)
    : parts
  return {
    text,
    url,
    meta: {
      company: meta.company || '',
      position: meta.position || '',
      location: meta.location || '',
      source: 'linkedin',
    },
  }
}

// ATS / JSON-LD payloads carry HTML that is itself entity-escaped (Greenhouse `content`):
// the first pass decodes it into tags, the second strips them. Harmless on plain HTML.
const htmlToText = h => cleanText(cleanText(h))

// ── Public ATS posting APIs ─────────────────────────────────────────────────
// Ashby / Greenhouse / Lever / Workable pages are JS shells, but each exposes the
// posting as public JSON. Map the job URL to that API and its description fields.
function atsSource(rawUrl) {
  let u
  try { u = new URL(rawUrl) } catch { return null }
  const host = u.hostname.toLowerCase()
  const p = u.pathname.split('/').filter(Boolean)
  if (host === 'jobs.ashbyhq.com' && p.length >= 2) {
    return {
      api: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(p[0])}`,
      text: d => { const j = (d.jobs || []).find(x => x.id === p[1]); return j && (j.descriptionPlain || htmlToText(j.descriptionHtml)) },
    }
  }
  const gh = host.match(/^(?:job-boards|boards)(\.eu)?\.greenhouse\.io$/)
  if (gh) {
    const board = u.searchParams.get('for') || (p[1] === 'jobs' ? p[0] : null)
    const id = u.searchParams.get('token') || u.searchParams.get('gh_jid') || (p[1] === 'jobs' ? p[2] : null)
    if (board && /^\d+$/.test(id || '')) {
      return { api: `https://boards-api${gh[1] || ''}.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs/${id}`, text: d => htmlToText(d.content) }
    }
  }
  const lever = host.match(/^jobs(\.eu)?\.lever\.co$/)
  if (lever && p.length >= 2) {
    return {
      api: `https://api${lever[1] || ''}.lever.co/v0/postings/${encodeURIComponent(p[0])}/${encodeURIComponent(p[1])}`,
      text: d => [d.descriptionPlain, ...(d.lists || []).map(l => `${l.text}\n${htmlToText(l.content)}`), d.additionalPlain].filter(Boolean).join('\n\n'),
    }
  }
  if (host === 'apply.workable.com' && p[1] === 'j' && p[2]) {
    return {
      api: `https://apply.workable.com/api/v1/accounts/${encodeURIComponent(p[0])}/jobs/${encodeURIComponent(p[2])}`,
      text: d => [d.description, d.requirements, d.benefits].filter(Boolean).map(htmlToText).join('\n\n'),
    }
  }
  return null
}

// Never throws; null when the URL is not an ATS posting or the API gives nothing usable.
async function fetchAtsJd(url) {
  const src = atsSource(url)
  if (!src) return null
  try {
    const res = await safeFetch(src.api, { headers: { ...BROWSER_HEADERS, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    const text = (src.text(await res.json()) || '').trim()
    return looksUnusable(text) ? null : text.slice(0, 8000)
  } catch {
    return null
  }
}

// Career pages and aggregators often embed schema.org JobPosting JSON-LD, which
// cleanText would drop with the other <script> tags.
export function jsonLdDescription(html) {
  const blocks = (html || '').match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || []
  for (const b of blocks) {
    let data
    try { data = JSON.parse(b.replace(/^<script[^>]*>|<\/script>$/gi, '')) } catch { continue }
    const queue = [data]
    while (queue.length) {
      const n = queue.shift()
      if (Array.isArray(n)) { queue.push(...n); continue }
      if (!n || typeof n !== 'object') continue
      const types = [].concat(n['@type'] || [])
      if (types.includes('JobPosting') && typeof n.description === 'string') {
        const text = htmlToText(n.description)
        if (!looksUnusable(text)) return text.slice(0, 8000)
      }
      if (n['@graph']) queue.push(n['@graph'])
    }
  }
  return ''
}

// Never throws. Returns { status, body }: 200 { text, url, meta? } | 400 bad URL |
// 422 JD_UNREADABLE (JS shell / consent wall) | 500 fetch failure.
export async function fetchJd(url) {
  if (!url) return { status: 400, body: { error: 'URL required' } }

  // SSRF guard: validate the URL up-front so a bad scheme/host fails with 400.
  try {
    await assertSafeUrl(url)
  } catch (e) {
    return { status: 400, body: { error: e.message } }
  }

  // LinkedIn share link → read the public guest fragment for structured fields.
  const directId = linkedInJobId(url)
  if (directId) {
    const meta = await fetchLinkedInJob(directId)
    if (meta && (meta.company || meta.position)) return { status: 200, body: linkedInResponse(meta, url) }
  }

  const ats = await fetchAtsJd(url)
  if (ats) return { status: 200, body: { text: ats, url } }

  try {
    // safeFetch re-validates every redirect hop so the guard can't be bypassed
    // by a public URL redirecting into a private/metadata host. It also follows
    // link shorteners (e.g. lnkd.in), so response.url is the final destination.
    const response = await safeFetch(url, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(8000)
    })

    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const html = await response.text()
    const finalUrl = response.url || url

    // A shortener (lnkd.in) or a non-canonical LinkedIn link resolves to a job
    // page here — extract from its guest fragment, then from the page's own HTML.
    const resolvedId = directId || linkedInJobId(finalUrl)
    if (resolvedId || isLinkedInHost(new URL(finalUrl).hostname)) {
      const meta = (resolvedId ? await fetchLinkedInJob(resolvedId) : null) || parseLinkedInHtml(html)
      if (meta && (meta.company || meta.position)) return { status: 200, body: linkedInResponse(meta, finalUrl) }
    }

    const ld = jsonLdDescription(html)
    if (ld) return { status: 200, body: { text: ld, url: finalUrl } }

    // Extract text without Cheerio (pure regex - works on all job sites)
    const text = cleanText(html).slice(0, 8000) // limit tokens

    // The fetch can succeed (HTTP 200) yet yield only a JS-shell / consent wall.
    // Return 422 so callers treat it as "no JD available" instead of passing the
    // boilerplate to Claude — which would produce a refusal, not a CV/letter.
    if (looksUnusable(text)) {
      return {
        status: 422,
        body: {
          error: "Cette offre n'a pas pu être lue automatiquement (page dynamique). Collez la description du poste dans la fiche du poste.",
          code: 'JD_UNREADABLE',
        },
      }
    }

    return { status: 200, body: { text, url } }
  } catch (err) {
    return { status: 500, body: { error: `Impossible de récupérer l'offre : ${err.message}` } }
  }
}
