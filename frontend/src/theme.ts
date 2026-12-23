// Theme preference: 'system' | 'dark' | 'light', stored in localStorage and
// applied as data-theme on <html> so CSS can switch palettes without a flash.

export type ThemePref = 'system' | 'dark' | 'light'
export type ResolvedTheme = 'dark' | 'light'

const KEY = 'sightline.theme'
const mq = window.matchMedia('(prefers-color-scheme: light)')

export function getThemePref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY)
    return v === 'dark' || v === 'light' ? v : 'system'
  } catch {
    return 'system' // storage disabled: follow the OS theme
  }
}

export function resolveTheme(pref: ThemePref): ResolvedTheme {
  return pref === 'system' ? (mq.matches ? 'light' : 'dark') : pref
}

export function applyTheme(pref: ThemePref): void {
  document.documentElement.dataset.theme = resolveTheme(pref)
}

export function setThemePref(pref: ThemePref): void {
  try {
    localStorage.setItem(KEY, pref)
  } catch { /* storage disabled/quota: apply for this session only */ }
  applyTheme(pref)
}

// Re-apply when the OS theme changes while pref is 'system'.
mq.addEventListener('change', () => {
  if (getThemePref() === 'system') applyTheme('system')
})
