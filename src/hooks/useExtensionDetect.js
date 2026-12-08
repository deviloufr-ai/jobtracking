import { useState, useEffect } from 'react'

// Custom hook to detect if the SmartJobTracker browser extension is installed.
// The add-on's content script runs at document_idle, often AFTER this effect: so a
// "not found" after 800 ms is provisional — it keeps listening (attribute + pong,
// re-pinging for 10 s) and flips to true when the add-on shows up. A permanent
// false here hid the add-on from the auto-apply runner on Chrome.
export function useExtensionDetect() {
  const [installed, setInstalled] = useState(null) // null = checking, true/false = result

  useEffect(() => {
    const root = document.documentElement
    if (root.hasAttribute('data-jobtrackr-ext')) {
      setInstalled(true)
      return
    }

    const found = () => { cleanup(); setInstalled(true) }
    const timeout = setTimeout(() => setInstalled(v => v ?? false), 800)
    const observer = new MutationObserver(() => { if (root.hasAttribute('data-jobtrackr-ext')) found() })
    observer.observe(root, { attributes: true, attributeFilter: ['data-jobtrackr-ext'] })
    window.addEventListener('jobtrackr-ext-pong', found)
    const ping = () => window.dispatchEvent(new CustomEvent('jobtrackr-ext-ping'))
    const pinger = setInterval(ping, 1000)
    const stopPinging = setTimeout(() => clearInterval(pinger), 10000)
    ping()

    function cleanup() {
      clearTimeout(timeout); clearTimeout(stopPinging); clearInterval(pinger)
      observer.disconnect()
      window.removeEventListener('jobtrackr-ext-pong', found)
    }
    return cleanup
  }, [])

  return installed
}
