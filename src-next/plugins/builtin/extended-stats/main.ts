// Extended Stats — the Statistics page asks this plugin for its view schema
// and rows. The host renders the table; the plugin never touches the DOM and
// only reaches the database through api.stats.query (view/search/sort/limit).
const VIEWS = [
  {
    id: 'top_tracks',
    label: 'Top Tracks',
    metric: true,
    searchable: true,
    columns: [
      { key: 'title', label: 'Title', format: 'text' },
      { key: 'artist', label: 'Artist', format: 'text' },
      { key: 'play_count', label: 'Plays', format: 'number', align: 'right' },
      { key: 'total_listen_time', label: 'Play Time', format: 'duration', align: 'right' },
    ],
  },
  {
    id: 'top_artists',
    label: 'Top Artists',
    metric: true,
    searchable: true,
    columns: [
      { key: 'artist', label: 'Artist', format: 'text' },
      { key: 'play_count', label: 'Plays', format: 'number', align: 'right' },
      { key: 'total_listen_time', label: 'Play Time', format: 'duration', align: 'right' },
    ],
  },
  {
    id: 'history',
    label: 'Play History',
    searchable: true,
    defaultSort: { by: 'started_at', dir: 'desc' },
    columns: [
      { key: 'title', label: 'Title', format: 'text', sortable: true },
      { key: 'artist', label: 'Artist', format: 'text', sortable: true },
      { key: 'started_at', label: 'Started', format: 'datetime', sortable: true },
      { key: 'duration_seconds', label: 'Duration', format: 'duration', align: 'right', sortable: true },
      { key: 'play_percentage', label: '%', format: 'percent', align: 'right', sortable: true },
    ],
  },
  {
    id: 'tracks',
    label: 'Tracks',
    searchable: true,
    defaultSort: { by: 'imported_at', dir: 'desc' },
    columns: [
      { key: 'title', label: 'Title', format: 'text', sortable: true },
      { key: 'artist', label: 'Artist', format: 'text', sortable: true },
      { key: 'album', label: 'Album', format: 'text', sortable: true },
      { key: 'year', label: 'Year', format: 'number', align: 'right', sortable: true },
      { key: 'duration', label: 'Length', format: 'duration', align: 'right', sortable: true },
      { key: 'file_format', label: 'Format', format: 'text' },
      { key: 'imported_at', label: 'Added', format: 'datetime', sortable: true },
    ],
  },
  {
    id: 'playlists',
    label: 'Playlists',
    searchable: true,
    defaultSort: { by: 'updated_at', dir: 'desc' },
    columns: [
      { key: 'name', label: 'Name', format: 'text', sortable: true },
      { key: 'description', label: 'Description', format: 'text' },
      { key: 'track_count', label: 'Tracks', format: 'number', align: 'right', sortable: true },
      { key: 'updated_at', label: 'Updated', format: 'datetime', sortable: true },
    ],
  },
];

export function activate(api: any) {
  return {
    // The host asks once per mount; the schema is static and serializable.
    getViews: async () => VIEWS,
    // Every parameter is validated again by the native layer.
    query: async (params: any) => api.stats.query(params || {}),
  };
}
