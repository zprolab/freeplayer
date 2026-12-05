// FreePlayer fp_devhost — headless dev/smoke host for the portable core.
//
// Serves the built renderer (`dist/`) over loopback HTTP, injects the shell
// config + bridge at document start, and answers `window.freeplayer` calls by
// driving the real `fpcore` through its C ABI. Chromium loads the page exactly
// as a future Windows/Chromium shell would: a same-origin HTTP origin for the
// bundle AND for media (`<origin>/<token>/media?path=<encoded absolute path>`),
// which is what keeps Web Audio + `createMediaElementSource` working without
// CORS tricks and gives `<audio>` real RFC-7233 range requests.
//
// Usage:
//   fp_devhost --dist DIR --db PATH --library DIR --trusted-root DIR [more...]
//              [--plugins DIR] [--port N] [--shim PATH]
//
// The injected renderer bridge is NOT compiled into this binary: the one
// platform-neutral shim (core/bridge/fp-shim.js) is read at process start and
// served inline with a per-response CSP nonce. `--shim` defaults to
// core/bridge/fp-shim.js resolved against the current working directory, which
// is why running the binary from the repository root just works; scripts and CI
// pass an absolute path.
//
// Prints exactly one line on stdout when it is ready:
//   FP_DEVHOST_READY url=http://127.0.0.1:<port>/<token>/index.html port=<port> token=<token>
//
// Security posture: a random 128-bit token is generated per process and must be
// the first path segment of every route (403 otherwise). This is not a security
// boundary for a dev tool; it keeps a stray page on the machine from talking to
// the bridge by accident. The media route is not looser than the shipped hosts:
// it asks the core to open the path, so the core's library containment + audio
// allowlist apply exactly as they do behind the WebKit/WebView2 scheme handlers.
#include <signal.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <utility>
#include <vector>

#include "bridge_transport.hpp"
#include "fp/core.h"
#include "fp/json.hpp"
#include "host_services.hpp"
#include "http_server.hpp"

namespace {

namespace fs = std::filesystem;

struct Options {
  std::string dist;
  std::string db;
  std::string library;
  std::vector<std::string> trustedRoots;
  std::string plugins;
  std::string shim;
  int port = 0;
};

void usage() {
  std::fprintf(stderr,
               "usage: fp_devhost --dist DIR --db PATH --library DIR "
               "--trusted-root DIR [--trusted-root DIR ...] "
               "[--plugins DIR] [--port N] [--shim PATH]\n");
}

bool takeValue(int argc, char** argv, int* index, const char* flag, std::string* out) {
  if (*index + 1 >= argc) {
    std::fprintf(stderr, "fp_devhost: %s needs a value\n", flag);
    return false;
  }
  *out = argv[++(*index)];
  return true;
}

bool parseOptions(int argc, char** argv, Options* options, std::string* error) {
  for (int i = 1; i < argc; ++i) {
    const std::string flag = argv[i];
    if (flag == "--help" || flag == "-h") {
      usage();
      std::exit(0);
    }
    if (flag == "--dist") {
      if (!takeValue(argc, argv, &i, "--dist", &options->dist)) return false;
    } else if (flag == "--db") {
      if (!takeValue(argc, argv, &i, "--db", &options->db)) return false;
    } else if (flag == "--library") {
      if (!takeValue(argc, argv, &i, "--library", &options->library)) return false;
    } else if (flag == "--trusted-root") {
      std::string root;
      if (!takeValue(argc, argv, &i, "--trusted-root", &root)) return false;
      options->trustedRoots.push_back(std::move(root));
    } else if (flag == "--plugins") {
      if (!takeValue(argc, argv, &i, "--plugins", &options->plugins)) return false;
    } else if (flag == "--shim") {
      if (!takeValue(argc, argv, &i, "--shim", &options->shim)) return false;
    } else if (flag == "--port") {
      std::string value;
      if (!takeValue(argc, argv, &i, "--port", &value)) return false;
      try {
        options->port = std::stoi(value);
      } catch (...) {
        *error = "invalid --port: " + value;
        return false;
      }
      if (options->port < 0 || options->port > 65535) {
        *error = "invalid --port (0..65535): " + value;
        return false;
      }
    } else {
      *error = "unknown argument: " + flag;
      return false;
    }
  }
  // Default resolves against the current working directory: the dev host is
  // normally launched from the repository root (and the smoke script passes an
  // absolute path explicitly).
  if (options->shim.empty()) options->shim = "core/bridge/fp-shim.js";
  if (options->dist.empty()) {
    *error = "--dist is required";
    return false;
  }
  if (options->db.empty()) {
    *error = "--db is required";
    return false;
  }
  if (options->library.empty()) {
    *error = "--library is required";
    return false;
  }
  return true;
}

std::string parentDir(const std::string& path) {
  const size_t slash = path.find_last_of('/');
  if (slash == std::string::npos) return ".";
  if (slash == 0) return "/";
  return path.substr(0, slash);
}

std::string randomHex(size_t bytes) {
  std::vector<unsigned char> buffer(bytes, 0);
  bool ok = false;
  if (FILE* urandom = std::fopen("/dev/urandom", "rb")) {
    ok = std::fread(buffer.data(), 1, buffer.size(), urandom) == buffer.size();
    std::fclose(urandom);
  }
  if (!ok) {
    std::fprintf(stderr, "fp_devhost: /dev/urandom unavailable, token is not random\n");
    for (size_t i = 0; i < buffer.size(); ++i) {
      buffer[i] = static_cast<unsigned char>(std::rand() & 0xFF);
    }
  }
  static const char* kHex = "0123456789abcdef";
  std::string out;
  out.reserve(bytes * 2);
  for (unsigned char byte : buffer) {
    out.push_back(kHex[byte >> 4]);
    out.push_back(kHex[byte & 0x0F]);
  }
  return out;
}

bool readFileBytes(const std::string& path, size_t maxBytes, std::string* out) {
  std::ifstream file(path, std::ios::binary);
  if (!file) return false;
  std::string data((std::istreambuf_iterator<char>(file)),
                   std::istreambuf_iterator<char>());
  if (data.size() > maxBytes) return false;
  *out = std::move(data);
  return true;
}

/// Give the injected inline script a CSP nonce instead of weakening the page's
/// policy: locates `script-src` inside the Content-Security-Policy meta tag and
/// adds `'nonce-<nonce>'` to that directive. When the page has no CSP (or the
/// tag was rewritten), the inline script needs no nonce anyway and this is a
/// no-op.
void addNonceToCsp(std::string* html, const std::string& nonce) {
  const std::string marker = "Content-Security-Policy";
  const size_t policy = html->find(marker);
  if (policy == std::string::npos) return;
  const size_t tagStart = html->rfind('<', policy);
  const size_t tagEnd = html->find('>', policy);
  if (tagStart == std::string::npos || tagEnd == std::string::npos) return;
  std::string tag = html->substr(tagStart, tagEnd - tagStart + 1);
  const size_t scriptSrc = tag.find("script-src");
  if (scriptSrc == std::string::npos) return;
  size_t insertAt = tag.find(';', scriptSrc);
  if (insertAt == std::string::npos) {
    const size_t content = tag.find("content=");
    if (content != std::string::npos) {
      const size_t firstQuote = tag.find('"', content);
      const size_t secondQuote =
          firstQuote == std::string::npos ? std::string::npos : tag.find('"', firstQuote + 1);
      insertAt = secondQuote;
    }
  }
  if (insertAt == std::string::npos) return;
  tag.insert(insertAt, " 'nonce-" + nonce + "'");
  html->replace(tagStart, tagEnd - tagStart + 1, tag);
}

std::string scriptTag(const std::string& nonce, const std::string& script) {
  if (nonce.empty()) return "<script>" + script + "</script>";
  return "<script nonce=\"" + nonce + "\">" + script + "</script>";
}

bool queryParam(const std::string& query, const std::string& name, std::string* out) {
  const std::string prefix = name + "=";
  size_t position = 0;
  while (position <= query.size()) {
    const size_t next = query.find('&', position);
    const std::string pair =
        query.substr(position, next == std::string::npos ? std::string::npos : next - position);
    if (pair.rfind(prefix, 0) == 0) {
      *out = pair.substr(prefix.size());
      return true;
    }
    if (next == std::string::npos) break;
    position = next + 1;
  }
  return false;
}

class Router {
 public:
  Router(std::string distDir, std::string token, devhost::BridgeTransport* bridge)
      : distDir_(std::move(distDir)), token_(std::move(token)), bridge_(bridge) {}

  void handle(const devhost::HttpRequest& request, devhost::HttpResponse* response) {
    std::fprintf(stderr, "[devhost] %s %s\n", request.method.c_str(),
                 request.target.c_str());
    if (request.method == "HEAD") response->head_only = true;

    const std::string prefix = "/" + token_;
    if (request.path != prefix && request.path.rfind(prefix + "/", 0) != 0) {
      deny(response, 403, "forbidden: missing dev host token");
      return;
    }
    const std::string route = request.path == prefix ? std::string()
                                                     : request.path.substr(prefix.size() + 1);

    if (route.empty() || route == "index.html") {
      if (request.method != "GET" && request.method != "HEAD") {
        deny(response, 405, "method not allowed");
        return;
      }
      serveIndex(request, response);
      return;
    }
    if (route == "assets" || route.rfind("assets/", 0) == 0) {
      if (request.method != "GET" && request.method != "HEAD") {
        deny(response, 405, "method not allowed");
        return;
      }
      serveAsset(route, request, response);
      return;
    }
    if (route == "media") {
      if (request.method != "GET" && request.method != "HEAD") {
        deny(response, 405, "method not allowed");
        return;
      }
      serveMedia(request, response);
      return;
    }
    if (route == "__fp_bridge") {
      if (request.method != "POST") {
        deny(response, 405, "use POST for the bridge");
        return;
      }
      serveBridge(request, response);
      return;
    }
    deny(response, 404, "not found: " + route);
  }

 private:
  static void deny(devhost::HttpResponse* response, int status, const std::string& message) {
    response->status = status;
    response->setBody(message + "\n", "text/plain; charset=utf-8");
  }

  /// Fetch one bundled asset through the core ABI, which owns the
  /// traversal-safety, size-cap and MIME rules every host (Apple scheme
  /// handler, future Windows WebView2 filter) must share. The dev host no
  /// longer has its own path/MIME table.
  bool readAsset(const std::string& url, std::string* bytes, std::string* mime) {
    char mimeBuffer[128] = {0};
    int64_t size = 0;
    if (!fp_core_asset_lookup(distDir_.c_str(), url.c_str(), mimeBuffer,
                              sizeof(mimeBuffer), &size)) {
      return false;
    }
    std::string data(static_cast<size_t>(size), '\0');
    int64_t readSize = 0;
    if (fp_core_asset_read(distDir_.c_str(), url.c_str(), data.data(), data.size(),
                           &readSize) != 1) {
      return false;
    }
    data.resize(static_cast<size_t>(readSize));
    *bytes = std::move(data);
    *mime = mimeBuffer;
    return true;
  }

  /// The media ABI reports policy denial and an unreadable file with the same
  /// 0, so the dev host only classifies the HTTP status here — it does not
  /// re-decide the policy (absent → 404, refused for any other reason → 403).
  static int mediaRefusalStatus(const std::string& path) {
    std::error_code ec;
    return fs::is_regular_file(path, ec) && !ec ? 403 : 404;
  }

  void serveIndex(const devhost::HttpRequest& request, devhost::HttpResponse* response) {
    // index.html comes from the same asset ABI as every other bundle file; the
    // shell config + CSP-nonce shim injection below is unchanged.
    std::string html;
    std::string mime;
    if (!readAsset("index.html", &html, &mime)) {
      deny(response, 500, "dist/index.html is missing or too large");
      return;
    }
    const std::string nonce = randomHex(16);
    addNonceToCsp(&html, nonce);
    const std::string tag = scriptTag(nonce, bridge_->shimScript());

    // The shim must exist before ANY module script runs, so it goes immediately
    // after <head> (the bundle's <script type="module"> tags live in <head>).
    size_t insertAt = html.find("<head>");
    if (insertAt != std::string::npos) {
      insertAt += std::strlen("<head>");
    } else {
      insertAt = html.find("<body");
      if (insertAt == std::string::npos) insertAt = 0;
    }
    html.insert(insertAt, tag);

    response->setHeader("Cache-Control", "no-cache");
    response->setBody(std::move(html), mime);
    (void)request;
  }

  void serveAsset(const std::string& route, const devhost::HttpRequest& request,
                  devhost::HttpResponse* response) {
    (void)request;
    std::string bytes;
    std::string mime;
    if (!readAsset(route, &bytes, &mime)) {
      // Missing, outside dist, or over the core's size cap: the core does not
      // distinguish them, and neither should the HTTP status surface.
      std::fprintf(stderr, "[devhost] asset %s: not found or denied\n", route.c_str());
      deny(response, 404, "asset not found: " + route);
      return;
    }
    response->setHeader("Cache-Control", "no-cache");
    response->setBody(std::move(bytes), mime);
  }

  static void unsatisfiableRange(devhost::HttpResponse* response, int64_t total) {
    response->status = 416;
    response->setHeader("Content-Range", "bytes */" + std::to_string(total));
    response->setHeader("Content-Length", "0");
    response->setBody(std::string(), "text/plain; charset=utf-8");
  }

  void serveMedia(const devhost::HttpRequest& request, devhost::HttpResponse* response) {
    std::string encoded;
    if (!queryParam(request.query, "path", &encoded) || encoded.empty()) {
      deny(response, 400, "missing ?path=<absolute file path>");
      return;
    }
    const std::string path = devhost::percentDecode(encoded);
    if (path.empty() || path[0] != '/') {
      deny(response, 400, "media path must be absolute");
      return;
    }

    // Library containment, the audio allowlist, Range parsing and MIME all live
    // in the core now; the dev host only frames the HTTP response and pumps the
    // returned stream in bounded chunks.
    const std::string range = request.header("range");
    fp_media_stream* stream = nullptr;
    int64_t total = 0;
    int64_t offset = 0;
    int64_t length = 0;
    int partial = 0;
    char mimeBuffer[128] = {0};
    const int opened = fp_core_media_open(
        path.c_str(), range.empty() ? nullptr : range.c_str(), &stream, &total,
        &offset, &length, &partial, mimeBuffer, sizeof(mimeBuffer));

    // Own the returned stream immediately so every early return below closes it.
    devhost::MediaStreamPtr streamOwner(stream);

    if (opened == -2) {
      unsatisfiableRange(response, total);
      std::fprintf(stderr, "[devhost] media %s: unsatisfiable Range\n", path.c_str());
      return;
    }
    // ABI/core edge (reported upstream, not silently absorbed): for a 0-byte
    // file a concrete range such as "bytes=0-" opens with an empty window
    // instead of reporting it unsatisfiable, so framing a 206 would emit the
    // invalid "bytes 0--1/0" header. Keep the pre-refactor 416 answer for it.
    if (opened == 1 && partial != 0 && length <= 0) {
      unsatisfiableRange(response, total);
      std::fprintf(stderr, "[devhost] media %s: empty range window\n", path.c_str());
      return;
    }
    if (opened != 1 || stream == nullptr) {
      const int status = mediaRefusalStatus(path);
      deny(response, status, status == 404 ? "media not found"
                                           : "media outside library or not an audio file");
      std::fprintf(stderr, "[devhost] media %s: %s\n", path.c_str(),
                   status == 404 ? "not found" : "refused by core policy");
      return;
    }

    response->media_stream = std::move(streamOwner);
    response->media_length = length;
    response->status = partial != 0 ? 206 : 200;
    response->setHeader("Content-Type",
                        mimeBuffer[0] != '\0' ? mimeBuffer : "application/octet-stream");
    response->setHeader("Content-Length", std::to_string(length));
    response->setHeader("Accept-Ranges", "bytes");
    if (partial != 0) {
      response->setHeader("Content-Range",
                          "bytes " + std::to_string(offset) + "-" +
                              std::to_string(offset + length - 1) + "/" +
                              std::to_string(total));
    }
  }

  void serveBridge(const devhost::HttpRequest& request, devhost::HttpResponse* response) {
    std::string parseError;
    const fp::Json payload = fp::Json::parse(request.body, &parseError);
    if (!parseError.empty() || !payload.isObject()) {
      deny(response, 400, "bridge request must be a JSON object");
      return;
    }
    const std::string method = payload.getString("method");
    fp::Json args = payload["args"];
    if (!args.isArray()) args = fp::Json::array();

    std::string reply;
    std::string error;
    response->setHeader("Cache-Control", "no-store");
    if (bridge_->invoke(method, args.dump(), &reply, &error)) {
      // The reply value is spliced raw: it is already valid JSON text from the
      // core (or from a host method), and re-parsing it here would only be a
      // second place to disagree about numbers/strings.
      response->setBody("{\"json\":" + reply + "}", "application/json; charset=utf-8");
      return;
    }
    fp::Json failure = fp::Json::object();
    failure.set("error", fp::Json::string(error));
    // HTTP 200 even for bridge failures: the renderer distinguishes them by the
    // payload, exactly like a rejected WKWebView promise.
    response->setBody(failure.dump(), "application/json; charset=utf-8");
  }

  std::string distDir_;
  std::string token_;
  devhost::BridgeTransport* bridge_;
};

std::string lastCoreError() {
  std::vector<char> buffer(4096, 0);
  fp_core_last_error(buffer.data(), static_cast<int>(buffer.size()));
  return std::string(buffer.data());
}

}  // namespace

int main(int argc, char** argv) {
  Options options;
  std::string error;
  if (!parseOptions(argc, argv, &options, &error)) {
    std::fprintf(stderr, "fp_devhost: %s\n", error.c_str());
    usage();
    return 2;
  }

  std::error_code ec;
  // Validate the inputs up front: failing after the core started leaves
  // half-opened databases behind and makes the smoke script's error unhelpful.
  const fs::path dist = fs::weakly_canonical(fs::path(options.dist), ec);
  if (ec || !fs::is_directory(dist) || !fs::is_regular_file(dist / "index.html")) {
    std::fprintf(stderr, "fp_devhost: --dist must be a built bundle directory (%s)\n",
                 options.dist.c_str());
    return 2;
  }
  options.dist = dist.string();

  const fs::path dbPath = fs::weakly_canonical(
      fs::path(parentDir(options.db)) / fs::path(options.db).filename(), ec);
  if (ec) {
    std::fprintf(stderr, "fp_devhost: cannot resolve --db %s\n", options.db.c_str());
    return 2;
  }
  options.db = dbPath.string();
  fs::create_directories(dbPath.parent_path(), ec);

  options.library = fs::weakly_canonical(fs::path(options.library), ec).string();
  if (ec) {
    std::fprintf(stderr, "fp_devhost: cannot resolve --library %s\n", options.library.c_str());
    return 2;
  }
  fs::create_directories(options.library, ec);
  if (!fs::is_directory(options.library)) {
    std::fprintf(stderr, "fp_devhost: --library is not a directory: %s\n",
                 options.library.c_str());
    return 2;
  }

  for (std::string& root : options.trustedRoots) {
    root = fs::weakly_canonical(fs::path(root), ec).string();
    if (ec || !fs::is_directory(root)) {
      std::fprintf(stderr, "fp_devhost: --trusted-root is not a directory: %s\n", root.c_str());
      return 2;
    }
  }
  if (!options.plugins.empty()) {
    options.plugins = fs::weakly_canonical(fs::path(options.plugins), ec).string();
    fs::create_directories(options.plugins, ec);
  }

  // ── the platform-neutral renderer shim ───────────────────────────────────
  // One file is shared by every host (Apple WebKit embeds the generated Swift
  // copy of the same bytes); the devhost reads it at process start so a JS-only
  // edit needs no rebuild. Refuse to start with a missing/implausible file
  // instead of serving a page whose window.freeplayer never appears.
  std::string shimSource;
  {
    constexpr size_t kMaxShimBytes = 1024u * 1024u;
    std::error_code shimEc;
    const fs::path resolvedShim = fs::absolute(fs::path(options.shim), shimEc);
    if (!readFileBytes(options.shim, kMaxShimBytes, &shimSource)) {
      std::fprintf(stderr,
                   "fp_devhost: cannot read the bridge shim at %s%s\n"
                   "  pass --shim PATH (default: core/bridge/fp-shim.js, "
                   "resolved against the current working directory)\n",
                   options.shim.c_str(),
                   shimEc ? "" : (" (" + resolvedShim.string() + ")").c_str());
      return 2;
    }
    if (shimSource.find("window.freeplayer") == std::string::npos ||
        shimSource.find("__FP_HTTP_BRIDGE") == std::string::npos) {
      std::fprintf(stderr,
                   "fp_devhost: %s does not look like core/bridge/fp-shim.js "
                   "(no window.freeplayer / __FP_HTTP_BRIDGE)\n",
                   options.shim.c_str());
      return 2;
    }
  }

  const std::string appSupport = dbPath.parent_path().string();
  const std::string token = randomHex(16);

  devhost::installSignalHandlers();

  devhost::HttpServer server(options.port);
  devhost::BridgeTransport bridge("http://127.0.0.1:" + std::to_string(server.port()) +
                                      "/" + token,
                                  appSupport, options.library, std::move(shimSource));

  // ── core startup ─────────────────────────────────────────────────────────
  fp::Json config = fp::Json::object();
  config.set("config_db", fp::Json::string(options.db));
  config.set("tracks_db", fp::Json::string(options.library + "/tracks.db"));
  config.set("library_dir", fp::Json::string(options.library));
  config.set("plugins_dir",
             fp::Json::string(options.plugins.empty()
                                  ? appSupport + "/FreePlayer/plugins"
                                  : options.plugins));
  config.set("platform", fp::Json::string("macos"));
  config.set("app_support", fp::Json::string(appSupport));
  fp::Json importModes = fp::Json::array();
  importModes.push(fp::Json::string("copy"));
  importModes.push(fp::Json::string("symlink"));
  config.set("allowed_import_modes", std::move(importModes));
  config.set("verbose", fp::Json::boolean(false));

  if (fp_core_start(config.dump().c_str()) != 0) {
    std::fprintf(stderr, "fp_devhost: fp_core_start failed: %s\n", lastCoreError().c_str());
    return 1;
  }
  // Install the one platform service this host implements (UTF-8 text decode).
  // Core methods that need PCM decode, image transcode or a network transport
  // degrade to their documented failure shapes instead of guessing.
  devhost::installHostServices();
  // Persist library_dir so `isSetup` reports a configured library (the core
  // cannot be told to "just use" config.library_dir without the setting; the
  // shipped host persists it the same way when the picker returns).
  fp_core_set_library_dir(options.library.c_str());
  for (const std::string& root : options.trustedRoots) {
    fp_core_add_trusted_scan_root(root.c_str());
  }

  Router router(options.dist, token, &bridge);
  std::fprintf(stderr, "[devhost] dist=%s library=%s db=%s roots=%zu shim=%s\n",
               options.dist.c_str(), options.library.c_str(), options.db.c_str(),
               options.trustedRoots.size(), options.shim.c_str());

  // The single line the smoke harness waits for. Flushed explicitly: stdout is
  // a pipe there and block buffering would hide it.
  std::fprintf(stdout,
               "FP_DEVHOST_READY url=http://127.0.0.1:%d/%s/index.html port=%d token=%s\n",
               server.port(), token.c_str(), server.port(), token.c_str());
  std::fflush(stdout);

  std::atomic<bool> stop{false};
  server.serve(
      [&router](const devhost::HttpRequest& request, devhost::HttpResponse* response) {
        router.handle(request, response);
      },
      &stop);

  std::fprintf(stderr, "[devhost] shutting down\n");
  fp_core_stop();
  return 0;
}
