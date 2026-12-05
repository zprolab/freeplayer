// FreePlayer core — the HTTP GET pipeline behind httpGetJson / httpGetBase64.
//
// Port of HttpClient.httpGet() (shell/Sources/Bridge/HttpClient.swift:106-186)
// and the two bridge handlers in shell/Sources/Bridge/FPBridge+Network.swift.
//
// The Swift pipeline ran the request on a global queue with URLSession and
// replied on the main thread. The portable core has no thread of its own: the
// bridge registers these methods as async (addAsync) on the worker pool, the
// host transport calls back from whatever thread it likes, and this file blocks
// the calling worker until the single completion arrives. Nothing here touches
// UI state, so the host's "marshal the reply to the UI thread" rule is
// unaffected.
//
// See fp/net.hpp for the reply shapes and for what the transport cannot report
// (response headers, redirect hops).

#include "fp/net.hpp"

#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <utility>

#include "../host.hpp"
#include "fp/log.hpp"

namespace fp {
namespace net {
namespace {

/// How long a worker waits for the host transport's completion. The contract is
/// "done is called exactly once" and URLSession's own timeouts are 10 s / 30 s,
/// so this only fires when a host adapter is broken; without it a bug there
/// would pin a worker pool thread forever.
constexpr std::chrono::seconds kTransportWait{60};

struct TransportResult {
  bool ok = false;
  int status = 0;
  std::string body;
  std::string error;
};

struct TransportCall {
  std::mutex mutex;
  std::condition_variable condition;
  bool done = false;
  TransportResult result;
};

/// Run one GET through fp_host_services and block until it completes.
bool performGet(const std::string& url, TransportResult* out) {
  std::shared_ptr<TransportCall> call = std::make_shared<TransportCall>();
  const bool installed = host::hasHttpClient();
  host::httpGet(url, [call](bool ok, int status, std::string body, std::string error) {
    {
      std::lock_guard<std::mutex> lock(call->mutex);
      if (call->done) return;  // the contract says once; never overwrite
      call->done = true;
      call->result.ok = ok;
      call->result.status = status;
      call->result.body = std::move(body);
      call->result.error = std::move(error);
    }
    call->condition.notify_all();
  });

  std::unique_lock<std::mutex> lock(call->mutex);
  const bool completed = call->condition.wait_for(
      lock, kTransportWait, [&call] { return call->done; });
  if (!completed) {
    log::line("net", "transport did not complete within 60s: " + url);
    *out = TransportResult{false, 0, std::string(),
                           installed ? "transport timeout"
                                     : "http transport not available"};
    return false;
  }
  *out = call->result;
  return true;
}

// ── reply shaping (key presence matches the Swift dictionaries) ────────────

Json errorReply(const std::string& message) {
  Json reply = Json::object();
  reply.set("ok", Json::boolean(false));
  reply.set("error", Json::string(message));
  return reply;
}

Json statusErrorReply(int status, const std::string& message) {
  Json reply = Json::object();
  reply.set("ok", Json::boolean(false));
  reply.set("status", Json::integer(status));
  reply.set("error", Json::string(message));
  return reply;
}

Json successReply(int status) {
  Json reply = Json::object();
  reply.set("ok", Json::boolean(true));
  reply.set("status", Json::integer(status));
  return reply;
}

// ── standard base64 (no third-party dependency) ────────────────────────────

std::string base64Encode(const std::string& bytes) {
  static const char kAlphabet[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((bytes.size() + 2) / 3) * 4);
  std::size_t i = 0;
  while (i + 3 <= bytes.size()) {
    const std::uint32_t chunk =
        (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i])) << 16) |
        (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i + 1])) << 8) |
        static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i + 2]));
    out.push_back(kAlphabet[(chunk >> 18) & 0x3F]);
    out.push_back(kAlphabet[(chunk >> 12) & 0x3F]);
    out.push_back(kAlphabet[(chunk >> 6) & 0x3F]);
    out.push_back(kAlphabet[chunk & 0x3F]);
    i += 3;
  }
  const std::size_t remaining = bytes.size() - i;
  if (remaining == 1) {
    const std::uint32_t chunk =
        static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i])) << 16;
    out.push_back(kAlphabet[(chunk >> 18) & 0x3F]);
    out.push_back(kAlphabet[(chunk >> 12) & 0x3F]);
    out.push_back('=');
    out.push_back('=');
  } else if (remaining == 2) {
    const std::uint32_t chunk =
        (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i])) << 16) |
        (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i + 1])) << 8);
    out.push_back(kAlphabet[(chunk >> 18) & 0x3F]);
    out.push_back(kAlphabet[(chunk >> 12) & 0x3F]);
    out.push_back(kAlphabet[(chunk >> 6) & 0x3F]);
    out.push_back('=');
  }
  return out;
}

// ── shared pipeline ────────────────────────────────────────────────────────

/// HttpClient.swift:110-186: empty URL, URL parse, S6 policy, transport, then
/// HTTP-error / size / success shaping, in that order.
Json perform(const std::string& urlText, bool wantBase64) {
  if (urlText.empty()) return errorReply("empty url");
  Url url;
  if (!parseUrl(urlText, &url)) return errorReply("bad url");
  if (!urlAllowed(url)) return errorReply("url not allowed");

  TransportResult result;
  performGet(urlText, &result);

  // fp_http_client does not pin `ok` to "HTTP 2xx": the macOS adapter reports an
  // HTTP response as ok=0 with its status code and reserves ok=0/status=0 for a
  // transport failure, while URLSession-style adapters report a 4xx body as an
  // ordinary (ok=1) response. Both conventions are accepted — whenever the
  // transport produced a status code, that code is authoritative, because the
  // plugins read `status` for 403/429 backoff.
  if (!result.ok && result.status <= 0) {
    return errorReply(result.error.empty() ? "transport error" : result.error);
  }

  // URLSession's HTTPURLResponse always carries a status code; a transport that
  // reports none is treated as 200, exactly like Swift's `?? 200`.
  const int status = result.status > 0 ? result.status : 200;
  if (status >= 400) {
    // The renderer reads `status` for 403/429 backoff, so it is always kept.
    // `retryAfter` would come from the Retry-After response header; the C
    // transport interface cannot expose headers, so the field is omitted (see
    // fp/net.hpp) instead of being guessed.
    return statusErrorReply(status, "http error");
  }
  if (status >= 300) {
    // The host transport follows redirects itself (Swift followed up to five
    // Location hops and re-ran urlAllowed on each). A 3xx that reaches the core
    // was therefore not followed and cannot be re-validated here: report it
    // rather than treat its body as a successful response.
    return statusErrorReply(status, "redirect not followed");
  }
  if (!result.ok) {
    // A 2xx status with ok=0 is a transport-level failure that still carried a
    // status code: keep the transport's message rather than the body.
    return errorReply(result.error.empty() ? "transport error" : result.error);
  }
  if (result.body.size() > kMaxResponseBytes) return errorReply("response too large");

  Json reply = successReply(status);
  if (wantBase64) {
    reply.set("base64", Json::string(base64Encode(result.body)));
    return reply;
  }
  // JSONSerialization.jsonObject(with:) — which the Swift handler used without
  // .fragmentsAllowed — only accepted a top-level object/array; anything else
  // (invalid JSON, a bare string/number, an empty body) became NSNull.
  const Json parsed = Json::parse(result.body);
  if (parsed.isObject() || parsed.isArray()) {
    reply.set("body", parsed);
  } else {
    reply.set("body", Json());
  }
  return reply;
}

}  // namespace

Json getJson(const std::string& url) { return perform(url, false); }

Json getBase64(const std::string& url) { return perform(url, true); }

}  // namespace net
}  // namespace fp
