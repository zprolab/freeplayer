#include <string>

#include "fp/schema.hpp"
#include "test_util.hpp"

FP_TEST(schema_sql_is_embedded) {
  FP_CHECK(fp::schema::kConfigSql != nullptr);
  FP_CHECK(fp::schema::kTracksSql != nullptr);
  const std::string config = fp::schema::kConfigSql;
  const std::string tracks = fp::schema::kTracksSql;
  FP_CHECK(config.find("CREATE TABLE IF NOT EXISTS settings") != std::string::npos);
  FP_CHECK(config.find("imported_symlinks") != std::string::npos);
  // The tracks DDL is part of the JS API surface: the renderer reads
  // `SELECT *` rows directly, so the column list here is a contract. Guard the
  // columns that were added over time (loudness/lyrics/provenance) so a
  // careless edit cannot drop one.
  for (const char* table : {"tracks", "play_history", "playlists", "playlist_tracks"}) {
    FP_CHECK(tracks.find(std::string("CREATE TABLE IF NOT EXISTS ") + table) !=
             std::string::npos);
  }
  for (const char* column :
       {"loudness_lufs", "loudness_peak", "loudness_failed", "loudness_measured_at",
        "meta_source", "cover_source", "lyrics_source", "replaygain_gain",
        "replaygain_peak", "file_path", "file_name", "cover_path"}) {
    FP_CHECK(tracks.find(column) != std::string::npos);
  }
}
