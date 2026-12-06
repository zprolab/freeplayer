import { Button } from '@/ui/components/index';
import type { Platform } from './settingsTypes';

export interface LibrarySettingsProps {
  importMode: string;
  onImportModeChange: (mode: string) => void;
  libraryDir: string;
  platform: Platform;
  onChangeLibraryDir: () => void;
}

/**
 * Import Mode and Library Directory: how files enter the library and where the
 * organized copies/symlinks live. iOS has no symlink mode and no directory
 * picker, so both rows hide the picker there — the page still renders the
 * stored path it was handed.
 */
export default function LibrarySettings({
  importMode,
  onImportModeChange,
  libraryDir,
  platform,
  onChangeLibraryDir,
}: LibrarySettingsProps) {
  return (
    <>
      {/* Import Mode */}
      <div className="settings-section">
        <div className="section-header">
          <h3 className="section-title">Import Mode</h3>
          <p className="section-desc">
            Choose how files are added to your library when importing music.
          </p>
        </div>

        <div className="import-mode-options">
          <button
            className={`import-mode-card ${importMode === 'copy' ? 'import-mode-card--selected' : ''}`}
            onClick={() => onImportModeChange('copy')}
          >
            <div className="import-mode-radio">
              <div className="import-mode-radio-dot" />
            </div>
            <div>
              <div className="import-mode-label">Copy Files</div>
              <div className="import-mode-hint">Duplicate files into library directory</div>
            </div>
          </button>

          {platform !== 'ios' && (
            <button
              className={`import-mode-card ${importMode === 'symlink' ? 'import-mode-card--selected' : ''}`}
              onClick={() => onImportModeChange('symlink')}
            >
              <div className="import-mode-radio">
                <div className="import-mode-radio-dot" />
              </div>
              <div>
                <div className="import-mode-label">Symlink</div>
                <div className="import-mode-hint">Create symbolic links (saves disk space)</div>
              </div>
            </button>
          )}
        </div>
      </div>

      {/* Library Directory */}
      <div className="settings-section">
        <div className="section-header">
          <h3 className="section-title">Library Directory</h3>
          <p className="section-desc">
            Where your organized music files and symlinks are stored.
          </p>
        </div>

        <div className="library-dir-display">
          <svg className="library-dir-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
          </svg>
          {libraryDir ? (
            <span className="library-dir-path">{libraryDir}</span>
          ) : (
            <span className="library-dir-empty">No library directory set</span>
          )}
          {platform !== 'ios' && (
            <Button variant="secondary" onClick={onChangeLibraryDir} style={{ flexShrink: 0 }}>
              Change...
            </Button>
          )}
        </div>
      </div>
    </>
  );
}
