import { describe, it, expect, vi, beforeEach } from 'vitest'

// No DNS in tests: the SSRF guard passes through, safeFetch is plain fetch.
vi.mock('./http.js', () => ({
  assertSafeUrl: async (u) => u,
  safeFetch: (u, init) => globalThis.fetch(u, init),
}))
const { fetchJd } = await import('./fetchJd.js')

const DESC = 'Product Manager B2B SaaS. Own the roadmap, run discovery, ship with engineering, track KPIs. '.repeat(3)
let routes
beforeEach(() => {
  routes = {}
  globalThis.fetch = vi.fn(async (url) => {
    const hit = routes[url]
    if (!hit) return { ok: false, status: 404, url, json: async () => ({}), text: async () => '' }
    return { ok: true, status: 200, url, json: async () => hit, text: async () => (typeof hit === 'string' ? hit : JSON.stringify(hit)) }
  })
})

describe('fetchJd — public ATS APIs', () => {
  it('Ashby: job board API, matched on the posting id', async () => {
    routes['https://api.ashbyhq.com/posting-api/job-board/lemlist'] = { jobs: [{ id: 'other', descriptionPlain: 'x' }, { id: 'abc-123', descriptionPlain: DESC }] }
    const r = await fetchJd('https://jobs.ashbyhq.com/lemlist/abc-123')
    expect(r).toMatchObject({ status: 200, body: { text: DESC.trim() } })
  })

  it('Greenhouse: escaped HTML content is decoded and stripped; embed for/token URLs too', async () => {
    routes['https://boards-api.greenhouse.io/v1/boards/acme/jobs/42'] = { content: `&lt;p&gt;${DESC}&lt;/p&gt;` }
    for (const url of ['https://job-boards.greenhouse.io/acme/jobs/42', 'https://boards.greenhouse.io/embed/job_app?for=acme&token=42']) {
      const r = await fetchJd(url)
      expect(r.status).toBe(200)
      expect(r.body.text).toBe(DESC.trim())
    }
  })

  it('Lever and Workable: description fields joined', async () => {
    routes['https://api.lever.co/v0/postings/acme/u-1'] = { descriptionPlain: DESC, lists: [{ text: 'Requirements', content: '<li>SQL</li>' }] }
    const lever = await fetchJd('https://jobs.lever.co/acme/u-1')
    expect(lever.body.text).toContain('Requirements\nSQL')
    routes['https://apply.workable.com/api/v1/accounts/acme/jobs/AB12'] = { description: `<p>${DESC}</p>`, requirements: '<p>Python</p>' }
    const wk = await fetchJd('https://apply.workable.com/acme/j/AB12/')
    expect(wk.body.text).toContain('Python')
  })

  it('ATS API miss falls back to the page scrape (JS shell stays 422)', async () => {
    routes['https://jobs.lever.co/acme/gone'] = '<div id="root">Please enable JavaScript</div>'
    expect((await fetchJd('https://jobs.lever.co/acme/gone')).body.code).toBe('JD_UNREADABLE')
  })
})

describe('fetchJd — JSON-LD JobPosting', () => {
  it('reads the description from an @graph JobPosting on an otherwise empty SPA page', async () => {
    const ld = { '@context': 'https://schema.org', '@graph': [{ '@type': 'Organization' }, { '@type': 'JobPosting', description: `<p>${DESC}</p>` }] }
    routes['https://agg.example/job/1'] = `<html><script type="application/ld+json">${JSON.stringify(ld)}</script><div id="root"></div></html>`
    const r = await fetchJd('https://agg.example/job/1')
    expect(r).toMatchObject({ status: 200, body: { text: DESC.trim() } })
  })
})
