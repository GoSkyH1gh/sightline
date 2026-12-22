import { useRef, useState } from 'react'
import type { RefObject } from 'react'

import { Folder, FolderPlus, RotateCcw, X, Copy } from 'lucide-react'

interface LibrarySectionProps {
  folders: string[]
  onAddFolder: (path: string, ocr: boolean) => void
  onRemoveFolder: (folder: string) => void
  onReindexFolder: (folder: string) => void
  folderInput: string
  setFolderInput: (v: string) => void
  folderInputRef: RefObject<HTMLInputElement | null>
  ocrOnIndex: boolean
  setOcrOnIndex: (v: boolean) => void
  onAddClick: () => void
  onFindDuplicates: () => void
}

/**
 * Settings > Library: the indexed folders (add, remove, re-index) and the
 * duplicates review tool. Folders are never a top-level destination
 * (VISION.md) — they live here and as the Folder filter in the search row.
 */
export default function LibrarySection({
  folders, onAddFolder, onRemoveFolder, onReindexFolder,
  folderInput, setFolderInput, folderInputRef, ocrOnIndex, setOcrOnIndex,
  onAddClick, onFindDuplicates,
}: LibrarySectionProps) {
  const folderName = (f: string) => f.split(/[\\/]/).filter(Boolean).pop() || f
  // two-step remove (same arm + 400 ms double-click guard as the other
  // destructive actions): a folder removal drops hundreds of rows at once
  const [armedFolder, setArmedFolder] = useState<string | null>(null)
  const armedAtRef = useRef(0)
  const armTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  return (
    <>
      <div className="folder-add-row library-add">
        <input
          ref={folderInputRef}
          type="text"
          value={folderInput}
          onChange={(e) => setFolderInput(e.target.value)}
          placeholder="Paste a folder path"
          aria-label="Folder path"
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (folderInput.trim()) onAddFolder(folderInput.trim(), ocrOnIndex)
            }
          }}
        />
        <button
          type="button"
          className="btn"
          onClick={() => { if (folderInput.trim()) onAddFolder(folderInput.trim(), ocrOnIndex) }}
          disabled={!folderInput.trim()}
        >
          Index folder
        </button>
        <button type="button" className="btn" onClick={onAddClick} title="Pick a folder with the system dialog">
          <FolderPlus size={14} /> Browse folders
        </button>
        <label className="ocr-toggle" title="Extract text inside images. Slower on big folders; turn off if you only need visual search.">
          <input type="checkbox" checked={ocrOnIndex} onChange={(e) => setOcrOnIndex(e.target.checked)} />
          Read text inside images
        </label>
      </div>

      {folders.length === 0 ? (
        <p className="setting-hint mt-12">
          No folders indexed yet. Add one above and Sightline starts indexing it in the background.
        </p>
      ) : (
        <ul className="library-folder-list">
          {folders.map((f) => (
            <li key={f} className="library-folder-row">
              <Folder size={14} className="nav-icon" aria-hidden="true" />
              <span className="folder-path" title={f}>{f}</span>
              <span className="library-folder-actions">
                <button type="button" className="btn btn-sm" onClick={() => onReindexFolder(f)} title={`Re-index ${folderName(f)}`} aria-label={`Re-index folder: ${folderName(f)}`}>
                  <RotateCcw size={12} aria-hidden="true" /> Re-index folder
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-live="polite"
                  aria-label={armedFolder === f ? `Confirm: remove ${folderName(f)} from the index` : `Remove ${folderName(f)} from the index`}
                  title={armedFolder === f ? 'Click again to confirm' : 'Remove from the index (files are not deleted)'}
                  onClick={() => {
                    if (armedFolder !== f) {
                      setArmedFolder(f)
                      armedAtRef.current = Date.now()
                      if (armTimerRef.current) clearTimeout(armTimerRef.current)
                      armTimerRef.current = setTimeout(() => setArmedFolder((a) => (a === f ? null : a)), 3000)
                      return
                    }
                    if (Date.now() - armedAtRef.current < 400) return // double-click, not a confirm
                    setArmedFolder(null)
                    if (armTimerRef.current) clearTimeout(armTimerRef.current)
                    onRemoveFolder(f)
                  }}
                >
                  <X size={13} />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="setting-row mt-16">
        <div className="setting-text">
          <span className="setting-label">Find duplicates</span>
          <span className="setting-hint">Groups exact copies and near-identical images so you can clean them up.</span>
        </div>
        <div className="setting-control">
          <button type="button" className="btn" onClick={onFindDuplicates}>
            <Copy size={13} /> Review duplicates
          </button>
        </div>
      </div>
    </>
  )
}
