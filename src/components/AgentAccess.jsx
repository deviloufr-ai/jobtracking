// Settings → API: personal keys for an external agent (api/agent.js, migration 018).
// read = view only; apply = read + claim/result/add-job/request-apply. The plaintext key
// comes back once from agent_key_create.
import { useState, useEffect, useCallback } from 'react'
import { supabase } from '../services/supabase'
import { useLanguage } from '../hooks/useLanguage'

export default function AgentAccess() {
  const { t } = useLanguage()
  const [keys, setKeys] = useState([])
  const [name, setName] = useState('ama-read')
  const [scope, setScope] = useState('read')
  const [fresh, setFresh] = useState(null)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => supabase.rpc('agent_key_list').then(({ data, error: err }) => {
    setError(!!err)
    if (!err) setKeys(data || [])
  }), [])
  useEffect(() => { load() }, [load])

  const create = async () => {
    setBusy(true)
    const { data, error: err } = await supabase.rpc('agent_key_create', { p_name: name.trim(), p_scope: scope })
    setBusy(false)
    setError(!!err)
    if (err) return
    setFresh(data?.[0]?.key || null)
    setCopied(false)
    load()
  }

  const revoke = async (id) => {
    const { error: err } = await supabase.rpc('agent_key_revoke', { p_id: id })
    setError(!!err)
    load()
  }

  const copy = async () => {
    try { await navigator.clipboard.writeText(fresh); setCopied(true) } catch { /* user can select the text */ }
  }

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <label className="sr-only" htmlFor="agent-key-name">{t('settingsAgent.name')}</label>
        <input id="agent-key-name" value={name} maxLength={100} onChange={e => setName(e.target.value)}
          placeholder={t('settingsAgent.name')}
          className="flex-1 min-w-0 px-3 py-2 text-sm border border-gray-300 rounded-lg" />
        <label className="sr-only" htmlFor="agent-key-scope">{t('settingsAgent.scope')}</label>
        <select id="agent-key-scope" value={scope}
          onChange={e => { setScope(e.target.value); if (/^ama-(read|apply)$/.test(name)) setName(`ama-${e.target.value}`) }}
          className="px-2 py-2 text-sm border border-gray-300 rounded-lg">
          <option value="read">{t('settingsAgent.scopeRead')}</option>
          <option value="apply">{t('settingsAgent.scopeApply')}</option>
        </select>
        <button type="button" onClick={create} disabled={busy || !name.trim()}
          className="px-3 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50">
          {t('settingsAgent.create')}
        </button>
      </div>

      {fresh && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-2">
          <p className="text-xs text-amber-800 font-medium">{t('settingsAgent.copyNow')}</p>
          <div className="flex gap-2 items-center">
            <code className="flex-1 min-w-0 break-all text-xs bg-white border border-amber-200 rounded px-2 py-1 select-all">{fresh}</code>
            <button type="button" onClick={copy} className="px-2 py-1 text-xs border border-amber-300 rounded hover:bg-amber-100">
              {copied ? t('settingsAgent.copied') : t('settingsAgent.copy')}
            </button>
          </div>
        </div>
      )}

      {error && <p className="text-xs text-red-600" role="alert">{t('settingsAgent.error')}</p>}

      {keys.length === 0 ? (
        <p className="text-xs text-gray-500">{t('settingsAgent.none')}</p>
      ) : (
        <ul className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
          {keys.map(k => (
            <li key={k.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <p className="text-sm text-gray-900 truncate">{k.name} <span className="text-xs text-gray-500">({k.scope})</span></p>
                <p className="text-xs text-gray-500">
                  {t('settingsAgent.lastUsed')} : {k.last_used_at ? new Date(k.last_used_at).toLocaleString() : t('settingsAgent.never')}
                </p>
              </div>
              <button type="button" onClick={() => revoke(k.id)} className="text-xs text-red-600 hover:underline shrink-0">
                {t('settingsAgent.revoke')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
