// Global ambient declarations.

interface Window {
  // set by the Tauri runtime when the page runs inside the desktop shell
  __TAURI_INTERNALS__?: unknown
}

interface ImportMetaEnv {
  readonly VITE_API_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
