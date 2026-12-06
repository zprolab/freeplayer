// The Settings tab of the plugin detail panel: provider auto-fetch / backfill
// rows, the three backend selects, the manifest-declared settings, and the
// per-plugin notices (stats hint, diagnostics log location, empty/notice text).
// Markup, classes and wording are the page's original ones.

import type { Dispatch, SetStateAction } from 'react';
import { Button, ToggleSwitch } from '@/ui/components/index';
import { settings } from '@/platform/settings';
import { SETTING_KEYS as KEYS } from '@/domain/settings/model';
import { writePluginSetting } from '@/domain/settings/plugin';
import { isBackfillRunning } from '@/features/library/backfill';
import PluginBackendSelect from './PluginBackendSelect';
import {
  backfillWords, isRecord, settingText, settingValue,
} from './pluginPageHelpers';
import type {
  BackfillKind, BackfillProgress, PluginRecord, PluginSettingDeclaration, PluginSettingsValues,
} from './pluginPageTypes';

const CAPABILITIES: BackfillKind[] = ['lyrics', 'cover', 'metadata'];

export interface PluginSettingsTabProps {
  plugin: PluginRecord;
  plugins: PluginRecord[];
  settingsValues: PluginSettingsValues;
  onSettingsValuesChange: Dispatch<SetStateAction<PluginSettingsValues>>;
  diagnosticsPath: string;
  autoFetch: Record<string, boolean>;
  onAutoFetchChange: (pluginId: string, value: boolean) => void;
  backfillProgress: BackfillProgress | null;
  onBackfill: (plugin: PluginRecord, kind: BackfillKind, force?: boolean) => void;
  onRefetchRequest: (plugin: PluginRecord, kind: BackfillKind) => void;
}

export default function PluginSettingsTab({
  plugin: p,
  plugins,
  settingsValues,
  onSettingsValuesChange,
  diagnosticsPath,
  autoFetch,
  onAutoFetchChange,
  backfillProgress,
  onBackfill,
  onRefetchRequest,
}: PluginSettingsTabProps) {
  // Auto-fetch drives whatever capabilities the plugin provides,
  // so the label lists them all ("covers & metadata" for musicbrainz).
  const autoCapabilities = CAPABILITIES.filter((k) => p.manifest.provides?.[k]);
  const autoLabel = `Auto-fetch ${autoCapabilities.map((k) => backfillWords(k).plural).join(' & ')} when missing`;

  const handleSettingChange = (declaration: PluginSettingDeclaration, value: unknown): void => {
    onSettingsValuesChange((values) => {
      const scoped = values[p.id];
      return { ...values, [p.id]: { ...(isRecord(scoped) ? scoped : {}), [declaration.key]: value } };
    });
    // One codec for the write too: types survive sqlite and plugins read the
    // original value, not a JSON string (the P1-4 mismatch).
    writePluginSetting(p.id, declaration.key, value).catch(() => {});
  };

  return (
    <div className="plugin-detail-body">
      {(p.manifest.provides?.lyrics || p.manifest.provides?.cover || p.manifest.provides?.metadata) && (
        <>
          <div className="playback-row">
            <div className="playback-label-group">
              <span className="playback-label">{autoLabel}</span>
              <span className="playback-hint">
                Fetch automatically while playing (off by default)
              </span>
            </div>
            <ToggleSwitch
              checked={!!autoFetch[p.id]}
              onChange={(val) => onAutoFetchChange(p.id, val)}
              label="Auto-fetch"
            />
          </div>
          {autoCapabilities.map((kind) => {
            const progress = backfillProgress && backfillProgress.key === `${p.id}:${kind}`
              ? backfillProgress
              : null;
            return (
              <div className="playback-row" key={kind}>
                <div className="playback-label-group">
                  <span className="playback-label">Fetch All Missing {backfillWords(kind).title}</span>
                  <span className="playback-hint">
                    {progress
                      ? `${progress.fail ? `${progress.fail} failed · ` : ''}${progress.noMatch ? `${progress.noMatch} no match` : ''}`
                      : `Backfill ${backfillWords(kind).plural} for tracks that are missing them`}
                  </span>
                </div>
                <div className="backfill-actions">
                  <Button
                    variant="secondary"
                    disabled={isBackfillRunning() || progress !== null}
                    onClick={() => onBackfill(p, kind, false)}
                  >
                    {progress
                      ? `Fetching ${progress.done}/${progress.total} · ${progress.ok} saved`
                      : 'Fetch Missing'}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={isBackfillRunning() || progress !== null}
                    onClick={() => onRefetchRequest(p, kind)}
                  >
                    Refetch All
                  </Button>
                </div>
              </div>
            );
          })}
        </>
      )}
      {p.manifest.provides?.lyrics && (
        <PluginBackendSelect
          label="Lyrics backend"
          hint="Source used when fetching lyrics"
          value={settingsValues.lyricsBackend || 'lrclib-lyrics'}
          fallback="lrclib-lyrics"
          provides="lyrics"
          plugins={plugins}
          onChange={(value) => {
            onSettingsValuesChange((values) => ({ ...values, lyricsBackend: value }));
            settings.set(KEYS.lyricsBackend, value);
          }}
        />
      )}
      {p.manifest.provides?.cover && (
        <PluginBackendSelect
          label="Cover backend"
          hint="Source used when fetching artwork"
          value={settingsValues.coverBackend || 'itunes-cover'}
          fallback="itunes-cover"
          provides="cover"
          plugins={plugins}
          onChange={(value) => {
            onSettingsValuesChange((values) => ({ ...values, coverBackend: value }));
            settings.set(KEYS.coverBackend, value);
          }}
        />
      )}
      {p.manifest.provides?.metadata && (
        <PluginBackendSelect
          label="Metadata backend"
          hint="Source used for filling in missing track fields"
          value={settingsValues.metadataBackend || 'musicbrainz-meta'}
          fallback="musicbrainz-meta"
          provides="metadata"
          plugins={plugins}
          onChange={(value) => {
            onSettingsValuesChange((values) => ({ ...values, metadataBackend: value }));
            settings.set(KEYS.metadataBackend, value);
          }}
        />
      )}
      {(p.manifest.settings || []).map((s) => {
        const current = settingValue(settingsValues, p.id, s.key, s.default);
        const currentText = settingText(current);
        return (
          <div className="playback-row" key={s.key}>
            <div className="playback-label-group">
              <span className="playback-label">{s.label || s.key}</span>
              {s.description && <span className="playback-hint">{s.description}</span>}
            </div>
            {s.type === 'boolean' && (
              <ToggleSwitch
                checked={!!current}
                onChange={(v) => handleSettingChange(s, v)}
                label={s.label || s.key}
              />
            )}
            {s.type === 'number' && (
              <input
                className="plugin-select"
                type="number"
                min={s.min}
                max={s.max}
                value={typeof current === 'number' || typeof current === 'string' ? current : undefined}
                onChange={(e) => handleSettingChange(s, e.target.value === '' ? '' : Number(e.target.value))}
              />
            )}
            {s.type === 'string' && (
              <input
                className="plugin-select"
                type="text"
                value={currentText ?? ''}
                onChange={(e) => handleSettingChange(s, e.target.value)}
              />
            )}
            {s.type === 'select' && (
              <select
                className="plugin-select"
                value={currentText ?? ''}
                onChange={(e) => handleSettingChange(s, e.target.value)}
              >
                {(s.options ?? []).map((o) => {
                  const opt = typeof o === 'object' && o !== null ? o : { label: String(o), value: String(o) };
                  return <option key={opt.value} value={opt.value}>{opt.label}</option>;
                })}
              </select>
            )}
          </div>
        );
      })}
      {p.manifest.provides?.stats && (
        <div className="playback-row">
          <div className="playback-label-group">
            <span className="playback-label">Extended Statistics</span>
            <span className="playback-hint">
              Adds paged Top lists and a searchable database browser to the Statistics page.
            </span>
          </div>
        </div>
      )}
      {p.id === 'diagnostics-log' && (
        <div className="playback-row">
          <div className="playback-label-group">
            <span className="playback-label">Log file location</span>
            <span className="playback-hint">This fixed location is included in support reports.</span>
          </div>
          <code className="plugins-dir-path">{diagnosticsPath || '~/Library/Application Support/FreePlayer/diagnostics/freeplayer-diagnostics.log'}</code>
        </div>
      )}
      {(p.manifest.settings || []).length === 0 && !p.manifest.provides?.lyrics
        && !p.manifest.provides?.cover && !p.manifest.provides?.metadata
        && !p.manifest.provides?.stats && (
        <p className="plugin-empty">This plugin has no settings.</p>
      )}
      {p.manifest.notice && (
        <p className="plugin-notice">{p.manifest.notice}</p>
      )}
    </div>
  );
}
