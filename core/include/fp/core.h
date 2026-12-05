/* FreePlayer core — C ABI.
 *
 * This header is the only surface a host (Swift/AppKit, Win32, Android JNI)
 * needs. Everything is plain C so Swift can `import FPCore` directly through
 * the module map next to this file, and so a future Windows host needs no
 * C++ ABI coupling.
 *
 * Threading contract:
 *   - fp_core_start/stop must be serialized by the host.
 *   - fp_core_invoke may be called from any thread. For the synchronous
 *     method set the reply callback is invoked on the calling thread before
 *     fp_core_invoke returns; methods that may block (future import/loudness
 *     sweeps) will reply later from a core worker thread.
 *   - The core calls the host's reply/event callbacks; it never calls back
 *     into the host UI directly. Hosts must marshal to their UI thread.
 */
#ifndef FP_CORE_H
#define FP_CORE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Reply sink. `json` is the JSON text of the reply value (never NULL, "null"
 * for nil). On failure `error` is a non-NULL message and `json` is NULL.
 * Both strings are only valid for the duration of the call. */
typedef void (*fp_reply_cb)(uint64_t call_id, const char *json,
                            const char *error, void *user);

/* Outbound event sink (media-key, playback-control, eq, menu, audio-recovery,
 * and future channels). `json` is only valid for the duration of the call. */
typedef void (*fp_event_cb)(const char *channel, const char *json, void *user);

const char *fp_core_version(void);

/* Start the core.
 *
 * config_json (all keys optional unless stated):
 *   {
 *     "config_db":  "/path/to/freeplayer.db",   // required: settings + symlinks
 *     "library_dir": "/path/to/library" | null, // tracks.db lives here
 *     "platform":   "macos" | "windows" | "linux" | "ios",
 *     "app_support": "/path",                   // fallback DB + logs
 *     "allowed_import_modes": ["copy", "symlink"],
 *     "verbose": false
 *   }
 *
 * Returns 0 on success, non-zero on failure (message via fp_core_last_error).
 * The tracks database is opened lazily and re-opened by
 * fp_core_set_library_dir when the user picks a different library. */
int fp_core_start(const char *config_json);
void fp_core_stop(void);
int fp_core_ready(void);

/* JSON array of method names the core currently owns. Hosts register exactly
 * these against the bridge and keep their own fallback for the rest, so the
 * migration can move one domain at a time. Result is stable until the next
 * call (do not free). */
const char *fp_core_methods_json(void);
int fp_core_has_method(const char *method);

/* Invoke one bridge method with a JSON array of positional arguments.
 * `args_json` may be NULL (treated as []). Replies through `reply`. */
void fp_core_invoke(const char *method, const char *args_json, uint64_t call_id,
                    fp_reply_cb reply, void *user);

void fp_core_set_event_sink(fp_event_cb event, void *user);

/* Point the tracks database at `<library_dir>/tracks.db` (first-run onboarding
 * and "change library directory" both need this). No-op for empty/NULL. */
void fp_core_set_library_dir(const char *library_dir);

/* Trusted scan roots (S7): the host records every directory a native picker
 * returned in this session. importFiles/scanDirectory reject paths outside
 * them. Process-lifetime only — never persisted. */
void fp_core_add_trusted_scan_root(const char *root);

/* Path policy queries for the host's own I/O (media:// scheme handler, cover
 * and lyric reads). Both return 1 for allowed. The canonicalisation behind
 * them is the platform implementation (realpath / GetFinalPathNameByHandleW). */
int fp_core_is_path_in_library(const char *path);
int fp_core_is_audio_path(const char *path);

/* Copy the last error message into buf (NUL terminated). Returns the message
 * length, or 0 when there is no error. */
int fp_core_last_error(char *buf, int buflen);

/* ── Host-provided platform services ──────────────────────────────────────
 *
 * The core owns the portable semantics (loudness gating, LRC encoding
 * fallback, image type policy, HTTP/SSRF policy) and the host owns the
 * platform implementation (AVFoundation / Media Foundation for PCM decode,
 * CoreFoundation / WideCharToMultiByte for text, ImageIO / WIC for images,
 * URLSession / WinHTTP for transport). Zeroed entries disable that feature, so
 * a host can adopt them one at a time.
 */
typedef struct fp_decoder {
  void* user;
  /* 1 on success and fills the source format. */
  int (*open)(void* user, const char* path, uint32_t* sample_rate,
              uint16_t* channels, double* duration_seconds);
  /* Interleaved float32 at the source rate: >0 frames, 0 EOF, -1 decode error. */
  long (*read)(void* user, float* interleaved, uint32_t max_frames);
  void (*close)(void* user);
} fp_decoder;

/* Decode raw LRC bytes to UTF-8. Returns bytes written (excluding NUL) or -1.
 * The host applies the encoding chain (UTF-8 -> GB18030 -> Shift_JIS ->
 * EUC-KR -> Big5); the core only orders and calls it. */
typedef struct fp_text_decoder {
  void* user;
  long (*decode)(void* user, const char* bytes, size_t len, char* out, size_t out_cap);
} fp_text_decoder;

/* Validate an image and re-encode it as JPEG (quality handled by the host).
 * Returns the required size, or -1 when the type is unsupported/corrupt.
 * Call with out == NULL and out_cap == 0 first to size the buffer. */
typedef struct fp_image_codec {
  void* user;
  long (*to_jpeg)(void* user, const char* bytes, size_t len, char* out, size_t out_cap);
} fp_image_codec;

/* HTTP transport. Completion may run synchronously or later from any thread;
 * the core copies what it needs. `body` is only valid during the callback. */
typedef void (*fp_http_done)(void* ctx, int ok, int status, const char* body,
                             size_t body_len, const char* error);
typedef struct fp_http_client {
  void* user;
  /* `url` is only valid for the duration of this call: copy it if the request
   * outlives it. */
  void (*get)(void* user, const char* url, fp_http_done done, void* ctx);
} fp_http_client;

typedef struct fp_host_services {
  fp_decoder decoder;
  fp_text_decoder text_decoder;
  fp_image_codec image_codec;
  fp_http_client http_client;
} fp_host_services;

/* Install (or replace) the host implementations. Thread-safe; call after
 * fp_core_start. Passing NULL clears them. */
void fp_core_set_host_services(const fp_host_services* services);

/* ── URL-scheme serving: bundled UI + library media ──────────────────────
 *
 * The WebKit scheme handler, a WebView2 resource filter and the headless dev
 * host all need the same rules: traverse-safe asset lookup with MIME, library
 * containment for media, HTTP Range parsing, and a navigation lockdown policy.
 * The core owns those; each host only pumps bytes into its own response API.
 */

/* Resolve `url` (app://… or fpapp://… or a bare path) under `web_root`.
 * Returns 1 and fills mime + size, 0 when missing/denied/too large
 * (32 MiB cap). `mime_out` may be NULL when not needed. */
int fp_core_asset_lookup(const char* web_root, const char* url, char* mime_out,
                         size_t mime_cap, int64_t* size_out);

/* Read the resolved asset. Returns 1 and writes size bytes to `out`, 0 when
 * missing/denied, -1 when `cap` is too small (size_out gets the need). */
int fp_core_asset_read(const char* web_root, const char* url, char* out,
                       size_t cap, int64_t* size_out);

/* Opaque streaming reader for media:// — a FLAC can be 100+ MiB, so the host
 * must not buffer it whole. Held by the host for the lifetime of one request. */
typedef struct fp_media_stream fp_media_stream;

/* Open `path` (decoded absolute path) for streaming. Validates the library
 * policy + audio allowlist, parses `range_header` ("bytes=…" or NULL for the
 * whole file) and fills the response facts. Returns:
 *   1  success (206 when `partial_out` is 1, 200 otherwise)
 *   0  file missing / unreadable (host: 404)
 *  -2  range unsatisfiable (host: 416 + `total_out`)
 *  -3  policy denied: outside the library or not an audio type (host: 403) */
int fp_core_media_open(const char* path, const char* range_header,
                       fp_media_stream** stream_out, int64_t* total_out,
                       int64_t* offset_out, int64_t* length_out, int* partial_out,
                       char* mime_out, size_t mime_cap);

/* Read up to `capacity` bytes from the current position. >0 = bytes, 0 = EOF,
 * -1 = read error. */
int64_t fp_core_media_read(fp_media_stream* stream, void* buffer, int64_t capacity);
void fp_core_media_close(fp_media_stream* stream);

/* Navigation lockdown (S1): main-frame navigations may only target one of
 * `ui_schemes` (comma separated, e.g. "app" or "fpapp") or, when `bundled` is 0
 * (dev build), the origin of `main_url`. Returns 1 when allowed. */
int fp_core_navigation_allowed(const char* url, const char* main_url,
                               const char* ui_schemes, int bundled);

/* Append one line to <diagnostics_dir>/<channel>.log (channel sanitised to
 * [A-Za-z0-9_-], 20 MiB rotation, same enable flag as the core log). Lets the
 * host retire its own writer/rotation without giving up per-feature logs. */
void fp_core_diagnostic_channel(const char* channel, const char* message);

/* Decode text bytes with the installed host text decoder (same encoding chain
 * as getLrc). Returns the UTF-8 byte count written, or -1 when unavailable or
 * when `out_cap` is too small (fp_core_last_error explains which). */
int fp_core_decode_text(const char* bytes, size_t len, char* out, size_t out_cap);

/* Append one host-side diagnostics line through the same writer/rotation the
 * bridge diagnostics use (enabled flag + log path come from the start config
 * and the diagnostics_enabled setting). No-op while diagnostics are off. */
void fp_core_diagnostic(const char* message);

/* Synchronous invocation for host glue code (platform dialogs need to read a
 * setting or record a sidecar path without a promise). Works only for methods
 * the core handles synchronously; returns 1 and writes the reply JSON, or 0
 * when the method is asynchronous/unknown or the output buffer is too small
 * (fp_core_last_error explains which; a truncated JSON reply is never reported
 * as success). */
int fp_core_invoke_sync(const char* method, const char* args_json,
                        char* out_json, size_t out_cap);

#ifdef __cplusplus
}
#endif

#endif /* FP_CORE_H */
