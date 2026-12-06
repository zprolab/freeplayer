import { useState, useEffect, useCallback } from 'react';
import { createPermissionFlow, isNeverEnabled } from '@/plugins/permissions';
import { orderPlugins } from '@/features/plugins/order';
import { settings } from '@/platform/settings';
import { diagnostics } from '@/platform/diagnostics';
import { reportError } from '@/platform/error-bus';
import { SETTING_KEYS as KEYS } from '@/domain/settings/model';
import { readPluginSetting } from '@/domain/settings/plugin';
import PluginConsentDialog from './PluginConsentDialog';
import PluginDetail from './PluginDetail';
import PluginList from './PluginList';
import PluginRefetchDialog from './PluginRefetchDialog';
import { errorText, storedText } from './pluginPageHelpers';
import { runPluginBackfill } from './pluginBackfill';
import type {
  BackfillKind, BackfillProgress, PluginPageProps, PluginRecord, PluginSettingsValues,
} from './pluginPageTypes';

// The page's public type surface lives in ./pluginPageTypes so the extracted
// pieces can import it without a cycle; re-exported here because App/MainContent
// import these names from this module.
export type {
  PluginAuditEntry, PluginManifestInfo, PluginMetaRegistry, PluginPageProps, PluginPermissionsState,
  PluginProvides, PluginRecord, PluginRegistry, PluginRuntime, PluginSettingDeclaration,
  PluginSettingOption, PluginStatus,
} from './pluginPageTypes';

export default function PluginPage({ registry, meta, tracks }: PluginPageProps) {
  const [plugins, setPlugins] = useState<PluginRecord[]>([]);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [pendingPlugin, setPendingPlugin] = useState<PluginRecord | null>(null); // 权限弹窗对象
  const [refetchConfirm, setRefetchConfirm] = useState<{ p: PluginRecord; kind: BackfillKind } | null>(null);
  const [pendingGrants, setPendingGrants] = useState<string[]>([]);
  const [openDetail, setOpenDetail] = useState<string | null>(null); // 详情面板插件 id
  const [detailTab, setDetailTab] = useState<string>('settings');
  const [settingsValues, setSettingsValues] = useState<PluginSettingsValues>({});
  const [diagnosticsPath, setDiagnosticsPath] = useState<string>('');
  const [autoFetch, setAutoFetch] = useState<Record<string, boolean>>({}); // { [pluginId]: boolean }
  const [backfillProgress, setBackfillProgress] = useState<BackfillProgress | null>(null);
  const [seen, setSeen] = useState<Record<string, boolean>>({}); // { [pluginId]: true }
  const [seenLoaded, setSeenLoaded] = useState<boolean>(false);

  // Auto-fetch switches (plugin.<id>.autoFetch, default off) for provider
  // plugins — each backend controls its own missing-metadata auto-fetch.
  useEffect(() => {
    if (!openDetail) return;
    let cancelled = false;
    (async () => {
      const v = await settings.get(`plugin.${openDetail}.autoFetch`).catch(() => null);
      if (cancelled) return;
      const s = String(v ?? '').toLowerCase();
      setAutoFetch((a) => ({ ...a, [openDetail]: s === '1' || s === '1.0' || s === 'true' || s === 'yes' || s === 'on' }));
    })();
    return () => { cancelled = true; };
  }, [openDetail]);

  const handleAutoFetchChange = (pluginId: string, val: boolean): void => {
    setAutoFetch((a) => ({ ...a, [pluginId]: val }));
    settings.set(`plugin.${pluginId}.autoFetch`, val ? '1' : '0').catch(() => {});
  };

  const handleBackfill = async (p: PluginRecord, kind: BackfillKind, force = false): Promise<void> => {
    await runPluginBackfill({ plugin: p, kind, force, meta, tracks, setProgress: setBackfillProgress });
  };

  // Declarative settings: initial values come from the manifest's settings
  // declarations. Read through the shared plugin settings codec (core/settings
  // .js) — the same one api.pluginSettings uses — so stored types come back
  // intact and legacy bare-string rows still decode.
  useEffect(() => {
    if (!openDetail) return;
    const p = plugins.find((x) => x.id === openDetail);
    const declarations = p?.manifest.settings;
    if (!p || !Array.isArray(declarations)) return;
    let cancelled = false;
    (async () => {
      const entries = await Promise.all(declarations.map(async (s): Promise<[string, unknown]> => (
        [s.key, await readPluginSetting(p.id, s.key, s.default)]
      )));
      if (cancelled) return;
      setSettingsValues((v) => ({ ...v, [p.id]: Object.fromEntries(entries) }));
    })();
    return () => { cancelled = true; };
  }, [openDetail, plugins]);

  useEffect(() => {
    if (openDetail !== 'diagnostics-log') return;
    diagnostics.path().then((v) => setDiagnosticsPath(String(v ?? ''))).catch(() => {});
  }, [openDetail]);

  // NEW badge/banner: never enabled AND not viewed yet. seenLoaded gates the
  // derivation so a remount doesn't flash the banner before settings load.
  // isNeverEnabled is the same predicate the enable/consent flow uses.
  const isNew = (p: PluginRecord): boolean => isNeverEnabled(p) && seenLoaded && !seen[p.id];

  // Persisted per plugin (plugin_seen_<id>): opening the detail marks it seen,
  // otherwise the banner reappears on every page switch (settings are the
  // only memory that survives PluginPage remounts).
  function markSeen(id: string): void {
    if (seen[id]) return;
    setSeen((s) => ({ ...s, [id]: true }));
    settings.set(`plugin_seen_${id}`, '1').catch(() => {});
  }

  function openPlugin(id: string) {
    setOpenDetail(id);
    setDetailTab('settings');
    markSeen(id);
  }

  useEffect(() => {
    let cancelled = false;
    setSeenLoaded(false);
    (async () => {
      const entries = await Promise.all(plugins.map(async (p): Promise<[string, boolean]> => {
        try {
          return [p.id, (await settings.get(`plugin_seen_${p.id}`)) === '1'];
        } catch {
          // no-report: a missing SEEN flag just means the NEW badge shows.
          return [p.id, false];
        }
      }));
      if (cancelled) return;
      setSeen(Object.fromEntries(entries));
      setSeenLoaded(true);
    })();
    return () => { cancelled = true; };
  }, [plugins]);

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

  // All enable/disable side effects in one place. Permission-checkbox edits on
  // a disabled plugin route through this same flow (consent dialog on first
  // enable), so ticking a checkbox can never silently persist `enabled: true`.
  const flow = createPermissionFlow({
    enable: async (id: string, grants: string[]) => {
      await registry.enable(id, grants);
      if (id === 'diagnostics-log') await diagnostics.enable(true);
      await refresh();
    },
    disable: async (id: string) => {
      await registry.disable(id);
      if (id === 'diagnostics-log') await diagnostics.enable(false);
      await refresh();
    },
    requestConsent: (plugin: PluginRecord, grants: string[]) => {
      setPendingPlugin(plugin);
      setPendingGrants(grants);
    },
  });

  // 后端下拉初始化：读取已存 meta.lyricsBackend / meta.coverBackend /
  // meta.metadataBackend，与 metadataRegistry.backendFor 的取值保持一致
  // （未加载/无存值时回落默认）。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [lyrics, cover, metadata] = await Promise.all([
          settings.get(KEYS.lyricsBackend),
          settings.get(KEYS.coverBackend),
          settings.get(KEYS.metadataBackend),
        ]);
        if (cancelled) return;
        setSettingsValues((s) => ({
          ...s,
          lyricsBackend: storedText(lyrics) || s.lyricsBackend,
          coverBackend: storedText(cover) || s.coverBackend,
          metadataBackend: storedText(metadata) || s.metadataBackend,
        }));
      } catch {
        // no-report: failed provider-settings read keeps the declared defaults.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  async function handleToggle(p: PluginRecord, enabled: boolean) {
    try {
      await flow.toggleEnabled(p, enabled);
    } catch (err: unknown) {
      reportError(err, `Toggle plugin ${p.id}`);
      console.warn(`[plugins] toggle ${p.id}:`, errorText(err));
    }
  }

  async function confirmEnable() {
    if (!pendingPlugin) return;
    try {
      await flow.confirmConsent(pendingPlugin, pendingGrants);
      setOpenDetail(pendingPlugin.id); setDetailTab('settings');
      setPendingPlugin(null);
    } catch (err: unknown) {
      reportError(err, `Enable plugin ${pendingPlugin?.id ?? ''}`);
      console.warn(`[plugins] enable ${pendingPlugin?.id}:`, errorText(err));
    }
  }

  // Permission-tab checkbox. The flow decides whether this is a live grant
  // update (plugin on) or an enable/consent action (plugin off) — a disabled
  // plugin's checkbox must never call registry.enable directly.
  async function updateGrants(p: PluginRecord, perm: string, on: boolean) {
    try {
      await flow.toggleGrant(p, perm, on);
    } catch (err: unknown) {
      reportError(err, `Update plugin grants ${p.id}`);
      console.warn(`[plugins] grants ${p.id}:`, errorText(err));
    }
  }

  const noticePlugins = plugins.filter(isNew);
  // Stable across enable/disable: the comparator deliberately ignores status
  // (other than grouping broken plugins) and the NEW flag, both of which change
  // while the user is flipping a switch. The NEW badge/banner still surfaces
  // unseen plugins; only the row position stays put.
  const sorted: PluginRecord[] = orderPlugins(plugins);
  const detailPlugin = openDetail ? plugins.find((x) => x.id === openDetail) : undefined;

  function dismissNotices(): void {
    const next = { ...seen };
    noticePlugins.forEach((p) => {
      next[p.id] = true;
      settings.set(`plugin_seen_${p.id}`, '1').catch(() => {});
    });
    setSeen(next);
  }

  return (
    <div className="plugins-page">
      <div className="page-header">
        <div className="page-title">Plugins</div>
        <span className="track-count-badge">{plugins.length} plugins</span>
      </div>
      <PluginList
        sorted={sorted}
        noticePlugins={noticePlugins}
        isNew={isNew}
        refreshing={refreshing}
        onRefresh={refresh}
        onOpen={openPlugin}
        onToggle={handleToggle}
        onDismissNotices={dismissNotices}
      />

      {pendingPlugin && (
        <PluginConsentDialog
          plugin={pendingPlugin}
          grants={pendingGrants}
          onGrantsChange={setPendingGrants}
          onCancel={() => setPendingPlugin(null)}
          onConfirm={confirmEnable}
        />
      )}

      {refetchConfirm && (
        <PluginRefetchDialog
          kind={refetchConfirm.kind}
          trackCount={tracks?.length || 0}
          onCancel={() => setRefetchConfirm(null)}
          onConfirm={() => {
            const { p: p0, kind: k0 } = refetchConfirm;
            setRefetchConfirm(null);
            handleBackfill(p0, k0, true);
          }}
        />
      )}

      {detailPlugin && (
        <PluginDetail
          plugin={detailPlugin}
          tab={detailTab}
          onTabChange={setDetailTab}
          plugins={plugins}
          registry={registry}
          settingsValues={settingsValues}
          onSettingsValuesChange={setSettingsValues}
          diagnosticsPath={diagnosticsPath}
          autoFetch={autoFetch}
          onAutoFetchChange={handleAutoFetchChange}
          backfillProgress={backfillProgress}
          onBackfill={handleBackfill}
          onRefetchRequest={(p, kind) => setRefetchConfirm({ p, kind })}
          onGrantChange={updateGrants}
        />
      )}
    </div>
  );
}
