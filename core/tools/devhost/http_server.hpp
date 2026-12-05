// FreePlayer fp_devhost — minimal HTTP/1.1 server for the headless dev host.
//
// Scope, deliberately small: loopback only, one request per connection
// ("Connection: close"), a thread per accepted connection so a slow media read
// or a bridge call that is waiting on a core worker never blocks the page's
// parallel asset requests. Requests are parsed strictly enough for Chromium
// (request line, headers, Content-Length body); responses are written directly
// to the socket, and media bodies are streamed instead of buffered.
//
// This is a development/smoke-test host, not a server: no TLS, no keep-alive,
// no path traversal surface beyond what the router explicitly pins.
#pragma once

#include <atomic>
#include <csignal>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "fp/core.h"  // fp_media_stream (owned by HttpResponse below)

namespace devhost {

struct HttpRequest {
  std::string method;
  std::string target;  // raw request-target (path + query)
  std::string path;    // percent-decoded path component
  std::string query;   // raw query component (after '?', undecoded)
  std::map<std::string, std::string> headers;  // lower-case names
  std::string body;

  /// Header lookup by lower-case name; empty string when absent.
  std::string header(const std::string& lowerName) const;
};

/// RAII owner for a `fp_media_stream` returned by fp_core_media_open. Closing
/// happens even when the client disconnects mid-body, the request is HEAD, or
/// the handler throws, so the dev host can never leak a core stream.
struct MediaStreamCloser {
  void operator()(fp_media_stream* stream) const { fp_core_media_close(stream); }
};
using MediaStreamPtr = std::unique_ptr<fp_media_stream, MediaStreamCloser>;

struct HttpResponse {
  int status = 200;
  std::vector<std::pair<std::string, std::string>> headers;
  std::string body;

  /// When set, the connection handler streams exactly `media_length` bytes from
  /// this core reader instead of sending `body`. The owner closes it on every
  /// path (the core owns the file handle, Range window and MIME).
  MediaStreamPtr media_stream;
  long long media_length = 0;
  bool head_only = false;  // HEAD: headers only, no body/media bytes

  void setHeader(const std::string& name, const std::string& value);
  bool hasHeader(const std::string& name) const;
  void setBody(std::string value, const std::string& contentType);
};

class HttpServer {
 public:
  using Handler = std::function<void(const HttpRequest&, HttpResponse*)>;

  /// Binds 127.0.0.1:<port> (0 = kernel-assigned) and starts listening. Throws
  /// std::runtime_error when the socket cannot be created or the port is taken
  /// (there is no useful degraded mode for a host whose only purpose is serving
  /// HTTP).
  explicit HttpServer(int port = 0);
  ~HttpServer();
  HttpServer(const HttpServer&) = delete;
  HttpServer& operator=(const HttpServer&) = delete;

  int port() const { return port_; }

  /// Accept loop. Returns once `*stop` is set or SIGINT/SIGTERM arrived, after
  /// every in-flight connection has finished (the caller may then stop the
  /// core without a request thread touching a torn-down Library).
  void serve(const Handler& handler, std::atomic<bool>* stop);

 private:
  int listen_fd_ = -1;
  int port_ = 0;
};

/// SIGINT/SIGTERM handler that only raises a flag (the accept loop and main
/// poll it); SIGPIPE is ignored so a browser closing a media stream early
/// cannot kill the process between bytes.
void installSignalHandlers();
bool terminationRequested();

/// Decode %XX escapes. '+' is left alone: these are file paths, not form data.
std::string percentDecode(const std::string& text);

}  // namespace devhost
