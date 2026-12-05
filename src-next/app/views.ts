// Top-level views. Kept outside components so the sidebar, the shell switch and
// the tests agree on the same identifiers.

export const VIEWS = [
  { id: 'library', label: '曲库', icon: '▤' },
  { id: 'now-playing', label: '正在播放', icon: '♪' },
  { id: 'settings', label: '设置', icon: '⚙' },
] as const;

export type ViewId = (typeof VIEWS)[number]['id'];

export function viewLabel(id: ViewId): string {
  return VIEWS.find((view) => view.id === id)?.label ?? id;
}
