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

describe('JTAgent agent-loop helpers', () => {
  const { pickSalary, isStuck, parseToolUse, buildAgentSystem, buildAgentMessages, AGENT_TOOLS } = globalThis.JTAgent
  const exp = { amount: 65000, currency: 'EUR', period: 'year' }

  it('pickSalary: compensation wins only when higher, same period and currency', () => {
    expect(pickSalary(exp, { base: 70000, basePeriod: 'year' }).amount).toBe(70000)
    expect(pickSalary(exp, { base: 60000 }).amount).toBe(65000)
    expect(pickSalary(exp, { base: 7000, basePeriod: 'month' }).amount).toBe(65000)
    expect(pickSalary(exp, { base: 90000, currency: 'USD' }).amount).toBe(65000)
    expect(pickSalary(exp, { baseMax: 80000 })).toEqual({ amount: 80000, currency: 'EUR', period: 'year' })
    expect(pickSalary(exp, null)).toEqual(exp)
  })

  it('pickSalary: no usable expectation → null', () => {
    expect(pickSalary(null, { baseMax: 80000 })).toBeNull()
    expect(pickSalary({ amount: '', currency: 'EUR', period: 'year' }, { base: 70000 })).toBeNull()
    expect(pickSalary({ amount: -5, period: 'year' }, null)).toBeNull()
    expect(pickSalary({ amount: NaN, period: 'year' }, null)).toBeNull()
  })

  it('isStuck: same name+id 3× in a row', () => {
    const c = { name: 'click', id: '0:3' }
    expect(isStuck([c, c, c])).toBe(true)
    expect(isStuck([c, c])).toBe(false)
    expect(isStuck([c, { name: 'type', id: '0:3' }, c])).toBe(false)
    expect(isStuck([{ name: 'click', id: '0:1' }, c, c, c])).toBe(true)
    expect(isStuck([{ name: 'wait' }, { name: 'wait' }, { name: 'wait' }])).toBe(false)
  })

  it('looksLikeSubmit: send-like buttons only', () => {
    const { looksLikeSubmit } = globalThis.JTAgent
    for (const label of ['Submit application', 'Envoyer ma candidature', 'Postuler', 'Apply now', 'Soumettre', 'Send'])
      expect(looksLikeSubmit({ role: 'button', label })).toBe(true)
    expect(looksLikeSubmit({ role: 'link', label: 'Postuler' })).toBe(false)
    expect(looksLikeSubmit({ role: 'button', label: 'Next' })).toBe(false)
    expect(looksLikeSubmit({ role: 'button' })).toBe(false)
    expect(looksLikeSubmit(null)).toBe(false)
  })

  it('countsAsSubmit: submit tool always; a send-like click only after a fill', () => {
    const { countsAsSubmit } = globalThis.JTAgent
    expect(countsAsSubmit({ viaSubmitTool: true, looksLikeSend: false, filledCount: 0 })).toBe(true)
    expect(countsAsSubmit({ viaSubmitTool: false, looksLikeSend: true, filledCount: 0 })).toBe(false) // opener "Postuler"
    expect(countsAsSubmit({ viaSubmitTool: false, looksLikeSend: true, filledCount: 2 })).toBe(true)
    expect(countsAsSubmit({ viaSubmitTool: false, looksLikeSend: false, filledCount: 5 })).toBe(false)
  })

  it('newTabAction: ignore blank, close once filled, else follow', () => {
    const { newTabAction } = globalThis.JTAgent
    expect(newTabAction('about:blank', 0)).toBe('ignore')
    expect(newTabAction('', 3)).toBe('ignore')
    expect(newTabAction('https://ats.example/apply', 0)).toBe('follow')
    expect(newTabAction('https://site.example/privacy', 1)).toBe('close')
  })

  it('isAppSender: app origin, top frame only', () => {
    const { isAppSender } = globalThis.JTAgent
    const base = 'https://www.smartjobtracker.com'
    expect(isAppSender({ frameId: 0, tab: { url: 'https://www.smartjobtracker.com/?add=1' } }, base)).toBe(true)
    expect(isAppSender({ frameId: 3, tab: { url: 'https://www.smartjobtracker.com/' } }, base)).toBe(false)
    expect(isAppSender({ frameId: 0, tab: { url: 'https://www.smartjobtracker.com.evil.io/' } }, base)).toBe(false)
    expect(isAppSender({ frameId: 0, tab: { url: 'https://evil.io/www.smartjobtracker.com' } }, base)).toBe(false)
    expect(isAppSender({ frameId: 0 }, base)).toBe(false)
    expect(isAppSender(null, base)).toBe(false)
    expect(isAppSender({ frameId: 0, tab: { url: 'http://localhost:5173/x' } }, 'http://localhost:5173')).toBe(true)
  })

  it('parseToolUse: first tool_use block', () => {
    expect(parseToolUse({ content: [{ type: 'text' }, { type: 'tool_use', name: 'click', input: { id: '0:3' } }] }))
      .toEqual({ name: 'click', input: { id: '0:3' } })
    expect(parseToolUse({ content: [{ type: 'text', text: 'hi' }] })).toBeNull()
    expect(parseToolUse(null)).toBeNull()
  })

  it('buildAgentSystem: rules, salary answer, letter, untrusted-page rule', () => {
    const s = buildAgentSystem(
      { company: 'Acme', position: 'PM', jobDescription: 'JD', salaryExpectation: exp, compensation: { base: 70000, basePeriod: 'year' }, letter: 'Dear Acme' },
      { name: 'Alex' }, 'CV TEXT')
    expect(s).toContain('prefer not to say')
    expect(s).toContain('70000')
    expect(s).toContain('Dear Acme')
    expect(s).toContain('CV TEXT')
    expect(s).toMatch(/untrusted/i)
    expect(s).toMatch(/password/i)
    expect(buildAgentSystem({ company: 'A' }, null, null)).toContain('missing_info')
  })

  it('a long open dropdown never crowds form controls or buttons out of the 150 cap', () => {
    const options = Array.from({ length: 250 }, (_, i) => ({ n: i, role: 'option', label: `Pays ${i}` }))
    const out = globalThis.JTAgent.serializeSnapshot([{ frameId: 0, elements: [...options, { n: 250, role: 'textbox', label: 'Téléphone' }, { n: 251, role: 'button', label: 'Suivant' }] }])
    expect(out).toContain('"Téléphone"')
    expect(out).toContain('"Suivant"')
    expect(out).toContain('[0:0] option "Pays 0"')
  })

  it('keeps step buttons when a long saved-CV list fills the cap (LinkedIn Easy Apply)', () => {
    const cvs = Array.from({ length: 85 }, (_, i) => [
      { n: i * 3, role: 'radio', label: `CV ${i}.pdf` },
      { n: i * 3 + 1, role: 'button', label: `PDF CV ${i}.pdf` },
      { n: i * 3 + 2, role: 'link', label: '' },
    ]).flat()
    const out = globalThis.JTAgent.serializeSnapshot([{ frameId: 0, elements: [...cvs, { n: 300, role: 'button', label: 'Retour' }, { n: 301, role: 'button', label: 'Suivant' }] }])
    expect(out).toContain('[0:301] button "Suivant"')
    expect(out).toContain('[0:300] button "Retour"')
  })

  it('AGENT_TOOLS declares every action', () => {
    expect(AGENT_TOOLS.map(t => t.name)).toEqual(['click', 'type', 'select', 'check', 'upload_cv', 'key', 'scroll', 'wait', 'submit', 'done', 'blocked'])
    expect(AGENT_TOOLS.find(t => t.name === 'blocked').input_schema.properties.reason.enum).toContain('cancelled')
  })

  it('buildAgentMessages: alternates user/assistant, pairs tool_result ids, keeps the last 6 steps', () => {
    const steps = Array.from({ length: 8 }, (_, i) => ({ toolUseId: `t${i}`, name: 'click', input: { id: `0:${i}` }, result: { ok: true } }))
    const m = buildAgentMessages(steps, 'SNAP')
    expect(m).toHaveLength(13) // intro + 6 × (assistant, user)
    m.forEach((msg, i) => expect(msg.role).toBe(i % 2 ? 'assistant' : 'user'))
    for (let i = 1; i < m.length; i += 2) {
      expect(m[i].content[0].type).toBe('tool_use')
      expect(m[i + 1].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: m[i].content[0].id })
    }
    expect(m[1].content[0].id).toBe('t2')
    expect(m[0].content[0].text).toContain('click 0:0')   // dropped steps summarised
    expect(JSON.stringify(m.at(-1))).toContain('SNAP')
    expect(JSON.stringify(m.slice(0, -1))).not.toContain('SNAP') // only the current snapshot
    const first = buildAgentMessages([], 'SNAP')
    expect(first).toHaveLength(1)
    expect(JSON.stringify(first)).toContain('SNAP')
  })
})
