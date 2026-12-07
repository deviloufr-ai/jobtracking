import { describe, it, expect } from 'vitest'
import '../../jobtrackr-extension/agent-core.js'

const { upsertResult, ackResult, pendingResults, pruneExpired, RESULT_TTL_MS } = globalThis.JTAgent

describe('JTAgent result store', () => {
  it('upserts one entry per jobId, acks it away', () => {
    let s = upsertResult({}, { jobId: 'a', status: 'failed' }, 1000)
    s = upsertResult(s, { jobId: 'a', status: 'submitted' }, 2000)
    expect(Object.keys(s)).toEqual(['a'])
    expect(s.a).toMatchObject({ status: 'submitted', storedAt: 2000 })
    expect(pendingResults(s, 3000)).toHaveLength(1)
    s = ackResult(s, 'a')
    expect(pendingResults(s, 3000)).toEqual([])
  })

  it('keeps other jobs on ack and tolerates an empty store', () => {
    const s = ackResult(upsertResult(upsertResult({}, { jobId: 'a' }, 1), { jobId: 'b' }, 1), 'a')
    expect(Object.keys(s)).toEqual(['b'])
    expect(pendingResults(undefined)).toEqual([])
  })

  it('expires results older than 7 days', () => {
    const s = upsertResult(upsertResult({}, { jobId: 'old' }, 0), { jobId: 'new' }, RESULT_TTL_MS)
    expect(pendingResults(s, RESULT_TTL_MS + 1).map(r => r.jobId)).toEqual(['new'])
  })

  it('prunes entries stored 8 days ago (not pending, not duplicate, dropped on next upsert)', () => {
    const day = 24 * 3600 * 1000
    const now = 100 * day
    const s = { old: { jobId: 'old', storedAt: now - 8 * day } }
    expect(pendingResults(s, now)).toEqual([])
    expect(pruneExpired(s, now).old).toBeUndefined()
    expect(Object.keys(upsertResult(s, { jobId: 'n' }, now))).toEqual(['n'])
  })
})

describe('JTAgent serializeSnapshot', () => {
  const { serializeSnapshot } = globalThis.JTAgent
  const els = (k) => Array.from({ length: k }, (_, n) => ({ n, role: 'textbox', label: `Field ${n}`, type: 'text' }))

  it('caps elements at 150 total, formats ids, truncates text to 3000 per frame', () => {
    const out = serializeSnapshot([
      { frameId: 0, url: 'https://a.test/', elements: els(100), text: 'x'.repeat(5000) },
      { frameId: 7, url: 'https://b.test/', elements: els(100), text: 'y' },
    ])
    const lines = out.split('\n')
    expect(lines.filter(l => /^\[\d+:\d+\] /.test(l))).toHaveLength(150)
    expect(lines).toContain('[0:3] textbox "Field 3" type=text')
    expect(lines).toContain('[7:49] textbox "Field 49" type=text')
    expect(out).not.toContain('[7:50]')
    expect(out).toContain('x'.repeat(3000))
    expect(out).not.toContain('x'.repeat(3001))
  })

  it('ranks the cap across frames: an iframe form beats frame 0 links', () => {
    const links = Array.from({ length: 150 }, (_, n) => ({ n, role: 'link', label: `Nav ${n}`, type: 'a' }))
    const out = serializeSnapshot([
      { frameId: 0, url: 'https://co.test/', elements: links, text: '' },
      { frameId: 7, url: 'https://boards.greenhouse.io/embed', elements: els(5), text: '' },
    ])
    for (let n = 0; n < 5; n++) expect(out).toContain(`[7:${n}] textbox "Field ${n}" type=text`)
    expect(out.split('\n').filter(l => /^\[\d+:\d+\] /.test(l))).toHaveLength(150)
    expect(out).toContain('[0:144] link')
    expect(out).not.toContain('[0:145] link')
  })

  it('prints required, value and options only when present', () => {
    const out = serializeSnapshot([{ frameId: 2, url: 'u', text: '', elements: [
      { n: 0, role: 'select', label: 'Pays', type: 'select', required: true, value: 'France', options: ['France', 'Japon'] },
      { n: 1, role: 'password', label: 'Mot de passe', type: 'password' },
    ] }])
    expect(out).toContain('[2:0] select "Pays" type=select required value="France" options=["France","Japon"]')
    expect(out).toContain('[2:1] password "Mot de passe" type=password')
  })
})
