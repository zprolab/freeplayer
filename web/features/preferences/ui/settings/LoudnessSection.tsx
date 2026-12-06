import { Button, ToggleSwitch } from '@/ui/components/index';
import { TARGET_MIN_DB, TARGET_MAX_DB, TARGET_STEP_DB, formatLufs } from '@/features/playback/loudness';
import type { LoudnessSettings } from './settingsTypes';

export interface LoudnessSectionProps {
  loudness?: LoudnessSettings | null;
}

/** One sentence for the Analysis row: where the sweep is, in the user's terms. */
function loudnessStatusText(loudness: LoudnessSettings | null | undefined): string {
  if (!loudness) return '';
  if (!loudness.loaded) return 'Reading library…';
  const total = Number(loudness.status?.total) || 0;
  const measured = Number(loudness.status?.measured) || 0;
  const pending = Number(loudness.status?.pending) || 0;
  const failed = Number(loudness.status?.failed) || 0;
  if (total === 0) return 'No tracks to measure yet';
  if (loudness.analyzing) return `Analyzing — ${measured} of ${total} tracks measured`;
  if (pending === 0) {
    // "Nothing pending" is not the same as "everything measured": files the
    // decoder rejects stay unmeasured and must not be advertised as done.
    return failed > 0
      ? `${measured} of ${total} tracks measured · ${failed} could not be analyzed`
      : `All ${total} tracks measured`;
  }
  return `${measured} of ${total} tracks measured`;
}

/**
 * Loudness — dynamic volume. The page memoizes nothing here; `loudness` is the
 * object App memoizes, so this section re-renders only when one of its values
 * changes, not on every playback timer tick.
 */
export default function LoudnessSection({ loudness }: LoudnessSectionProps) {
  const statusText = loudnessStatusText(loudness);

  return (
    <div className="settings-section">
      <div className="section-header">
        <h3 className="section-title">Loudness</h3>
        <p className="section-desc">
          Even out level differences between tracks. Each track is measured once,
          then played at the same target loudness.
        </p>
      </div>

      <div className="playback-row">
        <div className="playback-label-group">
          <span className="playback-label">Dynamic Volume</span>
          <span className="playback-hint">
            Match every track to one target level
          </span>
        </div>
        <ToggleSwitch
          checked={!!loudness?.enabled}
          disabled={!loudness?.loaded}
          onChange={loudness?.onChangeEnabled || (() => {})}
          label="Dynamic Volume"
        />
      </div>

      {loudness?.enabled && (
        <>
          <div className="playback-row">
            <div className="playback-label-group">
              <span className="playback-label">Target Level</span>
              <span className="playback-hint">
                Loudness target; peaks held below −1 dBFS
              </span>
            </div>
            <div className="volume-setting loudness-setting">
              <input
                type="range"
                min={TARGET_MIN_DB}
                max={TARGET_MAX_DB}
                step={TARGET_STEP_DB}
                value={loudness.targetDb}
                onChange={(e) => loudness.onChangeTarget(Number(e.target.value))}
                aria-label="Target loudness"
                aria-valuetext={formatLufs(loudness.targetDb)}
              />
              <span className="volume-value loudness-value mono">{formatLufs(loudness.targetDb)}</span>
            </div>
          </div>

          <div className="playback-row">
            <div className="playback-label-group">
              <span className="playback-label">Analysis</span>
              <span className="playback-hint">{statusText}</span>
            </div>
            <Button
              variant="secondary"
              onClick={loudness.onScanNow}
              disabled={!loudness.loaded || loudness.analyzing}
            >
              {loudness.analyzing ? 'Analyzing…' : 'Analyze now'}
            </Button>
          </div>
        </>
      )}

      {loudness?.error && (
        <div className="settings-error" role="alert">{loudness.error}</div>
      )}
    </div>
  );
}
