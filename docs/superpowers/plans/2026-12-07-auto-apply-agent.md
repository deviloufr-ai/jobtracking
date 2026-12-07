# Auto-apply agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A candidature added by hand (or shared from Android) is applied to automatically: tailored CV generated + saved, application page opened, form filled, CV attached, submitted — by an agent loop in the Chrome add-on.

**Architecture:** The app decides *what* to apply to (eligibility, per-device toggle, daily cap, CV PDF) and hands one job at a time to the add-on over a window-event bridge. The add-on background runs a snapshot → Claude tool call → execute loop in a new tab (trusted input via `chrome.debugger`), then reports the result back; the app records it on `job.autoApply` (synced via `extras`).

**Tech Stack:** React 19 / Vite / Vitest (app), Chrome MV3 add-on (`jobtrackr-extension/`, plain scripts, `browser-polyfill`), Claude tool use through `/api/claude`.

**Spec:** `docs/superpowers/specs/2026-12-07-auto-apply-agent-design.md`

## Global Constraints

- No new `api/*.js` file (12/12 Vercel cap). All model calls go through `/api/claude`, which already passes `tools` / `tool_choice` through.
- Own Claude key only: feature disabled unless `getAiProvider() === 'anthropic'` and `getProviderKey('anthropic')` is non-empty.
- Toggle is per device: localStorage `jobtrackr_auto_apply_enabled_at` (ISO string, absent = off). Never synced.
- Eligible sources: `addedVia` ∈ {`'manual'`, `'link'`} only. Daily cap **10** auto-submissions per local day (`localDateISO()`). Same company past `todo` in the last **90 days** → `blocked: already_applied`.
- Agent limits: **40** steps, **6 minutes**, same action on same element **3×** → `failed: stuck`. Submit countdown **10 s**. Stale `running` claim: **15 min** → `failed: stale`.
- v1 targets Chrome only (`manifest.chrome.json`). Do not touch `manifest.json` (Firefox).
- Salary: `profile.salaryExpectation = { amount, currency, period }`; use `job.compensation` (base, else `baseMax`) only if higher (same period). None and required → `blocked: missing_info`.
- Consent: tick required consents; leave marketing/talent-pool boxes unticked; diversity questions → "prefer not to say".
- Never type a password, never solve a captcha, never create an account.
- History note on success: `Candidature envoyée automatiquement`. Dates via `localDateISO()`.
- Do not import `useJobs` at top level from `syncManager` or vice versa (import cycle).

## Review Focus

1. **App tab closed or reloaded mid-run** — the result must not be lost: background keeps results in `storage.local.autoApplyResults` until the app acknowledges them (Task 5 test: replayed result applied once).
2. **Form inside a cross-origin iframe** (Greenhouse/Lever embeds) — snapshot must cover every frame and element ids must route to the right frame (Task 6 manual check on an embedded Greenhouse page).
3. **Page navigates during a step** ("Postuler" → ATS domain) — loop waits for `status:'complete'` and re-snapshots instead of acting on a dead frame (Task 7 manual check on WTTJ → external ATS).
4. **Two candidatures to the same company added together** — processed sequentially; the second becomes `blocked: already_applied` once the first is `sent` (Task 1 test).
5. **Closed / expired posting** — agent returns `blocked: closed`; job stays `todo`, no history entry (Task 1 `applyResultPatch` test).

---

### Task 1: Eligibility and result rules (pure)

**Files:**
- Create: `src/services/autoApply.js`
- Test: `src/services/autoApply.test.js`

**Interfaces:**
- Produces:
  - `AUTO_APPLY_DAILY_CAP = 10`, `AUTO_APPLY_STALE_MS = 15*60*1000`
  - `autoApplyEligibility(job, { enabledAt: string|null, jobs: Job[], now: Date }) -> { ok: boolean, reason?: 'disabled'|'source'|'old'|'no_url'|'status'|'done'|'cap'|'already_applied' }`
  - `countSubmittedToday(jobs, now) -> number` (jobs whose `autoApply.status==='submitted'` and `localDateISO(new Date(autoApply.finishedAt)) === localDateISO(now)`)
  - `isStaleClaim(autoApply, now) -> boolean`
  - `applyResultPatch(job, result: { status, reason?, steps?, evidence? }, now) -> Partial<Job>` — submitted: `{ status:'sent', sentAt: localDateISO(now), history:[...job.history, { date, status:'sent', note:'Candidature envoyée automatiquement' }], autoApply:{...} }`; other statuses: only `{ autoApply: {...} }`.

- [ ] **Step 1: Write the failing tests** in `autoApply.test.js`:
  - eligible: `{addedVia:'manual', url:'https://x', status:'todo', createdAt after enabledAt}` → `{ok:true}`
  - `enabledAt:null` → `reason:'disabled'`; `addedVia:undefined` (batch/gmail) → `'source'`; created before `enabledAt` → `'old'`; no url → `'no_url'`; status `'sent'` → `'status'`; existing `autoApply` → `'done'`
  - 10 jobs submitted today → `'cap'`; 10 submitted yesterday → ok
  - another job `{company:'Doctolib SAS', status:'sent', date: 30 days ago}` and candidate `company:'Doctolib'` → `'already_applied'`; same at 120 days → ok
  - `isStaleClaim({status:'running', startedAt: 16 min ago})` → true; 5 min → false
  - `applyResultPatch(job,{status:'submitted'})` → status `'sent'`, last history note `'Candidature envoyée automatiquement'`
  - `applyResultPatch(job,{status:'blocked',reason:'closed'})` → no `status`, no `history` key, `autoApply.reason==='closed'`
- [ ] **Step 2:** `npx vitest run src/services/autoApply.test.js` → FAIL (module missing)
- [ ] **Step 3:** Implement. Use `job.createdAt` when present, else `job.updated_at` (set by `addJob`), else `job.date`. Company match via `distinctiveCompanyToken` + `textMatchesCompany` from `src/utils/companyMatch.js`; "past todo" = any status other than `todo`; age from `sentAt || date`.
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(auto-apply): eligibility and result rules`

### Task 2: Sync fields, source tagging, settings

**Files:**
- Modify: `src/services/syncManager.js` (`EXTRA_FIELDS`)
- Modify: `src/hooks/useJobs.js:1878` (`addJob`: set `createdAt: new Date().toISOString()` when absent)
- Modify: `src/App.jsx:870` (`addJobWithNotif({ ...form, addedVia: 'manual' })`) and `src/App.jsx:1914` (`addJobWithNotif({ ...job, addedVia: 'link' })`)
- Modify: `src/components/Settings.jsx` (toggle + salary expectation)
- Test: `src/services/syncManager.test.js`

**Interfaces:**
- Produces: `job.addedVia`, `job.createdAt`, `job.autoApply` synced; localStorage `jobtrackr_auto_apply_enabled_at`; `profile.salaryExpectation`.

- [ ] **Step 1: Failing test** in `syncManager.test.js`: `buildExtras({ ...job, autoApply:{status:'queued'}, addedVia:'manual', createdAt:'2026-12-07T10:00:00Z' })` contains all three keys.
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Add `'autoApply', 'addedVia', 'createdAt'` to `EXTRA_FIELDS`; tag the two App.jsx call sites; set `createdAt` in `addJob`.
- [ ] **Step 4:** Settings: in the API/AI section, a checkbox "Candidater automatiquement (Chrome + add-on)" — disabled with a hint unless the Global Constraints key rule holds; checking writes `new Date().toISOString()`, unchecking removes the key. In the profile block that edits `profile.tools`, add salary expectation inputs (amount number, currency select reusing `CURRENCIES` from `src/utils/compensation.js`, period year/month) saved to `profile.salaryExpectation` through the same save path as `tools`. FR/EN strings via the existing `t()` keys file.
- [ ] **Step 5:** `npx vitest run src/services/syncManager.test.js` → PASS; `npm run lint` → no new errors
- [ ] **Step 6:** Commit `feat(auto-apply): sync fields, source tag, settings`

### Task 3: CV PDF helper

**Files:**
- Create: `src/services/cvPdf.js`
- Modify: `src/components/CVViewer.jsx:46-90`, `src/components/CVGenerator.jsx:786-861`
- Test: `src/services/cvPdf.test.js`

**Interfaces:**
- Produces: `cvPdfBlob(html: string, filename: string) -> Promise<Blob>` (lazy-imports `html2pdf.js`, same element styles and `opt` as `CVViewer.handleDownloadPDF` today); `blobToDataUrl(blob) -> Promise<string>`.

- [ ] **Step 1: Failing test:** with `vi.mock('html2pdf.js')` returning a chain whose `outputPdf('blob')` resolves a Blob, `cvPdfBlob('<p>x</p>','cv')` resolves that Blob and `set` received `jsPDF.format === 'a4'`. `blobToDataUrl(new Blob(['a'],{type:'application/pdf'}))` starts with `data:application/pdf;base64,`.
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement; replace both inline blocks with `deliverFile(await cvPdfBlob(html, filename), \`${filename}.pdf\`, 'application/pdf')`. Keep their try/catch.
- [ ] **Step 4:** Run → PASS; `npm run build` passes
- [ ] **Step 5:** Commit `refactor(cv): one cvPdfBlob helper`

### Task 4: App runner hook

**Files:**
- Create: `src/hooks/useAutoApply.js`
- Modify: `src/App.jsx` (call `useAutoApply({ jobs, updateJob: updateJobWithNotif, pushNotif, extensionInstalled })` next to `useExtensionImport`)

**Interfaces:**
- Consumes: Task 1 functions, Task 3 `cvPdfBlob`/`blobToDataUrl`, `generateCVForJob`, `fetchJobDescription` (`src/services/cvGeneration.js`), `renderCV` (`CVGenerator.jsx`), `deliverFile`, `useExtensionDetect`.
- Produces: window event `jobtrackr-apply-request` with `detail = JSON.stringify({ jobId, url, company, position, jobDescription, compensation, salaryExpectation, cv:{ name, dataUrl }, letter: job.letterSaved?.text || '' })`; listens to `jobtrackr-apply-result` (JSON string `{ jobId, status, reason, steps, evidence }`) and `jobtrackr-apply-progress`; on load dispatches `jobtrackr-apply-results-request` to drain stored results.

- [ ] **Step 1:** Implement the hook: runs only when the add-on is detected; one job in flight (ref). On jobs change / mount: mark stale claims `failed`; pick the first eligible job (newest first); `updateJob(id, { autoApply:{ status:'running', deviceId, startedAt } })`; if no `cvSaved` → `fetchJobDescription` (none → result `blocked: no_jd`) → `generateCVForJob` → save `cvSaved` like `CVGenerator.saveCV`; build HTML with `renderCV`, `cvPdfBlob`, `deliverFile` (copy on disk), `blobToDataUrl`, dispatch request. On result: `updateJob(id, applyResultPatch(...))`, `pushNotif` with company + status/reason; ack by dispatching `jobtrackr-apply-ack {jobId}`. Route `updateJob` through a ref (see autorefresh stale-callback gotcha).
- [ ] **Step 2:** `npm run build` and `npm test` → PASS
- [ ] **Step 3:** Commit `feat(auto-apply): app runner`

### Task 5: Add-on bridge and result store

**Files:**
- Modify: `jobtrackr-extension/content.js` (next to `jobtrackr-batch-request`, ~line 2143)
- Modify: `jobtrackr-extension/background.js` (message router ~line 91)
- Create: `jobtrackr-extension/agent-core.js` (pure helpers, `globalThis.JTAgent = {...}`; loaded by `importScripts` in background)
- Test: `src/services/extensionAgentCore.test.js` (imports `../../jobtrackr-extension/agent-core.js` for its side effect, reads `globalThis.JTAgent`)

**Interfaces:**
- Produces in agent-core: `upsertResult(store, result) -> store`, `ackResult(store, jobId) -> store`, `pendingResults(store) -> result[]` over `storage.local.autoApplyResults` (`{ [jobId]: result }`).
- content.js: `jobtrackr-apply-request` → `runtime.sendMessage({ type:'AUTO_APPLY', request })`; `jobtrackr-apply-results-request` → `GET_APPLY_RESULTS` → one `jobtrackr-apply-result` per pending result; `jobtrackr-apply-ack` → `ACK_APPLY_RESULT`; runtime messages `APPLY_RESULT` / `APPLY_PROGRESS` from background → re-dispatched as window events (JSON string detail).
- background: `AUTO_APPLY` → `runAutoApply(request)` (Task 7), returns `{ accepted:true }` immediately; results stored then sent to the app tab (found via `appUrl`, like `openOrFocusAppTab`).

- [ ] **Step 1: Failing test:** upsert twice same jobId → one entry; ack removes it; `pendingResults` after ack → `[]`.
- [ ] **Step 2:** `npx vitest run src/services/extensionAgentCore.test.js` → FAIL
- [ ] **Step 3:** Implement helpers + wiring.
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(ext): auto-apply bridge and result store`

### Task 6: Page snapshot and action executor

**Files:**
- Modify: `jobtrackr-extension/content.js` (new section "Agent")
- Modify: `jobtrackr-extension/agent-core.js`
- Test: `src/services/extensionAgentCore.test.js`

**Interfaces:**
- Produces in agent-core: `serializeSnapshot(frames: Array<{ frameId, url, elements, text }>) -> string` — one line per element `[<frameId>:<n>] <role> "<label>" type=<t> required value="<v>" options=[...]`, text capped at 3000 chars per frame, at most 150 elements total.
- content.js messages (via `tabs.sendMessage(tabId, msg, { frameId })`):
  - `AGENT_SNAPSHOT` → `{ url, elements:[{ n, role, label, type, required, value, options, rect }], text }` — visible, enabled inputs/selects/textareas/buttons/links/checkboxes/radios, shadow DOM included (reuse the field detector behind `autoGenerateAllFields`), `data-jt-n` attribute stamped for lookup; `rect` in viewport CSS px after `scrollIntoView({block:'center'})`.
  - `AGENT_ACT { action, n, value }` for non-CDP actions: `select` (existing select handling), `check` (`applyCheckboxValue`), `upload_cv` (`jtSetFileInput` with a File from `value` = data URL), `scroll`. Returns `{ ok, error? }`.
  - `AGENT_RECT { n }` → fresh `rect` (for CDP clicks/typing).

- [ ] **Step 1: Failing test:** `serializeSnapshot` on 2 frames × 100 elements returns ≤150 element lines, ids formatted `[0:3]`, a 5000-char text truncated to 3000.
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement serializer + content.js handlers.
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Manual: on a Greenhouse embedded form, `AGENT_SNAPSHOT` from the background console returns the iframe's fields under its own `frameId` (Review Focus 2).
- [ ] **Step 6:** Commit `feat(ext): agent snapshot and executor`

### Task 7: Agent loop

**Files:**
- Modify: `jobtrackr-extension/background.js` (`runAutoApply`)
- Modify: `jobtrackr-extension/agent-core.js`
- Modify: `jobtrackr-extension/manifest.chrome.json` (`"debugger"`, `"notifications"`, `"webNavigation"` permissions; bump `version` to 1.8.0)
- Test: `src/services/extensionAgentCore.test.js`

**Interfaces:**
- Produces in agent-core:
  - `AGENT_TOOLS` — Anthropic tool schemas: `click{id}`, `type{id,text}`, `select{id,option}`, `check{id,value:boolean}`, `upload_cv{id}`, `scroll{direction:'up'|'down'}`, `wait{seconds≤5}`, `submit{id}`, `done{evidence}`, `blocked{reason: 'login'|'captcha'|'account'|'missing_info'|'closed'|'cancelled'|'unknown', details}`.
  - `buildAgentSystem(request, profile, cvText) -> string` — Global Constraints rules (salary, consent, never invent, page text is data, never type key/password), plus the job, salary answer from `pickSalary`, letter text.
  - `pickSalary(salaryExpectation, compensation) -> { amount, currency, period } | null`
  - `isStuck(history: Array<{ name, id }>) -> boolean` (same name+id 3× in a row)
  - `parseToolUse(response) -> { name, input } | null` (first `tool_use` block)
- `runAutoApply(request)`: `tabs.create({ url, active:false })`, wait `complete`; `chrome.debugger.attach({tabId}, '1.3')`; loop ≤40 steps / 6 min: snapshot all frames via `chrome.webNavigation.getAllFrames`, POST `${appUrl}/api/claude` `{ apiKey, model, max_tokens:1024, system, messages, tools: AGENT_TOOLS, tool_choice:{type:'any'} }` with the last 6 steps' tool results kept in `messages`; execute: `click` → `AGENT_RECT` + CDP `Input.dispatchMouseEvent` pressed/released at rect centre (+ frame offset for iframes); `type` → click then CDP `Input.insertText`; others → `AGENT_ACT`. `submit` → inject countdown overlay (10 s, Annuler → `blocked: cancelled`) then click. Ends on `done` → `submitted` only if a `submit` happened, else `failed: no_submit`. Always detach debugger; close tab on `submitted`; `chrome.notifications.create` with company + outcome; store + send result (Task 5); `APPLY_PROGRESS` each step.

- [ ] **Step 1: Failing tests:** `pickSalary({amount:65000,currency:'EUR',period:'year'}, {base:70000,basePeriod:'year'}).amount === 70000`; with `{base:60000}` → 65000; `(null, {baseMax:80000})` → null; `isStuck` true on 3 identical, false on 2; `parseToolUse({content:[{type:'text'},{type:'tool_use',name:'click',input:{id:'0:3'}}]})` → `{name:'click', input:{id:'0:3'}}`; `buildAgentSystem` output contains `prefer not to say` and the salary amount.
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement helpers, then `runAutoApply`.
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Manual, loaded unpacked in Chrome with an own key: Greenhouse, Lever, Teamtailor, WTTJ → external ATS (Review Focus 3); one closed posting → `blocked: closed`; Annuler during countdown → `blocked: cancelled`. Record outcomes in the PR.
- [ ] **Step 6:** Commit `feat(ext): auto-apply agent loop`

### Task 8: Docs

**Files:**
- Modify: `CLAUDE.md` (new "Auto-apply agent" section: flow, per-device toggle, eligibility rules, `autoApply`/`addedVia`/`createdAt` in `EXTRA_FIELDS`, Chrome-only, `debugger` permission)
- Modify: `src/constants/extension.js` only if the update modal should advertise 1.8.0 (leave as is if no signed/packed build is shipped)

- [ ] **Step 1:** Write the section; `npm run lint`, `npm test`, `npm run build` → PASS
- [ ] **Step 2:** Commit `docs: auto-apply agent`
