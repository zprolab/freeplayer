// FreePlayer Windows host — minimal loopback HTTP/1.1 server (Winsock).
//
// Why a local HTTP origin instead of WebView2's custom scheme handlers: the web
// bundle is the same one the WebKit hosts load, `<audio>` needs real RFC-7233
// Range requests for seeking, and Web Audio's `createMediaElementSource` needs a
// same-origin media URL. A loopback server with a random token path segment
// gives both (the devhost/tools/devhost server does the same on POSIX), without
// re-implementing streaming through IStream or weakening the page CSP.
//
// Scope, deliberately small: loopback only, one request per connection
// ("Connection: close"), a thread per accepted connection so a media read never
// blocks asset requests. The route table (assets, media, MIME, containment,
// Range) lives in web_router.cpp and asks the portable core.
#pragma once

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "fp/core.h"  // fp_media_stream

namespace fp {
namespace win {

struct HttpRequest {
  std::string method;
  std::string target;  // raw request-target (path + query)
  std::string path;    // percent-decoded path component
  std::string query;   // raw query component (after '?', undecoded)
  std::map<std::string, std::string> headers;  // lower-case names
  std::string body;

  std::string header(const std::string& lowerName) const;
};

/// RAII owner for a `fp_media_stream` returned by fp_core_media_open.
struct MediaStreamCloser {
  void operator()(fp_media_stream* stream) const { fp_core_media_close(stream); }
};
using MediaStreamPtr = std::unique_ptr<fp_media_stream, MediaStreamCloser>;

struct HttpResponse {
  int status = 200;
  std::vector<std::pair<std::string, std::string>> headers;
  std::string body;
  MediaStreamPtr media_stream;
  long long media_length = 0;
  bool head_only = false;

  void setHeader(const std::string& name, const std::string& value);
  void setBody(std::string value, const std::string& contentType);
};

/// Binds 127.0.0.1:<port> (0 = kernel-assigned) and runs an accept loop on its
/// own thread. Handlers run on connection threads (never on the UI thread).
class LoopbackServer {
 public:
  using Handler = std::function<void(const HttpRequest&, HttpResponse*)>;

  explicit LoopbackServer(int port = 0);
  ~LoopbackServer();
  LoopbackServer(const LoopbackServer&) = delete;
  LoopbackServer& operator=(const LoopbackServer&) = delete;

  bool valid() const { return listen_socket_ != static_cast<uintptr_t>(~0ull); }
  int port() const { return port_; }
  std::string lastError() const { return error_; }

  void start(Handler handler);
  /// Stops accepting, drains in-flight connections and joins the accept thread.
  void stop();

 private:
  void acceptLoop(Handler handler);
  void handleConnection(uintptr_t socket, const Handler& handler);

  uintptr_t listen_socket_ = static_cast<uintptr_t>(~0ull);
  int port_ = 0;
  std::string error_;
  std::atomic<bool> stop_{false};
  std::thread accept_thread_;
  std::mutex mutex_;
  std::condition_variable idle_;
  int active_ = 0;
};

/// Decode %XX escapes. '+' is left alone: these are file paths, not form data.
std::string percentDecode(const std::string& text);

/// Lower-case a string (header names / MIME lookups).
std::string lower(std::string text);

/// True when the request's Host header names the loopback bind address.
bool isLoopbackHostHeader(const HttpRequest& request, int port);

}  // namespace win
}  // namespace fp
