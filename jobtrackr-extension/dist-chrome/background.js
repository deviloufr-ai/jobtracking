// JobTrackr Background Script
// v1.3.2 — Fix icon disappearing + async listener
// Cross-browser: runs as a Firefox MV2 persistent page AND a Chrome MV3 service
// worker. `importScripts` only exists in the worker, so it loads the shim that
// defines `browser` from `chrome`; Firefox already has `browser` natively.
if (typeof importScripts === 'function') {
  try { importScripts('browser-polyfill.js') } catch (e) {}
  // Chrome only: Firefox MV2 doesn't list agent-core.js, so JTAgent stays undefined there.
  try { importScripts('agent-core.js') } catch (e) {}
}

const DEFAULT_APP_URL = 'https://www.smartjobtracker.com'

// One-time cleanup: drop any legacy app-URL override saved by older versions so
// the current default (smartjobtracker.com) applies everywhere.
browser.storage.local.get('appUrl').then(({ appUrl }) => {
  if (appUrl && appUrl.includes('jobtracking-three')) browser.storage.local.remove('appUrl')
}).catch(() => {})
const CLAUDE_MODEL = 'claude-haiku-4-5-20251001'

// MV2 calls it browserAction, MV3 calls it action.
const action = browser.action || browser.browserAction

// Re-set icon on startup — Firefox MV2 persistent background can lose it
action.setIcon({ path: { 48: 'icons/icon48.png' } })
action.setTitle({ title: 'JobTrackr' })

// ─── Context menu for auto-generation ────────────────────────────────────────
// Created in onInstalled: a Chrome MV3 service worker re-runs top-level code on
// every wake, and contextMenus.create throws on a duplicate id. onInstalled
// fires once per install/update in both engines.
//
// Firefox for Android has no contextMenus API (browser.contextMenus is
// undefined), so guard every use. Losing it costs nothing functionally on
// mobile: the popup's Autofill button runs the same AUTO_GENERATE_ALL flow.
if (browser.contextMenus) {
  const createContextMenu = () => {
    try {
      browser.contextMenus.create({
        id: 'jobtrackr-autofill',
        title: '✦ Autofill - Générer et injecter',
        contexts: ['page', 'link', 'editable']
      })
    } catch (e) {
      // Duplicate id (menu already exists) — ignore.
    }
  }
  // onInstalled covers first install/update (and Chrome persists the menu
  // after); onStartup recreates it on browser restart, which Firefox MV2 needs
  // because its session-scoped menus are cleared each start.
  browser.runtime.onInstalled.addListener(createContextMenu)
  browser.runtime.onStartup.addListener(createContextMenu)

  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'jobtrackr-autofill') {
      browser.tabs.sendMessage(tab.id, { type: 'AUTO_GENERATE_ALL' }).catch(() => {})
    }
  })
}

const DEFAULT_PROFILE = {
  name: '',
  email: '',
  phone: '',
  linkedin: '',
  title: '',
  experience: '',
  skills: [],
  languages: '',
  education: '',
  ai_experience: '',
  recent_project: '',
  motivation: '',
  motivation_default: ''
}

// Profil "vide" = aucun champ de fond rempli (les identités seules ne suffisent pas).
function isProfileEmpty(p) {
  if (!p) return true
  const meaningful = ['title', 'experience', 'education', 'ai_experience', 'recent_project', 'motivation']
  const hasText = meaningful.some(k => (p[k] || '').toString().trim().length > 0)
  const hasSkills = Array.isArray(p.skills) ? p.skills.length > 0 : !!(p.skills || '').toString().trim()
  return !hasText && !hasSkills
}

// ─── Listener messages ────────────────────────────────────────────────────────
// IMPORTANT Firefox MV2 : NE PAS retourner une Promise depuis onMessage.
// Ça cause "Promised response from onMessage listener went out of scope"
// quand le background event page s'endort entre deux microtasks.
// Fix : callback sendResponse + "return true" pour signaler une réponse async.
browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  if (msg.type === 'AUTOFILL_REQUEST') {
    handleAutofill(msg)
      .then(result => {
        try { sendResponse(result) } catch (e) {} // Ignore if listener went out of scope
      })
      .catch(err => {
        try { sendResponse({ error: err.message }) } catch (e) {}
      })
    return true  // <-- keepAlive Firefox
  }

  // ─── Auto-apply bridge (app → content → here) ───
  if (msg.type === 'AUTO_APPLY') {
    if (!globalThis.JTAgent) { sendResponse({ accepted: false, reason: 'unsupported' }); return false }
    const jobId = msg.request?.jobId
    if (!jobId) { sendResponse({ accepted: false, reason: 'invalid' }); return false }
    ;(async () => {
      if (!(await fromApp(sender))) return sendResponse({ accepted: false, reason: 'forbidden' })
      const { autoApplyResults } = await browser.storage.local.get('autoApplyResults')
      if (applyRunning.has(jobId) || globalThis.JTAgent.pruneExpired(autoApplyResults)[jobId]) return sendResponse({ accepted: false, reason: 'duplicate' })
      applyRunning.add(jobId)
      sendResponse({ accepted: true })
      try { await runAutoApply(msg.request) }
      catch { await emitApplyResult({ jobId, status: 'failed', reason: 'error' }) }
      finally { applyRunning.delete(jobId) }
    })()
    return true
  }

  // The app's server can't read some postings (LinkedIn 429s it): read the page in a
  // background tab instead, with the user's own session. App origin only.
  if (msg.type === 'READ_JOB') {
    if (!globalThis.JTAgent) { sendResponse({ error: 'unsupported' }); return false }
    ;(async () => {
      if (!(await fromApp(sender))) return sendResponse({ error: 'forbidden' })
      if (!/^https?:\/\//i.test(msg.url || '')) return sendResponse({ error: 'invalid' })
      let tabId
      try {
        tabId = (await chrome.tabs.create({ url: msg.url, active: false })).id
        await settleTab(tabId, 30000, 0)
        await sleep(1500) // SPA postings render after load
        const info = await frameMsg(tabId, 0, { type: 'GET_JOB_INFO' }, 20000)
        sendResponse({ description: info?.description || '', company: info?.company || '', position: info?.position || '' })
      } catch (err) {
        sendResponse({ error: err?.message || 'failed' })
      } finally {
        if (tabId) chrome.tabs.remove(tabId).catch(() => {})
      }
    })()
    return true
  }

  if (msg.type === 'GET_APPLY_RESULTS') {
    if (!globalThis.JTAgent) { sendResponse({ results: [] }); return false }
    ;(async () => {
      if (!(await fromApp(sender))) return sendResponse({ results: [] })
      const { autoApplyResults } = await browser.storage.local.get('autoApplyResults')
      sendResponse({ results: globalThis.JTAgent.pendingResults(autoApplyResults) })
    })().catch(() => sendResponse({ results: [] }))
    return true
  }

  if (msg.type === 'ACK_APPLY_RESULT') {
    if (!globalThis.JTAgent) { sendResponse({ ok: false }); return false }
    ;(async () => {
      if (!(await fromApp(sender))) return sendResponse({ ok: false })
      const { autoApplyResults } = await browser.storage.local.get('autoApplyResults')
      await browser.storage.local.set({ autoApplyResults: globalThis.JTAgent.ackResult(autoApplyResults, msg.jobId) })
      sendResponse({ ok: true })
    })().catch(() => sendResponse({ ok: false }))
    return true
  }

  if (msg.type === 'GET_APP_URL') {
    browser.storage.local.get('appUrl').then(data => {
      sendResponse({ appUrl: data.appUrl || DEFAULT_APP_URL })
    })
    return true
  }

  // Open the app at `url`, reusing an already-open JobTrackr tab if there is one.
  if (msg.type === 'OPEN_APP_TAB') {
    openOrFocusAppTab(msg.url)
      .then(() => sendResponse({ ok: true }))
      .catch(err => sendResponse({ ok: false, error: err.message }))
    return true
  }

  if (msg.type === 'GET_PROFILE') {
    browser.storage.local.get('profile').then(data => {
      sendResponse({ profile: data.profile || DEFAULT_PROFILE })
    })
    return true
  }

  if (msg.type === 'SAVE_PROFILE') {
    browser.storage.local.set({ profile: msg.profile }).then(() => {
      sendResponse({ success: true })
    })
    return true
  }

  // ── Sync from JobTrackr app ──
  if (msg.type === 'SYNC_FROM_APP') {
    syncFromApp()
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ error: err.message }))
    return true
  }

  // ── JD persistence ──
  if (msg.type === 'SAVE_JD') {
    browser.storage.local.set({ [msg.key]: msg.text })
      .then(() => cleanupOldJDs())
      .then(() => sendResponse({ ok: true }))
    return true
  }
  if (msg.type === 'LOAD_JD') {
    browser.storage.local.get(msg.key).then(data => {
      // Stored as a plain string (older builds / SAVE_JD) or as { text, score }
      // when the pill/popup already scored the posting — the app keeps that
      // score instead of paying for a second one.
      const v = data[msg.key]
      if (v && typeof v === 'object') sendResponse({ text: v.text || '', score: v.score || null })
      else sendResponse({ text: v || '', score: null })
    })
    return true
  }

  // ── CV↔job match score (for the on-page floating pill) ──
  // The content script asks us to score the current job against the synced CV.
  // We do it here (not in the content script) so the pill can appear without the
  // popup being open, and so the Claude key + JD fallback live in one place. The
  // cache key matches popup.js exactly, so a score computed by either side is
  // reused by the other with no second Claude call.
  if (msg.type === 'COMPUTE_SCORE') {
    computeMatchScore(msg)
      .then(result => { try { sendResponse(result) } catch (e) {} })
      .catch(err => { try { sendResponse({ error: err.message }) } catch (e) {} })
    return true
  }

  // ── Add the job to JobTrackr (from the pill's "Ajouter" button) ──
  if (msg.type === 'ADD_JOB') {
    addJobToTracker(msg.job)
      .then(() => sendResponse({ ok: true }))
      .catch(err => sendResponse({ ok: false, error: err.message }))
    return true
  }

  // ── Is the current page already tracked in JobTrackr? (for the score pill) ──
  // Answers from the cached applied-jobs list, opportunistically refreshed from
  // an open JobTrackr tab so it reflects the user's real list.
  if (msg.type === 'CHECK_APPLIED') {
    checkApplied(msg)
      .then(result => { try { sendResponse(result) } catch (e) {} })
      .catch(() => { try { sendResponse({ applied: false }) } catch (e) {} })
    return true
  }

  // ── Remember a job the extension just added, so the pill flags it instantly
  // without waiting for the next sync/app-tab read. ──
  if (msg.type === 'RECORD_APPLIED') {
    recordAppliedJob(msg.job)
      .then(() => sendResponse({ ok: true }))
      .catch(err => sendResponse({ ok: false, error: err.message }))
    return true
  }

  // ── Batch-score a listing page's cards against the synced CV (one Claude call) ──
  if (msg.type === 'SCAN_SCORE') {
    scanScoreCards(msg)
      .then(result => { try { sendResponse(result) } catch (e) {} })
      .catch(err => { try { sendResponse({ error: err.message }) } catch (e) {} })
    return true
  }

  // ── Batch-add the offers selected in the listing-scan panel ──
  if (msg.type === 'ADD_JOB_BATCH') {
    addJobBatch(msg.jobs)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ ok: false, error: err.message }))
    return true
  }

  // ── Hand the app the selected-jobs array for a batchKey (batch import bridge) ──
  if (msg.type === 'LOAD_BATCH') {
    browser.storage.local.get(msg.key).then(data => {
      const jobs = Array.isArray(data[msg.key]) ? data[msg.key] : []
      sendResponse({ jobs })
    })
    return true
  }

})

// ─── Cleanup stale JD entries ────────────────────────────────────────────────
// Each import writes a `jd-<timestamp>` key into storage.local that was never
// removed, growing unbounded. Sweep entries older than 7 days on each save.
async function cleanupOldJDs() {
  try {
    const all = await browser.storage.local.get(null)
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
    const stale = Object.keys(all).filter(k => {
      const m = /^jd-(\d+)$/.exec(k)
      return m && Number(m[1]) < cutoff
    })
    if (stale.length) await browser.storage.local.remove(stale)
  } catch (e) {
    // Non-critical — ignore cleanup failures
  }
}

// ─── Auto-apply: result store + app-tab messaging ────────────────────────────
// Only the app's top frame may start runs or read/ack results (content.js runs on every page).
const fromApp = async (sender) => globalThis.JTAgent.isAppSender(sender, (await browser.storage.local.get('appUrl')).appUrl || DEFAULT_APP_URL)

const applyRunning = new Set() // jobIds in flight in this worker (lost on worker restart; the store covers finished ones)

// Send to EVERY open app tab (the app may be open twice); tabs without the content script just throw.
async function sendToAppTabs(message) {
  const { appUrl } = await browser.storage.local.get('appUrl')
  const base = appUrl || DEFAULT_APP_URL
  const tabs = await browser.tabs.query({})
  await Promise.all(tabs.filter(t => t.url && t.url.startsWith(base))
    .map(t => browser.tabs.sendMessage(t.id, message).catch(() => {})))
}

// Persist first (survives a closed app), then push; deleted only on ACK_APPLY_RESULT.
async function emitApplyResult(result) {
  const { autoApplyResults } = await browser.storage.local.get('autoApplyResults')
  await browser.storage.local.set({ autoApplyResults: globalThis.JTAgent.upsertResult(autoApplyResults, result) })
  await sendToAppTabs({ type: 'APPLY_RESULT', result })
}

// ─── Auto-apply agent loop (Chrome only: chrome.debugger / webNavigation / scripting) ───
// snapshot all frames → Claude picks ONE tool → execute (trusted CDP input) → repeat.
const AGENT_MAX_STEPS = 100 // a Workday form (several pages) takes 60+ actions
const AGENT_MAX_MS = 12 * 60 * 1000
const SUBMIT_COUNTDOWN_S = 10
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => { throw new Error('timeout') })])

// Short idle, then wait out any navigation the action started.
async function settleTab(tabId, maxMs = 15000, idleMs = 800) {
  await sleep(idleMs)
  await new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(onUpdated); resolve() }
    const onUpdated = (id, info) => { if (id === tabId && info.status === 'complete') finish() }
    const timer = setTimeout(finish, maxMs)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.get(tabId).then(t => { if (t.status === 'complete') finish() }, finish)
  })
}

const frameMsg = (tabId, frameId, msg, ms = 5000) => withTimeout(chrome.tabs.sendMessage(tabId, msg, { frameId }), ms)

// Every frame that answers AGENT_SNAPSHOT (frames without our content script are skipped).
async function snapshotFrames(tabId) {
  const all = (await chrome.webNavigation.getAllFrames({ tabId })) || []
  const snaps = await Promise.all(all.map(f => frameMsg(tabId, f.frameId, { type: 'AGENT_SNAPSHOT' })
    .then(s => s && Array.isArray(s.elements) ? { frameId: f.frameId, parentFrameId: f.parentFrameId, url: s.url, elements: s.elements, text: s.text } : null)
    .catch(() => null)))
  return snaps.filter(Boolean).sort((a, b) => a.frameId - b.frameId)
}

// Iframe offset: the child frame posts a token to its parent; the parent's isolated world
// finds the <iframe> whose contentWindow is event.source (works cross-origin) and returns its
// content-box rect, scrolling the parent first if the target point would be off-screen.
async function iframeOffset(tabId, frameId, parentFrameId, localY) {
  const token = `jt${Math.random().toString(36).slice(2)}`
  const run = (fid, func, args) => withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds: [fid] }, func, args }), 5000).then(r => r?.[0]?.result)
  await run(parentFrameId, (tok) => {
    const probes = (globalThis.__jtFrameProbe ||= {})
    const onMsg = (e) => {
      if (e.data?.__jtProbe !== tok) return
      probes[tok] = [...document.querySelectorAll('iframe, frame')].find(f => f.contentWindow === e.source) || null
      removeEventListener('message', onMsg)
    }
    addEventListener('message', onMsg)
  }, [token])
  await run(frameId, (tok) => { parent.postMessage({ __jtProbe: tok }, '*') }, [token])
  return run(parentFrameId, async (tok, y) => {
    const probes = globalThis.__jtFrameProbe || {}
    for (let i = 0; i < 20 && !(tok in probes); i++) await new Promise(r => setTimeout(r, 50))
    const el = probes[tok]; delete probes[tok]
    if (!el) return null
    const box = () => { const r = el.getBoundingClientRect(); return { x: r.x + el.clientLeft, y: r.y + el.clientTop } }
    let b = box()
    if (b.y + y < 0 || b.y + y > innerHeight) { scrollBy(0, b.y + y - innerHeight / 2); b = box() }
    return b
  }, [token, localY])
}

// Local frame point → top-level viewport point (walks up nested iframes; ancestors come from
// webNavigation, not the snapshot, since an ancestor without our content script still has an offset).
async function toViewport(tabId, frameId, point) {
  const byId = new Map(((await chrome.webNavigation.getAllFrames({ tabId })) || []).map(f => [f.frameId, f]))
  let p = point
  for (let f = byId.get(frameId); f && f.parentFrameId >= 0; f = byId.get(f.parentFrameId)) {
    const o = await iframeOffset(tabId, f.frameId, f.parentFrameId, p.y)
    if (!o) throw new Error('iframe offset unavailable')
    p = { x: p.x + o.x, y: p.y + o.y }
  }
  return p
}

// Bounded: a hung CDP call must not outlive the run's deadline.
const cdp = (tabId, method, params) => withTimeout(chrome.debugger.sendCommand({ tabId }, method, params), 10000)

// Trusted click at the element centre. AGENT_RECT scrolls it into view first (snapshot rects are stale).
async function cdpClick(tabId, frameId, n) {
  const r = await frameMsg(tabId, frameId, { type: 'AGENT_RECT', n })
  if (!r?.rect) return { ok: false, error: r?.error || 'no rect' }
  const p = await toViewport(tabId, frameId, { x: r.rect.x + r.rect.width / 2, y: r.rect.y + r.rect.height / 2 })
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y })
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 })
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 })
  return { ok: true }
}

// Countdown overlay in the top frame, driven from here (a hidden tab's timers are throttled).
// true = go; false = Annuler clicked or the overlay vanished (fail safe: no send).
async function submitCountdown(tabId, company) {
  const run = (func, args = []) => withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func, args }), 5000).then(r => r?.[0]?.result)
  await run((label) => {
    document.getElementById('jt-agent-countdown')?.remove()
    globalThis.__jtSubmitCancel = false
    const box = document.createElement('div')
    box.id = 'jt-agent-countdown' // jt- prefix: the agent snapshot ignores it
    box.setAttribute('role', 'alertdialog')
    box.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;background:#111827;color:#fff;font:14px/1.4 system-ui,sans-serif;padding:12px 16px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.3);display:flex;gap:12px;align-items:center'
    const text = document.createElement('span')
    text.id = 'jt-agent-countdown-text'
    text.textContent = label
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = 'Annuler'
    btn.style.cssText = 'background:#fff;color:#111827;border:0;border-radius:6px;padding:6px 12px;font-weight:600;cursor:pointer'
    btn.addEventListener('click', () => { globalThis.__jtSubmitCancel = true; box.remove() })
    box.append(text, btn)
    document.documentElement.appendChild(box)
  }, [`SmartJobTracker : envoi de la candidature${company ? ` (${company})` : ''} dans ${SUBMIT_COUNTDOWN_S} s`])
  for (let s = SUBMIT_COUNTDOWN_S - 1; s >= 0; s--) {
    await sleep(1000)
    const state = await run((left) => {
      if (globalThis.__jtSubmitCancel) return 'cancel'
      const t = document.getElementById('jt-agent-countdown-text')
      if (!t) return 'gone'
      t.textContent = t.textContent.replace(/\d+ s$/, `${left} s`)
      if (left === 0) document.getElementById('jt-agent-countdown').remove()
      return 'ok'
    }, [s]).catch(() => 'gone')
    if (state !== 'ok') return false
  }
  return true
}

// Stuck / blocked: bring the tab forward and let the user fix the page, then resume.
// 'continue' | 'abort' | 'timeout'. The overlay is re-injected after a navigation the user makes.
// Total pause budget is capped so the run ends before the app's 15-min stale-claim rule.
const AGENT_MAX_PAUSE_MS = 10 * 60 * 1000
async function waitForUser(tabId, label, maxMs) {
  const run = (func, args = []) => withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func, args }), 5000).then(r => r?.[0]?.result)
  const show = () => run((text) => {
    if (globalThis.__jtUserChoice) return globalThis.__jtUserChoice
    if (document.getElementById('jt-agent-pause')) return 'wait'
    const box = document.createElement('div')
    box.id = 'jt-agent-pause' // jt- prefix: the agent snapshot ignores it
    box.setAttribute('role', 'alertdialog')
    box.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;max-width:380px;background:#111827;color:#fff;font:14px/1.4 system-ui,sans-serif;padding:12px 16px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.3);display:flex;flex-direction:column;gap:10px'
    const msg = document.createElement('span')
    msg.textContent = text
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end'
    const mk = (label, choice, primary) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = label
      b.style.cssText = `border:0;border-radius:6px;padding:6px 12px;font-weight:600;cursor:pointer;${primary ? 'background:#2563eb;color:#fff' : 'background:#fff;color:#111827'}`
      b.addEventListener('click', () => { globalThis.__jtUserChoice = choice; box.remove() })
      return b
    }
    row.append(mk('Abandonner', 'abort'), mk('Continuer', 'continue', true))
    box.append(msg, row)
    document.documentElement.appendChild(box)
    return 'wait'
  }, [label]).catch(() => 'wait') // mid-navigation: retry next tick
  await run(() => { delete globalThis.__jtUserChoice }).catch(() => {})
  const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null)
  if (tab) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {})
  // Windows/OS notification that stays until clicked: the tab alone is easy to miss in another window.
  const nid = `jt-pause-${tabId}`
  const onClick = (id) => {
    if (id !== nid) return
    chrome.tabs.update(tabId, { active: true }).then(t => chrome.windows.update(t.windowId, { focused: true })).catch(() => {})
  }
  chrome.notifications.onClicked.addListener(onClick)
  try {
    chrome.notifications.create(nid, { type: 'basic', iconUrl: 'icon48.png', title: 'SmartJobTracker — j’ai besoin de vous', message: label.replace(/^SmartJobTracker : /, ''), requireInteraction: true, priority: 2 }, () => void chrome.runtime.lastError)
  } catch {}
  try {
    const end = Date.now() + maxMs
    while (Date.now() < end) {
      const state = await show()
      if (state === 'continue' || state === 'abort') return state
      await sleep(1000)
    }
    await run(() => document.getElementById('jt-agent-pause')?.remove()).catch(() => {})
    return 'timeout'
  } finally {
    chrome.notifications.onClicked.removeListener(onClick)
    chrome.notifications.clear(nid, () => void chrome.runtime.lastError)
  }
}

// Runs one tool call. Returns the tool_result payload ({ ok, error?, submitted? }),
// { cancelled: true } (Annuler) or { timeout: true } (no time left for the countdown).
async function executeAgentAction(tabId, frames, call, request, apiKey, deadline, filledCount) {
  const { name, input } = call
  if (name === 'wait') { await sleep(Math.min(5, Math.max(0, Number(input.seconds) || 1)) * 1000); return { ok: true } }
  if (name === 'key') {
    const K = { Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38, Backspace: 8 }
    const code = K[input.key]
    if (!code) return { ok: false, error: `unsupported key ${input.key}` }
    const ev = { key: input.key, code: input.key, windowsVirtualKeyCode: code, ...(input.key === 'Enter' && { text: '\r' }) }
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ev })
    if (ev.text) await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'char', ...ev })
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...ev })
    return { ok: true }
  }
  if (name === 'scroll') return frameMsg(tabId, 0, { type: 'AGENT_ACT', action: 'scroll', value: input.direction === 'up' ? 'up' : 'down' })
  const m = /^(\d+):(\d+)$/.exec(String(input.id || ''))
  const frame = m && frames.find(f => f.frameId === Number(m[1]))
  const el = frame && frame.elements.find(e => e.n === Number(m[2]))
  if (!el) return { ok: false, error: `unknown element id ${input.id}` }
  const frameId = frame.frameId, n = el.n
  // A trusted click on a native <select> opens Chrome's own popup: invisible to the snapshot (so the model
  // clicks again) and it eats the next click (LinkedIn Easy Apply "Email address" / "Code pays").
  if (el.role === 'select' && (name === 'click' || name === 'type')) {
    return { ok: false, error: `refused: ${input.id} is a dropdown${el.value ? ` already set to "${el.value}"` : ''}. Use the select tool with one of its options to change it, or leave it and move on (e.g. click Next/Suivant).` }
  }
  // A click on a send-like button gets the same countdown as submit (the model may not use submit),
  // but only counts as sent per countsAsSubmit (an opener "Postuler" before any fill does not).
  const looksLikeSend = name === 'click' && globalThis.JTAgent.looksLikeSubmit(el)
  if (name === 'submit' || looksLikeSend) {
    if (Date.now() + SUBMIT_COUNTDOWN_S * 1000 > deadline) return { timeout: true }
    if (!(await submitCountdown(tabId, request.company))) return { cancelled: true }
    const out = await cdpClick(tabId, frameId, n)
    const sent = globalThis.JTAgent.countsAsSubmit({ viaSubmitTool: name === 'submit', looksLikeSend, filledCount })
    return out.ok && sent ? { ...out, submitted: true } : out
  }
  switch (name) {
    case 'click': return cdpClick(tabId, frameId, n)
    case 'type': {
      const text = String(input.text ?? '')
      if (el.role === 'password') return { ok: false, error: 'refused: never type into a password field' }
      if (apiKey && text.includes(apiKey)) return { ok: false, error: 'refused: secret' }
      const clicked = await cdpClick(tabId, frameId, n)
      if (!clicked.ok) return clicked
      await sleep(100)
      // Select the existing value so insertText replaces it.
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] })
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
      await cdp(tabId, 'Input.insertText', { text })
      return { ok: true }
    }
    case 'select': return frameMsg(tabId, frameId, { type: 'AGENT_ACT', action: 'select', n, value: String(input.option ?? '') })
    case 'check': return frameMsg(tabId, frameId, { type: 'AGENT_ACT', action: 'check', n, value: input.value ? 'yes' : 'no' })
    case 'upload_cv': return frameMsg(tabId, frameId, { type: 'AGENT_ACT', action: 'upload_cv', n, value: request.cv?.dataUrl, fileName: request.cv?.name }, 15000)
  }
  return { ok: false, error: `unknown tool ${name}` }
}

const clip = (s, n = 300) => String(s || '').slice(0, n)

async function runAutoApply(request) {
  const { jobId, company } = request
  const JT = globalThis.JTAgent
  let deadline = Date.now() + AGENT_MAX_MS // the 12 min include tab load and every step (pauses for the user extend it)
  let result = null, tabId = null, attached = false, userDetached = false, tabClosed = false, submitted = false, stepCount = 0, filled = 0, pausedMs = 0, prevSig = null, stepCap = AGENT_MAX_STEPS
  // Keeps the MV3 worker alive, but never long past the deadline (a hang must not pin it forever).
  const keepalive = setInterval(() => { if (Date.now() < deadline + 60000) chrome.runtime.getPlatformInfo(() => {}) }, 20000)
  const onDetach = (src, reason) => { if (src.tabId === tabId) { attached = false; if (reason === 'canceled_by_user') userDetached = true } }
  const onRemoved = (id) => { if (id === tabId) tabClosed = true }
  // A target=_blank "Postuler" opens an undebugged tab: close it and follow its URL in the agent tab —
  // unless a field is already filled (e.g. a privacy link in a consent label): then just close it.
  const onNewTarget = (d) => {
    if (d.sourceTabId !== tabId || d.tabId === tabId) return
    const act = JT.newTabAction(d.url, filled)
    if (act === 'ignore') return
    chrome.tabs.remove(d.tabId).catch(() => {})
    if (act === 'follow') chrome.tabs.update(tabId, { url: d.url }).catch(() => {})
  }
  const stopped = () => userDetached ? { status: 'blocked', reason: 'cancelled', details: 'debugger detached' }
    : tabClosed ? { status: 'failed', reason: 'tab_closed' } : null
  chrome.debugger.onDetach.addListener(onDetach)
  chrome.tabs.onRemoved.addListener(onRemoved)
  chrome.webNavigation.onCreatedNavigationTarget.addListener(onNewTarget)
  try {
    const { apiKey, profile, cvText } = await browser.storage.local.get(['apiKey', 'profile', 'cvText'])
    if (!apiKey) { result = { status: 'failed', reason: 'no_key' }; return } // own key only, never the shared trial
    if (!request.url) { result = { status: 'failed', reason: 'no_url' }; return }
    tabId = (await chrome.tabs.create({ url: request.url, active: false })).id
    await settleTab(tabId, 30000, 0)
    await withTimeout(chrome.debugger.attach({ tabId }, '1.3'), 10000)
    attached = true
    // Background tabs may otherwise drop synthetic input.
    await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})

    const system = JT.buildAgentSystem(request, profile, cvText)
    const steps = []   // { toolUseId, name, input, result } — the model's memory
    const actions = [] // { name, id } — stuck detection
    // Each model call is bounded by the time left, so a step overruns the deadline by at most its action.
    const ask = (messages) => {
      const left = deadline - Date.now()
      if (left < 2000) return Promise.reject(new Error('deadline'))
      return callClaudeAPI(messages, 1024, Math.min(45000, left), { system, tools: JT.AGENT_TOOLS, tool_choice: { type: 'any' } })
    }
    for (let step = 1; ; step++) {
      if (!attached || tabClosed) { result = stopped() || { status: 'failed', reason: 'debugger_detached' }; break } // e.g. DevTools took over
      if (step > stepCap) {
        // Out of steps: hand over instead of failing — Continuer grants 20 more.
        const budget = AGENT_MAX_PAUSE_MS - pausedMs
        if (budget < 30000) { result = { status: 'failed', reason: 'max_steps' }; break }
        sendToAppTabs({ type: 'APPLY_PROGRESS', progress: { jobId, step, action: 'pause' } }).catch(() => {})
        const t0 = Date.now()
        const choice = await waitForUser(tabId, `SmartJobTracker : j’ai fait ${stepCap} actions sans finir. Terminez à la main (puis Abandonner), ou cliquez Continuer pour que je poursuive.`, budget)
        pausedMs += Date.now() - t0
        deadline += Date.now() - t0
        if (stopped()) { result = stopped(); break }
        if (choice !== 'continue') { result = choice === 'abort' ? { status: 'blocked', reason: 'cancelled', details: 'max_steps' } : { status: 'failed', reason: 'max_steps' }; break }
        stepCap += 20
        actions.length = 0
        await settleTab(tabId)
      }
      if (Date.now() > deadline) { result = { status: 'failed', reason: 'timeout' }; break }
      stepCount = step
      const frames = await snapshotFrames(tabId)
      // Same page as before the last action → tell the model, so it changes approach instead of repeating.
      const sig = JSON.stringify(frames.map(f => [f.url, f.elements.map(e => [e.role, e.label, e.value])]))
      const last = steps.at(-1)
      if (last && sig === prevSig && last.result && typeof last.result === 'object') last.result.unchanged = true
      prevSig = sig
      const snapshot = frames.length ? JT.serializeSnapshot(frames) : '(no readable frame yet — the page may still be loading)'
      const messages = JT.buildAgentMessages(steps, snapshot)
      let response
      try { response = await ask(messages).catch(() => sleep(3000).then(() => ask(messages))) } // one retry
      catch (e) {
        if (Date.now() > deadline - 2000) { result = { status: 'failed', reason: 'timeout' }; break }
        throw e
      }
      const call = JT.parseToolUse(response)
      if (!call) { result = { status: 'failed', reason: 'no_action' }; break }
      sendToAppTabs({ type: 'APPLY_PROGRESS', progress: { jobId, step, action: call.name } }).catch(() => {})

      if (call.name === 'done') {
        result = submitted ? { status: 'submitted', evidence: clip(call.input.evidence) } : { status: 'failed', reason: 'no_submit', details: clip(call.input.evidence) }
        break
      }
      if (call.name !== 'blocked') actions.push({ name: call.name, id: call.input.id })
      const stuck = call.name !== 'blocked' && JT.isStuck(actions)
      if (call.name === 'blocked' || stuck) {
        const reason = stuck ? 'stuck' : (call.input.reason || 'unknown')
        // Name the element and page so a stuck run can be diagnosed from the candidature alone.
        const [, f, n] = /^(\d+):(\d+)$/.exec(String(call.input.id || '')) || []
        const el = frames.find(fr => fr.frameId === Number(f))?.elements.find(e => e.n === Number(n))
        const url = await chrome.tabs.get(tabId).then(t => t.url, () => '')
        const details = clip(stuck ? `${call.name} ${call.input.id} "${el?.label || '?'}" on ${url}` : call.input.details)
        const stop = { status: stuck ? 'failed' : 'blocked', reason, details }
        // A closed posting or a cancel has nothing to fix by hand; anything else: hand over, then resume.
        const budget = AGENT_MAX_PAUSE_MS - pausedMs
        if (reason === 'closed' || reason === 'cancelled' || budget < 30000) { result = stop; break }
        sendToAppTabs({ type: 'APPLY_PROGRESS', progress: { jobId, step, action: 'pause' } }).catch(() => {})
        const t0 = Date.now()
        const choice = await waitForUser(tabId, `SmartJobTracker : je suis bloqué${details ? ` (${details.slice(0, 120)})` : ''}. Débloquez la page à la main, puis cliquez Continuer.`, budget)
        pausedMs += Date.now() - t0
        deadline += Date.now() - t0 // the pause does not eat the agent's own time
        if (stopped()) { result = stopped(); break }
        if (choice !== 'continue') { result = choice === 'abort' ? { status: 'blocked', reason: 'cancelled', details } : stop; break }
        actions.length = 0
        steps.push({ toolUseId: call.id, name: call.name, input: call.input, result: { ok: false, error: `${stuck ? 'You repeated this action with no effect.' : 'You reported being blocked.'} The user has now fixed the page by hand and asked you to continue: re-read the snapshot and carry on from where the page is now.` } })
        await settleTab(tabId)
        continue
      }

      const out = await executeAgentAction(tabId, frames, call, request, apiKey, deadline, filled).catch(e => ({ ok: false, error: e.message }))
      if (out?.cancelled) { result = { status: 'blocked', reason: 'cancelled' }; break }
      if (out?.timeout) { result = { status: 'failed', reason: 'timeout' }; break }
      if (stopped()) { result = stopped(); break }
      if (out?.submitted) submitted = true
      if (out?.ok && JT.FILL_TOOLS.includes(call.name)) filled++
      steps.push({ toolUseId: call.id, name: call.name, input: call.input, result: out || { ok: false, error: 'no response' } })
      await settleTab(tabId)
    }
  } catch (e) {
    result = stopped() || (Date.now() > deadline ? { status: 'failed', reason: 'timeout' } : { status: 'failed', reason: 'error', details: clip(e?.message) })
  } finally {
    clearInterval(keepalive)
    chrome.debugger.onDetach.removeListener(onDetach)
    chrome.tabs.onRemoved.removeListener(onRemoved)
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(onNewTarget)
    result.steps = stepCount
    // Also when attach timed out (it may still land later); detaching a detached tab just rejects.
    if (tabId != null && !userDetached) await withTimeout(chrome.debugger.detach({ tabId }), 5000).catch(() => {})
    if (submitted && result.status !== 'submitted') result.afterSubmit = true // the send button WAS clicked: check the tab
    if (result.status === 'submitted') await chrome.tabs.remove(tabId).catch(() => {}) // left open otherwise so the user can finish
    const outcome = result.status === 'submitted' ? 'candidature envoyée'
      : `${result.status === 'blocked' ? 'bloquée' : 'échec'} (${result.reason})`
    try {
      chrome.notifications.create(`jt-apply-${jobId}`, { type: 'basic', iconUrl: 'icon48.png', title: 'SmartJobTracker — candidature auto', message: `${company || 'Offre'} : ${outcome}` }, () => void chrome.runtime.lastError)
    } catch {}
    await emitApplyResult({ jobId, ...result })
  }
}

// ─── Open / focus the JobTrackr app tab ──────────────────────────────────────
// Reuses an existing tab on the app's origin instead of spawning a new one each
// time a job is added. Navigates it to `url` (carrying the ?add=… params) and
// brings its window to the front; falls back to creating a tab if none is open.
async function openOrFocusAppTab(url) {
  const { appUrl } = await browser.storage.local.get('appUrl')
  const base = appUrl || DEFAULT_APP_URL
  const tabs = await browser.tabs.query({})
  const existing = tabs.find(t => t.url && t.url.startsWith(base))
  if (existing) {
    await browser.tabs.update(existing.id, { url, active: true })
    try { await browser.windows.update(existing.windowId, { focused: true }) } catch {}
  } else {
    await browser.tabs.create({ url })
  }
}

// ─── Cross-browser file injection ────────────────────────────────────────────
// MV3 (Chrome) exposes scripting.executeScript and wraps the script's return
// value in { result }; MV2 (Firefox) uses tabs.executeScript and returns the
// raw value. Normalise both to the injected script's return value.
async function injectFile(tabId, file) {
  if (browser.scripting?.executeScript) {
    const res = await browser.scripting.executeScript({ target: { tabId }, files: [file] })
    return res?.[0]?.result
  }
  const res = await browser.tabs.executeScript(tabId, { file })
  return res?.[0]
}

// ─── Sync from JobTrackr app ─────────────────────────────────────────────────
async function syncFromApp() {
  const { appUrl } = await browser.storage.local.get('appUrl')
  const targetUrl = appUrl || DEFAULT_APP_URL

  // Find an open tab on the JobTrackr app
  const tabs = await browser.tabs.query({})
  let appTab = tabs.find(t => t.url && t.url.startsWith(targetUrl))

  // If not open, create a temporary tab
  let tempTab = false
  if (!appTab) {
    appTab = await browser.tabs.create({ url: targetUrl, active: false })
    tempTab = true
    // Wait for the tab to load
    await new Promise(resolve => {
      const listener = (tabId, info) => {
        if (tabId === appTab.id && info.status === 'complete') {
          browser.tabs.onUpdated.removeListener(listener)
          resolve()
        }
      }
      browser.tabs.onUpdated.addListener(listener)
      setTimeout(resolve, 5000) // fallback timeout
    })
  }

  let result = { synced: false }
  try {
    result = (await injectFile(appTab.id, 'sync.js')) || { synced: false }
    // While we have the app tab, also refresh the tracked-jobs cache used by the
    // score pill's "already applied" badge. Best-effort — never fail the sync.
    try {
      const jobsRes = await injectFile(appTab.id, 'read-jobs.js')
      if (jobsRes && jobsRes.ok && Array.isArray(jobsRes.jobs)) {
        await setAppliedJobsFromApp(jobsRes.jobs)
      }
    } catch (e) {}
  } finally {
    if (tempTab) await browser.tabs.remove(appTab.id)
  }

  if (result.synced) {
    const toSave = {}
    if (result.profile) toSave.profile = result.profile
    if (result.cvText)  { toSave.cvText = result.cvText; toSave.cvName = result.cvName }
    // Binary CV (data URL) for real form uploads — only present when the web app
    // mirrors it (see sync.js). Clear a stale one when the app no longer exposes it.
    if (result.cvFile && result.cvFile.dataUrl) toSave.cvFile = result.cvFile
    else await browser.storage.local.remove('cvFile').catch(() => {})
    if (result.apiKey)  toSave.apiKey = result.apiKey
    if (result.uiLang)  toSave.uiLang = result.uiLang
    if (Object.keys(toSave).length > 0) {
      await browser.storage.local.set(toSave)
    }
    return { success: true, hasProfile: !!result.profile, hasCv: !!result.cvText, cvName: result.cvName, hasCvFile: !!(result.cvFile && result.cvFile.dataUrl), hasApiKey: !!result.apiKey }
  }

  return { success: false, error: result.error || 'Aucune donnée trouvée dans JobTrackr' }
}

// ─── Autofill handler ────────────────────────────────────────────────────────
async function handleAutofill(msg) {
  const { fields, jobContext } = msg

  let [storedProfile, storedCvText] = await Promise.all([
    browser.storage.local.get('profile').then(d => d.profile || DEFAULT_PROFILE),
    browser.storage.local.get('cvText').then(d => d.cvText || null)
  ])

  // Auto-sync : si on n'a aucune donnée candidat, tente de récupérer CV + profil
  // depuis l'app JobTrackr avant de générer (sinon Claude écrit dans le vide).
  if (!storedCvText && isProfileEmpty(storedProfile)) {
    try {
      const sync = await syncFromApp()
      if (sync && sync.success) {
        const refreshed = await browser.storage.local.get(['profile', 'cvText'])
        storedProfile = refreshed.profile || storedProfile
        storedCvText = refreshed.cvText || storedCvText
      }
    } catch (e) {
      // Sync best-effort : on continue même si elle échoue
    }
  }

  try {
    const answers = await callClaude(fields, jobContext, storedProfile, storedCvText)
    return { success: true, answers }
  } catch (err) {
    return { error: err.message }
  }
}

// ─── Shared Claude API helper with timeout ───────────────────────────────────
// Routes through the JobTrackr proxy (/api/claude) which holds the shared
// ANTHROPIC_API_KEY server-side. Users no longer need to supply their own key.
async function callClaudeAPI(messages, maxTokens = 2000, timeoutMs = 10000, extra = {}) {
  const { appUrl, apiKey } = await browser.storage.local.get(['appUrl', 'apiKey'])
  const targetUrl = appUrl || DEFAULT_APP_URL

  // No key → shared JobTrackr key (free trial, quota-capped). Key present →
  // forwarded so the proxy treats the call as unlimited.
  const payload = { model: CLAUDE_MODEL, max_tokens: maxTokens, messages, ...extra }
  if (apiKey) payload.apiKey = apiKey

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(`${targetUrl}/api/claude`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    })

    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      throw new Error(`Claude API ${res.status}: ${err.error?.message || err.error || res.statusText}`)
    }

    return await res.json()
  } catch (e) {
    if (e.name === 'AbortError') {
      throw new Error(`API request timeout after ${timeoutMs}ms`)
    }
    throw e
  } finally {
    clearTimeout(timeout)
  }
}

// ─── Appel Claude API ─────────────────────────────────────────────────────────
async function callClaude(fields, jobContext, profile, cvText = null) {
  const fieldsText = fields.map((f, i) => {
    const control = f.control || 'text'
    const head = `Champ ${i}: "${f.label}"`
    const opts = Array.isArray(f.options) ? f.options : []
    if ((control === 'select' || control === 'combobox') && opts.length) {
      return `${head} [SELECT — répondre / answer EXACTEMENT une option: ${JSON.stringify(opts)}]`
    }
    if (control === 'radio' && opts.length) {
      return `${head} [RADIO — répondre / answer EXACTEMENT une option: ${JSON.stringify(opts)}]`
    }
    if (control === 'checkbox') {
      return `${head} [CHECKBOX — répondre / answer "yes" ou "no"]`
    }
    return `${head}${f.maxLength ? ` (max ${f.maxLength} chars)` : ''}`
  }).join('\n')

  // Projet phare — toujours injecté, quelle que soit la source (CV ou champs).
  // C'est l'exemple à privilégier pour les questions "application IA marquante",
  // "projet récent", "ce qui te rend unique", etc.
  const starProject = [
    profile.recent_project ? `Projet phare: ${profile.recent_project}` : '',
    profile.ai_experience ? `Expérience IA: ${profile.ai_experience}` : ''
  ].filter(Boolean).join('\n')

  // Build profile section — prefer full CV text if available, fallback to profile fields
  let profileText
  if (cvText) {
    profileText = [
      `Nom: ${profile.name || ''}`,
      `Titre: ${profile.title || ''}`,
      `Langues: ${profile.languages || ''}`,
      starProject,
      '',
      '## CV complet (source principale — utilise ces informations en priorité)',
      cvText.slice(0, 16000)
    ].filter(Boolean).join('\n')
  } else {
    const skillsText = Array.isArray(profile.skills) ? profile.skills.join(', ') : (profile.skills || '')
    profileText = [
      `Nom: ${profile.name}`,
      `Titre: ${profile.title}`,
      `Expérience: ${profile.experience}`,
      `Compétences: ${skillsText}`,
      `Langues: ${profile.languages}`,
      `Formation: ${profile.education}`,
      `Expérience IA: ${profile.ai_experience}`,
      `Projet récent: ${profile.recent_project}`,
      `Motivation: ${profile.motivation || profile.motivation_default || ''}`
    ].join('\n')
  }

  const hasMotivation = fields.some(f => /lettre.*motiv|cover.?letter|motivation|pourquoi.*nous|why.*join|why.*apply/i.test(f.label))

  // Detect language from job context (EN if mostly English signals)
  const enSignals = ['the ', ' and ', ' of ', ' for ', 'team', 'experience', 'requirements', 'skills', 'join', 'role', 'position', 'seeking', 'looking']
  const ctx = (jobContext || '').toLowerCase()
  const enScore = enSignals.filter(s => ctx.includes(s)).length
  const isEnglish = enScore >= 4

  const motivationGuidance = hasMotivation ? (isEnglish ? `
## Cover letter guidelines (apply strictly)
- Strong opening: start with a sentence showing you know the company or sector — never "I am writing to apply" or "Your offer caught my attention"
- Real personalization: cite one concrete element about the company (product, news, mission, value) that resonates with the candidate's background
- Direct link to the role: connect 2-3 key skills from the posting to concrete candidate achievements (numbers, projects, contexts)
- Concrete value-add: show what the candidate brings to this specific role, not just what they are looking for
- Direct, human tone: active voice, no HR jargon, no hollow phrases — as if speaking to a senior colleague
- Ideal length: 150 to 250 words maximum, no formatting (no lists, no headings)
- Actionable close: one short final sentence showing availability and eagerness to connect
` : `
## Conseils pour la lettre de motivation (applique-les impérativement)
- Accroche percutante : commence par une phrase qui montre que tu connais l'entreprise ou le secteur — jamais "Je me permets de vous écrire" ni "Votre offre a retenu mon attention"
- Personnalisation réelle : cite un élément concret de l'entreprise (produit, actualité, mission, valeur) qui résonne avec le parcours du candidat
- Lien direct avec l'offre : relie 2-3 compétences clés de l'annonce à des réalisations concrètes du candidat (chiffres, projets, contextes)
- Apport concret : montre ce que le candidat apporte à ce rôle spécifique, pas juste ce qu'il cherche
- Ton direct et humain : actif, sans jargon RH, sans formules creuses — comme si on parlait à un collègue senior
- Longueur idéale : 150 à 250 mots maximum, pas de mise en forme (pas de listes, pas de titres)
- Clôture actionnable : une phrase finale courte montrant la disponibilité et l'envie d'échanger
`) : ''

  const prompt = isEnglish
    ? `You are helping a senior candidate fill out a job application form.
Generate authentic, direct and human answers — as if the candidate wrote them personally.

## Candidate profile
${profileText}

## Job context
${jobContext || 'Senior PM/PO role — adapt answers accordingly.'}

## Fields to fill
${fieldsText}
${motivationGuidance}
## Content rules
- Reply ONLY in JSON: {"answers": [{"fieldIndex": 0, "text": "..."}, ...]}
- fieldIndex starts at 0 (not 1)
- [SELECT] / [RADIO] fields: "text" MUST be EXACTLY one of the listed options, copied verbatim. Never invent free text for these.
- [CHECKBOX] fields: "text" is "yes" or "no". Only answer "yes" for a consent/GDPR box when it is clearly required and harmless.
- If a field cannot be answered reliably (missing info, ambiguous choice, file upload): return "text": "" so a human handles it.
- Match the language of each label (EN if EN label, FR if FR label)
- **IF "Contexte spécifique du candidat pour ce champ" is provided, MUST incorporate it into the answer**
- For "Full Name" / "Email" / "LinkedIn": copy exactly from the profile
- For "what makes X special": show real product/company knowledge, be specific
- For "why join": connect the role to the candidate's concrete experience
- For "AI experience": use the candidate's AI profile (JobTrackr, Claude API, ComfyUI)
- For "most interesting/exciting AI application", "recent project", "proudest work", "an AI product you used/built": lead with the candidate's "Projet phare" (star project) and describe it concretely (what it does, the AI used, the impact). Never give a generic example when a star project is provided.

## Style rules — MANDATORY, NO EXCEPTIONS
- ABSOLUTELY FORBIDDEN: em dash character (—). Replace with a comma, period, or rephrase.
- ABSOLUTELY FORBIDDEN: … (ellipsis). Use a period or remove.
- ABSOLUTELY FORBIDDEN: bullet points, list hyphens, numbering.
- ABSOLUTELY FORBIDDEN: "As a", "With X years of", "I am confident that", "Please don't hesitate".
- Short, active, natural sentences. 2 to 3 sentences max per field except cover letter.
- Vary sentence openings, never start two answers the same way.
- Text must sound written by a competent human, not an AI assistant.

## Output format
Pure JSON only, no markdown, no backticks`
    : `Tu aides un candidat senior à remplir un formulaire de candidature.
Génère des réponses authentiques, directes et humaines — comme si le candidat les écrivait lui-même.

## Profil candidat
${profileText}

## Contexte de l'offre
${jobContext || 'Poste de PM/PO senior — adapte les réponses en conséquence.'}

## Champs à remplir
${fieldsText}
${motivationGuidance}
## Règles de fond
- Réponds UNIQUEMENT en JSON : {"answers": [{"fieldIndex": 0, "text": "..."}, ...]}
- fieldIndex commence à 0 (pas à 1)
- Champs [SELECT] / [RADIO] : "text" DOIT être EXACTEMENT une des options listées, copiée mot pour mot. Jamais de texte libre inventé.
- Champs [CHECKBOX] : "text" vaut "yes" ou "no". Ne réponds "yes" pour un consentement/RGPD que si c'est clairement requis et sans risque.
- Si un champ ne peut pas être rempli de façon fiable (info manquante, choix ambigu, upload de fichier) : renvoie "text": "" pour qu'un humain s'en charge.
- Adapte la langue au label (FR si FR, EN si EN)
- **SI "Contexte spécifique du candidat pour ce champ" est fourni, DOIT l'intégrer dans la réponse**
- Pour "Full Name" / "Email" / "LinkedIn" : copie exactement la valeur du profil
- Pour "what makes X special" : montre une vraie connaissance produit/entreprise, sois précis
- Pour "why join" : relie l'offre à l'expérience concrète du candidat
- Pour "AI experience" : utilise le profil IA du candidat (JobTrackr, Claude API, ComfyUI)
- Pour "application IA la plus marquante/excitante", "projet récent", "projet dont tu es le plus fier", "un produit IA que tu as utilisé/construit" : pars du "Projet phare" du candidat et décris-le concrètement (ce qu'il fait, l'IA utilisée, l'impact). Ne donne jamais un exemple générique si un projet phare est fourni.

## Règles de style — OBLIGATOIRES, SANS EXCEPTION
- INTERDIT ABSOLU : le caractère — (tiret long, em dash U+2014). Remplace-le par une virgule, un point, ou reformule.
- INTERDIT ABSOLU : … (points de suspension). Utilise un point ou supprime.
- INTERDIT ABSOLU : les bullet points, tirets de liste, numérotation.
- INTERDIT ABSOLU : "En tant que", "Fort de X années", "Je suis convaincu que", "Je me permets", "N'hésitez pas".
- Phrases courtes, actives, naturelles. 2 à 3 phrases max par champ sauf lettre de motivation.
- Varie les débuts de phrases, ne commence jamais deux réponses de la même façon.
- Le texte doit sonner comme écrit par un humain compétent, pas par un assistant IA.

## Format de sortie
JSON pur uniquement, sans markdown, sans backticks`

  // Whole form in one call now — give it more room and a longer timeout than
  // the old one-field-at-a-time path.
  const data = await callClaudeAPI([{ role: 'user', content: prompt }], 3000, 20000)

  const raw = (data.content?.[0]?.text || '{}').replace(/```json|```/g, '').trim()
  const parsed = JSON.parse(raw)
  const answers = parsed.answers || []
  // Post-process: strip forbidden punctuation that Claude still sneaks in
  return answers.map(a => ({
    ...a,
    text: (a.text || '')
      .replace(/\s*—\s*/g, ', ')   // em dash → comma
      .replace(/–/g, '-')           // en dash → hyphen
      .replace(/…/g, '.')           // ellipsis → period
      .replace(/\s+\./g, '.')       // trailing space before period
      .trim()
  }))
}

// ─── CV↔job match score ──────────────────────────────────────────────────────
// Small stable content hash (djb2) — same algo as popup.js so cache keys match.
function djb2(str) {
  let h = 5381
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

// Server-side JD fetch fallback (same endpoint the popup uses) for when the
// content script couldn't read a usable description from the DOM.
async function fetchJdFromServer(url) {
  if (!url || !/^https?:\/\//i.test(url)) return ''
  try {
    const { appUrl } = await browser.storage.local.get('appUrl')
    const base = appUrl || DEFAULT_APP_URL
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 9000)
    const res = await fetch(`${base}/api/fetch-jd`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal: controller.signal
    })
    clearTimeout(timeout)
    if (!res.ok) return ''
    const data = await res.json()
    return (data?.text || '').trim()
  } catch (e) {
    return ''
  }
}

// Drop cached scores older than 30 days so storage doesn't grow unbounded.
async function pruneScoreCache() {
  try {
    const all = await browser.storage.local.get(null)
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000
    const stale = Object.keys(all).filter(k => k.startsWith('score:') && (all[k]?._ts || 0) < cutoff)
    if (stale.length) await browser.storage.local.remove(stale)
  } catch (e) {}
}

// Twin of src/utils/scoreMatch.js in the app — keep in sync. The verdict is
// DERIVED from the score (same bands as the pill colours / app badges) instead of
// being a second, independent model output that disagreed with the number.
function clampScore(value) {
  const n = typeof value === 'string' ? parseFloat(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  return Math.min(100, Math.max(0, Math.round(n)))
}
function verdictForScore(score) {
  if (score >= 80) return 'STRONG_MATCH'
  if (score >= 60) return 'GOOD_MATCH'
  if (score >= 40) return 'PARTIAL_MATCH'
  return 'WEAK_MATCH'
}
function strList(v) {
  return (Array.isArray(v) ? v : []).map(x => (x == null ? '' : String(x)).trim()).filter(Boolean)
}
// Throws when there is no numeric score so a malformed answer is a failed call,
// never a cached "0 / PARTIAL_MATCH".
function normalizeScoreResult(raw) {
  const score = clampScore(raw && raw.score)
  if (score === null) throw new Error('Réponse IA sans score exploitable')
  return {
    score,
    summary: typeof raw.summary === 'string' ? raw.summary.trim() : '',
    strengths: strList(raw.strengths),
    gaps: strList(raw.gaps),
    verdict: verdictForScore(score)
  }
}

// Output language of the score prose (summary / strengths / gaps / listing
// reason). The app's UI language (`jobtrackr_language`, carried over by sync.js
// as `uiLang`) wins; otherwise the browser language. Without this the model
// answered in English or in the JD's language regardless of the user's UI, and
// the listing reason was hardcoded French. Twin of the app's getAppLanguage()
// use in src/services/scoreJob.js.
const LANG_NAMES = {
  fr: 'French', en: 'English', ja: 'Japanese', jp: 'Japanese', de: 'German',
  es: 'Spanish', it: 'Italian', pt: 'Portuguese', nl: 'Dutch'
}
function langName(code) {
  const base = String(code || '').toLowerCase().split('-')[0]
  return LANG_NAMES[base] || 'English'
}
async function scoreOutputLanguage() {
  let uiLang = null
  try { uiLang = (await browser.storage.local.get('uiLang')).uiLang } catch (e) {}
  const code = uiLang || (typeof navigator !== 'undefined' && navigator.language) || 'en'
  return { code: String(code).toLowerCase().split('-')[0], name: langName(code) }
}

// Minimum usable JD length — one threshold for the pill AND the popup (the popup
// used to score anything > 50 chars with no server fallback while the pill
// refused < 80, so the same page scored in one and not the other).
const SCORE_MIN_JD = 80
const SCORE_FALLBACK_BELOW = 120

// Canonical identity of a posting for the score cache: the board's job id when
// the URL carries one (LinkedIn /jobs/view/<id>, Indeed ?jk=, Glassdoor), else
// host+path without query/hash, else company|position|JD hash. Raw hrefs with
// tracking params (?from=serp&vjs=3, utm_*, &trk=) used to miss the cache on every
// variant and re-debit the trial for the same posting.
function scoreCacheId(url, company, position, jobDesc) {
  const bid = jobBoardId(url)
  if (bid) return 'b:' + bid
  if (url && !isQueryKeyedBoard(url)) {
    const n = normalizeJobUrl(url)
    if (n) return 'u:' + n
  }
  return 'c:' + `${normStr(company)}|${normStr(position)}|${djb2(jobDesc)}`
}

// Score how well the synced CV matches a job. Returns the parsed result (cached
// per posting+candidate), or a status object: { noCv } / { insufficient } when it
// can't run. `cacheOnly` (popup) answers from the cache or { miss: true } — never
// a Claude call. Without a CV the synced profile stands in (same candidate block
// the listing scan uses), so a profile-only user gets a pill, not `noCv`.
async function computeMatchScore({ company, position, description, url, force, cacheOnly }) {
  const { cvText, cvName, profile } = await browser.storage.local.get(['cvText', 'cvName', 'profile'])
  if (!cvText && isProfileEmpty(profile)) return { noCv: true }
  const candidate = cvText ? `CANDIDATE CV:\n${cvText}` : scanCandidateBlock(profile, null)
  const candidateName = cvText ? (cvName || '') : 'Profil'

  let jobDesc = (description || '').trim()
  // Thin DOM description → try the server fetch the web app uses (skipped on a
  // cache-only lookup: the popup must stay free of network work).
  if (jobDesc.length < SCORE_FALLBACK_BELOW && url && !cacheOnly) {
    const server = await fetchJdFromServer(url)
    if (server.length > jobDesc.length) jobDesc = server
  }
  if (!company || !position || jobDesc.length < SCORE_MIN_JD) return cacheOnly ? { miss: true } : { insufficient: true, jobDesc }

  // The language is part of the key so a UI-language switch re-scores once
  // instead of serving a cached summary in the previous language.
  const lang = await scoreOutputLanguage()
  const cacheKey = 'score:' + djb2([scoreCacheId(url, company, position, jobDesc), djb2(candidate), lang.code].join('|'))

  if (!force) {
    const cached = (await browser.storage.local.get(cacheKey))[cacheKey]
    if (cached && clampScore(cached.score) !== null) return { ...cached, jobDesc }
  }
  if (cacheOnly) return { miss: true }

  // Twin of buildPrompt in the app's src/services/scoreJob.js — keep in sync.
  const prompt = `You are an expert recruiter and CV screener. Analyze how well the candidate's CV matches the job description.

${candidate}

JOB DESCRIPTION (${company} - ${position}):
${jobDesc}

Evaluate the candidate's fit across these dimensions:
1. Required Skills Match (must-have technical/soft skills from JD)
2. Experience Level (years, seniority, relevant domain)
3. Background Alignment (industry, company size, role similarity)
4. Achievement Relevance (measurable outcomes matching JD context)

Write "summary", "strengths" and "gaps" in ${lang.name}, whatever the language of the CV or the job description.

Respond with ONLY a JSON object (no markdown, no preamble) with this exact structure:
{
  "score": <number 0-100>,
  "summary": "<2-3 sentence assessment>",
  "strengths": ["<key strength>", "<key strength>"],
  "gaps": ["<missing skill/experience>", "<gap>"],
  "verdict": "<STRONG_MATCH|GOOD_MATCH|PARTIAL_MATCH|WEAK_MATCH>"
}`

  const data = await callClaudeAPI([{ role: 'user', content: prompt }], 1000, 12000)
  const text = data.content?.[0]?.text || '{}'
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  const result = normalizeScoreResult(JSON.parse(start !== -1 ? text.slice(start, end + 1) : '{}'))

  const record = { ...result, cvName: candidateName, _ts: Date.now() }
  browser.storage.local.set({ [cacheKey]: record })
  pruneScoreCache()
  // jobDesc is handed back so the popup can show/store the JD the score used
  // (it may be the server-fetched one, longer than what the page exposed).
  return { ...record, jobDesc }
}

// Shape a cached/computed score for the app import payload (see
// scorePatchFromExtension in the app's src/utils/scoreMatch.js).
function scorePayload(s, source) {
  const score = clampScore(s && s.score)
  if (score === null) return null
  return {
    score,
    summary: (s.summary || s.reason || '').toString(),
    strengths: strList(s.strengths),
    gaps: strList(s.gaps),
    cvName: s.cvName || '',
    source
  }
}

// ─── Listing-page batch scoring ──────────────────────────────────────────────
const SCAN_CHUNK_MAX = 13      // cards per Claude call (25-card page → 2 calls)
const SCAN_SNIPPET_MAX = 600   // what jtEnrichLinkedInCards fills (was sliced to 300)
const SCAN_MAX_TOKENS = 2500   // 13 × (index + score + verdict + 12-word reason) with margin
const SCAN_CV_EXCERPT = 8000   // CV chars when there is no usable profile summary

function clipText(v, n) {
  const s = (v == null ? '' : (Array.isArray(v) ? v.join(', ') : String(v))).trim()
  return s.length > n ? s.slice(0, n) + '…' : s
}

// Compact candidate block for the listing prompt. The synced profile already
// holds a hand-written summary (title, experience paragraph with years and
// last roles, top skills, languages, education); that is denser than a raw CV
// excerpt and never cuts the skills block. The CV is used when the profile is
// missing or too thin to judge from (first SCAN_CV_EXCERPT chars — enough for a
// two-page CV; the old 4000-char cut lost the second page).
function scanCandidateBlock(profile, cvText) {
  const p = profile || {}
  const lines = [
    p.title && `Title: ${clipText(p.title, 200)}`,
    p.experience && `Experience (years, last roles): ${clipText(p.experience, 1500)}`,
    p.skills && (Array.isArray(p.skills) ? p.skills.length : true) && `Top skills: ${clipText(p.skills, 600)}`,
    p.languages && `Languages: ${clipText(p.languages, 200)}`,
    p.education && `Education: ${clipText(p.education, 300)}`
  ].filter(Boolean)
  const summary = lines.join('\n')
  // A profile with only a title/skills line is not enough to score seniority or
  // domain — fall back to (or complement with) the CV itself.
  const thin = summary.length < 300 || !p.experience
  if (cvText && (thin || !summary)) {
    const excerpt = `CANDIDATE CV (excerpt):\n${String(cvText).slice(0, SCAN_CV_EXCERPT)}`
    return summary ? `CANDIDATE PROFILE:\n${summary}\n\n${excerpt}` : excerpt
  }
  return `CANDIDATE PROFILE:\n${summary}`
}

// Score a whole page of listing cards against the synced profile/CV in one or two
// Claude calls (card-level fields only — the full JD isn't available on a search
// page; chunking + candidate block: see SCAN_* constants above). Also
// flags each card that's already tracked, from the applied-jobs cache. Returns
// { results: [{ ...card, score, verdict, reason, applied, appliedStatus }] } or
// { noCv } when there's no CV/profile to match against.
async function scanScoreCards({ cards }) {
  let { cvText, profile } = await browser.storage.local.get(['cvText', 'profile'])
  // Nothing to match against → try one sync from an open/temp app tab.
  if (!cvText && isProfileEmpty(profile)) {
    try {
      const sync = await syncFromApp()
      if (sync && sync.success) {
        const r = await browser.storage.local.get(['cvText', 'profile'])
        cvText = r.cvText; profile = r.profile
      }
    } catch (e) {}
  }
  if (!cvText && isProfileEmpty(profile)) return { noCv: true }

  const list = (Array.isArray(cards) ? cards : []).slice(0, 25)
  if (!list.length) return { results: [] }

  const candidate = scanCandidateBlock(profile, cvText)
  const lang = await scoreOutputLanguage()

  // Cards are scored in chunks of ≤ SCAN_CHUNK_MAX (two calls for a full 25-card
  // page) so a truncated / malformed JSON in one answer leaves at most half the
  // page unscored instead of the whole batch. Chunks run in parallel and merge
  // on the page-level index.
  const chunks = []
  if (list.length > SCAN_CHUNK_MAX) {
    const half = Math.ceil(list.length / 2)
    chunks.push({ offset: 0, cards: list.slice(0, half) }, { offset: half, cards: list.slice(half) })
  } else {
    chunks.push({ offset: 0, cards: list })
  }

  const scores = new Map()
  await Promise.all(chunks.map(async ({ offset, cards: part }) => {
    const jobsBlock = part.map((c, i) =>
      `[${i}] ${c.title || ''} — ${c.company || ''}${c.location ? ' — ' + c.location : ''}${c.snippet ? '\n' + String(c.snippet).slice(0, SCAN_SNIPPET_MAX) : ''}`
    ).join('\n\n')

    const prompt = `You are an expert recruiter screening a candidate against a list of job postings taken from a search-results page. For each posting, judge how well it fits the candidate based on role, seniority, skills and domain.

${candidate}

JOB POSTINGS:
${jobsBlock}

Respond with ONLY a JSON object (no markdown, no preamble), one entry per posting index (${part.length} entries, indexes 0 to ${part.length - 1}):
{"results":[{"i":<index>,"score":<0-100>,"verdict":"<STRONG_MATCH|GOOD_MATCH|PARTIAL_MATCH|WEAK_MATCH>","reason":"<max 12 words, in ${lang.name}>"}]}`

    try {
      const data = await callClaudeAPI([{ role: 'user', content: prompt }], SCAN_MAX_TOKENS, 25000)
      const text = data.content?.[0]?.text || '{}'
      const start = text.indexOf('{')
      const end = text.lastIndexOf('}')
      const parsed = JSON.parse(start !== -1 ? text.slice(start, end + 1) : '{}')
      for (const r of (parsed.results || [])) {
        const i = Number(r && r.i)
        if (Number.isInteger(i) && i >= 0 && i < part.length) scores.set(offset + i, r)
      }
    } catch (e) {
      // This chunk failed — its cards stay unscored (score: null) so the user can
      // still review/add them; the other chunk is unaffected.
    }
  }))

  const applied = await getAppliedList().catch(() => [])
  const results = list.map((c, i) => {
    const r = scores.get(i) || {}
    const m = matchApplied(applied, c)
    const score = clampScore(r.score)
    return {
      ...c,
      score,
      verdict: score === null ? '' : verdictForScore(score),
      reason: typeof r.reason === 'string' ? r.reason : '',
      applied: !!m,
      appliedStatus: m ? (m.status || '') : ''
    }
  })
  return { results }
}

// Add a job to JobTrackr — stores the JD, then opens/focuses the app tab with the
// import params (mirrors the popup's "Ajouter à JobTrackr" flow).
async function addJobToTracker(job = {}) {
  const { appUrl } = await browser.storage.local.get('appUrl')
  const base = appUrl || DEFAULT_APP_URL
  const jdKey = `jd-${Date.now()}`
  // { text, score }: the app reads the score back (LOAD_JD) and keeps it instead
  // of re-scoring the posting on import.
  await browser.storage.local.set({ [jdKey]: { text: job.description || '', score: scorePayload(job.score, 'page') } })
  const todayStr = new Date().toISOString().split('T')[0]
  const date = job.date || todayStr
  const dateParam = date === todayStr ? new Date().toISOString() : date
  const params = new URLSearchParams({
    add: '1',
    company: job.company || '',
    position: job.position || '',
    status: job.status || 'todo',
    date: dateParam,
    url: job.url || '',
    jdKey
  })
  // Flag it locally right away so the score pill shows "already applied" even
  // before the user next syncs.
  await recordAppliedJob({ ...job, status: job.status || 'todo', date })
  await openOrFocusAppTab(`${base}?${params.toString()}`)
}

// Sweep consumed `scan-batch-<ts>` entries (the app reads them right after the
// tab opens, so anything older than an hour is stale).
async function cleanupOldBatches() {
  try {
    const all = await browser.storage.local.get(null)
    const cutoff = Date.now() - 60 * 60 * 1000
    const stale = Object.keys(all).filter(k => {
      const m = /^scan-batch-(\d+)$/.exec(k)
      return m && Number(m[1]) < cutoff
    })
    if (stale.length) await browser.storage.local.remove(stale)
  } catch (e) {}
}

// Batch-add the offers selected in the listing-scan panel. Stores the array under
// a `scan-batch-<ts>` key and opens the app once at ?addBatch=1&batchKey=… — the
// app pulls the array back via the jobtrackr-batch-request bridge and imports each
// (its own findDuplicate skips doublons). One tab, not one per job.
async function addJobBatch(jobs = []) {
  const payload = (Array.isArray(jobs) ? jobs : [])
    .map(j => ({
      company: j.company || '',
      position: j.position || j.title || '',
      url: j.url || '',
      status: 'todo',
      date: new Date().toISOString(),
      description: j.snippet || j.description || '',
      // Listing-scan score (card-level, provisional) — kept by the app so the 25
      // imports don't fan out into 25 fresh scoring calls.
      score: scorePayload(j.score, 'listing')
    }))
    .filter(j => j.position || j.company)
    .slice(0, 25)
  if (!payload.length) return { ok: false, error: 'Aucune offre sélectionnée' }

  const { appUrl } = await browser.storage.local.get('appUrl')
  const base = appUrl || DEFAULT_APP_URL
  const batchKey = `scan-batch-${Date.now()}`
  await browser.storage.local.set({ [batchKey]: payload })
  cleanupOldBatches()
  // Flag them locally so the score pill shows "already tracked" right away.
  for (const j of payload) { try { await recordAppliedJob(j) } catch (e) {} }
  await openOrFocusAppTab(`${base}?${new URLSearchParams({ addBatch: '1', batchKey }).toString()}`)
  return { ok: true, count: payload.length }
}

// ─── "Already applied" tracking ──────────────────────────────────────────────
// The extension keeps a compact copy of the user's JobTrackr jobs in
// storage.local under `appliedJobs`, so the on-page score pill can tell the user
// they've already applied to / saved the current posting. The list is populated
// from the app tab's localStorage (via read-jobs.js — authoritative) and topped
// up locally whenever the extension adds a job.

// Several job boards serve every posting under a single shared path and encode the
// posting's identity in the query string instead: LinkedIn (/jobs/view/<id> or
// ?currentJobId=<id>), Indeed (/viewjob?jk=… or a search page with ?vjk=…),
// Glassdoor (?jobListingId=…). For these the query id is the ONLY stable identity —
// stripping the query (as normalizeJobUrl does) collapses the whole board to one
// key, so every posting would look like the same job. Return a namespaced id
// ('indeed:abc123') when one can be extracted, else ''.
function jobBoardId(u) {
  if (!u) return ''
  try {
    const url = new URL(u)
    const host = url.hostname.replace(/^www\./, '').toLowerCase()
    const q = url.searchParams
    if (/(^|\.)linkedin\.com$/.test(host)) {
      const m = url.pathname.match(/\/jobs\/view\/(\d+)/)
      const id = (m && m[1]) || q.get('currentJobId')
      return id && /^\d+$/.test(id) ? 'linkedin:' + id : ''
    }
    if (/(^|\.)indeed\.[a-z.]+$/.test(host)) {
      const id = q.get('jk') || q.get('vjk')
      return id ? 'indeed:' + id.toLowerCase() : ''
    }
    if (/(^|\.)glassdoor\.[a-z.]+$/.test(host)) {
      const id = q.get('jobListingId') || q.get('jl')
      return id ? 'glassdoor:' + id.toLowerCase() : ''
    }
    return ''
  } catch {
    return ''
  }
}

// True for the boards above: their bare host+path is a shared listing path, not a
// per-job identity, so it must never be used as a fallback URL match key.
function isQueryKeyedBoard(u) {
  try {
    const host = new URL(u).hostname.replace(/^www\./, '').toLowerCase()
    return /(^|\.)(linkedin\.com|indeed\.[a-z.]+|glassdoor\.[a-z.]+)$/.test(host)
  } catch {
    return false
  }
}

// Normalize a company/position string for comparison: lowercase, unify dash
// variants, collapse ALL whitespace (incl. non-breaking spaces — JS \s matches
// them) to single spaces, and trim. Guards the exact-equality match against
// invisible differences, e.g. LinkedIn's "Project / Delivery Manager" vs a
// stored copy with a non-breaking space around the slash.
function normStr(s) {
  return (s || '').toString().toLowerCase().replace(/[‐-―]/g, '-').replace(/\s+/g, ' ').trim()
}

// Stable identity for a job: LinkedIn job id when applicable, else normalized URL
// (host + path, no query/hash), else company|position — matching how the web app
// dedups.
function normalizeJobUrl(u) {
  try {
    const url = new URL(u)
    const path = url.pathname.replace(/\/+$/, '')
    return (url.hostname.replace(/^www\./, '') + path).toLowerCase()
  } catch {
    return (u || '').trim().toLowerCase()
  }
}
function jobKey(j) {
  const bid = jobBoardId(j && j.url)
  if (bid) return 'b:' + bid
  // A query-keyed board URL with no extractable id has only a shared listing path,
  // which is NOT a per-job identity — fall through to company|position rather than
  // collapsing every posting on that board into one key.
  if (j && j.url && !isQueryKeyedBoard(j.url)) {
    const u = normalizeJobUrl(j.url)
    if (u) return 'u:' + u
  }
  return 'cp:' + normStr(j && j.company) + '|' + normStr(j && j.position)
}
function compactJob(j) {
  return {
    url: j.url || '',
    company: j.company || '',
    position: j.position || '',
    status: j.status || '',
    date: j.date || j.date_applied || j.appliedAt || '',
    _local: !!j._local,
    ...(j._localAt ? { _localAt: j._localAt } : {})
  }
}

// A locally-added ("optimistic") job should appear in the app's authoritative list
// within one sync. If it still hasn't after this grace window, the web-app import
// never stuck (tab closed, deduped, error…) — so stop flagging it as tracked
// instead of preserving it forever and reporting a job the app doesn't have.
// Kept short on purpose: once the app has been read and does NOT contain a
// locally-added job, treat it as gone (the user deleted it, or the import never
// stuck) rather than showing a stale "déjà suivi". This only needs to bridge the
// brief gap between the extension adding a job and the app tab persisting it.
const LOCAL_ENTRY_TTL = 45 * 1000  // 45 s

// Replace the cache with the app's authoritative list, but keep any local-only
// entries (extension-added, not yet in the fetched list) that would otherwise
// vanish on a refresh — for as long as they're still within their grace window.
async function setAppliedJobsFromApp(appJobs) {
  const existing = (await browser.storage.local.get('appliedJobs')).appliedJobs || []
  const map = new Map()
  for (const j of appJobs) map.set(jobKey(j), compactJob({ ...j, _local: false }))
  const now = Date.now()
  for (const j of existing) {
    const k = jobKey(j)
    if (j._local && !map.has(k) && (now - (j._localAt || 0) < LOCAL_ENTRY_TTL)) map.set(k, j)
  }
  const merged = [...map.values()]
  await browser.storage.local.set({ appliedJobs: merged, appliedJobsSyncedAt: now })
  return merged
}

// Upsert a single job the extension just added.
async function recordAppliedJob(job) {
  if (!job || (!job.url && !(job.company && job.position))) return
  const existing = (await browser.storage.local.get('appliedJobs')).appliedJobs || []
  const map = new Map(existing.map(j => [jobKey(j), j]))
  map.set(jobKey(job), compactJob({
    url: job.url || '',
    company: job.company || '',
    position: job.position || '',
    status: job.status || 'todo',
    date: job.date || new Date().toISOString(),
    _local: true,
    _localAt: Date.now()
  }))
  await browser.storage.local.set({ appliedJobs: [...map.values()] })
}

// Read the user's jobs from an already-open JobTrackr tab (no temp tab). Returns
// null when no app tab is open or the read fails.
async function readJobsFromOpenAppTab() {
  const { appUrl } = await browser.storage.local.get('appUrl')
  const base = appUrl || DEFAULT_APP_URL
  const tabs = await browser.tabs.query({})
  // Only a fully loaded, non-discarded app tab: executeScript into a sleeping or
  // still-loading tab blocks until it wakes/loads — which can be never — and
  // that hang pinned the score pill on "Analyse en cours" (CHECK_APPLIED never
  // answered). Time-boxed as a second guard.
  const appTab = tabs.find(t => t.url && t.url.startsWith(base) && !t.discarded && t.status === 'complete')
  if (!appTab) return null
  try {
    const res = await Promise.race([
      injectFile(appTab.id, 'read-jobs.js'),
      new Promise(resolve => setTimeout(() => resolve(null), 3000))
    ])
    return res && res.ok && Array.isArray(res.jobs) ? res.jobs : null
  } catch {
    return null
  }
}

// Answer the pill: is this posting already in the user's JobTrackr? Refreshes the
// cache from an open app tab when it's empty or stale (throttled to 20s) so the
// answer reflects the real list, then matches by URL first, company+position next.
// Load the applied-jobs cache, refreshing it from an open app tab when it's empty
// or stale (throttled to 20s) so matches reflect the user's real list.
async function getAppliedList() {
  const store = await browser.storage.local.get(['appliedJobs', 'appliedJobsSyncedAt'])
  let applied = store.appliedJobs || []
  const stale = !store.appliedJobsSyncedAt || (Date.now() - store.appliedJobsSyncedAt) > 20000
  if (applied.length === 0 || stale) {
    const fresh = await readJobsFromOpenAppTab()
    if (fresh) applied = await setAppliedJobsFromApp(fresh)
  }
  return applied
}

// Find the cached job matching a posting: board id first, then normalized URL
// (skipped on query-keyed boards where the path is shared), then exact
// company+position, then a looser company + contained-position match (handles a
// "… H/F"/"(Remote)"/location suffix one side appends). Returns the job or null.
function matchApplied(applied, { url, company, position }) {
  const bid = jobBoardId(url)
  const nUrl = isQueryKeyedBoard(url) ? '' : normalizeJobUrl(url)
  const c = normStr(company)
  const p = normStr(position)
  let match = null
  if (bid) match = applied.find(j => jobBoardId(j.url) === bid)
  if (!match && nUrl) match = applied.find(j => j.url && !isQueryKeyedBoard(j.url) && normalizeJobUrl(j.url) === nUrl)
  if (!match && c && p) match = applied.find(j => normStr(j.company) === c && normStr(j.position) === p)
  if (!match && c && p) match = applied.find(j => {
    const jc = normStr(j.company), jp = normStr(j.position)
    return jc === c && jp && (jp.includes(p) || p.includes(jp))
  })
  return match || null
}

// Answer the pill: is this posting already in the user's JobTrackr?
async function checkApplied({ url, company, position }) {
  const applied = await getAppliedList()
  const match = matchApplied(applied, { url, company, position })
  if (!match) return { applied: false }
  return { applied: true, status: match.status || '', date: match.date || '', company: match.company || '', position: match.position || '' }
}



