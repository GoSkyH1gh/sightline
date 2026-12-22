import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import App from './App'
import { applyTheme, getThemePref } from './theme'

applyTheme(getThemePref()) // before first paint to avoid a theme flash

// Desktop-app behavior: this is a webview, not a browser tab. Kill every
// browser shortcut and gesture that would leak through: context menu (a real
// custom menu is shown where right-click makes sense), reload, zoom (keys,
// ctrl+wheel, pinch), print, view-source. Copy/paste and app shortcuts
// (/, Ctrl+K, arrows, Esc) are not affected.
document.addEventListener('contextmenu', (e) => e.preventDefault())
// no native drags start inside the app (images are draggable={false}); block
// text-selection drag ghosts on chrome and links
document.addEventListener('dragstart', (e) => {
  const t = e.target as HTMLElement | null
  if (t && t.draggable) return
  e.preventDefault()
})
window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey
  if (e.key === 'F5') { e.preventDefault(); return }
  if (!mod) return
  const k = e.key.toLowerCase()
  const ae = document.activeElement as HTMLElement | null
  const editable = !!ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)
  if ((k === 'z' || k === 'y') && !editable) {
    // undo/redo is browser-tab behavior; outside a text field it silently
    // edits the last input (e.g. clears the search) — ban it app-wide there
    e.preventDefault()
    return
  }
  if (k === 'r' || k === 'p' || k === 'u' // reload, print, view-source
    || k === '=' || k === '+' || k === '-' || k === '_' || k === '0' // zoom in/out/reset
    || e.code === 'NumpadAdd' || e.code === 'NumpadSubtract') {
    e.preventDefault()
  }
}, { capture: true })
window.addEventListener('wheel', (e) => { if (e.ctrlKey) e.preventDefault() }, { passive: false })
for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
  window.addEventListener(type, (e) => e.preventDefault())
}

const rootEl = document.getElementById('root')
if (!rootEl) throw new Error('Missing #root element')

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
