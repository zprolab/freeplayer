#include "http_server.hpp"

// winsock2.h must precede windows.h. This TU includes win_util.hpp only through
// the .cpp below, but keep the order explicit here anyway.
#include <winsock2.h>
#include <ws2tcpip.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <string>
#include <system_error>
#include <vector>

#include "win_util.hpp"

namespace fp {
namespace win {
namespace {

constexpr size_t kMaxHeaderBytes = 64u * 1024u;
constexpr size_t kMaxBodyBytes = 64u * 1024u * 1024u;
constexpr size_t kReadChunk = 64u * 1024u;

struct StatusText {
  int code;
  const char* text;
};
const StatusText kStatusTexts[] = {
    {200, "OK"},          {204, "No Content"},
    {206, "Partial Content"}, {400, "Bad Request"},
    {403, "Forbidden"},   {404, "Not Found"},
    {405, "Method Not Allowed"}, {413, "Content Too Large"},
    {416, "Range Not Satisfiable"}, {500, "Internal Server Error"},
};

const char* statusText(int code) {
  for (const auto& entry : kStatusTexts) {
    if (entry.code == code) return entry.text;
  }
  return "OK";
}

std::string trim(const std::string& text) {
  size_t begin = 0;
  size_t end = text.size();
  while (begin < end && (text[begin] == ' ' || text[begin] == '\t')) ++begin;
  while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t')) --end;
  return text.substr(begin, end - begin);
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

bool writeAll(SOCKET socket, const char* data, size_t length) {
  while (length > 0) {
    const int chunk = static_cast<int>(std::min<size_t>(length, 1u << 20));
    const int written = ::send(socket, data, chunk, 0);
    if (written == SOCKET_ERROR) {
      const int code = WSAGetLastError();
      if (code == WSAEINTR) continue;
      return false;
    }
    if (written == 0) return false;
    data += written;
    length -= static_cast<size_t>(written);
  }
  return true;
}

int receiveSome(SOCKET socket, char* buffer, int size) {
  for (;;) {
    const int got = ::recv(socket, buffer, size, 0);
    if (got == SOCKET_ERROR) {
      const int code = WSAGetLastError();
      if (code == WSAEINTR) continue;
      return -1;
    }
    return got;
  }
}

bool readRequest(SOCKET socket, HttpRequest* request, std::string* error) {
  std::string buffer;
  char chunk[16 * 1024];
  size_t headerEnd = std::string::npos;
  while (headerEnd == std::string::npos) {
    if (buffer.size() > kMaxHeaderBytes) {
      *error = "request headers too large";
      return false;
    }
    const int got = receiveSome(socket, chunk, sizeof(chunk));
    if (got < 0) {
      *error = "recv: " + win::errorText("recv", static_cast<DWORD>(WSAGetLastError()));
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
  while (rest.size() < contentLength) {
    const int got = receiveSome(socket, chunk, sizeof(chunk));
    if (got < 0) {
      *error = "recv body";
      return false;
    }
    if (got == 0) {
      *error = "connection closed before body";
      return false;
    }
    rest.append(chunk, static_cast<size_t>(got));
  }
  request->body = rest.substr(0, contentLength);

  const size_t question = request->target.find('?');
  if (question == std::string::npos) {
    request->path = percentDecode(request->target);
  } else {
    request->path = percentDecode(request->target.substr(0, question));
    request->query = request->target.substr(question + 1);
  }
  return true;
}

bool sendResponse(SOCKET socket, const HttpResponse& response) {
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
  header += "Connection: close\r\nServer: FreePlayerWin\r\n\r\n";
  if (!writeAll(socket, header.data(), header.size())) return false;

  if (response.head_only) return true;
  if (response.media_stream) {
    // Stream the Range window the core opened: bounded chunks, never the whole
    // file in memory (a FLAC can be 100+ MiB).
    std::vector<char> buffer(kReadChunk);
    long long remaining = contentLength;
    while (remaining > 0) {
      const int64_t want =
          std::min<int64_t>(remaining, static_cast<int64_t>(buffer.size()));
      const int64_t got =
          fp_core_media_read(response.media_stream.get(), buffer.data(), want);
      if (got < 0) return false;
      if (got == 0) break;
      if (!writeAll(socket, buffer.data(), static_cast<size_t>(got))) return false;
      remaining -= got;
    }
    return true;
  }
  return writeAll(socket, response.body.data(), response.body.size());
}

}  // namespace

bool isLoopbackHostHeader(const HttpRequest& request, int port) {
  // A DNS-rebinding page could reach 127.0.0.1 from a different Host name; the
  // token in the path already makes the URL unguessable, this is defence in
  // depth. Both IPv4 and "localhost" spellings are accepted because WebView2
  // normalises the URL it was given.
  const auto it = request.headers.find("host");
  if (it == request.headers.end()) return false;
  const std::string expected = "127.0.0.1:" + std::to_string(port);
  const std::string localhost = "localhost:" + std::to_string(port);
  return it->second == expected || it->second == localhost;
}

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

void HttpResponse::setBody(std::string value, const std::string& contentType) {
  body = std::move(value);
  setHeader("Content-Type", contentType);
}

std::string lower(std::string text) {
  for (char& c : text) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return text;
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

LoopbackServer::LoopbackServer(int port) {
  WSADATA data{};
  if (WSAStartup(MAKEWORD(2, 2), &data) != 0) {
    error_ = "WSAStartup failed";
    return;
  }
  const SOCKET socket = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (socket == INVALID_SOCKET) {
    error_ = win::errorText("socket", static_cast<DWORD>(WSAGetLastError()));
    WSACleanup();
    return;
  }
  BOOL exclusive = FALSE;
  setsockopt(socket, SOL_SOCKET, SO_EXCLUSIVEADDRUSE,
             reinterpret_cast<const char*>(&exclusive), sizeof(exclusive));

  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  address.sin_port = htons(static_cast<uint16_t>(port));

  if (::bind(socket, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0) {
    error_ = win::errorText("bind", static_cast<DWORD>(WSAGetLastError()));
    ::closesocket(socket);
    WSACleanup();
    return;
  }
  if (::listen(socket, 64) != 0) {
    error_ = win::errorText("listen", static_cast<DWORD>(WSAGetLastError()));
    ::closesocket(socket);
    WSACleanup();
    return;
  }
  int length = sizeof(address);
  if (::getsockname(socket, reinterpret_cast<sockaddr*>(&address), &length) != 0) {
    error_ = win::errorText("getsockname", static_cast<DWORD>(WSAGetLastError()));
    ::closesocket(socket);
    WSACleanup();
    return;
  }
  port_ = static_cast<int>(ntohs(address.sin_port));
  listen_socket_ = static_cast<uintptr_t>(socket);
}

LoopbackServer::~LoopbackServer() { stop(); }

void LoopbackServer::start(Handler handler) {
  if (!valid()) return;
  accept_thread_ = std::thread([this, handler = std::move(handler)]() mutable {
    acceptLoop(std::move(handler));
  });
}

void LoopbackServer::stop() {
  stop_.store(true);
  if (valid()) {
    // Closing the listening socket is what unblocks accept() on Windows.
    ::closesocket(static_cast<SOCKET>(listen_socket_));
    listen_socket_ = static_cast<uintptr_t>(~0ull);
  }
  if (accept_thread_.joinable()) accept_thread_.join();
  std::unique_lock<std::mutex> lock(mutex_);
  idle_.wait_for(lock, std::chrono::seconds(5), [this] { return active_ == 0; });
  WSACleanup();
}

void LoopbackServer::acceptLoop(Handler handler) {
  const SOCKET listenSocket = static_cast<SOCKET>(listen_socket_);
  while (!stop_.load()) {
    sockaddr_in peer{};
    int peerLength = sizeof(peer);
    const SOCKET client =
        ::accept(listenSocket, reinterpret_cast<sockaddr*>(&peer), &peerLength);
    if (client == INVALID_SOCKET) {
      if (stop_.load()) break;
      const int code = WSAGetLastError();
      if (code == WSAEINTR || code == WSAECONNRESET) continue;
      if (code == WSAEWOULDBLOCK) {
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
        continue;
      }
      std::fprintf(stderr, "[http] accept: %s\n",
                   win::errorText("accept", static_cast<DWORD>(code)).c_str());
      break;
    }
    {
      std::lock_guard<std::mutex> lock(mutex_);
      ++active_;
    }
    std::thread([this, client, handler] {
      handleConnection(static_cast<uintptr_t>(client), handler);
      ::closesocket(client);
      {
        std::lock_guard<std::mutex> lock(mutex_);
        --active_;
      }
      idle_.notify_all();
    }).detach();
  }
}

void LoopbackServer::handleConnection(uintptr_t opaqueSocket, const Handler& handler) {
  const SOCKET socket = static_cast<SOCKET>(opaqueSocket);
  DWORD timeout = 30000;
  setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO,
             reinterpret_cast<const char*>(&timeout), sizeof(timeout));
  setsockopt(socket, SOL_SOCKET, SO_SNDTIMEO,
             reinterpret_cast<const char*>(&timeout), sizeof(timeout));

  HttpRequest request;
  HttpResponse response;
  std::string parseError;
  if (!readRequest(socket, &request, &parseError)) {
    if (!parseError.empty()) {
      std::fprintf(stderr, "[http] bad request: %s\n", parseError.c_str());
    }
    return;
  }
  try {
    handler(request, &response);
  } catch (const std::exception& e) {
    response = HttpResponse{};
    response.status = 500;
    response.setBody(std::string("host handler error: ") + e.what() + "\n",
                     "text/plain; charset=utf-8");
  }
  sendResponse(socket, response);
}

}  // namespace win
}  // namespace fp
