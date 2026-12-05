import { useEffect, useMemo, useRef, useState } from 'react';

import type { Track } from '@next/contract/models';
import type { PlayerState } from '@next/domain/player/state';
import type { PlaybackRuntime } from '@next/app/runtime';
import { formatCount, formatTime } from '@next/shared/format';
import { computeWindow } from '@next/shared/virtual';
import { displayedTracks, type SortDirection, type SortKey } from '../model';

const ROW_HEIGHT = 46;
const COLUMNS: ReadonlyArray<{ key: SortKey; label: string }> = [
  { key: 'title', label: '标题' },
  { key: 'artist', label: '艺人' },
  { key: 'album', label: '专辑' },
  { key: 'duration', label: '时长' },
  { key: 'imported_at', label: '加入时间' },
];

interface LibraryViewProps {
  tracks: readonly Track[];
  player: PlayerState;
  runtime: PlaybackRuntime;
}

export function LibraryView({ tracks, player, runtime }: LibraryViewProps) {
  const [query, setQuery] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('imported_at');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const rows = useMemo(() => displayedTracks(tracks, query, sortKey, sortDir), [tracks, query, sortKey, sortDir]);

  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const measure = (): void => setViewportHeight(element.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    setScrollTop(0);
  }, [query, sortKey, sortDir]);

  const windowed = computeWindow({
    scrollTop,
    viewportHeight,
    rowHeight: ROW_HEIGHT,
    count: rows.length,
    overscan: 8,
  });
  const visible = rows.slice(windowed.start, windowed.end);
  const isPlaying = player.status === 'playing';

  const toggleSort = (key: SortKey): void => {
    if (key === sortKey) {
      setSortDir((direction) => (direction === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortKey(key);
    setSortDir(key === 'imported_at' ? 'desc' : 'asc');
  };

  return (
    <section className="library-view" aria-label="曲库">
      <div className="library-toolbar">
        <label className="search">
          <span className="sr-only">搜索曲库</span>
          <input
            className="library-search"
            type="search"
            placeholder="搜索标题 / 艺人 / 专辑"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <span className="muted small">
          {query.trim() === '' ? formatCount(rows.length, 'track') : `${rows.length} / ${tracks.length} 匹配`}
        </span>
      </div>

      <div className="library-table" role="table" aria-label="曲库列表">
        <div className="library-head" role="row">
          <span className="col-play" aria-hidden="true" />
          {COLUMNS.map((column) => (
            <button
              key={column.key}
              type="button"
              role="columnheader"
              className={`col-${column.key} library-head__sort`}
              aria-sort={
                sortKey === column.key ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined
              }
              onClick={() => toggleSort(column.key)}
            >
              {column.label}
              {sortKey === column.key ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
            </button>
          ))}
        </div>

        <div
          className="library-scroll"
          ref={scrollRef}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        >
          {rows.length === 0 ? (
            <p className="empty-state">
              {tracks.length === 0
                ? '曲库是空的。用带真实库的 devhost 启动，或先导入音乐。'
                : '没有匹配的歌曲，换个关键词试试。'}
            </p>
          ) : (
            <div className="track-list" style={{ height: windowed.totalHeight }} role="rowgroup">
              {visible.map((track, index) => {
                const rowIndex = windowed.start + index;
                const active = player.track?.id === track.id;
                return (
                  <div
                    key={track.id}
                    className={active ? 'track-list__item is-current' : 'track-list__item'}
                    role="row"
                    aria-current={active ? 'true' : undefined}
                    style={{ height: ROW_HEIGHT, transform: `translateY(${rowIndex * ROW_HEIGHT}px)` }}
                    onClick={() => runtime.playTrack(track)}
                  >
                    <button
                      type="button"
                      className="track-list__play"
                      aria-label={active && isPlaying ? `暂停 ${track.title}` : `播放 ${track.title}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (active) runtime.toggle();
                        else runtime.playTrack(track);
                      }}
                    >
                      {active && isPlaying ? '❚❚' : '▶'}
                    </button>
                    <span className="track-list__title ellipsis">{track.title}</span>
                    <span className="track-list__artist muted ellipsis">{track.artist}</span>
                    <span className="track-list__album muted ellipsis">{track.album}</span>
                    <span className="track-list__time">{formatTime(track.duration)}</span>
                    <span className="track-list__added muted small">{track.imported_at.slice(0, 10)}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
