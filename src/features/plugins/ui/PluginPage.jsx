import { useState, useEffect, useCallback } from 'react';
import { ToggleSwitch } from '@/ui/components/index.js';
import { Button } from '@/ui/components/index.js';
import { sanitizeSvgIcon } from '@/plugins/svgIcon.js';
import { orderPlugins } from '@/features/plugins/order.js';
import { backfillMissing, isBackfillRunning, needsMetadataFill } from '@/features/library/backfill.js';
import * as client from '@/core/client.js';
import { KEYS, readPluginSetting, writePluginSetting } from '@/core/settings.js';


const PERM_DESC = {
  http: 'Make network requests (GET) — HTTPS only; loopback and LAN addresses are blocked',
  'player:read': 'Read playback state and current track',
  'player:write': 'Control playback, volume, queue',
  'audio:read': 'Access the current audio file (media:// URL)',
  'metadata:read': 'Read track metadata, lyrics, artwork',
  'metadata:write': 'Save lyrics/artwork, edit track info',
  'metadata:admin': 'Delete metadata and tracks',
  'settings:read': 'Read global settings',
  'settings:write': 'Write global settings',
  'settings:admin': 'Reset the database (not exposed in v1)',
  'stats:read': 'Query listening history, tracks and playlists',
};

// Icon string is only ever injected as HTML through the SVG sanitizer —
// never raw. Error/incompatible plugins keep their raw (unvalidated)
// manifest, so this second gate matters even though the registry sanitizes.
function renderableIcon(icon) {
  if (typeof icon !== 'string' || !icon) return { svg: null, img: null };
  if (icon.includes('<')) return { svg: sanitizeSvgIcon(icon), img: null };
  return { svg: null, img: null };
}

function permDesc(perm) {
  return PERM_DESC[perm] || 'Access requested by this plugin';
}

export default function PluginPage({ registry, meta, tracks }) {
  const [plugins, setPlugins] = useState([]);
  const [refreshing, setRefreshing] = useState(false);
  const [pendingPlugin, setPendingPlugin] = useState(null); // 权限弹窗对象 { id, manifest }
  const [refetchConfirm, setRefetchConfirm] = useState(null); // { p, kind } 强制重新获取确认
  const [pendingGrants, setPendingGrants] = useState([]);
  const [openDetail, setOpenDetail] = useState(null); // 详情面板插件 id
  const [detailTab, setDetailTab] = useState('settings');
  const [settingsValues, setSettingsValues] = useState({});
  const [diagnosticsPath, setDiagnosticsPath] = useState('');
  const [autoFetch, setAutoFetch] = useState({}); // { [pluginId]: boolean }
  const [backfillProgress, setBackfillProgress] = useState(null); // { pluginId, done, total, ok, fail, noMatch }
  const [seen, setSeen] = useState({}); // { [pluginId]: true } — user opened the detail
  const [seenLoaded, setSeenLoaded] = useState(false);

  // Auto-fetch switches (plugin.<id>.autoFetch, default off) for provider
  // plugins — each backend controls its own missing-metadata auto-fetch.
  useEffect(() => {
    if (!openDetail) return;
    let cancelled = false;
    (async () => {
      const v = await client.settings.get(`plugin.${openDetail}.autoFetch`).catch(() => null);
      if (cancelled) return;
      const s = String(v ?? '').toLowerCase();
      setAutoFetch((a) => ({ ...a, [openDetail]: s === '1' || s === '1.0' || s === 'true' || s === 'yes' || s === 'on' }));
    })();
    return () => { cancelled = true; };
  }, [openDetail]);

  const handleAutoFetchChange = (pluginId, val) => {
    setAutoFetch((a) => ({ ...a, [pluginId]: val }));
    client.settings.set(`plugin.${pluginId}.autoFetch`, val ? '1' : '0').catch(() => {});
  };

  const handleBackfill = async (p, kind, force = false) => {
    if (isBackfillRunning() || !meta) return;
    // Progress is keyed per plugin+kind so a plugin with several
    // capabilities (e.g. musicbrainz: cover + metadata) keeps each
    // row's progress isolated from the others.
    const key = `${p.id}:${kind}`;
    setBackfillProgress({ key, done: 0, total: tracks?.length || 0, ok: 0, fail: 0, noMatch: 0 });
    await backfillMissing({
      tracks,
      kind,
      force,
      fetchForTrack: (t) => (
        kind === 'lyrics' ? meta.fetchLyrics(t)
          : kind === 'cover' ? meta.fetchCover(t)
          : meta.fetchMetadata(t)
      ),
      missingCheck: async (t) => {
        if (kind === 'lyrics') {
          const lrc = await client.lyrics.get(t.id).catch(() => null);
          return !lrc || !lrc.content;
        }
        if (kind === 'cover') {
          return !t.cover_path
            || !(await client.lyrics.getCover(t.cover_path).catch(() => null));
        }
        return needsMetadataFill(t);
      },
      onProgress: (prog) => setBackfillProgress({ key, ...prog }),
    });
    setBackfillProgress(null);
  };

  // Declarative settings: initial values come from the manifest's settings
  // declarations. Read through the shared plugin settings codec (core/settings
  // .js) — the same one api.pluginSettings uses — so stored types come back
  // intact and legacy bare-string rows still decode.
  useEffect(() => {
    if (!openDetail) return;
    const p = plugins.find((x) => x.id === openDetail);
    if (!p || !Array.isArray(p.manifest.settings)) return;
    let cancelled = false;
    (async () => {
      const entries = await Promise.all(p.manifest.settings.map(async (s) => (
        [s.key, await readPluginSetting(p.id, s.key, s.default)]
      )));
      if (cancelled) return;
      setSettingsValues((v) => ({ ...v, [p.id]: Object.fromEntries(entries) }));
    })();
    return () => { cancelled = true; };
  }, [openDetail, plugins]);

  useEffect(() => {
    if (openDetail !== 'diagnostics-log') return;
    client.diagnostics.path().then(setDiagnosticsPath).catch(() => {});
  }, [openDetail]);

  // "Never enabled" — the grants-dialog condition. Independent of seen: a
  // viewed-but-never-enabled plugin must still get the grants dialog.
  const neverEnabled = (p) => !p.perms.enabled && p.perms.granted.length === 0;
  // NEW badge/banner: never enabled AND not viewed yet. seenLoaded gates the
  // derivation so a remount doesn't flash the banner before settings load.
  const isNew = (p) => neverEnabled(p) && seenLoaded && !seen[p.id];

  // Persisted per plugin (plugin_seen_<id>): opening the detail marks it seen,
  // otherwise the banner reappears on every page switch (settings are the
  // only memory that survives PluginPage remounts).
  function markSeen(id) {
    if (seen[id]) return;
    setSeen((s) => ({ ...s, [id]: true }));
    client.settings.set(`plugin_seen_${id}`, '1').catch(() => {});
  }

  function openPlugin(id) {
    setOpenDetail(id);
    setDetailTab('settings');
    markSeen(id);
  }

  useEffect(() => {
    let cancelled = false;
    setSeenLoaded(false);
    (async () => {
      const entries = await Promise.all(plugins.map(async (p) => {
        try {
          return [p.id, (await client.settings.get(`plugin_seen_${p.id}`)) === '1'];
        } catch { return [p.id, false]; }
      }));
      if (cancelled) return;
      setSeen(Object.fromEntries(entries));
      setSeenLoaded(true);
    })();
    return () => { cancelled = true; };
  }, [plugins]);

  function handleSettingChange(p, s, value) {
    setSettingsValues((v) => ({ ...v, [p.id]: { ...(v[p.id] || {}), [s.key]: value } }));
    // One codec for the write too: types survive sqlite and plugins read the
    // original value, not a JSON string (the P1-4 mismatch).
    writePluginSetting(p.id, s.key, value).catch(() => {});
  }

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await registry.refresh();
      // Sorting happens at render (isNew reads the live seen state).
      setPlugins([...registry.getPlugins()]);
    } finally {
      setRefreshing(false);
    }
  }, [registry]);

  useEffect(() => { refresh(); }, [refresh]);

  // 后端下拉初始化：读取已存 meta.lyricsBackend / meta.coverBackend /
  // meta.metadataBackend，与 metadataRegistry.backendFor 的取值保持一致
  // （未加载/无存值时回落默认）。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [lyrics, cover, metadata] = await Promise.all([
          client.settings.get(KEYS.lyricsBackend),
          client.settings.get(KEYS.coverBackend),
          client.settings.get(KEYS.metadataBackend),
        ]);
        if (cancelled) return;
        setSettingsValues((s) => ({
          ...s,
          lyricsBackend: lyrics || s.lyricsBackend,
          coverBackend: cover || s.coverBackend,
          metadataBackend: metadata || s.metadataBackend,
        }));
      } catch {
        // 读取失败则保持默认值
      }
    })();
    return () => { cancelled = true; };
  }, []);

  async function handleToggle(p, enabled) {
    try {
      if (enabled) {
        if (neverEnabled(p)) {
          // Default: read-level grants only. http is deliberately NOT
          // pre-checked — an http grant can reach external services, so
          // the user should opt in explicitly after reviewing what the plugin
          // is for. Providers additionally need metadata:write — the host
          // persists their hook results on their behalf, so the write grant
          // is required for them to function.
          const defaults = (p.manifest.permissions || []).filter((x) => x.endsWith(':read'));
          if ((p.manifest.provides?.lyrics || p.manifest.provides?.cover)
              && (p.manifest.permissions || []).includes('metadata:write')
              && !defaults.includes('metadata:write')) {
            defaults.push('metadata:write');
          }
          setPendingPlugin(p);
          setPendingGrants(defaults);
          return;
        }
        // 重新启用：保留既有 granted（disable 不清空），避免静默降权
        await registry.enable(p.id, p.perms.granted);
      } else {
        await registry.disable(p.id);
      }
      if (p.id === 'diagnostics-log') {
        await client.diagnostics.enable(enabled);
      }
      await refresh();
    } catch (err) {
      console.warn(`[plugins] toggle ${p.id}:`, err.message || err);
    }
  }

  async function confirmEnable() {
    try {
      await registry.enable(pendingPlugin.id, pendingGrants);
      if (pendingPlugin.id === 'diagnostics-log') {
        await client.diagnostics.enable(true);
      }
      setOpenDetail(pendingPlugin.id); setDetailTab('settings');
      setPendingPlugin(null);
      await refresh();
    } catch (err) {
      console.warn(`[plugins] enable ${pendingPlugin?.id}:`, err.message || err);
    }
  }

  async function updateGrants(p, perm, on) {
    try {
      const [domain, level] = perm.split(':');
      let next = on ? [...p.perms.granted, perm] : p.perms.granted.filter((x) => x !== perm);
      if (on && level === 'write' && !next.includes(`${domain}:read`)) next = [...next, `${domain}:read`];
      if (!on && level === 'read') next = next.filter((x) => x !== `${domain}:write`);
      await registry.enable(p.id, next);
      await refresh();
    } catch (err) {
      console.warn(`[plugins] grants ${p.id}:`, err.message || err);
    }
  }

  const noticePlugins = plugins.filter(isNew);
  // Stable across enable/disable: the comparator deliberately ignores status
  // (other than grouping broken plugins) and the NEW flag, both of which change
  // while the user is flipping a switch. The NEW badge/banner still surfaces
  // unseen plugins; only the row position stays put.
  const sorted = orderPlugins(plugins);
  return (
    <div className="plugins-page">
      <div className="page-header">
        <div className="page-title">Plugins</div>
        <span className="track-count-badge">{plugins.length} plugins</span>
      </div>
      <div className="plugins-content">
        {noticePlugins.length > 0 && (
          <div className="plugins-notice">
            <span>{noticePlugins.length} new plugin{noticePlugins.length > 1 ? 's' : ''} found</span>
            <Button variant="secondary" onClick={() => openPlugin(noticePlugins[0].id)}>View</Button>
            <button
              className="plugins-notice-dismiss"
              onClick={() => {
                const next = { ...seen };
                noticePlugins.forEach((p) => {
                  next[p.id] = true;
                  client.settings.set(`plugin_seen_${p.id}`, '1').catch(() => {});
                });
                setSeen(next);
              }}
              aria-label="Dismiss new-plugin notices"
              title="Mark all as seen"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
        )}
        {sorted.map((p) => (
          <div key={p.id} className={`plugin-card${isNew(p) ? ' plugin-card--new' : ''}`} onClick={() => openPlugin(p.id)}>
            <div className="plugin-card-avatar">
              {(() => {
                const { svg, img } = renderableIcon(p.manifest.icon);
                if (svg) return <span className="plugin-card-icon" dangerouslySetInnerHTML={{ __html: svg }} />;
                if (img) return <img className="plugin-card-icon" src={img} alt="" />;
                return (p.manifest.provides?.lyrics ? '♪' : p.manifest.provides?.cover ? '◫' : '▦');
              })()}
            </div>
            <div className="plugin-card-body">
              <div className="plugin-card-name">
                {p.manifest.name}
                {isNew(p) ? <span className="plugin-badge plugin-badge--new">NEW</span>
                  : p.status === 'incompatible' ? <span className="plugin-badge plugin-badge--incompat">INCOMPATIBLE</span>
                  : p.status === 'error' ? <span className="plugin-badge plugin-badge--error">ERROR</span>
                  : (p.perms.enabled || p.status === 'active') ? <span className="plugin-badge plugin-badge--on">ENABLED</span>
                  : <span className="plugin-badge">OFF</span>}
              </div>
              <div className="plugin-card-meta">{p.id} · {p.manifest.author || 'unknown'} · v{p.manifest.version} · {p.builtin ? 'built-in' : 'user'}</div>
              <div className="plugin-card-desc">{p.manifest.description}{p.lastError ? ` — ${p.lastError}` : ''}</div>
            </div>
            <div className="plugin-card-actions" onClick={(e) => e.stopPropagation()}>
              <ToggleSwitch checked={p.perms.enabled || p.status === 'active'} disabled={p.status === 'incompatible' || p.status === 'error'} onChange={(v) => handleToggle(p, v)} label={p.manifest.name} />
            </div>
          </div>
        ))}
        <div className="plugins-footer">
          <Button variant="secondary" onClick={refresh} disabled={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh'}</Button>
          <Button variant="secondary" onClick={() => client.plugins.openDirectory()}>Open Plugins Folder</Button>
          <span className="plugins-dir-path">~/Library/Application Support/FreePlayer/plugins/</span>
        </div>
      </div>

      {pendingPlugin && (
        <div className="confirm-overlay" onClick={() => setPendingPlugin(null)}>
          <div className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <h3 className="confirm-title">Enable “{pendingPlugin.manifest.name}”?</h3>
            <p className="confirm-message">{pendingPlugin.id} v{pendingPlugin.manifest.version} requests the following permissions — read-only grants are pre-checked by default (http is off by default: it can reach external services)</p>
            <div className="perm-list">
              {(pendingPlugin.manifest.permissions || []).map((perm) => (
                <label key={perm} className="perm-item">
                  <input
                    type="checkbox"
                    checked={pendingGrants.includes(perm)}
                    onChange={(e) => {
                      const on = e.target.checked;
                      const [domain, level] = perm.split(':');
                      let next = on ? [...pendingGrants, perm] : pendingGrants.filter((x) => x !== perm);
                      if (on && level === 'write' && !next.includes(`${domain}:read`)) next = [...next, `${domain}:read`];
                      if (!on && level === 'read') next = next.filter((x) => x !== `${domain}:write`);
                      setPendingGrants(next);
                    }}
                  />
                  <span className="perm-name">{perm}</span>
                  <span className="perm-desc">{permDesc(perm)}</span>
                </label>
              ))}
            </div>
            <div className="confirm-actions">
              <Button variant="secondary" onClick={() => setPendingPlugin(null)}>Cancel</Button>
              <Button variant="primary" onClick={confirmEnable}>Enable with selection</Button>
            </div>
          </div>
        </div>
      )}

      {refetchConfirm && (
        <div className="confirm-overlay" onClick={() => setRefetchConfirm(null)}>
          <div className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <h3 className="confirm-title">Refetch all {refetchConfirm.kind === 'lyrics' ? 'lyrics' : refetchConfirm.kind === 'cover' ? 'covers' : 'metadata'}?</h3>
            <p className="confirm-message">
              This re-downloads {refetchConfirm.kind === 'lyrics' ? 'lyrics' : refetchConfirm.kind === 'cover' ? 'covers' : 'metadata'} for all {tracks?.length || 0} tracks and overwrites existing data — including lyrics or covers you associated manually.
            </p>
            <div className="confirm-actions">
              <Button variant="secondary" onClick={() => setRefetchConfirm(null)}>Cancel</Button>
              <Button variant="primary" onClick={() => {
                const { p: p0, kind: k0 } = refetchConfirm;
                setRefetchConfirm(null);
                handleBackfill(p0, k0, true);
              }}>Refetch All</Button>
            </div>
          </div>
        </div>
      )}

      {openDetail && (() => {
        const p = plugins.find((x) => x.id === openDetail);
        if (!p) return null;
        // Auto-fetch drives whatever capabilities the plugin provides,
        // so the label lists them all ("covers & metadata" for musicbrainz).
        const autoCapabilities = ['lyrics', 'cover', 'metadata'].filter((k) => p.manifest.provides?.[k]);
        const autoLabel = `Auto-fetch ${autoCapabilities.map((k) => ({ lyrics: 'lyrics', cover: 'covers', metadata: 'metadata' })[k]).join(' & ')} when missing`;
        return (
          <div className="plugin-detail">
            <div className="plugin-detail-tabs">
              <button className={`plugin-detail-tab${detailTab === 'settings' ? ' plugin-detail-tab--active' : ''}`} onClick={() => setDetailTab('settings')}>Settings</button>
              <button className={`plugin-detail-tab${detailTab === 'permissions' ? ' plugin-detail-tab--active' : ''}`} onClick={() => setDetailTab('permissions')}>Permissions</button>
              <button className={`plugin-detail-tab${detailTab === 'audit' ? ' plugin-detail-tab--active' : ''}`} onClick={() => setDetailTab('audit')}>Audit Log</button>
            </div>
            {detailTab === 'settings' && (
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
                        onChange={(val) => handleAutoFetchChange(p.id, val)}
                        label="Auto-fetch"
                      />
                    </div>
                    {['lyrics', 'cover', 'metadata'].filter((k) => p.manifest.provides?.[k]).map((kind) => (
                      <div className="playback-row" key={kind}>
                        <div className="playback-label-group">
                          <span className="playback-label">
                            {kind === 'lyrics' ? 'Fetch All Missing Lyrics'
                              : kind === 'cover' ? 'Fetch All Missing Covers'
                              : 'Fetch All Missing Metadata'}
                          </span>
                          <span className="playback-hint">
                            {backfillProgress && backfillProgress.key === `${p.id}:${kind}`
                              ? `${backfillProgress.fail ? `${backfillProgress.fail} failed · ` : ''}${backfillProgress.noMatch ? `${backfillProgress.noMatch} no match` : ''}`
                              : `Backfill ${kind === 'lyrics' ? 'lyrics' : kind === 'cover' ? 'covers' : 'metadata'} for tracks that are missing them`}
                          </span>
                        </div>
                        <div className="backfill-actions">
                          <Button
                            variant="secondary"
                            disabled={isBackfillRunning() || (backfillProgress && backfillProgress.key === `${p.id}:${kind}`)}
                            onClick={() => handleBackfill(p, kind, false)}
                          >
                            {backfillProgress && backfillProgress.key === `${p.id}:${kind}`
                              ? `Fetching ${backfillProgress.done}/${backfillProgress.total} · ${backfillProgress.ok} saved`
                              : 'Fetch Missing'}
                          </Button>
                          <Button
                            variant="secondary"
                            disabled={isBackfillRunning() || (backfillProgress && backfillProgress.key === `${p.id}:${kind}`)}
                            onClick={() => setRefetchConfirm({ p, kind })}
                          >
                            Refetch All
                          </Button>
                        </div>
                      </div>
                    ))}
                  </>
                )}
                {p.manifest.provides?.lyrics && (
                  <div className="playback-row">
                    <div className="playback-label-group">
                      <span className="playback-label">Lyrics backend</span>
                      <span className="playback-hint">Source used when fetching lyrics</span>
                    </div>
                    <select className="plugin-select" value={settingsValues.lyricsBackend || 'lrclib-lyrics'} onChange={(e) => { setSettingsValues((s) => ({ ...s, lyricsBackend: e.target.value })); client.settings.set(KEYS.lyricsBackend, e.target.value); }}>
                      {plugins.filter((x) => x.manifest.provides?.lyrics && (x.perms.enabled || x.status === 'active')).map((x) => (
                        <option key={x.id} value={x.id}>{x.manifest.name}{x.id === (settingsValues.lyricsBackend || 'lrclib-lyrics') ? ' (current)' : ''}</option>
                      ))}
                    </select>
                  </div>
                )}
                {p.manifest.provides?.cover && (
                  <div className="playback-row">
                    <div className="playback-label-group">
                      <span className="playback-label">Cover backend</span>
                      <span className="playback-hint">Source used when fetching artwork</span>
                    </div>
                    <select className="plugin-select" value={settingsValues.coverBackend || 'itunes-cover'} onChange={(e) => { setSettingsValues((s) => ({ ...s, coverBackend: e.target.value })); client.settings.set(KEYS.coverBackend, e.target.value); }}>
                      {plugins.filter((x) => x.manifest.provides?.cover && (x.perms.enabled || x.status === 'active')).map((x) => (
                        <option key={x.id} value={x.id}>{x.manifest.name}{x.id === (settingsValues.coverBackend || 'itunes-cover') ? ' (current)' : ''}</option>
                      ))}
                    </select>
                  </div>
                )}
                {p.manifest.provides?.metadata && (
                  <div className="playback-row">
                    <div className="playback-label-group">
                      <span className="playback-label">Metadata backend</span>
                      <span className="playback-hint">Source used for filling in missing track fields</span>
                    </div>
                    <select className="plugin-select" value={settingsValues.metadataBackend || 'musicbrainz-meta'} onChange={(e) => { setSettingsValues((s) => ({ ...s, metadataBackend: e.target.value })); client.settings.set(KEYS.metadataBackend, e.target.value); }}>
                      {plugins.filter((x) => x.manifest.provides?.metadata && (x.perms.enabled || x.status === 'active')).map((x) => (
                        <option key={x.id} value={x.id}>{x.manifest.name}{x.id === (settingsValues.metadataBackend || 'musicbrainz-meta') ? ' (current)' : ''}</option>
                      ))}
                    </select>
                  </div>
                )}
                {(p.manifest.settings || []).map((s) => (
                  <div className="playback-row" key={s.key}>
                    <div className="playback-label-group">
                      <span className="playback-label">{s.label || s.key}</span>
                      {s.description && <span className="playback-hint">{s.description}</span>}
                    </div>
                    {s.type === 'boolean' && (
                      <ToggleSwitch
                        checked={!!(settingsValues[p.id]?.[s.key] ?? s.default)}
                        onChange={(v) => handleSettingChange(p, s, v)}
                        label={s.label || s.key}
                      />
                    )}
                    {s.type === 'number' && (
                      <input
                        className="plugin-select"
                        type="number"
                        min={s.min}
                        max={s.max}
                        value={settingsValues[p.id]?.[s.key] ?? s.default}
                        onChange={(e) => handleSettingChange(p, s, e.target.value === '' ? '' : Number(e.target.value))}
                      />
                    )}
                    {s.type === 'string' && (
                      <input
                        className="plugin-select"
                        type="text"
                        value={settingsValues[p.id]?.[s.key] ?? s.default}
                        onChange={(e) => handleSettingChange(p, s, e.target.value)}
                      />
                    )}
                    {s.type === 'select' && (
                      <select
                        className="plugin-select"
                        value={settingsValues[p.id]?.[s.key] ?? s.default}
                        onChange={(e) => handleSettingChange(p, s, e.target.value)}
                      >
                        {s.options.map((o) => {
                          const opt = typeof o === 'object' && o !== null ? o : { label: String(o), value: String(o) };
                          return <option key={opt.value} value={opt.value}>{opt.label}</option>;
                        })}
                      </select>
                    )}
                  </div>
                ))}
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
            )}
            {detailTab === 'permissions' && (
              <div className="plugin-detail-body perm-list">
                {(p.manifest.permissions || []).map((perm) => (
                  <label key={perm} className="perm-item">
                    <input type="checkbox" checked={p.perms.granted.includes(perm)} onChange={(e) => updateGrants(p, perm, e.target.checked)} />
                    <span className="perm-name">{perm}</span>
                    <span className="perm-desc">{permDesc(perm)}</span>
                  </label>
                ))}
              </div>
            )}
            {detailTab === 'audit' && (
              <div className="plugin-detail-body">
                <div className="audit-log">
                  {registry.getAuditLog(p.id).length === 0 && <p className="plugin-empty">No operations recorded yet.</p>}
                  {registry.getAuditLog(p.id).map((e, i) => (
                    <div key={i} className={`audit-line${e.ok ? ' audit-line--ok' : ' audit-line--err'}`}>
                      <span className="audit-time">{new Date(e.at).toLocaleTimeString()}</span> {e.op} {e.detail}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );
}
