import { useEffect, useState } from 'react';

import type { PlatformId, SetupState, Track } from '@next/contract/models';
import type { PlaybackRuntime } from '@next/app/runtime';
import { TARGET_MAX_DB, TARGET_MIN_DB, TARGET_STEP_DB, formatGainDb } from '@next/domain/playback/loudness';
import { formatCount } from '@next/shared/format';

interface SettingsViewProps {
  runtime: PlaybackRuntime;
  platform: PlatformId;
  setup: SetupState;
  tracks: readonly Track[];
}

export function SettingsView({ runtime, platform, setup, tracks }: SettingsViewProps) {
  const [dynamic, setDynamic] = useState(() => runtime.getDynamicVolume());
  const [diagnostics, setDiagnostics] = useState<{ enabled: boolean; path: string | null }>({
    enabled: false,
    path: null,
  });
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void runtime.getDiagnostics().then(
      (value) => {
        if (!cancelled) setDiagnostics(value);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [runtime]);

  const toggleDynamic = (): void => {
    const next = !dynamic.enabled;
    setDynamic((current) => ({ ...current, enabled: next }));
    runtime.setDynamicVolume(next);
  };

  const changeTarget = (value: number): void => {
    setDynamic((current) => ({ ...current, targetDb: value }));
    runtime.setDynamicVolumeTarget(value);
  };

  const toggleDiagnostics = async (): Promise<void> => {
    const next = !diagnostics.enabled;
    setDiagnostics((current) => ({ ...current, enabled: next }));
    try {
      await runtime.setDiagnosticsEnabled(next);
      setNotice(next ? '已开启诊断日志' : '已关闭诊断日志');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };

  const clearDiagnostics = async (): Promise<void> => {
    try {
      await runtime.clearDiagnostics();
      setNotice('诊断日志已清空');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };

  const openPlugins = async (): Promise<void> => {
    try {
      await runtime.openPluginsDir();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <section className="settings-view" aria-label="设置">
      <div className="settings-section">
        <h2>播放</h2>
        <label className="switch-row">
          <span>
            <strong>动态音量</strong>
            <span className="muted small block">
              用每首歌测量到的响度归一化到目标电平（ReplayGain 兜底）。
            </span>
          </span>
          <input type="checkbox" checked={dynamic.enabled} onChange={toggleDynamic} />
        </label>

        <label className="field">
          <span className="field__label">
            目标电平 <output className="muted small">{formatGainDb(dynamic.targetDb)}</output>
          </span>
          <input
            type="range"
            min={TARGET_MIN_DB}
            max={TARGET_MAX_DB}
            step={TARGET_STEP_DB}
            value={dynamic.targetDb}
            disabled={!dynamic.enabled}
            aria-valuetext={`${dynamic.targetDb} LUFS`}
            onChange={(event) => changeTarget(Number(event.target.value))}
          />
        </label>
        <p className="muted small">
          单曲增益范围 ±24 dB，峰值限制 −1 dBFS；测量进度与手动分析在 Phase 3 接入。
        </p>
      </div>

      <div className="settings-section">
        <h2>诊断</h2>
        <label className="switch-row">
          <span>
            <strong>记录诊断日志</strong>
            <span className="muted small block">用于排查播放/导入问题；路径由原生宿主决定。</span>
          </span>
          <input type="checkbox" checked={diagnostics.enabled} onChange={() => void toggleDiagnostics()} />
        </label>
        <div className="field field--row">
          <span className="muted small ellipsis" title={diagnostics.path ?? ''}>
            {diagnostics.path ?? '（宿主未提供诊断路径）'}
          </span>
          <button type="button" onClick={() => void clearDiagnostics()}>
            清空日志
          </button>
        </div>
      </div>

      <div className="settings-section">
        <h2>曲库</h2>
        <div className="field field--row">
          <span className="muted small ellipsis" title={setup.libraryDir ?? ''}>
            {setup.libraryDir ?? '尚未选择音乐库'}
          </span>
          <button type="button" onClick={() => void openPlugins()}>
            打开插件目录
          </button>
        </div>
        <p className="muted small">
          曲库位置由原生宿主管理（首次启动/设置里选择）；本页只读展示。共 {formatCount(tracks.length, 'track')}。
        </p>
      </div>

      <div className="settings-section">
        <h2>关于</h2>
        <dl className="about-grid">
          <div>
            <dt className="muted small">版本</dt>
            <dd>{__NEXT_VERSION__}</dd>
          </div>
          <div>
            <dt className="muted small">平台</dt>
            <dd>{platform}</dd>
          </div>
          <div>
            <dt className="muted small">Web 层</dt>
            <dd>src-next（clean-room, TypeScript strict）</dd>
          </div>
        </dl>
      </div>

      {notice !== null && (
        <p className="banner" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
