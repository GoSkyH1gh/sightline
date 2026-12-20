// Theme preference: 'system' | 'dark' | 'light', stored in localStorage and
// applied as data-theme on <html> so CSS can switch palettes without a flash.

const KEY = 'sightline.theme'
const mq = window.matchMedia('(prefers-color-scheme: light)')

export function getThemePref() {
  const v = localStorage.getItem(KEY)
  return v === 'dark' || v === 'light' ? v : 'system'
}

export function resolveTheme(pref) {
  return pref === 'system' ? (mq.matches ? 'light' : 'dark') : pref
}

export function applyTheme(pref) {
  document.documentElement.dataset.theme = resolveTheme(pref)
}

export function setThemePref(pref) {
  localStorage.setItem(KEY, pref)
  applyTheme(pref)
}

// Re-apply when the OS theme changes while pref is 'system'.
mq.addEventListener('change', () => {
  if (getThemePref() === 'system') applyTheme('system')
})
