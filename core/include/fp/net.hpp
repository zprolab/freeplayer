// FreePlayer core — plugin HTTP through the host transport.
//
// Port of shell/Sources/Bridge/HttpClient.swift (the shared GET pipeline) and
// shell/Sources/Bridge/FPBridge+Network.swift (the `httpGetJson` /
// `httpGetBase64` reply shaping).
//
// Division of labour, exactly like the other host services (fp/core.h):
//   * the CORE owns the security policy. S6 in the Swift shell: only http(s)
//     URLs, and every address a host name resolves to must be public —
//     loopback, private, link-local, multicast and IPv4-mapped addresses are
//     rejected. Resolution goes through fp::platform::resolveHost BEFORE the
//     host transport sees the URL, so the transport is never asked to fetch a
//     destination the policy refused.
//   * the HOST owns the transport: URLSession on macOS (ephemeral session, its
//     own request/resource timeouts, descriptive User-Agent, automatic
//     redirects) and WinHTTP on Windows later.
//
// What the transport cannot report through fp_http_client (fp/core.h):
//   * response headers. The Swift reply carried `retryAfter` when a >=400
//     response had a Retry-After header; the C client passes only
//     ok/status/body/error, so this module does not produce that field. It is
//     OMITTED rather than guessed — callers already treat "absent" as "use the
//     default backoff" (both built-in plugins do).
//   * redirect hops. The Swift client followed up to 5 Location hops manually
//     and re-ran urlAllowed() on each; a transport that follows redirects
//     internally cannot be re-checked here. The policy above still applies to
//     the URL the renderer supplied, the transport is responsible for keeping
//     its own redirect handling inside the same policy, and a 3xx that reaches
//     the core is reported as an error instead of being treated as success.
//   * DNS rebinding. Resolution happens here and the transport resolves again
//     when it connects (the Swift client had the same window). Closing it needs
//     the transport to connect to the checked address, not to the name.
//   * Win32: platform::resolveHost currently fails closed (every HTTP call is
//     refused until the Windows host implements Winsock resolution) — see
//     src/platform/win32.cpp.
//
// Reply shapes (key presence matches the Swift dictionary exactly):
//   success: {"ok":true,"status":N,"body":<parsed JSON, null when not JSON>}
//            {"ok":true,"status":N,"base64":"<standard base64>"}
//   failure: {"ok":false,"error":"..."}                       (no status)
//            {"ok":false,"status":N,"error":"http error"}     (HTTP >= 400)
//            {"ok":false,"status":N,"error":"redirect not followed"}  (3xx)
//   Rejection reasons, in evaluation order: "empty url", "bad url", "url not
//   allowed". A transport failure carries the host's error text.
//
// fp_http_client leaves the meaning of `ok` to the host. This module accepts
// both common conventions: URLSession-style (ok=1 for any HTTP response, the
// status carries the code) and status-first (ok=0 with a real status code for
// a >=400 response, ok=0/status=0 only for a transport failure). A status the
// transport reports is always kept, so the renderer's 403/429 backoff logic
// keeps working either way.
#pragma once

#include <cstddef>
#include <string>

#include "fp/json.hpp"

namespace fp {
namespace net {

/// H5 response cap (HttpClient.swift kMaxHttpBytes): an 8 MiB body is refused
/// before it is copied into the reply.
constexpr std::size_t kMaxResponseBytes = 8 * 1024 * 1024;

/// The parts of an absolute http(s) URL the policy needs. `host` has the
/// brackets stripped from IPv6 literals and is lower-cased; `port` is the
/// literal digits ("" when the default port was implied); `target` is
/// path + query (+ fragment) as written, "/" when the URL had none.
struct Url {
  std::string scheme;
  std::string host;
  std::string port;
  std::string target;
};

/// Parse an absolute URL. This is deliberately NOT a full RFC 3986 parser — it
/// accepts exactly what this client needs (scheme://authority/path?query) and
/// rejects everything it does not understand, so a URL the policy cannot
/// evaluate never reaches the transport. Rejects: missing/unknown scheme,
/// missing "//", empty or non-ASCII authority, ambiguous colons without an
/// IPv6 bracket, and a port that is not 1..65535.
bool parseUrl(const std::string& text, Url* out);

/// True when the numeric address text (IPv4 dotted quad or IPv6 as printed by
/// inet_ntop / InetNtopW) is on the S6 block list:
///   0.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16, 10.0.0.0/8, 172.16.0.0/12,
///   192.168.0.0/16, 224.0.0.0/4 (IPv4);
///   :: (unspecified), ::1 (loopback), fe80::/10 (link-local), ff00::/8
///   (multicast), fc00::/7 (unique-local), ::ffff:a.b.c.d (IPv4-mapped, checked
///   against the IPv4 list). Text that does not parse is "blocked" so a
///   resolver output the policy cannot classify fails closed.
bool isBlockedAddress(const std::string& address);

/// True when the host name is one this client may talk to:
/// localhost / *.localhost / *.local are refused by name, then the name is
/// resolved (every returned address must pass isBlockedAddress; a name that
/// does not resolve is refused).
bool hostAllowed(const std::string& host);

/// Scheme + host policy. http and https are accepted (the Swift client was
/// https-only by construction; the portable core keeps the same SSRF table for
/// both schemes so a plaintext fetch cannot reach a private service either).
bool urlAllowed(const Url& url);

/// GET a URL and parse the response body as JSON (`httpGetJson`).
/// Synchronous: blocks the calling worker thread until the host transport
/// completes (the bridge method is registered as async).
Json getJson(const std::string& url);

/// GET a URL and base64-encode the raw response body (`httpGetBase64`).
Json getBase64(const std::string& url);

}  // namespace net
}  // namespace fp
