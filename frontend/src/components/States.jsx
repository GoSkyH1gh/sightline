import { FolderOpen, SearchX, AlertTriangle, Images, Copy, CheckCircle2, Loader2 } from 'lucide-react'

/** Centered empty state: icon + heading + explanation + primary action. */
export function EmptyState({ icon, title, children, action }) {
  return (
    <div className="empty-state">
      <div className="empty-icon">{icon}</div>
      <h2>{title}</h2>
      <p>{children}</p>
      {action}
    </div>
  )
}

export function OnboardingEmpty({ onChooseFolders }) {
  return (
    <EmptyState
      icon={<Images size={26} />}
      title="Index a folder to get started"
      action={
        <button type="button" className="btn btn-primary" onClick={onChooseFolders}>
          <FolderOpen size={15} /> Choose folders
        </button>
      }
    >
      Point Sightline at folders of photos, screenshots, or scans. Everything is indexed
      on this computer; nothing is uploaded anywhere.
    </EmptyState>
  )
}

export function NoResults({ query, onClear }) {
  return (
    <EmptyState
      icon={<SearchX size={26} />}
      title={`No matches for \u201C${query}\u201D`}
      action={
        <button type="button" className="btn" onClick={onClear}>Clear search</button>
      }
    >
      Try fewer or different words, or turn off text matching to search by meaning only.
    </EmptyState>
  )
}

export function SearchIdle() {
  return (
    <EmptyState icon={<SearchX size={26} />} title="Search your library">
      Describe what you are looking for, for example &ldquo;screenshot with a blue graph&rdquo;
      or &ldquo;dog at the beach&rdquo;. You can also drop an image anywhere in the window to
      find similar ones.
    </EmptyState>
  )
}

export function NoDuplicates() {
  return (
    <EmptyState icon={<CheckCircle2 size={26} />} title="No duplicates found">
      Your library is clean. Sightline groups exact copies and near-identical images here
      once they are indexed.
    </EmptyState>
  )
}

export function BackendDown({ onRetry }) {
  return (
    <div className="error-state" role="alert">
      <div className="empty-icon"><AlertTriangle size={26} /></div>
      <h2>The indexer is not responding</h2>
      <p>
        Sightline&rsquo;s backend runs locally on this machine. Start it from the app, or press
        retry to check again.
      </p>
      <button type="button" className="btn btn-primary" onClick={onRetry}>
        <Loader2 size={15} /> Retry connection
      </button>
    </div>
  )
}

/** Inline error banner with a retry action. */
export function ErrorBanner({ error, onRetry, onDismiss }) {
  if (!error) return null
  return (
    <div className="error-banner" role="alert">
      <AlertTriangle size={16} style={{ flex: 'none' }} />
      <span>{error.message}</span>
      {onRetry && <button type="button" className="btn btn-sm" onClick={onRetry}>Retry</button>}
      {onDismiss && (
        <button type="button" className="icon-btn" aria-label="Dismiss error" onClick={onDismiss}>
          &times;
        </button>
      )}
    </div>
  )
}

export function CopyIcon() { return <Copy size={26} /> }
