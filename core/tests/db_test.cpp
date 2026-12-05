#include <string>

#include "fp/db.hpp"
#include "fp/schema.hpp"
#include "test_util.hpp"

using fp::Db;
using fp::Json;
using fp::schema::applyConfig;
using fp::schema::applyTracks;
using fp::schema::userVersion;

namespace {

struct TempDb {
  std::string dir;
  std::string path;
  Db db;

  explicit TempDb(const std::string& tag) {
    dir = fptest::tempDir(tag);
    path = dir + "/test.db";
    std::string error;
    FP_CHECK(db.open(path, &error));
  }
  ~TempDb() {
    db.close();
    fptest::removeDir(dir);
  }
};

}  // namespace

FP_TEST(db_open_pragmas_and_schema_version) {
  TempDb temp("db_open");
  std::string error;
  FP_CHECK(applyConfig(temp.db, &error));
  FP_CHECK_EQ(userVersion(temp.db), fp::schema::kVersion);
  // Idempotent: opening an existing database again must not fail.
  FP_CHECK(applyConfig(temp.db, &error));
  FP_CHECK_EQ(error, std::string());
}

FP_TEST(db_settings_round_trip) {
  TempDb temp("db_settings");
  std::string error;
  FP_CHECK(applyConfig(temp.db, &error));

  auto insert = temp.db.prepare(
      "INSERT INTO settings(key, value) VALUES(?, ?) "
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      &error);
  FP_CHECK(insert != nullptr);
  insert->bind(1, std::string("volume")).bind(2, std::string("0.5"));
  FP_CHECK(insert->run(&error));

  auto read = temp.db.prepare("SELECT value FROM settings WHERE key = ?", &error);
  FP_CHECK(read != nullptr);
  read->bind(1, std::string("volume"));
  FP_CHECK(read->step(&error));
  FP_CHECK_EQ(read->columnText(0), std::string("0.5"));
  FP_CHECK(!read->step(&error));

  // Missing key -> no row.
  auto missing = temp.db.prepare("SELECT value FROM settings WHERE key = ?", &error);
  missing->bind(1, std::string("nope"));
  FP_CHECK(!missing->step(&error));
}

FP_TEST(db_transaction_rolls_back) {
  TempDb temp("db_tx");
  std::string error;
  FP_CHECK(applyConfig(temp.db, &error));

  {
    Db::Transaction tx(temp.db);
    FP_CHECK(tx.begin(&error));
    auto stmt = temp.db.prepare("INSERT INTO settings(key, value) VALUES('a', 'b')", &error);
    FP_CHECK(stmt != nullptr && stmt->run(&error));
    // No commit: the destructor must roll the row back.
  }

  auto count = temp.db.prepare("SELECT COUNT(*) FROM settings", &error);
  FP_CHECK(count != nullptr && count->step(&error));
  FP_CHECK_EQ(count->columnInt64(0), 0);
}

FP_TEST(db_tracks_row_json_matches_select_star) {
  TempDb temp("db_tracks");
  std::string error;
  FP_CHECK(applyTracks(temp.db, &error));

  auto insert = temp.db.prepare(
      "INSERT INTO tracks(title, artist, album, file_path, file_name, duration) "
      "VALUES(?, ?, ?, ?, ?, ?)",
      &error);
  FP_CHECK(insert != nullptr);
  insert->bind(1, std::string("Song")).bind(2, std::string("Artist"));
  insert->bind(3, std::string("Album")).bind(4, std::string("/music/a.flac"));
  insert->bind(5, std::string("a.flac")).bind(6, 3.5);
  FP_CHECK(insert->run(&error));
  FP_CHECK_EQ(temp.db.lastInsertRowid(), static_cast<int64_t>(1));

  auto select = temp.db.prepare("SELECT * FROM tracks WHERE id = 1", &error);
  FP_CHECK(select != nullptr && select->step(&error));
  Json row = select->rowJson();
  FP_CHECK_EQ(row.getString("title"), std::string("Song"));
  FP_CHECK_EQ(row.getDouble("duration"), 3.5);
  // NULL columns surface as JSON null, not as missing keys: the renderer's
  // track objects depend on `cover_path === null` semantics.
  FP_CHECK(row["cover_path"].isNull());
  FP_CHECK_EQ(row.getInt64("loudness_failed", -1), 0);
  for (const char* key : {"id", "file_path", "file_name", "artist", "album",
                          "replaygain_gain", "meta_source", "imported_at"}) {
    FP_CHECK(row.has(key));
  }
}

FP_TEST(db_refuses_newer_schema) {
  TempDb temp("db_newer");
  std::string error;
  FP_CHECK(applyTracks(temp.db, &error));
  FP_CHECK(fp::schema::setUserVersion(temp.db, fp::schema::kVersion + 1, &error));
  // A tracks.db written by a newer build must not be written by this one.
  FP_CHECK(!applyTracks(temp.db, &error));
  FP_CHECK(!error.empty());
}

FP_TEST(db_foreign_keys_and_cascade) {
  TempDb temp("db_fk");
  std::string error;
  FP_CHECK(applyTracks(temp.db, &error));

  auto track = temp.db.prepare(
      "INSERT INTO tracks(title, file_path, file_name) VALUES('t', '/m/t.mp3', 't.mp3')",
      &error);
  FP_CHECK(track != nullptr && track->run(&error));
  const int64_t trackId = temp.db.lastInsertRowid();

  auto playlist = temp.db.prepare("INSERT INTO playlists(name) VALUES('p')", &error);
  FP_CHECK(playlist != nullptr && playlist->run(&error));
  const int64_t playlistId = temp.db.lastInsertRowid();

  auto member = temp.db.prepare(
      "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES(?, ?, 0)",
      &error);
  member->bind(1, playlistId).bind(2, trackId);
  FP_CHECK(member->run(&error));

  // Deleting the track must cascade to its playlist membership.
  auto del = temp.db.prepare("DELETE FROM tracks WHERE id = ?", &error);
  del->bind(1, trackId);
  FP_CHECK(del->run(&error));
  auto count = temp.db.prepare("SELECT COUNT(*) FROM playlist_tracks", &error);
  FP_CHECK(count != nullptr && count->step(&error));
  FP_CHECK_EQ(count->columnInt64(0), 0);
}

FP_TEST(db_prepare_error_is_reported) {
  TempDb temp("db_bad_sql");
  std::string error;
  auto stmt = temp.db.prepare("SELECT * FROM does_not_exist", &error);
  FP_CHECK(stmt == nullptr);
  FP_CHECK(!error.empty());
}
