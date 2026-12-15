import { useState, useEffect, useMemo, useRef } from 'react'
import { deliverFile } from '../services/fileSave'
import { fetchSalaryForJob, isActiveForSalary, NoClaudeKeyError } from '../services/salaryFetch'
import { hasCompensation } from '../utils/compensation'
import { useSettings, SETTINGS_DEFAULTS } from '../hooks/useSettings'
import { useExtensionDetect } from '../hooks/useExtensionDetect'
import { useExtensionUpdate } from '../hooks/useExtensionUpdate'
import { EXTENSION_XPI_PATH } from '../constants/extension'
import { useJobs, findDuplicateJob } from '../hooks/useJobs'
import { localDateISO } from '../utils/localDate'
import { useLanguage } from '../hooks/useLanguage'
import AgentAccess from './AgentAccess'
import { useCVs } from '../hooks/useCVs'
import CVManager from './CVManager'
import CVGenerationSettings from './CVGenerationSettings'
import BatchCVGenerator from './BatchCVGenerator'
import NotificationSettings from './NotificationSettings'
import UpdateChecker from './UpdateChecker'
import { indexeddb } from '../services/indexeddb'
import { THEMES } from '../utils/themes'
import { getFlag, setFlag, FLAGS } from '../services/featureFlags'
import { loadLocalProfile, pushProfile, pushLocalPrefs, PROFILE_SYNCED_EVENT } from '../services/profileSync'
import { runSyncDiagnostic } from '../services/syncDiagnostic'
import SyncQueueInspector from './SyncQueueInspector'
import { runCalendarDiagnostic } from '../services/calendarDiagnostic'
import { aiFetch, getProviderKey, setProviderKey, getAiProvider } from '../services/apiKey'
import { getAutoApplyEnabledAt, setAutoApplyEnabled } from '../services/autoApply'
import { CURRENCIES } from '../utils/compensation'
import { extractToolsFromJobs, extractToolsFromCVs } from '../utils/toolsExtract'
import { AI_PROVIDERS, AI_PROVIDER_IDS, DEFAULT_AI_PROVIDER } from '../constants/aiProviders'
import { Capacitor } from '@capacitor/core'
import { getAnalyticsConsent, setAnalyticsConsent, ANALYTICS_CONSENT_EVENT } from '../services/analytics'

const PROFILE_KEY = 'jobtrackr_profile'
// CV generation preferences (ATS level, rules checklist, custom rules, base CV)
// live in their own localStorage keys and are edited via the shared
// <CVGenerationSettings> panel (also used in the candidature CV tab).
const PROFILE_DEFAULTS = {
  name: '',
  title: '',
  email: '',
  phone: '',
  linkedin: '',
  website: '',
  experience: '',
  skills: '',
  languages: '',
  education: '',
  motivation: '',
  ai_experience: '',
  recent_project: '',
  homeAddress: '',
  // Reusable tools/technologies the candidate masters. Curated by the user in the
  // "Mes outils" card and folded into every CV generation (see loadProfileTools).
  tools: [],
}

function loadProfile() {
  try { const r = localStorage.getItem(PROFILE_KEY); return r ? { ...PROFILE_DEFAULTS, ...JSON.parse(r) } : { ...PROFILE_DEFAULTS } }
  catch { return { ...PROFILE_DEFAULTS } }
}
function saveProfile(p) {
  try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)) } catch {}
  // Mirror to Supabase so the profile follows the user to other devices
  pushProfile(p)
}

function Card({ title, subtitle, children }) {
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-6">
      {title && <h3 className="text-base font-semibold text-gray-900 mb-1">{title}</h3>}
      {subtitle && <p className="text-sm text-gray-500 mb-4">{subtitle}</p>}
      <div className="space-y-4">{children}</div>
    </div>
  )
}

function Row({ label, hint, children, wide = false }) {
  if (wide) return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium text-gray-700">{label}</p>
      {hint && <p className="text-xs text-gray-500">{hint}</p>}
      {children}
    </div>
  )
  // Mobile: stack the label above a full-width control so text inputs / theme
  // pickers aren't squeezed into a narrow right column (cramped, colliding
  // labels). Desktop (sm+) keeps the original side-by-side row.
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
      <div className="min-w-0 sm:flex-1">
        <p className="text-sm font-medium text-gray-700">{label}</p>
        {hint && <p className="text-xs text-gray-500 mt-0.5">{hint}</p>}
      </div>
      <div className="w-full sm:w-auto sm:shrink-0">{children}</div>
    </div>
  )
}

// Number field you can actually type in. The old version clamped on EVERY
// keystroke (`parseInt('') || min`): clearing "14" snapped to the minimum, and
// typing "5" after that produced "15". Now the text is a local draft — an
// in-range value applies as you type, anything else (empty, out of range) waits
// for blur/Enter, where it is clamped or reverted.
function NumInput({ value, onChange, min = 1, max = 365, suffix }) {
  const [draft, setDraft] = useState(String(value ?? ''))
  // Re-seed the draft when the value changes from outside (reset, remote sync) —
  // adjusted during render rather than in an effect.
  const [seenValue, setSeenValue] = useState(value)
  if (seenValue !== value) {
    setSeenValue(value)
    setDraft(String(value ?? ''))
  }
  const commit = () => {
    const n = parseInt(draft, 10)
    const next = Number.isNaN(n) ? value : Math.max(min, Math.min(max, n))
    setDraft(String(next ?? ''))
    if (next !== value) onChange(next)
  }
  return (
    <div className="flex items-center gap-1.5">
      <input
        type="number"
        min={min}
        max={max}
        value={draft}
        onChange={e => {
          setDraft(e.target.value)
          const n = parseInt(e.target.value, 10)
          if (!Number.isNaN(n) && n >= min && n <= max && n !== value) onChange(n)
        }}
        onBlur={commit}
        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
        className="w-20 text-sm text-center border border-gray-200 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:border-indigo-400 transition-all"
      />
      {suffix && <span className="text-xs text-gray-500">{suffix}</span>}
    </div>
  )
}

function TextInput({ value, onChange, placeholder, multiline = false, rows = 2 }) {
  const cls = "w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:border-indigo-400 transition-all resize-none"
  return multiline
    ? <textarea value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} rows={rows} className={cls} />
    : <input type="text" value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} className={cls} />
}

// The Firefox extension is irrelevant in the native app — drop its settings entry.
const IS_NATIVE = Capacitor.isNativePlatform()

// Sidebar entries, ordered into four families. The `group` key labels the
// section header shown above the first item of each group.
const getCATEGORIES = (t) => [
  { id: 'profile', label: t('settingsSidebar.profile'), icon: '👤', group: t('settingsSidebar.groupYou') },
  { id: 'cv', label: t('settingsSidebar.cv'), icon: '📄', group: t('settingsSidebar.groupYou') },
  { id: 'goals', label: t('settingsSidebar.goals'), icon: '🎯', group: t('settingsSidebar.groupYou') },
  { id: 'api', label: t('settingsSidebar.apiClaude'), icon: '🔑', group: t('settingsSidebar.groupAI') },
  { id: 'automation', label: t('settingsSidebar.automation'), icon: '⚙️', group: t('settingsSidebar.groupAI') },
  { id: 'followups', label: t('settingsSidebar.followups'), icon: '⏰', group: t('settingsSidebar.groupAI') },
  { id: 'notifications', label: t('settingsSidebar.notifications'), icon: '🔔', group: t('settingsSidebar.groupSync') },
  { id: 'data', label: t('settingsSidebar.data'), icon: '💾', group: t('settingsSidebar.groupSync') },
  { id: 'appearance', label: t('settingsSidebar.appearance'), icon: '🎨', group: t('settingsSidebar.groupAdvanced') },
  { id: 'extension', label: t('settingsSidebar.extension'), icon: '🦊', group: t('settingsSidebar.groupAdvanced') },
  { id: 'debug', label: t('settingsSidebar.debug'), icon: '🐛', group: t('settingsSidebar.groupAdvanced') },
  { id: 'about', label: t('settingsMisc.about'), icon: 'ℹ️', group: t('settingsSidebar.groupAdvanced') },
]

export default function Settings({ jobs, syncUserId, onMergeDuplicates, onUpdateJob, initialTab, onReplayTour }) {
  const { settings, updateSetting, resetSettings, loading: settingsLoading } = useSettings()
  const { deduplicateViaServer, addJob } = useJobs()
  const { t, language, setLanguage, availableLanguages } = useLanguage()
  const { cvs } = useCVs()
  const extensionInstalled = useExtensionDetect()
  const extUpdate = useExtensionUpdate()
  const [analyticsConsent, setAnalyticsConsentState] = useState(getAnalyticsConsent)
  useEffect(() => {
    const onChange = () => setAnalyticsConsentState(getAnalyticsConsent())
    window.addEventListener(ANALYTICS_CONSENT_EVENT, onChange)
    return () => window.removeEventListener(ANALYTICS_CONSENT_EVENT, onChange)
  }, [])
  const CATEGORIES = getCATEGORIES(t).filter(c => !(IS_NATIVE && c.id === 'extension'))
  const [activeTab, setActiveTab] = useState(initialTab || 'profile')
  // Mobile: Settings is a grouped-list landing that pushes into a section.
  // Drill straight in when App requested a specific tab (e.g. the API-key nudge).
  const [mobileDrilled, setMobileDrilled] = useState(!!initialTab)
  const [confirmReset, setConfirmReset] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [currentTheme, setCurrentTheme] = useState(() => localStorage.getItem('jobtrackr_theme') || 'light')
  const [jobSearchFlag, setJobSearchFlag] = useState(() => getFlag(FLAGS.JOB_SEARCH))
  // New layout is ON by default; this flag is a "revert to old design" switch.
  const [legacyLayoutFlag, setLegacyLayoutFlag] = useState(() => getFlag(FLAGS.LEGACY_LAYOUT))
  // Cross-device deletion sync is ON by default; the flag is a "disable" kill-switch.
  const [crossDeleteDisabled, setCrossDeleteDisabled] = useState(() => getFlag(FLAGS.CROSS_DEVICE_DELETE_OFF))
  // Auto-fill remuneration from the web when a job is added — opt-in (default off).
  const [autoSalaryFlag, setAutoSalaryFlag] = useState(() => getFlag(FLAGS.AUTO_FILL_SALARY))
  const [syncDiag, setSyncDiag] = useState(null)
  const [syncDiagLoading, setSyncDiagLoading] = useState(false)
  const [calDiag, setCalDiag] = useState(null)
  const [calDiagLoading, setCalDiagLoading] = useState(false)

  // Listen for theme changes
  useEffect(() => {
    const handleThemeChange = (e) => {
      console.log('🎨 Settings heard theme-changed event:', e.detail.theme)
      setCurrentTheme(e.detail.theme)
    }
    window.addEventListener('theme-changed', handleThemeChange)
    return () => window.removeEventListener('theme-changed', handleThemeChange)
  }, [])

  // Debug: log currentTheme whenever it changes
  useEffect(() => {
    console.log('🎨 Settings currentTheme state updated to:', currentTheme)
  }, [currentTheme])
  const [confirmDeleteHistory, setConfirmDeleteHistory] = useState(false)
  const [deleteHistoryDetails, setDeleteHistoryDetails] = useState(null)
  const [deleteHistoryLoading, setDeleteHistoryLoading] = useState(false)
  const [deleteHistoryResult, setDeleteHistoryResult] = useState(null)
  const [deleteHistoryError, setDeleteHistoryError] = useState(null)
  const [exportDone, setExportDone] = useState(false)
  const [importError, setImportError] = useState(null)
  const [importResult, setImportResult] = useState(null) // { added, skipped }
  const [serverDedupLoading, setServerDedupLoading] = useState(false)
  const [serverDedupResult, setServerDedupResult] = useState(null)
  const [serverDedupError, setServerDedupError] = useState(null)
  // Bulk "fill remuneration from the web" (Data tab).
  const [salaryFillConfirm, setSalaryFillConfirm] = useState(false)
  const [salaryFillLoading, setSalaryFillLoading] = useState(false)
  const [salaryFillProgress, setSalaryFillProgress] = useState({ done: 0, total: 0 })
  const [salaryFillResult, setSalaryFillResult] = useState(null)
  const [salaryFillError, setSalaryFillError] = useState(null)
  const salaryAbortRef = useRef(null)

  // AI provider + key state. The provider choice + model live in synced settings;
  // each provider's key stays per-device in localStorage (services/apiKey.js).
  const aiProvider = AI_PROVIDERS[settings.aiProvider] ? settings.aiProvider : DEFAULT_AI_PROVIDER
  const providerMeta = AI_PROVIDERS[aiProvider]
  const activeModel = providerMeta.settingsModelKey
    ? ((settings[providerMeta.settingsModelKey] || '').trim() || providerMeta.defaultModel)
    : providerMeta.defaultModel
  // Init from the active provider's stored key. getProviderKey() with no arg
  // reads the synced provider from the localStorage settings mirror, so this is
  // correct even before the React settings state finishes loading from IndexedDB.
  const [apiKey, setApiKey] = useState(() => getProviderKey() || '')
  const [apiKeySaved, setApiKeySaved] = useState(false)
  // Auto-apply is per-device and needs the user's OWN Claude key (agent runs on /api/claude).
  const [autoApplyOn, setAutoApplyOn] = useState(() => !!getAutoApplyEnabledAt())
  const canAutoApply = getAiProvider() === 'anthropic' && !!getProviderKey('anthropic')
  const toggleAutoApply = (on) => { setAutoApplyEnabled(on); setAutoApplyOn(on) }
  const [apiKeyVisible, setApiKeyVisible] = useState(false)
  const [apiKeyTested, setApiKeyTested] = useState(false)
  const [apiKeyTestLoading, setApiKeyTestLoading] = useState(false)
  const [apiKeyTestError, setApiKeyTestError] = useState(null)
  // Switch provider: persist the choice (syncs) and swap the key field to that
  // provider's stored key. Done in the change handler (not an effect) so the key
  // reload is an explicit user action, not a cascading render.
  const handleProviderChange = (newProvider) => {
    updateSetting('aiProvider', newProvider)
    setApiKey(getProviderKey(newProvider) || '')
    setApiKeySaved(false)
    setApiKeyTested(false)
    setApiKeyTestError(null)
  }

  // Profile state
  const [profile, setProfile] = useState(loadProfile)
  const [profileSaved, setProfileSaved] = useState(false)
  const [extracting, setExtracting] = useState(false)
  const [extractError, setExtractError] = useState(null)

  // Automation tab — grey out "Save & Sync" while nothing changed, and give
  // non-blocking inline feedback instead of a native alert(). updateSetting already
  // persists+syncs each field live, so the baseline is "as loaded / last synced here".
  const AUTOMATION_KEYS = ['archiveSentDays', 'archiveRejectedDays', 'autoRefreshHours', 'gmailPeriodDays', 'checkPositionAfterDays']
  const snapshotAutomation = () => Object.fromEntries(AUTOMATION_KEYS.map(k => [k, settings[k]]))
  const [savedAutomation, setSavedAutomation] = useState(null)
  const [autoSaveState, setAutoSaveState] = useState(null) // null | 'saved' | 'error'
  // Capture the baseline ONCE, after settings finish loading from IndexedDB
  // (they start as SETTINGS_DEFAULTS, so a first-render snapshot would be wrong).
  useEffect(() => {
    if (!settingsLoading && !savedAutomation) setSavedAutomation(snapshotAutomation())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsLoading])
  const automationDirty = !!savedAutomation && AUTOMATION_KEYS.some(k => settings[k] !== savedAutomation[k])

  const updateProfile = (key, value) => setProfile(p => ({ ...p, [key]: value }))
  const handleSaveProfile = () => {
    saveProfile(profile)
    setProfileSaved(true)
    setTimeout(() => setProfileSaved(false), 2000)
  }

  // ── Mes outils (reusable tools bank) ────────────────────────────────────────
  // The curated set is stored on the profile (`tools`) and folded into every CV
  // generation. It is seeded two ways the user can one-click: the tools required
  // across their past candidatures, and the tools already present in their CV.
  const [toolInput, setToolInput] = useState('')
  // Memoized so its reference is stable across renders (it feeds the suggestion
  // useMemos' dependency arrays below).
  const profileTools = useMemo(() => (Array.isArray(profile.tools) ? profile.tools : []), [profile.tools])
  const hasTool = (name) => profileTools.some(x => x.toLowerCase() === name.toLowerCase())
  const addTool = (name) => {
    const v = (name || '').trim()
    if (!v || hasTool(v)) return
    setProfile(p => ({ ...p, tools: [...(Array.isArray(p.tools) ? p.tools : []), v] }))
  }
  const removeTool = (name) =>
    setProfile(p => ({ ...p, tools: (Array.isArray(p.tools) ? p.tools : []).filter(x => x !== name) }))
  const commitToolInput = () => { addTool(toolInput); setToolInput('') }

  // Suggestions mined deterministically (no AI call) — the ones not already in the
  // bank. Job suggestions are ranked by how often the tool recurs across postings.
  const jobToolSuggestions = useMemo(() => {
    const owned = new Set(profileTools.map(x => x.toLowerCase()))
    return extractToolsFromJobs(jobs).filter(name => !owned.has(name.toLowerCase())).slice(0, 30)
  }, [jobs, profileTools])
  const cvToolSuggestions = useMemo(() => {
    const owned = new Set(profileTools.map(x => x.toLowerCase()))
    return extractToolsFromCVs(cvs).filter(name => !owned.has(name.toLowerCase())).slice(0, 30)
  }, [cvs, profileTools])

  // Refresh the form when a remote profile is pulled in on another device's sync.
  useEffect(() => {
    const onSynced = (e) => { if (e.detail) setProfile(p => ({ ...p, ...e.detail })) }
    window.addEventListener(PROFILE_SYNCED_EVENT, onSynced)
    return () => window.removeEventListener(PROFILE_SYNCED_EVENT, onSynced)
  }, [])

  const handleSaveApiKey = () => {
    if (!apiKey.trim()) {
      setApiKeyTestError(t('settingsAPI.errorEmpty'))
      return
    }
    setProviderKey(aiProvider, apiKey)
    setApiKeySaved(true)
    setApiKeyTestError(null)
    setTimeout(() => setApiKeySaved(false), 2000)
  }

  const handleTestApiKey = async () => {
    if (!apiKey.trim()) {
      setApiKeyTestError(t('settingsAPI.errorEnterBeforeTest'))
      return
    }

    setApiKeyTestLoading(true)
    setApiKeyTestError(null)
    setApiKeyTested(false)

    try {
      const res = await fetch('/api/claude', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: aiProvider,
          apiKey: apiKey.trim(),
          model: activeModel,
          ...(providerMeta.needsBaseUrl ? { baseUrl: (settings.aiBaseUrl || '').trim() } : {}),
          max_tokens: 100,
          system: 'You are a helpful assistant.',
          messages: [{ role: 'user', content: 'Simply say "OK" to confirm your API is working.' }],
        }),
      })

      const data = await res.json()

      if (!res.ok) {
        setApiKeyTestError(data.error?.message || data.error || `API Error: ${res.status}`)
      } else {
        setApiKeyTested(true)
        setTimeout(() => setApiKeyTested(false), 3000)
      }
    } catch (e) {
      setApiKeyTestError(e.message || t('settingsAPI.errorConnection'))
    } finally {
      setApiKeyTestLoading(false)
    }
  }

  const handleClearApiKey = () => {
    setApiKey('')
    setProviderKey(aiProvider, '')
    setApiKeySaved(true)
    setApiKeyTestError(null)
    setTimeout(() => setApiKeySaved(false), 2000)
  }

  // Active candidatures that carry no compensation yet — the bulk filler's targets.
  const salaryTargets = useMemo(
    () => (jobs || []).filter(j => isActiveForSalary(j) && !hasCompensation(j.compensation)),
    [jobs]
  )
  // Cap one run so a huge backlog can't fan out into a costly wall of web searches.
  const SALARY_FILL_MAX = 60

  // Research remuneration for each active candidature missing it and write it to
  // job.compensation. Sequential (one web search at a time), abortable, and
  // idempotent — a filled job gains compensation so the next run skips it.
  async function handleFillSalaries() {
    const batch = salaryTargets.slice(0, SALARY_FILL_MAX)
    if (!batch.length) return
    const ctrl = new AbortController()
    salaryAbortRef.current = ctrl
    setSalaryFillError(null)
    setSalaryFillResult(null)
    setSalaryFillLoading(true)
    setSalaryFillProgress({ done: 0, total: batch.length })

    let filled = 0, empty = 0, errors = 0
    for (let i = 0; i < batch.length; i++) {
      if (ctrl.signal.aborted) break
      try {
        const patch = await fetchSalaryForJob(batch[i], { signal: ctrl.signal })
        const now = new Date().toISOString()
        // Mark researched either way so the background auto-fill never re-pays for it.
        if (patch) { onUpdateJob?.(batch[i].id, { compensation: patch, salaryFetchedAt: now }); filled++ }
        else { onUpdateJob?.(batch[i].id, { salaryFetchedAt: now }); empty++ }
      } catch (e) {
        if (e?.name === 'AbortError') break
        if (e instanceof NoClaudeKeyError || e?.code === 'NO_CLAUDE_KEY') {
          setSalaryFillError('NO_KEY')
          break
        }
        errors++
      }
      setSalaryFillProgress({ done: i + 1, total: batch.length })
    }

    salaryAbortRef.current = null
    setSalaryFillLoading(false)
    setSalaryFillResult({ filled, empty, errors, skipped: salaryTargets.length - batch.length })
  }

  const handleServerDedup = async () => {
    setServerDedupLoading(true)
    setServerDedupError(null)
    setServerDedupResult(null)
    try {
      const result = await deduplicateViaServer()
      setServerDedupResult(result)
      setTimeout(() => setServerDedupResult(null), 5000)
    } catch (error) {
      setServerDedupError(error.message)
      setTimeout(() => setServerDedupError(null), 5000)
    } finally {
      setServerDedupLoading(false)
    }
  }

  async function handleExtractFromCV() {
    try {
      if (!cvs.length) { setExtractError('No CV uploaded — go to My CV to add one.'); return }
      // Most recent CV, like App's baseCV (this used to pick the OLDEST and sort
      // the hook's array in place).
      const cv = [...cvs].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0]
      setExtracting(true)
      setExtractError(null)
      // aiFetch: a 402 from the shared-key trial raises the "add your key" prompt.
      const res = await aiFetch('/api/extract-profile', { cvText: cv.text })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error?.message || data.error || 'Extraction error')
      // Preserve the user-curated tools bank across a re-extract — extract-profile
      // rebuilds the profile from the CV and doesn't know about `tools`, so without
      // this a re-extract would silently wipe the reusable set.
      const extracted = { ...data.profile, tools: Array.isArray(profile.tools) ? profile.tools : [], salaryExpectation: profile.salaryExpectation, extractedFrom: cv.name }
      saveProfile(extracted)
      setProfile(extracted)
      setProfileSaved(true)
      setTimeout(() => setProfileSaved(false), 3000)
    } catch (e) {
      setExtractError(e.message)
    }
    setExtracting(false)
  }

  async function handleExport() {
    const data = { jobs, exportedAt: new Date().toISOString(), version: '1.0' }
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    // deliverFile handles the native shell (share sheet); on web it's a download.
    await deliverFile(blob, `jobtrackr-export-${new Date().toISOString().slice(0, 10)}.json`, 'application/json')
    setExportDone(true)
    setTimeout(() => setExportDone(false), 2000)
  }

  function handleImport(e) {
    const file = e.target.files?.[0]
    if (!file) return
    setImportError(null)
    setImportResult(null)
    const reader = new FileReader()
    reader.onload = ev => {
      try {
        const data = JSON.parse(ev.target.result)
        const incoming = data.jobs || (Array.isArray(data) ? data : null)
        if (!Array.isArray(incoming)) throw new Error('Invalid format')
        // Go through addJob (IndexedDB + sync queue) — the read path is IndexedDB,
        // so the old localStorage `jobtrackr_applications` write was a silent no-op
        // (its only reader, the legacy migration, never runs). "Merge without
        // duplicates": skip a row whose id is already known or whose
        // company+position already exists (same rule as the add form).
        const known = jobs || []
        const knownIds = new Set(known.map(j => j.id))
        let added = 0, skipped = 0
        for (const raw of incoming) {
          if (!raw || typeof raw !== 'object' || !raw.company) { skipped++; continue }
          if ((raw.id && knownIds.has(raw.id)) || findDuplicateJob(known, raw.company, raw.position)) { skipped++; continue }
          // addJob mints a fresh id/updated_at and reads the timeline from _history.
          const { id: _id, updated_at: _u, history, ...rest } = raw
          addJob({ ...rest, status: rest.status || 'sent', date: rest.date || localDateISO(), _history: Array.isArray(history) && history.length ? history : undefined })
          added++
        }
        setImportResult({ added, skipped })
        // The app's own useJobs instance re-reads IndexedDB on reload.
        if (added > 0) setTimeout(() => window.location.reload(), 1500)
      } catch (err) {
        setImportError(err.message || 'Error reading file')
      }
    }
    reader.readAsText(file)
    e.target.value = ''
  }

  function clearEmailCache() {
    localStorage.removeItem('jobtrackr_email_cache')
    setConfirmClear(false)
  }

  async function getHistoryDetails() {
    try {
      const allJobs = jobs || []
      const totalHistoryEntries = allJobs.reduce((sum, job) => sum + (job.history?.length || 0), 0)
      setDeleteHistoryDetails({
        jobsWithHistory: allJobs.filter(j => j.history?.length > 0).length,
        totalHistoryEntries,
        totalJobs: allJobs.length
      })
    } catch (err) {
      console.error('Failed to get history details:', err)
      setDeleteHistoryDetails(null)
    }
  }

  async function handleDeleteAllHistory() {
    if (!deleteHistoryDetails) return
    setDeleteHistoryLoading(true)
    setDeleteHistoryError(null)
    setDeleteHistoryResult(null)

    try {
      // Auth check BEFORE touching anything — the old flow wiped IndexedDB first
      // and only then threw here, leaving local and server out of step.
      if (!syncUserId) throw new Error('User not authenticated')
      if (typeof onUpdateJob !== 'function') throw new Error('Job updater unavailable')

      const allJobs = jobs || []
      let deletedCount = 0

      // Go through updateJob (App's instance): it tombstones every removed entry
      // key locally + in deleted_history_entries and upserts the (empty) timeline
      // server-side. A raw `job_history.delete()` + IndexedDB write bypassed both,
      // so a peer device's next write re-upserted its copy and the history came
      // back (tombstones are the ONLY thing that makes a deletion stick).
      for (const job of allJobs) {
        if (job.history?.length > 0) {
          deletedCount += job.history.length
          onUpdateJob(job.id, { history: [] })
        }
      }

      setDeleteHistoryResult({ deletedCount, jobsAffected: deleteHistoryDetails.jobsWithHistory })
      setConfirmDeleteHistory(false)
      setDeleteHistoryDetails(null)
      // No reload: state updates in place, and a reload could cut the queued
      // Supabase writes short.
    } catch (err) {
      setDeleteHistoryError(err.message)
      console.error('Delete history error:', err)
    } finally {
      setDeleteHistoryLoading(false)
    }
  }

  // Reset THIS DEVICE: wipe the IndexedDB read path + every local jobtrackr_/jt_ key.
  // The old version removed six legacy localStorage keys and reloaded — the app
  // reads IndexedDB, so nothing visibly changed. Synced data is re-pulled from
  // Supabase on the next sign-in (this is a local reset, not an account wipe — the
  // hint copy says so). The Supabase session itself (sb-* keys) is kept.
  async function handleFullReset() {
    try { await indexeddb.clearAll() } catch (err) { console.warn('IndexedDB clear failed:', err) }
    try {
      Object.keys(localStorage)
        .filter(k => k.startsWith('jobtrackr_') || k.startsWith('jt_'))
        .forEach(k => localStorage.removeItem(k))
    } catch { /* ignore */ }
    window.location.reload()
  }

  const currentCategory = CATEGORIES.find(c => c.id === activeTab)

  return (
    <div className="flex h-[calc(100vh-8rem)] bg-white overflow-hidden">
      {/* Sidebar — desktop only (mobile uses the grouped-list landing below) */}
      <div className="hidden sm:flex sm:w-56 bg-white border-r border-gray-200 flex-col overflow-y-auto">
        <div className="p-5 space-y-1.5">
          {CATEGORIES.map((cat, i) => {
            // Render a group header before the first item of each family.
            const showHeader = i === 0 || CATEGORIES[i - 1].group !== cat.group
            return (
              <div key={cat.id}>
                {showHeader && (
                  <p className={`px-4 text-[11px] font-semibold text-gray-400 uppercase tracking-wider ${i === 0 ? 'pb-1.5' : 'pt-4 pb-1.5'}`}>
                    {cat.group}
                  </p>
                )}
                <button
                  onClick={() => setActiveTab(cat.id)}
                  className={`w-full text-left px-4 py-2.5 rounded-lg text-sm font-medium transition-all flex items-center gap-3 ${
                    activeTab === cat.id
                      ? 'bg-indigo-100 text-indigo-700'
                      : 'text-gray-700 hover:bg-gray-100'
                  }`}
                >
                  <span className="text-lg">{cat.icon}</span>
                  <span>{cat.label}</span>
                </button>
              </div>
            )
          })}
        </div>
      </div>

      {/* Mobile: grouped-list landing — tap a section to push into it */}
      {!mobileDrilled && (
        <div className="sm:hidden flex-1 overflow-y-auto bg-gray-50">
          <div className="p-4">
            <h1 className="text-2xl font-bold text-gray-900 mb-4 px-1">{t('nav.tabs.settings')}</h1>
            {['groupYou', 'groupAI', 'groupSync', 'groupAdvanced'].map(groupKey => {
              const label = t(`settingsSidebar.${groupKey}`)
              const items = CATEGORIES.filter(c => c.group === label)
              if (items.length === 0) return null
              return (
                <div key={groupKey} className="mb-5">
                  <p className="px-1 pb-1.5 text-[11px] font-semibold text-gray-400 uppercase tracking-wider">{label}</p>
                  <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
                    {items.map((cat, i) => (
                      <button
                        key={cat.id}
                        onClick={() => { setActiveTab(cat.id); setMobileDrilled(true) }}
                        className={`w-full flex items-center gap-3 px-4 py-3.5 text-left active:bg-gray-50 transition-colors ${i > 0 ? 'border-t border-gray-100' : ''}`}
                      >
                        <span className="w-8 h-8 rounded-lg bg-gray-100 flex items-center justify-center text-lg shrink-0">{cat.icon}</span>
                        <span className="flex-1 text-sm font-medium text-gray-800">{cat.label}</span>
                        <svg className="w-4 h-4 text-gray-300 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" /></svg>
                      </button>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Main Content — desktop always; mobile only after drilling into a section */}
      <div className={`${mobileDrilled ? 'flex' : 'hidden'} sm:flex flex-1 overflow-y-auto flex-col`}>
        <div className="max-w-3xl mx-auto p-6 sm:p-8 w-full">
          {/* Header: back button (mobile) + title */}
          <div className="flex items-center gap-3 mb-8">
            <button
              onClick={() => setMobileDrilled(false)}
              aria-label={language === 'en' ? 'Back' : 'Retour'}
              className="sm:hidden shrink-0 w-9 h-9 -ml-1 flex items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
            </button>
            <div>
              <h1 className="text-2xl sm:text-3xl font-bold text-gray-900">{currentCategory?.icon} {currentCategory?.label}</h1>
              <p className="text-gray-500 text-sm mt-1">
                {activeTab === 'profile' && t('settingsDesc.profile')}
                {activeTab === 'cv' && t('settingsDesc.cv')}
                {activeTab === 'goals' && t('settingsDesc.goals')}
                {activeTab === 'automation' && t('settingsDesc.automation')}
                {activeTab === 'api' && t('settingsDesc.apiClaude')}
                {activeTab === 'notifications' && t('settingsDesc.notifications')}
                {activeTab === 'followups' && t('settingsDesc.followups')}
                {activeTab === 'appearance' && t('settingsDesc.appearance')}
                {activeTab === 'data' && t('settingsDesc.data')}
                {activeTab === 'extension' && t('settingsDesc.extension')}
                {activeTab === 'debug' && t('settingsDesc.debug')}
                {activeTab === 'about' && t('settingsMisc.aboutSubtitle')}
              </p>
            </div>
          </div>

          <div className="space-y-6">
            {/* Profile Tab */}
            {activeTab === 'profile' && (
              <>
                <Card subtitle={t('settingsProfile.autoFillSubtitle')}>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center bg-gradient-to-r from-indigo-50 to-violet-50 border border-indigo-200 rounded-lg px-4 py-3 -mx-2">
                    <div className="flex items-center gap-3 flex-1 min-w-0">
                      <span className="text-xl shrink-0">✨</span>
                      <div className="min-w-0">
                        {profile?.extractedFrom
                          ? <p className="text-xs text-indigo-700">{`${t('settingsProfile.profileExtractedFrom')} `}<strong>{profile.extractedFrom}</strong>{profile.extractedAt ? ` · ${new Date(profile.extractedAt).toLocaleDateString(language === 'fr' ? 'fr-FR' : 'en-US')}` : ''}</p>
                          : <p className="text-xs text-indigo-700 font-medium">{t('settingsProfile.zeroManualEntry')}</p>
                        }
                      </div>
                    </div>
                    <button
                      onClick={handleExtractFromCV}
                      disabled={extracting}
                      className="shrink-0 w-full sm:w-auto justify-center text-xs font-semibold bg-indigo-600 text-white px-3 py-1.5 rounded-lg hover:bg-indigo-700 active:scale-95 transition-all disabled:opacity-50 flex items-center gap-1.5 whitespace-nowrap"
                    >
                      {extracting
                        ? <><span className="w-3 h-3 border border-white/40 border-t-white rounded-full animate-spin inline-block" /> {t('settingsProfile.extractingFromCV')}…</>
                        : profile?.extractedFrom ? t('settingsProfile.reExtract') : t('settingsProfile.extract')
                      }
                    </button>
                  </div>
                  {extractError && <p className="text-xs text-red-500">{extractError}</p>}
                </Card>

                <Card title={t('settingsProfile.basicInfo')}>
                  <Row label={t('settingsProfile.fullName')} hint={t('settingsProfile.fullNameHint')}>
                    <TextInput value={profile.name} onChange={v => updateProfile('name', v)} placeholder="Alexandre Leblanc" />
                  </Row>
                  <Row label={t('settingsProfile.jobTitle')}>
                    <TextInput value={profile.title} onChange={v => updateProfile('title', v)} placeholder="Senior Product Manager" />
                  </Row>
                  <Row label={t('settingsProfile.email')} hint={t('settingsProfile.emailHint')}>
                    <TextInput value={profile.email} onChange={v => updateProfile('email', v)} placeholder="devilalex@example.com" />
                  </Row>
                  <Row label={t('settingsProfile.phone')} hint={t('settingsProfile.phoneHint')}>
                    <TextInput value={profile.phone} onChange={v => updateProfile('phone', v)} placeholder="+33 6 12 34 56 78" />
                  </Row>
                  <Row label={t('settingsProfile.linkedin')} hint={t('settingsProfile.linkedinHint')}>
                    <TextInput value={profile.linkedin} onChange={v => updateProfile('linkedin', v)} placeholder="https://linkedin.com/in/devilalex" />
                  </Row>
                  <Row label={t('settingsProfile.website')} hint={t('settingsProfile.websiteHint')}>
                    <TextInput value={profile.website} onChange={v => updateProfile('website', v)} placeholder="https://devilalex.com" />
                  </Row>
                  <Row label={t('settingsProfile.languages')}>
                    <TextInput value={profile.languages} onChange={v => updateProfile('languages', v)} placeholder="Français (natif), Anglais (courant)" />
                  </Row>
                  <Row label={t('settingsProfile.education')}>
                    <TextInput value={profile.education} onChange={v => updateProfile('education', v)} placeholder="Ingénieur Arts & Métiers" />
                  </Row>
                </Card>

                <Card title={t('settingsMisc.commuteTitle')} subtitle={t('settingsMisc.commuteSubtitle')}>
                  <Row label={t('settingsMisc.homeAddress')} hint={t('settingsMisc.homeAddressHint')}>
                    <TextInput value={profile.homeAddress} onChange={v => updateProfile('homeAddress', v)} placeholder="123 Rue de Paris, Paris, France" />
                  </Row>
                </Card>

                <Card title={t('settingsProfile.experienceAndSkills')}>
                  <Row label={t('settingsProfile.companies')} wide hint={t('settingsProfile.companiesHint')}>
                    <TextInput
                      multiline
                      rows={3}
                      value={Array.isArray(profile.companies) ? profile.companies.join('\n') : (profile.companies || '')}
                      onChange={v => updateProfile('companies', v.split('\n').filter(c => c.trim()))}
                      placeholder="Acme Inc (2020-2023)&#10;Google (2018-2020)&#10;Startup XYZ (2015-2018)"
                    />
                  </Row>
                  <Row label={t('settingsProfile.experienceSummary')} wide hint={t('settingsProfile.experienceSummaryHint')}>
                    <TextInput multiline rows={3} value={profile.experience} onChange={v => updateProfile('experience', v)} placeholder="18 years of experience in product management..." />
                  </Row>
                  <Row label={t('settingsProfile.keySkills')} wide hint={t('settingsProfile.keySkillsHint')}>
                    <TextInput multiline rows={2} value={profile.skills} onChange={v => updateProfile('skills', v)} placeholder="Product strategy, OKR, Agile, Data analytics..." />
                  </Row>
                  <Row label={t('settingsProfile.aiExperience')} wide>
                    <TextInput multiline rows={2} value={profile.ai_experience} onChange={v => updateProfile('ai_experience', v)} placeholder="Claude API, ComfyUI, SmartJobTracker..." />
                  </Row>
                  <Row label={t('settingsProfile.motivation')} wide>
                    <TextInput multiline rows={2} value={profile.motivation} onChange={v => updateProfile('motivation', v)} placeholder="Passionate about products that solve real problems..." />
                  </Row>
                </Card>

                <Card title={t('settingsProfile.salaryTitle')} subtitle={t('settingsProfile.salarySubtitle')}>
                  <div className="flex gap-2">
                    <input
                      type="number" min="0"
                      aria-label={t('settingsProfile.salaryTitle')}
                      value={profile.salaryExpectation?.amount ?? ''}
                      onChange={e => updateProfile('salaryExpectation', { currency: 'EUR', period: 'year', ...profile.salaryExpectation, amount: e.target.value === '' ? '' : Number(e.target.value) })}
                      className="flex-1 min-w-0 text-sm border border-gray-200 rounded-lg px-3 py-2"
                    />
                    <select
                      value={profile.salaryExpectation?.currency || 'EUR'}
                      onChange={e => updateProfile('salaryExpectation', { period: 'year', ...profile.salaryExpectation, currency: e.target.value })}
                      className="text-sm border border-gray-200 rounded-lg px-2 py-2"
                    >
                      {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                    <select
                      value={profile.salaryExpectation?.period || 'year'}
                      onChange={e => updateProfile('salaryExpectation', { currency: 'EUR', ...profile.salaryExpectation, period: e.target.value })}
                      className="text-sm border border-gray-200 rounded-lg px-2 py-2"
                    >
                      <option value="year">{t('settingsProfile.salaryYear')}</option>
                      <option value="month">{t('settingsProfile.salaryMonth')}</option>
                    </select>
                  </div>
                </Card>

                {/* Mes outils — reusable tools bank, folded into every CV generation */}
                <Card title={t('settingsProfile.toolsTitle')} subtitle={t('settingsProfile.toolsSubtitle')}>
                  {/* Current bank */}
                  {profileTools.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {profileTools.map(name => (
                        <span key={name} className="inline-flex items-center gap-1.5 text-xs font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-full pl-3 pr-1.5 py-1">
                          {name}
                          <button
                            type="button"
                            onClick={() => removeTool(name)}
                            aria-label={`${t('settingsProfile.toolsRemove')} ${name}`}
                            className="w-4 h-4 flex items-center justify-center rounded-full text-indigo-400 hover:bg-indigo-200 hover:text-indigo-800 transition-colors leading-none"
                          >✕</button>
                        </span>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-gray-400">{t('settingsProfile.toolsEmpty')}</p>
                  )}

                  {/* Free-text add */}
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={toolInput}
                      onChange={e => setToolInput(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitToolInput() } }}
                      placeholder={t('settingsProfile.toolsPlaceholder')}
                      className="flex-1 min-w-0 text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:border-indigo-400 transition-all"
                    />
                    <button
                      type="button"
                      onClick={commitToolInput}
                      disabled={!toolInput.trim()}
                      className="shrink-0 text-sm font-semibold px-4 py-2 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      {t('settingsProfile.toolsAdd')}
                    </button>
                  </div>

                  {/* Suggestions from past candidatures */}
                  {jobToolSuggestions.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-gray-500">🎯 {t('settingsProfile.toolsFromApplications')}</p>
                        <button type="button" onClick={() => jobToolSuggestions.forEach(addTool)} className="text-xs font-medium text-indigo-600 hover:text-indigo-800">
                          {t('settingsProfile.toolsAddAll')}
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {jobToolSuggestions.map(name => (
                          <button key={name} type="button" onClick={() => addTool(name)}
                            className="inline-flex items-center gap-1 text-xs font-medium bg-gray-50 text-gray-600 border border-gray-200 border-dashed rounded-full px-3 py-1 hover:border-indigo-400 hover:text-indigo-600 hover:bg-indigo-50 transition-colors">
                            <span className="text-indigo-400">+</span>{name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Suggestions from the imported CV */}
                  {cvToolSuggestions.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-gray-500">📄 {t('settingsProfile.toolsFromCV')}</p>
                        <button type="button" onClick={() => cvToolSuggestions.forEach(addTool)} className="text-xs font-medium text-indigo-600 hover:text-indigo-800">
                          {t('settingsProfile.toolsAddAll')}
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {cvToolSuggestions.map(name => (
                          <button key={name} type="button" onClick={() => addTool(name)}
                            className="inline-flex items-center gap-1 text-xs font-medium bg-gray-50 text-gray-600 border border-gray-200 border-dashed rounded-full px-3 py-1 hover:border-indigo-400 hover:text-indigo-600 hover:bg-indigo-50 transition-colors">
                            <span className="text-indigo-400">+</span>{name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </Card>

                {profile?.key_achievements?.length > 0 && (
                  <Card title={t('settingsProfile.keyAchievements')}>
                    <ul className="space-y-1">
                      {profile.key_achievements.map((a, i) => (
                        <li key={i} className="text-xs text-gray-600 flex gap-2"><span className="text-indigo-400">·</span>{a}</li>
                      ))}
                    </ul>
                  </Card>
                )}

                <div className="flex justify-end">
                  <button
                    onClick={handleSaveProfile}
                    className={`text-sm font-semibold px-5 py-2 rounded-lg transition-all ${
                      profileSaved ? 'bg-green-50 border border-green-200 text-green-700' : 'bg-indigo-600 text-white hover:bg-indigo-700'
                    }`}
                  >
                    {profileSaved ? t('settingsProfile.saved') : t('common.save')}
                  </button>
                </div>
              </>
            )}

            {/* My CV Tab */}
            {activeTab === 'cv' && (
              <>
                <CVGenerationSettings t={t} defaultOpen />

                <BatchCVGenerator jobs={jobs} onUpdateJob={onUpdateJob} t={t} />

                <CVManager jobs={jobs} onUpdateJob={onUpdateJob || (() => {})} manageOnly t={t} />
              </>
            )}

            {/* Goals Tab */}
            {activeTab === 'goals' && (
              <Card title={t('settingsGoals.title')}>
                <Row label={t('settingsGoals.applicationsPerWeek')} hint={t('settingsGoals.applicationsPerWeekHint')}>
                  <NumInput value={settings.weeklyApps} onChange={v => updateSetting('weeklyApps', v)} min={1} max={50} />
                </Row>
                <Row label={t('settingsGoals.responseRateTarget')} hint={t('settingsGoals.responseRateTargetHint')}>
                  <NumInput value={settings.responseRate} onChange={v => updateSetting('responseRate', v)} min={1} max={100} suffix="%" />
                </Row>
                <Row label={t('settingsGoals.interviewsPerMonth')} hint={t('settingsGoals.interviewsPerMonthHint')}>
                  <NumInput value={settings.monthlyInterviews} onChange={v => updateSetting('monthlyInterviews', v)} min={1} max={30} />
                </Row>
              </Card>
            )}

            {/* Automation Tab */}
            {activeTab === 'automation' && (
              <Card title={t('settingsAutomation.title')}>
                <Row label={t('settingsAutomation.autoArchiveNoResponse')} hint={t('settingsAutomation.autoArchiveNoResponseHint')}>
                  <NumInput value={settings.archiveSentDays} onChange={v => updateSetting('archiveSentDays', v)} min={0} max={365} suffix="j" />
                </Row>
                <Row label={t('settingsAutomation.autoArchiveRejected')} hint={t('settingsAutomation.autoArchiveRejectedHint')}>
                  <NumInput value={settings.archiveRejectedDays} onChange={v => updateSetting('archiveRejectedDays', v)} min={0} max={365} suffix="j" />
                </Row>
                <Row label={t('settingsAutomation.gmailSync')} hint={t('settingsAutomation.gmailSyncHint')}>
                  <NumInput value={settings.autoRefreshHours} onChange={v => updateSetting('autoRefreshHours', v)} min={1} max={72} suffix="h" />
                </Row>
                <Row label={t('settingsAutomation.gmailPeriod')} hint={t('settingsAutomation.gmailPeriodHint')}>
                  <NumInput value={settings.gmailPeriodDays} onChange={v => updateSetting('gmailPeriodDays', v)} min={1} max={365} suffix="j" />
                </Row>
                <Row label={t('settingsAutomation.checkPositionAvailability')} hint={t('settingsAutomation.checkPositionAvailabilityHint')}>
                  <NumInput value={settings.checkPositionAfterDays} onChange={v => updateSetting('checkPositionAfterDays', v)} min={0} max={365} suffix="j" />
                </Row>
                <div className="flex items-center justify-end gap-3 mt-4">
                  {autoSaveState === 'saved' && (
                    <span className="text-xs font-medium text-green-600">{t('settingsAutomation.syncSuccess')}</span>
                  )}
                  {autoSaveState === 'error' && (
                    <span className="text-xs font-medium text-red-600">{t('settingsAutomation.syncError')}</span>
                  )}
                  <button
                    onClick={async () => {
                      try {
                        // Save settings to IndexedDB first
                        await indexeddb.saveSettings(settings)
                        console.log('✅ Automation settings saved locally')

                        // Force immediate sync to remote (no debounce)
                        const profile = loadLocalProfile() || {}
                        await pushProfile(profile, true)  // true = force sync
                        console.log('🔄 Automation settings synced to cloud')

                        // Non-blocking feedback (no native alert) + clear the dirty
                        // state so the button greys out until the next change.
                        setSavedAutomation(snapshotAutomation())
                        setAutoSaveState('saved')
                        setTimeout(() => setAutoSaveState(null), 2500)
                      } catch (error) {
                        console.error('❌ Sync failed:', error)
                        setAutoSaveState('error')
                        setTimeout(() => setAutoSaveState(null), 4000)
                      }
                    }}
                    disabled={!automationDirty}
                    className="text-sm font-semibold px-5 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-indigo-600"
                  >
                    {t('settingsAutomation.saveAndSync')}
                  </button>
                </div>
              </Card>
            )}

            {/* API Tab */}
            {activeTab === 'api' && (
              <>
                <Card subtitle={t('settingsAPI.subtitle')}>
                  <div className="flex items-center gap-3 bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 -mx-2">
                    <span className="text-xl shrink-0">🔐</span>
                    <div className="flex-1 min-w-0">
                      <p className="text-xs text-blue-700 font-medium">{t('settingsAPI.privateKeyInfo')}</p>
                      <p className="text-xs text-blue-600 mt-0.5">{t('settingsAPI.neverSentToServer')}</p>
                    </div>
                  </div>
                </Card>

                <Card title={t('settingsAPI.autoApplyTitle')}>
                  <label className={`flex items-start gap-2 text-sm text-gray-700 ${canAutoApply ? '' : 'opacity-50'}`}>
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={autoApplyOn && canAutoApply}
                      disabled={!canAutoApply}
                      onChange={e => toggleAutoApply(e.target.checked)}
                    />
                    {t('settingsAPI.autoApplyLabel')}
                  </label>
                  {!canAutoApply && <p className="text-xs text-gray-500">{t('settingsAPI.autoApplyNeedsKey')}</p>}
                </Card>

                <Card title={t('settingsAPI.providerCardTitle')}>
                  <Row label={t('settingsAPI.provider')} hint={t('settingsAPI.providerHint')} wide>
                    <select
                      value={aiProvider}
                      onChange={e => handleProviderChange(e.target.value)}
                      className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:border-indigo-400 transition-all"
                    >
                      {AI_PROVIDER_IDS.map(id => (
                        <option key={id} value={id}>
                          {AI_PROVIDERS[id].label}{AI_PROVIDERS[id].free ? ` — ${t('settingsAPI.freeTierNote')}` : ''}
                        </option>
                      ))}
                    </select>
                  </Row>

                  <Row label={t('settingsAPI.yourAPIKey')} hint={providerMeta.keysUrl ? '' : t('settingsAPI.yourAPIKeyHint')} wide>
                    <div className="flex gap-2">
                      <input
                        type={apiKeyVisible ? 'text' : 'password'}
                        value={apiKey}
                        onChange={e => setApiKey(e.target.value)}
                        placeholder={providerMeta.keyPlaceholder}
                        className="flex-1 text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:border-indigo-400 transition-all font-mono text-xs"
                      />
                      <button
                        onClick={() => setApiKeyVisible(!apiKeyVisible)}
                        className="px-3 py-2 text-gray-500 hover:text-gray-700 text-sm font-medium"
                        title={apiKeyVisible ? t('settingsAPI.hide') : t('settingsAPI.show')}
                      >
                        {apiKeyVisible ? '👁️‍🗨️' : '👁️'}
                      </button>
                    </div>
                  </Row>

                  {providerMeta.keysUrl && (
                    <p className="text-xs text-gray-500 -mt-1 mb-1">
                      <a href={providerMeta.keysUrl} target="_blank" rel="noopener noreferrer" className="text-indigo-600 hover:underline">
                        {t('settingsAPI.getKey')} ↗
                      </a>
                    </p>
                  )}

                  {providerMeta.needsBaseUrl && (
                    <Row label={t('settingsAPI.baseUrl')} hint={t('settingsAPI.baseUrlHint')} wide>
                      <input
                        type="text"
                        value={settings.aiBaseUrl || ''}
                        onChange={e => updateSetting('aiBaseUrl', e.target.value)}
                        placeholder={providerMeta.baseUrlPlaceholder}
                        className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:border-indigo-400 transition-all font-mono text-xs"
                      />
                    </Row>
                  )}

                  {providerMeta.settingsModelKey && (
                    <Row label={t('settingsAPI.model')} hint={t('settingsAPI.modelHint')} wide>
                      <input
                        type="text"
                        value={settings[providerMeta.settingsModelKey] || ''}
                        onChange={e => updateSetting(providerMeta.settingsModelKey, e.target.value)}
                        placeholder={providerMeta.modelPlaceholder}
                        className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:border-indigo-400 transition-all font-mono text-xs"
                      />
                    </Row>
                  )}

                  <div className="flex gap-2 pt-2">
                    <button
                      onClick={handleSaveApiKey}
                      disabled={!apiKey.trim()}
                      className={`flex-1 text-sm font-semibold px-4 py-2.5 rounded-lg transition-all ${
                        apiKeySaved
                          ? 'bg-green-50 border border-green-200 text-green-700'
                          : apiKey.trim()
                          ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                          : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                      }`}
                    >
                      {apiKeySaved ? t('settingsAPI.keySaved') : apiKey.trim() ? t('settingsAPI.saveKey') : t('settingsAPI.enterKey')}
                    </button>
                    {apiKey.trim() && (
                      <button
                        onClick={handleTestApiKey}
                        disabled={apiKeyTestLoading}
                        className={`text-sm font-semibold px-4 py-2.5 rounded-lg border transition-all ${
                          apiKeyTestLoading
                            ? 'opacity-50 cursor-not-allowed'
                            : apiKeyTested
                            ? 'bg-green-50 border-green-200 text-green-700'
                            : 'border-blue-200 bg-white text-blue-700 hover:bg-blue-50'
                        }`}
                      >
                        {apiKeyTestLoading
                          ? t('settingsAPI.testing')
                          : apiKeyTested
                          ? t('settingsAPI.testSuccess')
                          : t('settingsAPI.testKey')}
                      </button>
                    )}
                  </div>

                  {apiKeyTestError && (
                    <div className="mt-3 p-3 bg-red-50 border border-red-200 rounded-lg">
                      <p className="text-xs text-red-700"><strong>Error:</strong> {apiKeyTestError}</p>
                    </div>
                  )}

                  {apiKey.trim() && !apiKeyTestError && (
                    <div className="mt-3 pt-3 border-t border-gray-200">
                      <p className="text-xs text-gray-600 mb-2">{t('settingsAPI.options')}</p>
                      <button
                        onClick={handleClearApiKey}
                        className="text-xs font-medium px-3 py-1.5 rounded-lg border border-red-200 bg-white text-red-700 hover:bg-red-50 transition-all"
                      >
                        {t('settingsAPI.deleteKey')}
                      </button>
                    </div>
                  )}
                </Card>

                <Card title={t('settingsAPI.about')} subtitle={t('settingsAPI.aboutSubtitle')}>
                  <div className="space-y-3 text-sm text-gray-600">
                    <div>
                      <p className="font-semibold text-gray-900 mb-1">{t('settingsAPI.whereStored')}</p>
                      <p>{t('settingsAPI.whereStoredAnswer')}</p>
                    </div>
                    <div>
                      <p className="font-semibold text-gray-900 mb-1">{t('settingsAPI.howCommunication')}</p>
                      <p>{t('settingsAPI.howCommunicationAnswer')}</p>
                    </div>
                    <div>
                      <p className="font-semibold text-gray-900 mb-1">{t('settingsAPI.costs')}</p>
                      <p>{t('settingsAPI.costsAnswer')}</p>
                    </div>
                    <div>
                      <p className="font-semibold text-gray-900 mb-1">{t('settingsAPI.security')}</p>
                      <p>{t('settingsAPI.securityAnswer')}</p>
                    </div>
                  </div>
                </Card>

                <Card title={t('settingsAgent.title')} subtitle={t('settingsAgent.subtitle')}>
                  <AgentAccess />
                </Card>
              </>
            )}

            {/* Notifications Tab */}
            {activeTab === 'notifications' && (
              <NotificationSettings />
            )}

            {/* Follow-ups Tab */}
            {activeTab === 'followups' && (
              <>
                <Card title={t('settingsFollowups.title')} subtitle={t('settingsFollowups.subtitle')}>
                  <Row label={t('settingsFollowups.followUpSent')} hint={t('settingsFollowups.followUpSentHint')}>
                    <NumInput value={settings.followUpSentDays} onChange={v => updateSetting('followUpSentDays', v)} min={1} max={60} suffix="j" />
                  </Row>
                  <Row label={t('settingsFollowups.followUpReviewing')} hint={t('settingsFollowups.followUpReviewingHint')}>
                    <NumInput value={settings.followUpReviewingDays} onChange={v => updateSetting('followUpReviewingDays', v)} min={1} max={60} suffix="j" />
                  </Row>
                  <Row label={t('settingsFollowups.followUpWaiting')} hint={t('settingsFollowups.followUpWaitingHint')}>
                    <NumInput value={settings.followUpWaitingDays} onChange={v => updateSetting('followUpWaitingDays', v)} min={1} max={60} suffix="j" />
                  </Row>
                  <Row label={t('settingsFollowups.respondToOffer')} hint={t('settingsFollowups.respondToOfferHint')}>
                    <NumInput value={settings.followUpOfferDays} onChange={v => updateSetting('followUpOfferDays', v)} min={1} max={30} suffix="j" />
                  </Row>
                  <div className="flex justify-end pt-2">
                    <button
                      onClick={() => {
                        updateSetting('followUpSentDays', SETTINGS_DEFAULTS.followUpSentDays)
                        updateSetting('followUpReviewingDays', SETTINGS_DEFAULTS.followUpReviewingDays)
                        updateSetting('followUpWaitingDays', SETTINGS_DEFAULTS.followUpWaitingDays)
                        updateSetting('followUpOfferDays', SETTINGS_DEFAULTS.followUpOfferDays)
                      }}
                      className="text-xs text-gray-500 hover:text-gray-700 transition-colors"
                    >
                      {t('settingsFollowups.resetDefaults')}
                    </button>
                  </div>
                </Card>
              </>
            )}

            {/* Appearance Tab */}
            {activeTab === 'appearance' && (
              <>
                <Card title={t('settingsAppearance.language')} subtitle={t('settingsAppearance.languageSubtitle')}>
                  <Row label={t('settingsAppearance.language')} hint={t('settingsAppearance.languageHint')}>
                    <select
                      value={language}
                      onChange={e => { setLanguage(e.target.value); setTimeout(() => window.location.reload(), 300) }}
                      className="w-full sm:w-auto text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:border-indigo-400 transition-all"
                    >
                      {availableLanguages.map(lang => (
                        <option key={lang} value={lang}>
                          {lang === 'en' ? '🇬🇧 English' : lang === 'fr' ? '🇫🇷 Français' : lang}
                        </option>
                      ))}
                    </select>
                  </Row>
                </Card>

                <Card title={t('settingsAppearance.applicationTheme')} subtitle={t('settingsAppearance.applicationThemeSubtitle')}>
                  <Row label={t('settingsAppearance.applicationTheme')} hint={t('settingsAppearance.themeHint')}>
                    <div className="space-y-3">
                      {Object.values(THEMES).map(theme => (
                        <button
                          key={theme.id}
                          onClick={() => {
                            console.log('🎨 Changing theme to:', theme.id)
                            localStorage.setItem('jobtrackr_theme', theme.id)
                            window.dispatchEvent(new CustomEvent('theme-changed', { detail: { theme: theme.id } }))
                            pushLocalPrefs()  // mirror the theme choice to other devices
                          }}
                          className={`w-full flex items-center gap-4 px-4 py-3 rounded-lg border-2 transition-all text-left ${
                            currentTheme === theme.id
                              ? 'border-indigo-500 bg-indigo-50'
                              : 'border-gray-200 bg-white hover:border-gray-300'
                          }`}
                        >
                          {/* Theme preview */}
                          <div className="flex gap-2 shrink-0">
                            <div
                              style={{ backgroundColor: theme.bg, borderColor: theme.border }}
                              className="w-12 h-12 rounded-md border"
                            />
                            <div
                              style={{ backgroundColor: theme.primary }}
                              className="w-12 h-12 rounded-md"
                            />
                          </div>
                          <div className="flex-1">
                            <p className={`font-semibold ${currentTheme === theme.id ? 'text-indigo-700' : 'text-gray-900'}`}>
                              {theme.label}
                            </p>
                          </div>
                          {currentTheme === theme.id && (
                            <span className="text-lg">✓</span>
                          )}
                        </button>
                      ))}
                    </div>
                  </Row>
                </Card>
              </>
            )}

            {/* Data Tab */}
            {activeTab === 'data' && (
              <>
                <Card>
                  <Row label={t('analyticsConsent.settingsTitle')} hint={t('analyticsConsent.settingsHint')}>
                    <div className="inline-flex bg-gray-100 rounded-lg p-1" role="radiogroup" aria-label={t('analyticsConsent.settingsTitle')}>
                      {[['granted', t('analyticsConsent.on')], ['denied', t('analyticsConsent.off')]].map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          role="radio"
                          aria-checked={analyticsConsent === value}
                          onClick={() => setAnalyticsConsent(value)}
                          className={`text-sm font-medium px-3 py-1.5 rounded-md transition-colors ${
                            analyticsConsent === value ? 'bg-white text-indigo-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </Row>
                </Card>

                <Card title={t('settingsData.exportImport')}>
                  <Row label={t('settingsData.exportApplications')} hint={t('settingsMisc.exportCount').replace('{n}', jobs.length)}>
                    <button
                      onClick={handleExport}
                      className={`text-sm font-medium px-4 py-2 rounded-lg border transition-all ${
                        exportDone
                          ? 'bg-green-50 border-green-200 text-green-700'
                          : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
                      }`}
                    >
                      {exportDone ? t('settingsData.exported') : t('settingsData.exportApplications')}
                    </button>
                  </Row>
                  <Row label={t('settingsData.importApplications')} hint={t('settingsData.importApplicationsHint')}>
                    <label className="cursor-pointer text-sm font-medium px-4 py-2 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 transition-all">
                      {t('settingsData.import')}
                      <input type="file" accept=".json" className="hidden" onChange={handleImport} />
                    </label>
                  </Row>
                  {importError && <p className="text-xs text-red-500">{importError}</p>}
                  {importResult && (
                    <p className="text-xs text-green-600">
                      {t('settingsData.importResult').replace('{added}', importResult.added).replace('{skipped}', importResult.skipped)}
                    </p>
                  )}
                </Card>

                <Card title={`💰 ${t('settingsData.salaryTitle')}`} subtitle={t('settingsData.salarySubtitle')}>
                  <Row label={t('settingsData.salaryAuto')} hint={t('settingsData.salaryAutoHint')}>
                    <button
                      onClick={() => { const v = !autoSalaryFlag; setFlag(FLAGS.AUTO_FILL_SALARY, v); setAutoSalaryFlag(v) }}
                      className={`px-4 py-2 rounded-lg font-medium text-sm transition-all ${
                        autoSalaryFlag ? 'bg-green-500 text-white hover:bg-green-600' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
                      }`}
                    >
                      {autoSalaryFlag ? t('settingsData.salaryAutoOn') : t('settingsData.salaryAutoOff')}
                    </button>
                  </Row>
                  <Row label={t('settingsData.salaryFill')} hint={t('settingsData.salaryFillHint')}>
                    {salaryFillLoading ? (
                      <div className="flex items-center gap-3">
                        <span className="inline-flex items-center gap-2 text-sm text-gray-600">
                          <span className="w-3.5 h-3.5 border-2 border-indigo-200 border-t-indigo-500 rounded-full animate-spin inline-block" />
                          {salaryFillProgress.done} / {salaryFillProgress.total}
                        </span>
                        <button onClick={() => salaryAbortRef.current?.abort()} className="text-xs px-3 py-1.5 border border-gray-200 rounded-lg text-gray-700 hover:bg-gray-50">
                          {t('settingsData.cancel')}
                        </button>
                      </div>
                    ) : salaryFillConfirm ? (
                      <div className="flex flex-col gap-2">
                        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2 max-w-xs">
                          {`${Math.min(salaryTargets.length, SALARY_FILL_MAX)} `}{t('settingsData.salaryConfirm')}
                        </p>
                        <div className="flex gap-2">
                          <button onClick={() => { setSalaryFillConfirm(false); handleFillSalaries() }} className="text-xs font-semibold px-3 py-1.5 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">
                            {t('settingsData.salaryRun')}
                          </button>
                          <button onClick={() => setSalaryFillConfirm(false)} className="text-xs px-3 py-1.5 border border-gray-200 rounded-lg text-gray-700 hover:bg-gray-50">
                            {t('settingsData.cancel')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        onClick={() => { setSalaryFillResult(null); setSalaryFillError(null); setSalaryFillConfirm(true) }}
                        disabled={salaryTargets.length === 0}
                        className="text-sm font-medium px-4 py-2 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-indigo-50 hover:border-indigo-200 hover:text-indigo-700 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {salaryTargets.length > 0 ? `${t('settingsData.salaryFillButton')} (${salaryTargets.length})` : t('settingsData.salaryNone')}
                      </button>
                    )}
                  </Row>
                  {salaryFillError === 'NO_KEY' && (
                    <p className="text-xs text-red-600">{t('settingsData.salaryNoKey')}</p>
                  )}
                  {salaryFillError && salaryFillError !== 'NO_KEY' && (
                    <p className="text-xs text-red-600">✗ {salaryFillError}</p>
                  )}
                  {salaryFillResult && (
                    <p className="text-xs text-green-600">
                      ✓ {salaryFillResult.filled} {t('settingsData.salaryFilled')}
                      {salaryFillResult.empty ? ` · ${salaryFillResult.empty} ${t('settingsData.salaryEmpty')}` : ''}
                      {salaryFillResult.errors ? ` · ${salaryFillResult.errors} ${t('settingsData.salaryErrors')}` : ''}
                      {salaryFillResult.skipped ? ` · ${salaryFillResult.skipped} ${t('settingsData.salarySkipped')}` : ''}
                    </p>
                  )}
                </Card>

                <Card title={t('settingsData.dataMaintenance')}>
                  <Row label={t('settingsData.mergeDuplicatesLocal')} hint={t('settingsData.mergeDuplicatesLocalHint')}>
                    <button
                      onClick={onMergeDuplicates}
                      className="text-sm font-medium px-4 py-2 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-indigo-50 hover:border-indigo-200 hover:text-indigo-700 transition-all"
                    >
                      {t('settingsData.merge')}
                    </button>
                  </Row>
                  <Row label={t('settingsData.mergeDuplicatesServer')} hint={t('settingsData.mergeDuplicatesServerHint')}>
                    <div className="flex flex-col gap-2">
                      <button
                        onClick={handleServerDedup}
                        disabled={serverDedupLoading}
                        className={`text-sm font-medium px-4 py-2 rounded-lg border transition-all ${
                          serverDedupLoading
                            ? 'opacity-50 cursor-not-allowed'
                            : 'border-blue-200 bg-white text-blue-700 hover:bg-blue-50 hover:border-blue-300'
                        }`}
                      >
                        {serverDedupLoading ? t('settingsData.clearing') : t('settingsData.clean')}
                      </button>
                      {serverDedupResult && (
                        <p className="text-xs text-green-600">
                          ✓ {serverDedupResult.stats.deletedJobs} duplicates removed
                        </p>
                      )}
                      {serverDedupError && (
                        <p className="text-xs text-red-600">
                          ✗ Error: {serverDedupError}
                        </p>
                      )}
                    </div>
                  </Row>
                  <Row label={t('settingsData.clearEmailCache')} hint={t('settingsData.clearEmailCacheHint')}>
                    {confirmClear ? (
                      <div className="flex gap-2">
                        <button onClick={clearEmailCache} className="text-xs font-semibold px-3 py-1.5 bg-orange-500 text-white rounded-lg hover:bg-orange-600">{t('settingsData.confirm')}</button>
                        <button onClick={() => setConfirmClear(false)} className="text-xs px-3 py-1.5 border border-gray-200 rounded-lg text-gray-700 hover:bg-gray-50">{t('settingsData.cancel')}</button>
                      </div>
                    ) : (
                      <button onClick={() => setConfirmClear(true)} className="text-sm font-medium px-4 py-2 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-orange-50 hover:border-orange-200 hover:text-orange-700">
                        {t('settingsData.clear')}
                      </button>
                    )}
                  </Row>
                  <Row label={t('settingsData.deleteAllHistory')} hint={t('settingsData.deleteAllHistoryHint')}>
                    {confirmDeleteHistory ? (
                      <div className="flex flex-col gap-2">
                        {deleteHistoryDetails && (
                          <div className="text-xs bg-red-50 border border-red-200 rounded p-3 text-red-700">
                            <p className="font-semibold mb-1">{t('settingsData.youWillDelete')}</p>
                            <ul className="space-y-1">
                              <li>• <strong>{deleteHistoryDetails.totalHistoryEntries}</strong> {t('settingsData.historyEntries')}</li>
                              <li>• Affecting <strong>{deleteHistoryDetails.jobsWithHistory}</strong> application(s)</li>
                              <li>• {t('settingsData.deletionIndexedDBAndSupabase')}</li>
                            </ul>
                            <p className="text-xs mt-2 font-semibold">{t('settingsData.actionIrreversible')}</p>
                          </div>
                        )}
                        <div className="flex gap-2">
                          <button
                            onClick={handleDeleteAllHistory}
                            disabled={deleteHistoryLoading}
                            className="text-xs font-semibold px-3 py-1.5 bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
                          >
                            {deleteHistoryLoading ? t('settingsData.deleting') : t('settingsData.deleteHistoryButton')}
                          </button>
                          <button onClick={() => { setConfirmDeleteHistory(false); setDeleteHistoryDetails(null) }} className="text-xs px-3 py-1.5 border border-gray-200 rounded-lg text-gray-700 hover:bg-gray-50">
                            {t('settingsData.cancel')}
                          </button>
                        </div>
                        {deleteHistoryError && <p className="text-xs text-red-600">{deleteHistoryError}</p>}
                      </div>
                    ) : (
                      <button
                        onClick={() => {
                          getHistoryDetails()
                          setConfirmDeleteHistory(true)
                        }}
                        className="text-sm font-medium px-4 py-2 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-red-50 hover:border-red-200 hover:text-red-700"
                      >
                        {t('settingsData.deleteAllHistory')}
                      </button>
                    )}
                  </Row>
                  {deleteHistoryResult && (
                    <p className="text-xs text-red-600">
                      ✓ {deleteHistoryResult.deletedCount} history entries deleted from {deleteHistoryResult.jobsAffected} application(s)
                    </p>
                  )}
                </Card>

                <Card title={t('settingsData.dangerZone')} subtitle={t('settingsData.dangerZoneSubtitle')}>
                  <div className="border border-red-200 bg-red-50/50 rounded-lg p-4">
                    <Row label={t('settingsData.resetCompletely')} hint={t('settingsData.resetCompletelyHint')}>
                      {confirmReset ? (
                        <div className="flex gap-2">
                          <button onClick={handleFullReset} className="text-xs font-semibold px-3 py-1.5 bg-red-600 text-white rounded-lg hover:bg-red-700">{t('settingsData.yesDeleteEverything')}</button>
                          <button onClick={() => setConfirmReset(false)} className="text-xs px-3 py-1.5 border border-gray-200 rounded-lg text-gray-700 hover:bg-gray-50">{t('settingsData.cancel')}</button>
                        </div>
                      ) : (
                        <button onClick={() => setConfirmReset(true)} className="text-sm font-medium px-4 py-2 rounded-lg border border-red-200 bg-white text-red-600 hover:bg-red-50">
                          {t('settingsData.resetCompletely')}
                        </button>
                      )}
                    </Row>
                  </div>
                </Card>
              </>
            )}

            {/* Extension Tab */}
            {activeTab === 'extension' && (
              <Card title={t('settingsExtension.firefoxExtension')}>
                <Row label={t('settingsExtension.status')} hint={t('settingsExtension.statusHint')}>
                  {extensionInstalled === false && (
                    <a href={EXTENSION_XPI_PATH} className="inline-flex items-center gap-1.5 text-sm font-medium px-4 py-2 rounded-lg bg-orange-500 text-white hover:bg-orange-600">
                      {t('settingsExtension.install')}
                    </a>
                  )}
                  {extensionInstalled === true && !extUpdate.updateAvailable && (
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium px-4 py-2 rounded-lg bg-green-100 text-green-700">
                      {t('settingsExtension.enabled')}
                    </span>
                  )}
                  {extensionInstalled === true && extUpdate.updateAvailable && (
                    <a href={EXTENSION_XPI_PATH} className="inline-flex items-center gap-1.5 text-sm font-medium px-4 py-2 rounded-lg bg-orange-500 text-white hover:bg-orange-600">
                      🦊 {t('settingsExtension.update')} → v{extUpdate.latestVersion}
                    </a>
                  )}
                  {extensionInstalled === null && (
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium px-4 py-2 rounded-lg bg-gray-100 text-gray-700">
                      {t('settingsExtension.checking')}
                    </span>
                  )}
                </Row>
                {extensionInstalled === true && (
                  <Row label={t('settingsExtension.version')} hint={t('settingsExtension.versionHint')}>
                    <span className="text-sm font-mono text-gray-600">
                      {extUpdate.installedVersion ? `v${extUpdate.installedVersion}` : '—'}
                      {extUpdate.updateAvailable && (
                        <span className="ml-2 text-orange-600 font-sans font-medium">→ v{extUpdate.latestVersion}</span>
                      )}
                    </span>
                  </Row>
                )}
              </Card>
            )}

            {/* Debug Tab */}
            {activeTab === 'debug' && (
              <>
              <Card title={t('settingsDebug.consoleLogs')}>
                <Row label={t('settingsDebug.enableLogs')} hint={t('settingsDebug.enableLogsHint')}>
                  <button
                    onClick={() => updateSetting('debugLogsEnabled', !settings.debugLogsEnabled)}
                    className={`px-4 py-2 rounded-lg font-medium transition-all ${
                      settings.debugLogsEnabled
                        ? 'bg-green-500 text-white hover:bg-green-600'
                        : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
                    }`}
                  >
                    {settings.debugLogsEnabled ? t('settingsMisc.enabled') : t('settingsMisc.disabled')}
                  </button>
                </Row>
              </Card>

              <Card title="🩺 Diagnostic de synchronisation" subtitle="Teste l'accès Supabase (lecture + écriture) depuis CET appareil. Sur Android, montre le vrai résultat d'une écriture que la console du webview ne révèle pas.">
                <Row label="Lancer le test" hint="Fait une lecture puis une écriture inoffensive (met à jour la date d'une candidature existante) et affiche le résultat brut.">
                  <button
                    onClick={async () => {
                      setSyncDiagLoading(true)
                      setSyncDiag(null)
                      try {
                        setSyncDiag(await runSyncDiagnostic())
                      } catch (e) {
                        setSyncDiag({ error: String(e?.message || e) })
                      } finally {
                        setSyncDiagLoading(false)
                      }
                    }}
                    disabled={syncDiagLoading}
                    className="px-4 py-2 rounded-lg font-medium transition-all bg-purple-500 text-white hover:bg-purple-600 disabled:opacity-60"
                  >
                    {syncDiagLoading ? '⏳ Test en cours…' : '🩺 Tester la synchro'}
                  </button>
                </Row>
                {syncDiag && (
                  <div className="mt-2">
                    <button
                      onClick={() => { try { navigator.clipboard?.writeText(JSON.stringify(syncDiag, null, 2)) } catch {} }}
                      className="mb-2 px-3 py-1.5 rounded-md text-sm font-medium bg-gray-200 text-gray-700 hover:bg-gray-300"
                    >
                      📋 Copier le résultat
                    </button>
                    <pre className="text-xs leading-snug whitespace-pre-wrap break-words p-3 rounded-lg bg-gray-900 text-green-200 overflow-x-auto max-h-96 overflow-y-auto">
{JSON.stringify(syncDiag, null, 2)}
                    </pre>
                  </div>
                )}
              </Card>

              <Card title={t('settingsDebug.queueTitle')} subtitle={t('settingsDebug.queueSubtitle')}>
                <SyncQueueInspector t={t} />
              </Card>

              <Card title="📅 Diagnostic du calendrier" subtitle="Teste l'accès Google Calendar de CHAQUE compte connecté (60 j à venir). Montre le vrai code HTTP (401/403) que l'app masque, et si un entretien est bien sur l'agenda et accepté.">
                <Row label="Lancer le test" hint="Pour chaque compte Google connecté : rafraîchit le token puis liste les évènements à venir avec leur statut de réponse (accepted / needsAction…).">
                  <button
                    onClick={async () => {
                      setCalDiagLoading(true)
                      setCalDiag(null)
                      try {
                        setCalDiag(await runCalendarDiagnostic())
                      } catch (e) {
                        setCalDiag({ error: String(e?.message || e) })
                      } finally {
                        setCalDiagLoading(false)
                      }
                    }}
                    disabled={calDiagLoading}
                    className="px-4 py-2 rounded-lg font-medium transition-all bg-indigo-500 text-white hover:bg-indigo-600 disabled:opacity-60"
                  >
                    {calDiagLoading ? '⏳ Test en cours…' : '📅 Tester le calendrier'}
                  </button>
                </Row>
                {calDiag && (
                  <div className="mt-2">
                    <button
                      onClick={() => { try { navigator.clipboard?.writeText(JSON.stringify(calDiag, null, 2)) } catch {} }}
                      className="mb-2 px-3 py-1.5 rounded-md text-sm font-medium bg-gray-200 text-gray-700 hover:bg-gray-300"
                    >
                      📋 Copier le résultat
                    </button>
                    <pre className="text-xs leading-snug whitespace-pre-wrap break-words p-3 rounded-lg bg-gray-900 text-green-200 overflow-x-auto max-h-96 overflow-y-auto">
{JSON.stringify(calDiag, null, 2)}
                    </pre>
                  </div>
                )}
              </Card>

              <Card title="🧪 Expérimental" subtitle="Fonctionnalités en cours d'évaluation — peuvent changer ou disparaître.">
                <Row label="Recherche d'offres" hint="Affiche l'onglet 🔎 Recherche pour explorer des offres (France Travail, Adzuna…). Masqué par défaut.">
                  <button
                    onClick={() => {
                      const next = !jobSearchFlag
                      setFlag(FLAGS.JOB_SEARCH, next)
                      setJobSearchFlag(next)
                    }}
                    className={`px-4 py-2 rounded-lg font-medium transition-all ${
                      jobSearchFlag
                        ? 'bg-green-500 text-white hover:bg-green-600'
                        : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
                    }`}
                  >
                    {jobSearchFlag ? '✓ Activée' : 'Désactivée'}
                  </button>
                </Row>
                <Row label="Ancienne interface (classique)" hint="La nouvelle interface (Focus + Liste : barre latérale de navigation + panneau détail latéral) est désormais activée par défaut. Activez cette option pour revenir à l'ancienne interface avec en-tête supérieur.">
                  <button
                    onClick={() => {
                      const next = !legacyLayoutFlag
                      setFlag(FLAGS.LEGACY_LAYOUT, next)
                      setLegacyLayoutFlag(next)
                    }}
                    className={`px-4 py-2 rounded-lg font-medium transition-all ${
                      legacyLayoutFlag
                        ? 'bg-green-500 text-white hover:bg-green-600'
                        : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
                    }`}
                  >
                    {legacyLayoutFlag ? '✓ Activée' : 'Désactivée'}
                  </button>
                </Row>
                <Row label="Suppression multi-appareils" hint="Propage la suppression d'une candidature à vos autres appareils. Activé par défaut — désactivez seulement en cas de problème de synchronisation.">
                  <button
                    onClick={() => {
                      const disabledNext = !crossDeleteDisabled
                      setFlag(FLAGS.CROSS_DEVICE_DELETE_OFF, disabledNext)
                      setCrossDeleteDisabled(disabledNext)
                    }}
                    className={`px-4 py-2 rounded-lg font-medium transition-all ${
                      !crossDeleteDisabled
                        ? 'bg-green-500 text-white hover:bg-green-600'
                        : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
                    }`}
                  >
                    {!crossDeleteDisabled ? '✓ Activée' : 'Désactivée'}
                  </button>
                </Row>
              </Card>
              </>
            )}

            {activeTab === 'about' && <UpdateChecker />}

            {/* The rail/header replay buttons hide once the tour is done or skipped;
                this is the one entry point that always stays. */}
            {activeTab === 'about' && onReplayTour && (
              <Card title={t('tour.replayTitle')} subtitle={t('tour.replayHint')}>
                <button
                  onClick={onReplayTour}
                  className="text-sm font-semibold bg-indigo-600 text-white px-4 py-2 rounded-lg hover:bg-indigo-700 active:scale-95 transition-all"
                >
                  🧭 {t('tour.replay')}
                </button>
              </Card>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
