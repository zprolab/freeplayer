import { useState, useMemo } from 'react';
import type { Track } from '@web/contract/models';
import { formatTime } from '@/utils/format';
import { Button } from '@/ui/components/index';

export interface TrackPickerProps {
  tracks: Track[];
  selectedIds: Set<number>;
  onToggle: (trackId: number) => void;
  onSelectAll: (trackIds: number[]) => void;
  onDeselectAll: (trackIds: number[]) => void;
}

export default function TrackPicker({
  tracks,
  selectedIds,
  onToggle,
  onSelectAll,
  onDeselectAll,
}: TrackPickerProps) {
  const [searchQuery, setSearchQuery] = useState<string>('');

  const filtered = useMemo(() => {
    if (!searchQuery.trim()) return tracks;
    const q = searchQuery.toLowerCase();
    return tracks.filter((t) =>
      t.title.toLowerCase().includes(q) ||
      t.artist.toLowerCase().includes(q) ||
      t.album.toLowerCase().includes(q)
    );
  }, [tracks, searchQuery]);

  const handleSelectAll = () => {
    onSelectAll(filtered.map((t) => t.id));
  };

  const handleDeselectAll = () => {
    onDeselectAll(filtered.map((t) => t.id));
  };

  const allFilteredSelected = filtered.length > 0 && filtered.every((t) => selectedIds.has(t.id));

  return (
    <div className="track-picker">
      <div className="track-picker-label">Select Tracks</div>

      <div className="track-picker-header">
        <div className="track-picker-search">
          <input
            type="text"
            className="search-input"
            placeholder="Filter tracks..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>
        <div className="track-picker-actions">
          {allFilteredSelected ? (
            <Button variant="secondary" onClick={handleDeselectAll}>
              Clear
            </Button>
          ) : (
            <Button variant="secondary" onClick={handleSelectAll}>
              Select All
            </Button>
          )}
        </div>
        <span className="track-picker-count">{selectedIds.size} selected</span>
      </div>

      <div className="track-picker-list">
        {filtered.length === 0 ? (
          <div className="track-picker-empty">
            {tracks.length === 0 ? 'No tracks in library' : 'No tracks match your search'}
          </div>
        ) : (
          filtered.map(track => (
            <label
              key={track.id}
              className={`track-picker-item${selectedIds.has(track.id) ? ' selected' : ''}`}
            >
              <input
                type="checkbox"
                checked={selectedIds.has(track.id)}
                onChange={() => onToggle(track.id)}
              />
              <span className="track-picker-title">{track.title}</span>
              <span className="track-picker-artist">{track.artist}</span>
              <span className="track-picker-album">{track.album}</span>
              <span className="track-picker-duration">{formatTime(track.duration)}</span>
            </label>
          ))
        )}
      </div>
    </div>
  );
}
