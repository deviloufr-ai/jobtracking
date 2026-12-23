# SmartJobTracker — Claude Code Context

> Verified against commit `347c45c` (2026-09-04). When you change the architecture,
> update this file in the same commit. Every AI session on this project reads this
> first — a stale line here becomes wrong code.

## Project

- **Production**: https://smartjobtracker.com
- **GitHub**: https://github.com/deviloufr-ai/jobtracking (**public** — linked from the landing page; source-available under PolyForm Noncommercial 1.0.0, see `LICENSE` — not open source, commercial use needs written permission)
- **Notion**: `373cc77e6ec181219e83f3eb51390690` — full technical docs under "Documentation technique"
- **Owner**: Alexandre Leblanc — Senior PM, FR/EN/JP
- **Origin**: built as a technical test for Publidata (Rémi Wetteren), since grown well past it

There is **no version source of truth**: `package.json` is `0.0.0`, there are no git tags,
and `android/app/build.gradle` `versionName 0.5.0` tracks the APK only. Version numbers in
prose ("v0.7", "v1.0") are documentation artifacts. Do not trust them.

## Stack

| Layer | Choice |
| --- | --- |
| Frontend | React 19 + Vite 8 + Tailwind 3 — 69 components, 45 services, 25 hooks |
| Auth & data | Supabase (Postgres + Auth + RLS) — 16 tables, 19 migration files |
| Local cache | IndexedDB — offline-first, this is the read path |
| Serverless | Vercel Functions in `/api/` — 12 endpoints (Hobby plan caps functions per deploy; add AI features via the shared `/api/claude` proxy, not new endpoints) |
| AI | Claude Haiku 4.5 (default) via the `/api/claude` proxy, OR a user-chosen Google Gemini / OpenAI-compatible provider (Groq, OpenRouter…). Claude model pinned by `VITE_CLAUDE_MODEL`; provider abstraction in `api/_lib/aiProvider.js` |
| Local ML | `@xenova/transformers` — in-browser inference |
| Mobile | Capacitor 8 → Android, `com.smartjobtracker.app` |
| Extension | Firefox MV2 (`manifest.json`) + Chrome MV3 (`manifest.chrome.json`) in `jobtrackr-extension/` (folder name is legacy, left deliberately). **This in-repo folder is the only source** — the old standalone `Downloads/jobtrackr-extension` copy was merged in on 2026-10-19 and must not be edited. Built zips/.xpi stay out of git (`dist` is ignored). Chrome build also hosts the auto-apply agent (see below) |
| Analytics | Vercel Analytics (cookieless, `Root.jsx`) + Mixpanel product funnel (`services/analytics.js`) — Mixpanel is **opt-in**: nothing inits/sends until `jobtrackr_analytics_consent === 'granted'` (banner after sign-in, toggle in Settings → Data) |
| Tests | Vitest + jsdom — 34 test files |

## Architecture

```
Web / Android shell / Firefox extension
        |
   React + hooks
        |
   IndexedDB  <-- read path, never blocks on network
        |
   syncManager (optimistic writes, queued when offline)
        |
   Supabase Postgres (RLS)  <-- pollManager pulls every 5 minutes
        |
   Vercel /api/*  -->  Claude Haiku, job boards, PDF tooling
```

The **Android app is a Capacitor shell pointed at the live site** (`capacitor.config.json`
→ `server.url`). A web deploy changes the Android app with no store release.

**Android share target** (add a candidature from a shared link, e.g. LinkedIn → Share →
SmartJobTracker): the manifest declares an `ACTION_SEND`/`text/plain` intent-filter and
`MainActivity.java` forwards the shared text to the web layer by polling
`window.__sjtReceiveSharedUrl(text)` (installed by `services/shareIntake.js`) until it's
consumed. On the web, `shareIntake.js` buffers the link and `App.jsx` opens
`LinkedInImport.jsx`, which resolves company/position/location via `/api/fetch-jd` (see
below) and `addJob`s it. The same modal is reachable from the "+" menu by pasting a link.
This is a **native manifest/MainActivity change → needs an APK rebuild** (no new Capacitor
plugin, so `npx cap sync android` is not required, but the web deploy alone won't add the
share target to installed apps).

`/api/fetch-jd` (the generic URL→text scraper used by CV/letter/score) special-cases
**LinkedIn**: a plain fetch of a LinkedIn job returns only the JS shell, so it extracts the
numeric job id from the URL (`/jobs/view/<id>`, slugged variants, or `?currentJobId=`) and
reads LinkedIn's public, auth-free guest fragment
(`/jobs-guest/jobs/api/jobPosting/<id>`) for the title/company/location/description. It
returns `{ text, url, meta:{ company, position, location, source:'linkedin' } }` — the new
`meta` is additive, other callers still read `.text`. Falls back to the page's `og:title`
("`<Company> hiring <Position> in <Location>`") and resolves `lnkd.in` shorteners via the
redirect. Before the generic scrape it reads the public posting APIs of **Ashby / Greenhouse
(incl. embed `for`/`token`) / Lever / Workable** (`atsSource`), and the scrape takes a schema.org
`JobPosting` JSON-LD `description` before tag-stripping. Still SSRF-guarded (`assertSafeUrl`/`safeFetch`) and IP-rate-limited.

File downloads (CV / cover-letter PDF, JSON export, interview transcript) go through
`services/fileSave.js`: a normal browser download on web, but on native a
Filesystem-write + Share-sheet, because the WebView has **no download manager** and a
blob/`<a download>`/`jsPDF.save()` silently no-ops there. This needs `@capacitor/filesystem`
and `@capacitor/share` compiled in — adding/removing any Capacitor plugin requires
`npx cap sync android` **and an APK rebuild** (a plain web deploy is not enough for native
plugin changes).

### Sync engine — the part most likely to break

- Reads come from IndexedDB (`indexeddb.js`); the UI never waits on the network.
- Writes are optimistic; a failed or offline write queues in IndexedDB (`syncManager.js`
  `flushQueue`). The queue drains on `online`, before every poll, after the next successful
  write, and on "Sync now". A failing mutation blocks only its own record for that pass and is
  dropped after 5 attempts (records are whole snapshots, so the next edit re-sends it). Auth
  errors pause the pass without counting. There is no timed backoff — the poll is the retry tick.
- Server changes arrive by polling — `POLL_INTERVAL = 300000` (**5 minutes**, not 30 seconds).
- Conflicts are last-write-wins on `last_modified_at`, with `version` and `device_id` on each row.
  **`updated_at` / `last_modified_at` are Postgres `timestamp` WITHOUT time zone** (migration 001):
  the client writes `…Z`, PostgREST returns the value offset-less, and `new Date()` reads that as
  *local* time (2 h off in Paris — peer edits < 2 h after a local one were discarded). Always pass a
  server timestamp through `normalizeServerTimestamp` (`fieldConversion.js`) before comparing.
- **Deletes are tombstones** (`tombstoneService.js`, tables `deleted_jobs` and
  `deleted_history_entries`). Never delete a row outright — without a tombstone, a delete on
  one device is indistinguishable from a row another device has not yet received, and the row
  resurrects.
- **Base CVs have no tombstone table** — deletion sync is per-device bookkeeping in `cvSync.js`
  (`reconcileRemoteCVs`, called by the poll, which always fetches the full `cvs` list): a CV this
  device has already seen on the server (`jobtrackr_cv_synced_ids`) and that a later *non-empty*
  fetch no longer returns was deleted elsewhere → removed locally instead of re-uploaded by
  `pushAllCVs`; a CV deleted here whose remote delete failed (`jobtrackr_cv_pending_deletes`) is
  not re-downloaded and the delete is retried each poll. An empty server list never deletes
  anything (it is also what an expired session looks like under RLS).
- **History rows are UPSERTED on `(job_id, entry_key)`** (`syncManager.writeJobHistory`, migration 016;
  `entry_key` = `historyEntryKey`, the same key the 013 tombstones use). A write never empties a
  timeline and a peer's fresh entries survive it; only legacy key-less rows and this device's
  tombstoned keys are deleted server-side. Pre-016 the app auto-detects the missing column and
  falls back to the old replace-all for the session (016 applied in prod 2026-09-24).
- `syncCoordinator.js` sequences all of the above; `syncDiagnostic.js` is the debugging entry point.
- **Rich per-job fields ride `jobs.extras` (jsonb, migration 007), not dedicated columns.** The
  whitelist lives in `syncManager.js` `EXTRA_FIELDS`: generated CV/cover letter (`cvSaved`,
  `letterSaved` + version history `letterVersions`), STAR answers, score, interview sessions,
  compensation (`compensation`), the per-application contacts CRM (`contacts` + touchpoints), and
  the saved negotiation draft (`negotiationSaved`), per-round example interviews
  (`interviewExamples`) and the interview memory map (`mindMap`, reset = `{}` not null), plus discovered apply-links / position-open
  checks (`positionLinks`, `positionChecks`). Adding a synced per-job field = add it here;
  no migration needed. The poll unbundles `extras` back onto the job (`pollManager.js`).
  **The `extras` write is a UNION, not an overwrite.** `sendMutationToSupabase` reads the row's
  current `extras` and merges this device's fields in (`mergeServerExtras`, this-device-wins per
  key) — because the blob is written whole and `buildExtras` only carries the fields the *writing*
  device holds. Without the union, a device that edits a job before polling a peer's freshly-added
  extra field wiped it from the server (score/CV/letter/interview data silently not syncing across
  devices). `buildExtras` never emits null, so the union only ever adds — it can't clear a field.
  **To clear an extras field cross-device, write `{}` (not null)**: the union then overwrites the
  server key with an empty object, and the reader treats `{}` as absent (`hasMindMap`,
  `interviewExamples` reset).

### CV ↔ job match score

`src/utils/scoreMatch.js` is the one source of truth (the add-on's `background.js` carries a
twin of `normalizeScoreResult` — keep them in sync). Rules, after the 2026-10-19 review
(`docs/score-review-2026-10-19.md`):

- **Auto-scoring (`useAutoScore`) runs only with the user's OWN key.** The shared trial is
  15 calls / 30 days; background scoring used to eat it silently on load. Trial users keep the
  manual "Score" button. Queue is `todo` → `sent` → others, newest first, 25 calls/session;
  `interview` / `done` / `offer` and closed statuses are never scored.
- **The match score is always computed against the newest BASE CV**, never the tailored
  `cvSaved` (which was generated from the same JD — the score measured the tailoring, not
  the fit). The tailored CV's own number is `cvSaved.atsScore`.
- **Verdict is derived from the score** (≥80 strong / ≥60 good / ≥40 partial), the model's
  verdict is ignored; a response without a numeric score throws (never stored as `0`).
- `scoreSignature` = `base:<cvId>|<jdId>` (manual and auto paths build it the same way via
  `buildScoreSignature`); add-on scores arrive as `ext|<jdId>` and are kept until the JD changes.
  A JD fetched by the auto-scorer from `url` is written back to `jobDescription`.
- The add-on sends its pill / popup / listing-scan score with the import (`{ text, score }`
  under the `jdKey`, `score` on each batch row) so the app doesn't re-score on import; listing
  scores are flagged `scoreDetails.provisional`. Popup scoring goes through the background's
  `COMPUTE_SCORE` (one prompt, one cache keyed on the canonical job id, one 80-char JD rule).
- **Score prose follows the UI language**, not the JD's: the app passes `getAppLanguage()`
  (`appLanguage.js`) into the prompt (`scoreJob.js`); the add-on reads `uiLang` (= the app's
  `jobtrackr_language`, carried over by `sync.js`), falling back to `navigator.language`, and
  the language is part of its score-cache key. The listing scan sends ≤13 cards per call (two
  calls for a 25-card page, merged, so one bad JSON never unscored the whole page), a profile
  summary + up-to-8000-char CV excerpt instead of a 4000-char CV cut, the full 600-char snippet
  and 2500 output tokens. A failed pill score (402 trial exhausted / 429 / network) renders a
  grey pill with the reason (402 → "add your key", click opens the app) instead of vanishing;
  `noCv` / `insufficient` stay silent.
- **No CV → the synced profile stands in** (`scanCandidateBlock(profile, null)`, `cvName:
  'Profil'`) for both the pill and the listing scan; `noCv` only when both are missing. The
  redesigned popup has no scoring UI: it reads the pill's cache (`COMPUTE_SCORE` with
  `cacheOnly: true`, never a Claude call) to show a one-line score and to hand it to the app on
  "Ajouter". Provisional (listing-scan) scores render with a dashed border and a `~` prefix
  (`src/utils/scoreDisplay.js` — presentation helpers live there, not in `ScoreJob.jsx`, which
  must export only components for react-refresh).

### Gmail ingestion

```
Google OAuth (multi-account, silent refresh via GOOGLE_CLIENT_SECRET)
  -> gmail.js           parallel query batches, sent mail + full bodies
  -> claude.js          batch parsing, JSON extraction
  -> enrichTimeline.js  Calendar events, meeting links
  -> job_history        one entry per detected event
```

Recurring failure mode: token freshness across multiple accounts (see commits `9c0f8f8`, `347c45c`).
Anything that was per-device is now per-account — check that assumption when touching this path.

### Auto-apply agent

Opt-in, **Chrome-only**: the add-on fills and submits the application form of a new candidature.

```
useAutoApply (app) -> jobtrackr-apply-request -> add-on background agent loop -> jobtrackr-apply-result -> job.autoApply
```

- **Gate** — per-device toggle `jobtrackr_auto_apply_enabled_at` (`autoApply.js`, ISO timestamp of when it was
  switched on) AND the user's OWN Claude key (`getAiProvider() === 'anthropic'` + key) AND a Chrome add-on
  >= 1.8.0 (`addonSupportsAutoApply`: `data-jobtrackr-ext` version, not Firefox — an old/Firefox add-on never
  answers, so no CV is tailored for it). The toggle can outlive a removed key, so `useAutoApply` re-checks all
  three every run. Shared trial / Gemini / OpenAI never run it.
- **Eligibility** (`autoApplyEligibility`, pure): `addedVia` is `manual`, `link` or `extension` (add-on scan /
  pill import; owner widened it 2026-12-08 — never Gmail/job search), created after the toggle (`createdAt`) —
  OR `autoApplyRequestedAt` set by the bulk-bar "Candidater auto" action or the drawer's "Postuler automatiquement" button (any source, any age; also clears a blocked/failed `autoApply` to retry — `autoApplyRequestPatch`) — has a `url`, status `todo`, no `autoApply` yet, < 10 sends today
  (`AUTO_APPLY_DAILY_CAP`, local day), and no non-`todo` job of the same company (`distinctiveCompanyToken`) in the
  last 90 days. One job at a time, newest first. A job failing ONLY the 90-day company rule is written
  `autoApply: {status:'blocked', reason:'already_applied'}` (`alreadyAppliedPatches`; no status/history change) so
  it shows and is not re-evaluated.
- **Claim** — `job.autoApply = {status:'running', deviceId, startedAt}`. A running claim older than 30 min is
  failed as `stale` (a late `submitted` still overrides it). A per-device localStorage lock
  (`jobtrackr_auto_apply_lock`) stops two tabs handing out jobs at once.
- **Synced fields** — `autoApply`, `addedVia`, `createdAt`, `autoApplyRequestedAt` ride `jobs.extras` (`EXTRA_FIELDS`, no migration).
- **Request** — the app fetches the JD, tailors a CV if `cvSaved` is missing, renders it to a PDF
  (`cvPdf.js` `cvPdfBlob`, also saved to disk), and sends CV data-URL + letter + salary
  (`profile.salaryExpectation`, raised to the job's `compensation` when that is higher in the same currency and period; no expectation → none sent) to the add-on. When `/api/fetch-jd` gives nothing (LinkedIn 429s it), the app asks the add-on (>= 1.8.1) to read the posting in a background tab with the user's session (`jobtrackr-readjob-request` → background `READ_JOB` → `GET_JOB_INFO`, app origin only); that also fills an empty `company`. Still no JD → `blocked/no_jd`.
- **Result** — `status` `submitted` | `blocked` | `failed` (+ `reason`). `submitted` → job `sent`, history note
  "Candidature envoyée automatiquement". **`afterSubmit: true`** = the send button was clicked but no confirmation
  was seen: still marked `sent` ("…(non confirmée)") and counted in the daily cap. Anything else leaves the job `todo`.
- **Sender check** — content.js runs on every page, so its apply bridge is installed only when `location.origin`
  is the app's (`GET_APP_URL`), and the background answers `AUTO_APPLY` / `GET_APPLY_RESULTS` /
  `ACK_APPLY_RESULT` only for `sender.frameId === 0` on the app origin (`isAppSender`, origin compare, not prefix);
  else `forbidden` / no results / no-op.
- **Window events** (content.js bridge): `jobtrackr-apply-request`, `-progress`, `-result`, `-ack`,
  `-results-request` (app asks the add-on to replay stored results once jobs have loaded). The add-on persists
  each result first and deletes it **only on ack**; unacked results expire after 7 days. The app dedupes
  replays (`classifyApplyResult`: wait / apply / ack).
- **Agent loop** (`background.js` + `agent-core.js`): snapshot all frames -> Claude picks ONE tool -> executed with
  trusted CDP input (`chrome.debugger`, focus emulation on). The snapshot includes open dropdown `[role="option"]` items (ranked after buttons in the 150 cap) and a `key` tool (Enter/Escape/Tab/arrows/Backspace) so Workday-style searchable lists can be typed, searched and picked. Limits: 100 steps (then the user is asked: Continuer = +20), 12 min total (tab load included;
  every CDP / attach / countdown script call is time-bounded, past the deadline → `failed: timeout`), "stuck" after
  the same action 3x. **Stuck or `blocked` (except `closed`) pauses instead of ending** (add-on >= 1.8.4, `waitForUser`):
  the tab is brought forward with a "Continuer / Abandonner" overlay, the user fixes the page by hand, and Continuer
  resumes the loop (the model is told the user intervened; stuck counter reset). Pauses extend the deadline but are
  capped at 10 min in total (`AGENT_MAX_PAUSE_MS`), so a run ends before the app's 30-min stale rule (`AUTO_APPLY_STALE_MS`); the drawer shows
  the pause (`progress.action === 'pause'`). A pause also raises a sticky OS notification (`requireInteraction`,
  click → focuses the tab). When a snapshot equals the one before the last action, that step's tool result gets
  `unchanged: true` so the model changes approach instead of repeating (>= 1.8.7). A `click`/`type` on a native `<select>` is refused
  with "use the select tool" (>= 1.8.9): the trusted click opens Chrome's own popup, invisible to the snapshot, which
  eats the next click (LinkedIn Easy Apply "Email address" loops). Snapshot text leaves out `<select>` option lists
  (>= 1.8.10): LinkedIn's 250-country list filled the clipped text and hid "Suivant" and errors. Step buttons (Suivant/Next/Review/Submit/Retour…) rank with form
  controls in the 150 cap (>= 1.8.11): LinkedIn lists every saved CV as radio + button + link, pushing "Suivant" out. Before a send-like click (`looksLikeSubmit`) there is a 10 s on-page countdown.
- **What counts as sent** (`countsAsSubmit`) — the `submit` tool, or a send-like click made after at least one
  successful type/select/check/upload_cv. The posting's opener ("Postuler", "Easy Apply") still gets the countdown
  but never sets `afterSubmit`.
- **New tabs** (`newTabAction`) — `about:blank`/no url → ignored; before any fill → closed and followed in the
  agent tab (target=_blank "Postuler"); after a fill → closed only (privacy links in consent labels). Tab closed →
  `failed: tab_closed`.
- **Rules** — salary: use the expectation if known (convert to the form's period); a REQUIRED salary with none
  known → `blocked(missing_info)`. Consent: tick required consents only; leave marketing / talent-pool boxes unticked.
- **Chrome only** — `manifest.chrome.json` (v1.8.0) adds `debugger`, `notifications`, `webNavigation`. On Firefox
  the app does not even start (version gate above); a stray request still gets `unsupported`. `extension.js` is NOT bumped (no signed build).
- **Status: not yet validated in a real Chrome** — unit tests only; test on a throwaway posting before relying on it.

### Agent API (external agent, personal keys)

`/api/agent?action=…` for an external agent (spec: `spec-api-smartjobtracker-ama.md`). **Not its own
function**: `vercel.json` rewrites `/api/agent` → `/api/deduplicate?route=agent`, which hands off to
`api/_lib/agent.js` before CORS (12-function cap). Keys `sjt_<read|apply>_<secret>` live hashed (sha256) in
`agent_api_keys` (migration 018, RLS on, no policy); the app manages them only via the security-definer
RPCs `agent_key_create` / `agent_key_revoke` / `agent_key_list` (Settings → API → "Accès agent"). The handler
uses the service role, so **every user query goes through `db(userId)`**, which adds the `user_id` filter.
Read actions (`capabilities`, `jobs`, `job`, `profile`) take any key; `claim` / `result` / `add-job` /
`request-apply` / `generate-cv` / `mark-status` / `set-status` need an `apply` key (403 otherwise). **Guards protect before a
send, never block recording a fact** (`docs/ama/spec-regles-override-statuts-2026-12-23.md`): `claim` takes
`override:{type:'low_match', approvedBy:'user'}` (that type only; stored as `extras.applyOverride` with the reasons, valid until
sent; never lifts cooldown/cap); `result` `submitted` without a claim records the send when it carries `evidence`/`confirmation`
(aliases `outcome`, `submittedAt`; no `idempotencyKey` needed; a job already sent answers 200 unchanged); `set-status` sets any
status with no eligibility check, journaled in history + `extras.statusLog` (`todo` needs a `reason` and clears `autoApply`/`sentAt`;
a refusal stores `extras.rejectedAt` + `rejection`, and the 90-day cooldown counts from `rejectedAt`). `mark-status` records an employer
answer (`rejected`/`rejected_ats`/`cancelled` + dated history); `result` with `alreadySent:true` + `evidence` + `sentAt`
records a send made without a claim, on its real day (outside today's cap). A job with match score < 65
(`LOW_MATCH_SCORE`, both twins) or a `missing_requirement` warning is `low_match` (ineligible) until
`autoApplyRequestedAt` is set. The 90-day company rule uses `sameCompany` (equal distinctive token — never substring:
"Team.is" ≠ "Devoteam"). Contract details: `docs/ama/spec-cv-verite-ciblage-2026-12-17.md`. Eligibility (`applyEligible`, claim) is
`api/_lib/agentEligibility.js`, a server twin of `autoApplyEligibility` (Paris day, no `addedVia`/age gate) —
keep its cap / 90-day rule in step with `autoApply.js`. Writes follow the sync rules: `extras` merged into the
row's blob, `updated_at` = now (the poll selects on it) and used as the compare-and-swap (moved → 409,
retry). **The live `jobs` table has NO `version` / `device_id` / `last_modified_at`** even though migration
001 declares them (only `job_history` has them) — selecting or writing one is a PostgREST 400; the test's
fake DB carries the live column lists. History rows are upserted under `historyKeyFor`, a **twin of `historyEntryKey`**
(drift test in `useJobs.test.js`) — any other key makes the app upsert a second copy. A `submitted` result
adds a `sent` entry because status derives from the latest entry. `request-apply` writes `autoApply: null`,
not `{}` (the app reads any truthy `autoApply` as tried). `result` replays are idempotent on
`autoApply.idempotencyKey`. **`generate-cv`** (apply key; also run by `add-job` unless
`generateCv:false`) tailors a CV server-side (spec `docs/ama/spec-generation-cv-auto.md`): JD from
the body's `jobDescription` (≥ 120 chars; backfills a job stored without one, persisted on success), else
`job_description`, else `_lib/fetchJd.js` (a `no_jd` failure carries a `detail`: fetch status/code or length), newest `cvs` row, contact from `cv_profile_json`, then
`_lib/generateCv.js` `runCvGeneration` — the same core `/api/generate-cv` uses — then `verifyCvClaims` (agent path only): a fact check
against the base CV that removes unsupported claims and stores `cvGeneration.warnings` (`removed_claim` /
`unsupported_claim` / `missing_requirement` / `verification_failed`), exposed as `cvGenerationWarnings`. State in
`extras.cvGeneration` (`running` → `ready` | `failed` + `no_jd`/`no_cv`/`ai_error`/`invalid_format`; `cvGenerationStatus`
on `jobs`); a saved CV must pass `cvFormatIssues`. AI: the agent's own `apiKey` in the body, else the
project key ONLY for user ids in `AGENT_SHARED_AI_USERS` (agent keys are self-serve). Synchronous: a
function killed mid-run leaves `running`, retakeable after 10 min. It applies the app's CV generation settings
(`cvSettingsFrom`): base CV choice, ATS level, rules checklist, custom rules and enabled `cv` learned rules,
read from `cv_profile_json.__aux` (`cvPrefs` / `learnedRules`, pushed by `profileSync.js` on every
Settings change) — defaults when absent (newest CV, `max`, all rules on). Call it on
`https://www.smartjobtracker.com`: the apex 308-redirects and clients drop `Authorization` across hosts.

### AI cost gate

All Claude traffic goes through `/api/claude`, for CORS **and** for the trial gate: a caller
without their own key is metered per IP in `shared_key_usage` (migration 003). Past
`SHARED_KEY_TRIAL_LIMIT` calls in `SHARED_KEY_WINDOW_DAYS`, the endpoint returns
`402 {code:'TRIAL_EXHAUSTED'}` and the app prompts for a personal key.

**Web search** (Claude `web_search_20250305` server tool) is wired into
`/api/generate-motivation-letter` to ground the letter in real company facts, but ONLY for
callers using their OWN key (`req.body.apiKey` present) — it is billed per search and the
trial gate meters requests, not searches, so the shared-key path stays search-free. The
handler loops on `stop_reason:'pause_turn'` to let the server tool finish. (Web search is
Anthropic-only — the multi-provider adapter below doesn't carry it, so it fires only on the
Claude path.)

### AI provider selection

The app speaks Anthropic's Messages shape everywhere. `api/_lib/aiProvider.js` (import-only,
no function-count cost) translates a request to **Gemini** or any **OpenAI-compatible** endpoint
and the response back to `{ content: [{ text }] }`, so no endpoint or component changes its
prompt-building or `.content[0].text` parsing. Every AI endpoint (`/api/claude` + the 5 CV/letter
helpers) resolves credentials via `resolveAiCredentials` and calls `callAiMessages`. **Only Claude
has a shared project key** (the free trial above); Gemini/OpenAI require the user's own key — no
shared fallback, and no per-call cost clamp (they're the user's key). On the client, one wrapper
(`services/apiKey.js` `withUserApiKey`) injects `{ provider, model, baseUrl, apiKey }` into every
request body. **Keys are per-device** (localStorage, per provider — anthropic reuses
`jobtrackr_claude_api_key`); the **provider + model + base URL sync** via `user_settings`
(`aiProvider`/`aiModelGemini`/`aiModelOpenai`/`aiBaseUrl`, migration 015 — add to
`fieldConversion.js` `SETTINGS_TO_SUPABASE` only after the columns exist). PDF import (`parse-pdf`)
needs Claude or Gemini; it 422s on an OpenAI-compatible provider.

## Environment variables

Server-side (Vercel only, never in the client bundle):
`ANTHROPIC_API_KEY`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_MAPS_API_KEY`,
`FRANCE_TRAVAIL_CLIENT_ID`, `FRANCE_TRAVAIL_SECRET`, `ADZUNA_APP_ID`, `ADZUNA_APP_KEY`,
`SUPABASE_SERVICE_ROLE_KEY`, `SHARED_KEY_TRIAL_LIMIT`, `SHARED_KEY_WINDOW_DAYS`,
`ALLOWED_ORIGINS`, `CV_MODEL`, `LETTER_MODEL`, `AGENT_SHARED_AI_USERS`
(`GOOGLE_MAPS_API_KEY` powers `/api/jobs` commute; the France Travail + server-side
Adzuna keys power job search. `CV_MODEL` / `LETTER_MODEL` are OPTIONAL model overrides
for `/api/generate-cv` and `/api/generate-motivation-letter` — both default to
`claude-haiku-4-5-20251001`; set to a Sonnet id for higher-quality (costlier)
generation. See `.env.example` for the full annotated list.)

Client-side (compiled into the bundle — public by definition):
`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_GOOGLE_CLIENT_ID`,
`VITE_CLAUDE_MODEL`, `VITE_ADZUNA_APP_ID`, `VITE_ADZUNA_APP_KEY`

Anything prefixed `VITE_` is public. Never move a secret behind that prefix.

## Job statuses

`todo` | `sent` | `reviewing` | `interview` | `done` | `waiting` | `offer` | `rejected` | `rejected_ats` | `cancelled` | `archived`

`done` ("Entretien passé" / "Interview done") is what an `interview` entry resolves to once its day has
passed (`resolveInterviewStatus`, calendar auto-complete). It is an **open** status — verdict pending —
not an outcome: it counts as ongoing, stays on the Kanban, sits under "En cours" on the Préparation
board, triggers the post-interview relance rule, and auto-archives like `sent` after the no-response
window. Treat it as closed nowhere (that misfiling was audit finding #6, 2026-09-30).

## Business rules

- `sent` / `reviewing` / `waiting` with no response after **60 days** → auto-archived
- `rejected` / `rejected_ats` / `cancelled` after **90 days** → auto-archived
- Notes containing ` | ` are split into separate history entries (`splitPipeNotes`)
- **"Today" is the local calendar day**: use `localDateISO()` / `localTimeHM()` (`src/utils/localDate.js`),
  never `new Date().toISOString().split('T')[0]` (UTC day — a Paris user's 00:30 entry landed on
  yesterday). Fixture/demo data and filenames are the only places the UTC form is still acceptable.
- ATS rejections auto-detected: ashbyhq, greenhouse, lever, workable, teamtailor
- **`mergeSameDateEntries` is NOT applied.** The function (defined at `useJobs.js:777`) exists
  but is deliberately skipped (see the "Skip mergeSameDateEntries" comment near `useJobs.js:2069`)
  because it concatenated history entries. Do not re-enable it without fixing that first.

## Commands

```bash
npm run dev          # Vite dev server
npm run build        # run before every push
npm run lint
npm test             # Vitest, single run
npm run test:watch
npx cap sync android # after a build, to update the Android shell
```

PowerShell: `&&` does not chain commands — use `;` or run them separately.
Deploy is automatic on push to `main`.

## Conventions

- New migrations go in `supabase/migrations/` and **must be numbered**. One file
  (`add_email_fields_and_constraints.sql`) is unnumbered and breaks ordering — do not add more.
- RLS is the only thing separating one user's data from another's. Migration 004 exists because
  it was once off. Verify RLS after any schema change.
- Gmail scope stays read-only.
- Generated emails are drafted, never auto-sent.

## Known issues

- Gmail import: email dates sometimes grouped on one date. Fix was attempted in the `claude.js`
  prompt; commit `d38969a` (data-loss/parsing/security pass) may have closed it — **unverified**.
- Old Gmail accounts connected before `GOOGLE_CLIENT_SECRET` was configured have no refresh
  token and fall back to interactive re-auth.
- The legacy `jobtracking-three.vercel.app` origin is gone from the code defaults (`api/_lib/http.js`,
  2026-09-24) but may still sit in the Vercel `ALLOWED_ORIGINS` env var — drop it there too.
- Local Cursor files often out of sync with AI container copies. Verify before overwriting.

## Repository hygiene

The old working-note `.md` files (`SYNC_FIXES`, `AUTOMATION_SYNC_FIX`, `CHECKLIST_COMPLETION`,
`IMPLEMENTATION_SUMMARY`, `DEPLOYMENT_CHECKLIST`, `DEDUPLICATE_SETUP`, `LINKEDIN_POST`,
`NOTIFICATIONS_V1`, `V1_RELEASE_NOTES`) have been moved to `docs/archive/` — they are history,
not documentation (`V1_RELEASE_NOTES.md` in particular still claims 30-second polling). The repo
root now keeps only `README.md`, this file, and the two setup guides (`SETUP_GUIDE.md`,
`SUPABASE_SETUP.md`). Treat this file and the Notion documentation as authoritative.

Lint is baselined: `eslint-suppressions.json` records the pre-existing violations so
`npm run lint` passes while still failing on any NEW error. Regenerate with
`npx eslint . --suppress-all`, or drop stale entries with `npx eslint . --prune-suppressions`.
