import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'

// A lazy chunk that fails to load (new deploy, flaky connection) reloads
// the page once — guarded so it can never loop — instead of leaving a
// permanent white screen.
window.addEventListener('vite:preloadError', () => {
  try {
    const last = Number(sessionStorage.getItem('nw.chunkReloadAt') ?? 0)
    if (Date.now() - last > 30000) {
      sessionStorage.setItem('nw.chunkReloadAt', String(Date.now()))
      window.location.reload()
    }
  } catch { /* ignore */ }
})

// PWA manifest/icons/theme metas are static in index.html (earlier installability, no duplicates).
const base = import.meta.env.BASE_URL
// Referral auto-detect: a ?ref=CODE on ANY landing page is remembered, so
// the code still applies when the visitor reaches registration later.
try {
  const refParam = new URLSearchParams(window.location.search).get('ref')
  if (refParam) localStorage.setItem('nw_ref', refParam.trim().toUpperCase())
} catch { /* storage unavailable */ }

// Capture the install prompt so the Profile "Install App" row can trigger it.
;(window as any).__nwInstallPrompt = null
window.addEventListener('beforeinstallprompt', (e: any) => {
  e.preventDefault()
  ;(window as any).__nwInstallPrompt = e
  window.dispatchEvent(new Event('nw-install-ready'))
})
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register(base + 'sw.js').catch(() => {}) })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
