#include "web_router.hpp"

#include <cstdio>
#include <string>
#include <vector>

#include "fp/core.h"
#include "win_util.hpp"

namespace fp {
namespace win {
namespace {

constexpr size_t kMaxAssetBytes = 32u * 1024u * 1024u;

bool queryParam(const std::string& query, const std::string& name, std::string* out) {
  const std::string prefix = name + "=";
  size_t position = 0;
  while (position <= query.size()) {
    const size_t next = query.find('&', position);
    const std::string pair =
        query.substr(position, next == std::string::npos ? std::string::npos
                                                        : next - position);
    if (pair.rfind(prefix, 0) == 0) {
      *out = pair.substr(prefix.size());
      return true;
    }
    if (next == std::string::npos) break;
    position = next + 1;
  }
  return false;
}

void deny(HttpResponse* response, int status, const std::string& message) {
  response->status = status;
  response->setBody(message + "\n", "text/plain; charset=utf-8");
}

}  // namespace

WebRouter::WebRouter(std::string webRoot, std::string token, int port)
    : web_root_(std::move(webRoot)), token_(std::move(token)), port_(port) {}

std::string WebRouter::baseUrl() const {
  return "http://127.0.0.1:" + std::to_string(port_) + "/" + token_;
}

void WebRouter::handle(const HttpRequest& request, HttpResponse* response) {
  if (request.method == "HEAD") response->head_only = true;

  if (!isLoopbackHostHeader(request, port_)) {
    deny(response, 403, "forbidden: unexpected Host header");
    return;
  }

  const std::string prefix = "/" + token_;
  if (request.path != prefix && request.path.rfind(prefix + "/", 0) != 0) {
    deny(response, 403, "forbidden: missing session token");
    return;
  }
  if (request.method != "GET" && request.method != "HEAD") {
    deny(response, 405, "method not allowed");
    return;
  }

  const std::string route = request.path == prefix ? std::string()
                                                   : request.path.substr(prefix.size() + 1);
  if (route.empty() || route == "index.html") {
    serveIndex(request, response);
    return;
  }
  if (route == "media") {
    serveMedia(request, response);
    return;
  }
  serveAsset(route, response);
}

void WebRouter::serveIndex(const HttpRequest& request, HttpResponse* response) {
  (void)request;
  char mime[128] = {0};
  int64_t size = 0;
  if (!fp_core_asset_lookup(web_root_.c_str(), "index.html", mime, sizeof(mime),
                            &size) ||
      size <= 0) {
    deny(response, 500, "web bundle is missing index.html");
    return;
  }
  std::string html(static_cast<size_t>(size), '\0');
  int64_t readSize = 0;
  if (fp_core_asset_read(web_root_.c_str(), "index.html", html.data(), html.size(),
                         &readSize) != 1) {
    deny(response, 500, "could not read index.html");
    return;
  }
  html.resize(static_cast<size_t>(readSize));
  // The page carries its own CSP meta tag (kept in sync with the WebKit host's
  // response header); the injected bridge is a host user-script, so no nonce is
  // needed and the served HTML stays byte-identical to dist/index.html.
  response->setHeader("Cache-Control", "no-cache");
  response->setHeader("X-Content-Type-Options", "nosniff");
  response->setBody(std::move(html), mime);
}

void WebRouter::serveAsset(const std::string& relative, HttpResponse* response) {
  char mime[128] = {0};
  int64_t size = 0;
  if (!fp_core_asset_lookup(web_root_.c_str(), relative.c_str(), mime, sizeof(mime),
                            &size) ||
      size < 0 || static_cast<size_t>(size) > kMaxAssetBytes) {
    // Missing, outside the bundle, or over the core's size cap: one 404. The
    // core does not distinguish them and neither should the status surface.
    deny(response, 404, "asset not found: " + relative);
    return;
  }
  std::string bytes(static_cast<size_t>(size), '\0');
  int64_t readSize = 0;
  if (size > 0 && fp_core_asset_read(web_root_.c_str(), relative.c_str(),
                                     bytes.data(), bytes.size(),
                                     &readSize) != 1) {
    deny(response, 404, "asset not found: " + relative);
    return;
  }
  bytes.resize(static_cast<size_t>(readSize > 0 ? readSize : 0));
  response->setHeader("Cache-Control", "no-cache");
  response->setHeader("X-Content-Type-Options", "nosniff");
  response->setBody(std::move(bytes), mime);
}

void WebRouter::serveMedia(const HttpRequest& request, HttpResponse* response) {
  std::string encoded;
  if (!queryParam(request.query, "path", &encoded) || encoded.empty()) {
    deny(response, 400, "missing ?path=<absolute file path>");
    return;
  }
  const std::string path = percentDecode(encoded);
  if (path.empty() || path.find('\0') != std::string::npos) {
    deny(response, 400, "invalid media path");
    return;
  }

  const std::string range = request.header("range");
  fp_media_stream* stream = nullptr;
  int64_t total = 0;
  int64_t offset = 0;
  int64_t length = 0;
  int partial = 0;
  char mime[128] = {0};
  const int opened = fp_core_media_open(
      path.c_str(), range.empty() ? nullptr : range.c_str(), &stream, &total,
      &offset, &length, &partial, mime, sizeof(mime));
  MediaStreamPtr owner(stream);

  if (opened == -2) {
    // Unsatisfiable Range -> 416 with Content-Range: bytes */size.
    response->status = 416;
    response->setHeader("Content-Range", "bytes */" + std::to_string(total));
    response->setHeader("Content-Length", "0");
    response->setBody(std::string(), "text/plain; charset=utf-8");
    return;
  }
  if (opened == 1 && partial != 0 && length <= 0) {
    // A concrete range over a 0-byte file would emit "bytes 0--1/0"; report it
    // unsatisfiable instead (same edge the devhost pins).
    response->status = 416;
    response->setHeader("Content-Range", "bytes */" + std::to_string(total));
    response->setHeader("Content-Length", "0");
    response->setBody(std::string(), "text/plain; charset=utf-8");
    return;
  }
  if (opened != 1 || !owner) {
    const int status = win::fileExists(path) ? 403 : 404;
    deny(response, status,
         status == 404 ? "media not found"
                       : "media outside the library or not an audio file");
    return;
  }

  response->media_stream = std::move(owner);
  response->media_length = length;
  response->status = partial != 0 ? 206 : 200;
  response->setHeader("Content-Type",
                      mime[0] != '\0' ? mime : "application/octet-stream");
  response->setHeader("Content-Length", std::to_string(length));
  response->setHeader("Accept-Ranges", "bytes");
  response->setHeader("Cache-Control", "no-cache");
  if (partial != 0) {
    response->setHeader("Content-Range",
                        "bytes " + std::to_string(offset) + "-" +
                            std::to_string(offset + length - 1) + "/" +
                            std::to_string(total));
  }
}

}  // namespace win
}  // namespace fp
