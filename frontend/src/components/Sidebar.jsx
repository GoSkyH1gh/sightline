import { Search, Images, CalendarDays, Copy, MapPin, FolderPlus, Folder, X, Activity as ActivityIcon, Settings as SettingsIcon } from 'lucide-react'

const NAV = [
  { id: 'search', label: 'Search', icon: Search },
  { id: 'library', label: 'Library', icon: Images },
  { id: 'timeline', label: 'Timeline', icon: CalendarDays },
  { id: 'locations', label: 'Locations', icon: MapPin },
  { id: 'duplicates', label: 'Duplicates', icon: Copy },
  { id: 'activity', label: 'Activity', icon: ActivityIcon },
]

const NAV_FOOT = [
  { id: 'settings', label: 'Settings', icon: SettingsIcon },
]

/**
 * App sidebar: brand, navigation, indexed folders, and top tags.
 * Live indexing progress lives in the Activity view.
 */
export default function Sidebar({
  view, onNavigate, numImages, numFolders,
  folders, onAddFolder, onRemoveFolder, folderInput, setFolderInput, ocrOnIndex, setOcrOnIndex,
  tags, activeTag, onTagClick,
  activeJobs,
  activeFolder, onFolderClick,
}) {
  return (
    <nav className="sidebar" aria-label="Sidebar">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true"><Search size={17} strokeWidth={2.6} /></span>
        <span>
          <span className="brand-name">Sightline</span><br />
          <span className="brand-tag">local index</span>
        </span>
      </div>

      <div className="nav" role="navigation" aria-label="Views">
        {NAV.map((entry) => {
          const Icon = entry.icon
          return (
          <button
            key={entry.id}
            type="button"
            className="nav-item"
            aria-current={view === entry.id ? 'page' : undefined}
            onClick={() => onNavigate(entry.id)}
          >
            <Icon size={16} className="nav-icon" />
            {entry.label}
            {entry.id === 'library' && numImages > 0 && (
              <span className="nav-count">{numImages.toLocaleString()}</span>
            )}
            {entry.id === 'activity' && activeJobs > 0 && (
              <span className="nav-count">{activeJobs}</span>
            )}
          </button>
          )
        })}
        <div className="nav-foot">
          {NAV_FOOT.map((entry) => {
            const Icon = entry.icon
            return (
              <button
                key={entry.id}
                type="button"
                className="nav-item"
                aria-current={view === entry.id ? 'page' : undefined}
                onClick={() => onNavigate(entry.id)}
              >
                <Icon size={16} className="nav-icon" />
                {entry.label}
              </button>
            )
          })}
        </div>
      </div>

      <div className="side-section">
        <div className="side-label">
          Folders
          <button type="button" onClick={onAddFolder} title="Add a folder to index">
            <FolderPlus size={13} /> Add
          </button>
        </div>
        {folders.length === 0 && (
          <p style={{ margin: '2px 10px 8px', color: 'var(--text-3)', fontSize: 12.5 }}>
            No folders indexed yet.
          </p>
        )}
        <div className="folder-list">
          {folders.map((f) => (
            <div className={`folder-row ${activeFolder === f ? 'active' : ''}`} key={f}>
              <button
                type="button"
                className="folder-btn"
                onClick={() => onFolderClick(f)}
                title={`${f} — click to browse only this folder`}
                aria-pressed={activeFolder === f}
              >
                <Folder size={14} className="nav-icon" />
                <span className="folder-path">{f.split(/[\\/]/).filter(Boolean).pop() || f}</span>
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Remove folder ${f}`}
                onClick={() => onRemoveFolder(f)}
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
        <form
          className="folder-add-row"
          onSubmit={(e) => {
            e.preventDefault()
            if (folderInput.trim()) onAddFolder(folderInput.trim(), ocrOnIndex)
          }}
        >
          <input
            type="text"
            value={folderInput}
            onChange={(e) => setFolderInput(e.target.value)}
            placeholder="…or paste a path"
            aria-label="Folder path"
          />
          <button type="submit" className="btn btn-sm">Index</button>
          <label
            className="ocr-toggle"
            title="Extract text inside images (OCR). Slower on big folders — turn off if you only need visual search."
          >
            <input
              type="checkbox"
              checked={ocrOnIndex}
              onChange={(e) => setOcrOnIndex(e.target.checked)}
            />
            OCR
          </label>
        </form>
      </div>

      {tags.length > 0 && (
        <div className="side-section">
          <div className="side-label">Tags</div>
          <div className="tag-cloud">
            {tags.slice(0, 14).map((t) => (
              <button
                key={t.name}
                type="button"
                className="tag-chip"
                aria-pressed={activeTag === t.name}
                onClick={() => onTagClick(activeTag === t.name ? null : t.name)}
                title={`${t.count} images`}
              >
                {t.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="side-foot">
        <div className="status-line">
          <span>
            {numImages.toLocaleString()} files in {numFolders} folder{numFolders === 1 ? '' : 's'}
          </span>
        </div>
      </div>
    </nav>
  )
}
