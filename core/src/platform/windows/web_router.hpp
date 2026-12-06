// FreePlayer Windows host — route table for the loopback origin.
//
// Same contract as the WebKit scheme handler and the headless devhost: the
// portable core owns the rules (traverse-safe asset lookup + MIME table, media
// library containment + audio allowlist, RFC-7233 Range parsing, navigation
// lockdown), the host only frames bytes into its own transport. The route here
// is HTTP framing; no policy is re-implemented.
#pragma once

#include <string>

#include "http_server.hpp"

namespace fp {
namespace win {

class WebRouter {
 public:
  WebRouter(std::string webRoot, std::string token, int port);

  void handle(const HttpRequest& request, HttpResponse* response);

  /// `http://127.0.0.1:<port>/<token>` — the origin the WebView2 loads and the
  /// base `__FP_SHELL.mediaBase` is derived from.
  std::string baseUrl() const;

  const std::string& webRoot() const { return web_root_; }
  const std::string& token() const { return token_; }

 private:
  void serveIndex(const HttpRequest& request, HttpResponse* response);
  void serveAsset(const std::string& relative, HttpResponse* response);
  void serveMedia(const HttpRequest& request, HttpResponse* response);

  std::string web_root_;
  std::string token_;
  int port_ = 0;
};

}  // namespace win
}  // namespace fp
