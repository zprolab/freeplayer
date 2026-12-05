// FreePlayer fp_devhost — HTTP/1.1 transport (see http_server.hpp).

#include "http_server.hpp"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>

namespace devhost {
namespace {

constexpr size_t kMaxHeaderBytes = 64u * 1024u;
constexpr size_t kMaxBodyBytes = 64u * 1024u * 1024u;
constexpr size_t kReadChunk = 64u * 1024u;

volatile std::sig_atomic_t g_terminate = 0;

void onTerminateSignal(int) { g_terminate = 1; }

/// Connections in flight, so serve() can drain before the caller tears the
/// core down under them.
struct ConnectionTracker {
  std::mutex mutex;
  std::condition_variable idle;
  int active = 0;
};
ConnectionTracker g_connections;

struct StatusText {
  int code;
  const char* text;
};
const StatusText kStatusTexts[] = {
    {200, "OK"},
    {204, "No Content"},
    {206, "Partial Content"},
    {400, "Bad Request"},
    {403, "Forbidden"},
    {404, "Not Found"},
    {405, "Method Not Allowed"},
    {413, "Content Too Large"},
    {416, "Range Not Satisfiable"},
    {500, "Internal Server Error"},
};

const char* statusText(int code) {
  for (const auto& entry : kStatusTexts) {
    if (entry.code == code) return entry.text;
  }
  return "OK";
}

bool writeAll(int fd, const char* data, size_t length) {
  while (length > 0) {
    const ssize_t written = ::write(fd, data, length);
    if (written < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (written == 0) return false;
    data += written;
    length -= static_cast<size_t>(written);
  }
  return true;
}

std::string trim(const std::string& text) {
  size_t begin = 0;
  size_t end = text.size();
  while (begin < end && (text[begin] == ' ' || text[begin] == '\t')) ++begin;
  while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t')) --end;
  return text.substr(begin, end - begin);
}

std::string lower(std::string text) {
  for (char& c : text) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return text;
}

bool parseContentLength(const std::string& value, size_t* out) {
  if (value.empty()) return false;
  size_t result = 0;
  for (char c : value) {
    if (c < '0' || c > '9') return false;
    result = result * 10 + static_cast<size_t>(c - '0');
    if (result > kMaxBodyBytes) return false;
  }
  *out = result;
  return true;
}

bool readRequest(int fd, HttpRequest* request, std::string* error) {
  std::string buffer;
  char chunk[16 * 1024];
  size_t headerEnd = std::string::npos;
  while (headerEnd == std::string::npos) {
    if (buffer.size() > kMaxHeaderBytes) {
      *error = "request headers too large";
      return false;
    }
    const ssize_t got = ::recv(fd, chunk, sizeof(chunk), 0);
    if (got < 0) {
      if (errno == EINTR) continue;
      *error = std::string("recv: ") + std::strerror(errno);
      return false;
    }
    if (got == 0) {
      *error = "connection closed before headers";
      return false;
    }
    buffer.append(chunk, static_cast<size_t>(got));
    headerEnd = buffer.find("\r\n\r\n");
  }

  const std::string head = buffer.substr(0, headerEnd);
  std::string rest = buffer.substr(headerEnd + 4);

  const size_t lineEnd = head.find("\r\n");
  const std::string requestLine = lineEnd == std::string::npos ? head : head.substr(0, lineEnd);
  const size_t firstSpace = requestLine.find(' ');
  if (firstSpace == std::string::npos) {
    *error = "malformed request line";
    return false;
  }
  const size_t secondSpace = requestLine.find(' ', firstSpace + 1);
  if (secondSpace == std::string::npos) {
    *error = "malformed request line";
    return false;
  }
  request->method = requestLine.substr(0, firstSpace);
  request->target = requestLine.substr(firstSpace + 1, secondSpace - firstSpace - 1);

  size_t cursor = lineEnd == std::string::npos ? head.size() : lineEnd + 2;
  while (cursor < head.size()) {
    // `head` ends at the CR of the blank line, so the LAST header has no
    // trailing CRLF inside the slice. Treating that as "no more headers" would
    // silently drop it — and clients order headers differently (curl sends
    // Range last, Node's fetch does not), so this is load-bearing for range
    // requests, not cosmetics.
    const size_t eol = head.find("\r\n", cursor);
    std::string line;
    if (eol == std::string::npos) {
      line = head.substr(cursor);
      cursor = head.size();
    } else {
      line = head.substr(cursor, eol - cursor);
      cursor = eol + 2;
    }
    if (line.empty()) continue;
    const size_t colon = line.find(':');
    if (colon == std::string::npos) continue;
    const std::string name = lower(trim(line.substr(0, colon)));
    const std::string value = trim(line.substr(colon + 1));
    if (!name.empty()) request->headers[name] = value;
  }

  size_t contentLength = 0;
  const auto lengthIt = request->headers.find("content-length");
  if (lengthIt != request->headers.end()) {
    if (!parseContentLength(lengthIt->second, &contentLength)) {
      *error = "invalid Content-Length";
      return false;
    }
  }
  if (contentLength > 0) {
    while (rest.size() < contentLength) {
      const ssize_t got = ::recv(fd, chunk, sizeof(chunk), 0);
      if (got < 0) {
        if (errno == EINTR) continue;
        *error = std::string("recv body: ") + std::strerror(errno);
        return false;
      }
      if (got == 0) {
        *error = "connection closed before body";
        return false;
      }
      rest.append(chunk, static_cast<size_t>(got));
    }
    request->body = rest.substr(0, contentLength);
  }

  const size_t question = request->target.find('?');
  if (question == std::string::npos) {
    request->path = percentDecode(request->target);
  } else {
    request->path = percentDecode(request->target.substr(0, question));
    request->query = request->target.substr(question + 1);
  }
  return true;
}

bool sendResponse(int fd, const HttpResponse& response) {
  const long long contentLength =
      response.media_stream ? response.media_length
                            : static_cast<long long>(response.body.size());

  std::string header = "HTTP/1.1 " + std::to_string(response.status) + " " +
                       statusText(response.status) + "\r\n";
  bool haveLength = false;
  for (const auto& entry : response.headers) {
    if (lower(entry.first) == "content-length") haveLength = true;
    header += entry.first + ": " + entry.second + "\r\n";
  }
  if (!haveLength) header += "Content-Length: " + std::to_string(contentLength) + "\r\n";
  header += "Connection: close\r\nServer: fp_devhost\r\n\r\n";
  if (!writeAll(fd, header.data(), header.size())) return false;

  if (response.head_only) return true;
  if (response.media_stream) {
    // Stream the Range window the core opened: bounded chunks, never the whole
    // file in memory (a FLAC can be 100+ MiB). The reader owns the file handle
    // and stops exactly at `media_length`.
    std::vector<char> buffer(kReadChunk);
    long long remaining = contentLength;
    while (remaining > 0) {
      const int64_t want = std::min<int64_t>(remaining, static_cast<int64_t>(buffer.size()));
      const int64_t got = fp_core_media_read(response.media_stream.get(), buffer.data(), want);
      if (got < 0) return false;
      if (got == 0) break;  // stream ended under us (core clamps, so unexpected)
      if (!writeAll(fd, buffer.data(), static_cast<size_t>(got))) return false;
      remaining -= got;
    }
    return true;
  }
  return writeAll(fd, response.body.data(), response.body.size());
}

void handleConnection(int fd, const HttpServer::Handler& handler) {
  timeval timeout {};
  timeout.tv_sec = 30;
  timeout.tv_usec = 0;
  ::setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
  ::setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));

  HttpRequest request;
  HttpResponse response;
  std::string error;
  if (!readRequest(fd, &request, &error)) {
    if (!error.empty()) {
      std::fprintf(stderr, "[devhost] bad request: %s\n", error.c_str());
    }
    return;
  }
  try {
    handler(request, &response);
  } catch (const std::exception& e) {
    response = HttpResponse{};
    response.status = 500;
    response.setBody(std::string("devhost handler error: ") + e.what() + "\n",
                     "text/plain; charset=utf-8");
  }
  sendResponse(fd, response);
}

}  // namespace

void installSignalHandlers() {
  struct sigaction action {};
  action.sa_handler = onTerminateSignal;
  sigemptyset(&action.sa_mask);
  action.sa_flags = 0;  // no SA_RESTART: accept() must return EINTR
  ::sigaction(SIGINT, &action, nullptr);
  ::sigaction(SIGTERM, &action, nullptr);
  ::signal(SIGPIPE, SIG_IGN);
}

bool terminationRequested() { return g_terminate != 0; }

std::string HttpRequest::header(const std::string& lowerName) const {
  const auto it = headers.find(lowerName);
  return it == headers.end() ? std::string() : it->second;
}

void HttpResponse::setHeader(const std::string& name, const std::string& value) {
  for (auto& entry : headers) {
    if (lower(entry.first) == lower(name)) {
      entry.second = value;
      return;
    }
  }
  headers.emplace_back(name, value);
}

bool HttpResponse::hasHeader(const std::string& name) const {
  const std::string wanted = lower(name);
  for (const auto& entry : headers) {
    if (lower(entry.first) == wanted) return true;
  }
  return false;
}

void HttpResponse::setBody(std::string value, const std::string& contentType) {
  body = std::move(value);
  setHeader("Content-Type", contentType);
}

std::string percentDecode(const std::string& text) {
  std::string out;
  out.reserve(text.size());
  for (size_t i = 0; i < text.size(); ++i) {
    const char c = text[i];
    if (c == '%' && i + 2 < text.size()) {
      const auto hex = [](char h) -> int {
        if (h >= '0' && h <= '9') return h - '0';
        if (h >= 'a' && h <= 'f') return h - 'a' + 10;
        if (h >= 'A' && h <= 'F') return h - 'A' + 10;
        return -1;
      };
      const int hi = hex(text[i + 1]);
      const int lo = hex(text[i + 2]);
      if (hi >= 0 && lo >= 0) {
        out.push_back(static_cast<char>((hi << 4) | lo));
        i += 2;
        continue;
      }
    }
    out.push_back(c);
  }
  return out;
}

HttpServer::HttpServer(int port) {
  listen_fd_ = ::socket(AF_INET, SOCK_STREAM, 0);
  if (listen_fd_ < 0) {
    throw std::runtime_error(std::string("socket: ") + std::strerror(errno));
  }
  int one = 1;
  ::setsockopt(listen_fd_, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));

  sockaddr_in address {};
  address.sin_family = AF_INET;
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  address.sin_port = htons(static_cast<uint16_t>(port));

  if (::bind(listen_fd_, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0) {
    const std::string message = std::string("bind: ") + std::strerror(errno);
    ::close(listen_fd_);
    listen_fd_ = -1;
    throw std::runtime_error(message);
  }
  if (::listen(listen_fd_, 64) != 0) {
    const std::string message = std::string("listen: ") + std::strerror(errno);
    ::close(listen_fd_);
    listen_fd_ = -1;
    throw std::runtime_error(message);
  }
  socklen_t length = sizeof(address);
  if (::getsockname(listen_fd_, reinterpret_cast<sockaddr*>(&address), &length) != 0) {
    ::close(listen_fd_);
    listen_fd_ = -1;
    throw std::runtime_error(std::string("getsockname: ") + std::strerror(errno));
  }
  port_ = static_cast<int>(ntohs(address.sin_port));  // 0 -> the assigned port
}

HttpServer::~HttpServer() {
  if (listen_fd_ >= 0) ::close(listen_fd_);
}

void HttpServer::serve(const Handler& handler, std::atomic<bool>* stop) {
  auto sharedHandler = std::make_shared<Handler>(handler);
  while (!stop->load() && !terminationRequested()) {
    sockaddr_in peer {};
    socklen_t peerLength = sizeof(peer);
    const int fd =
        ::accept(listen_fd_, reinterpret_cast<sockaddr*>(&peer), &peerLength);
    if (fd < 0) {
      if (errno == EINTR || errno == ECONNABORTED || errno == EPROTO) continue;
      if (stop->load() || terminationRequested()) break;
      std::fprintf(stderr, "[devhost] accept: %s\n", std::strerror(errno));
      if (errno == EMFILE || errno == ENFILE) {
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
        continue;
      }
      break;
    }
    {
      std::lock_guard<std::mutex> lock(g_connections.mutex);
      ++g_connections.active;
    }
    std::thread(
        [fd, sharedHandler] {
          handleConnection(fd, *sharedHandler);
          ::close(fd);
          {
            std::lock_guard<std::mutex> lock(g_connections.mutex);
            --g_connections.active;
          }
          g_connections.idle.notify_all();
        })
        .detach();
  }

  // Drain: core-owned async methods may still be replying to a connection
  // thread, and main stops the core immediately after this returns.
  std::unique_lock<std::mutex> lock(g_connections.mutex);
  g_connections.idle.wait_for(lock, std::chrono::seconds(5),
                              [] { return g_connections.active == 0; });
}

}  // namespace devhost
