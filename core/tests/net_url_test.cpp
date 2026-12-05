// FreePlayer core — URL parsing + SSRF address table tests.
//
// Ports the S6 guard in shell/Sources/Bridge/HttpClient.swift:20-104 for the
// portable core: only http(s), and every address the host resolves to must be
// public. The parser is the piece Foundation provided in Swift and the core has
// to own here.

#include <string>
#include <vector>

#include "fp/net.hpp"
#include "test_util.hpp"

namespace fnet = fp::net;

namespace {

bool parses(const std::string& text) {
  fnet::Url url;
  return fnet::parseUrl(text, &url);
}

std::string parseError(const std::string& text) {
  fnet::Url url;
  if (fnet::parseUrl(text, &url)) {
    return fnet::urlAllowed(url) ? std::string("allowed") : std::string("url not allowed");
  }
  return std::string("bad url");
}

}  // namespace

// ── parsing ────────────────────────────────────────────────────────────────

FP_TEST(net_parse_url_accepts_http_https_forms) {
  fnet::Url url;
  FP_CHECK(fnet::parseUrl("http://93.184.216.34/path?q=1", &url));
  FP_CHECK_EQ(url.scheme, std::string("http"));
  FP_CHECK_EQ(url.host, std::string("93.184.216.34"));
  FP_CHECK_EQ(url.port, std::string());
  FP_CHECK_EQ(url.target, std::string("/path?q=1"));

  // Scheme is case-insensitive (Foundation lower-cased it).
  FP_CHECK(fnet::parseUrl("HTTPS://93.184.216.34/api", &url));
  FP_CHECK_EQ(url.scheme, std::string("https"));
  FP_CHECK_EQ(url.host, std::string("93.184.216.34"));
  FP_CHECK_EQ(url.target, std::string("/api"));

  // Explicit port is preserved verbatim; a bare URL targets "/".
  FP_CHECK(fnet::parseUrl("https://93.184.216.34:8443", &url));
  FP_CHECK_EQ(url.port, std::string("8443"));
  FP_CHECK_EQ(url.target, std::string("/"));

  // Userinfo is stripped, exactly like Foundation's url.host.
  FP_CHECK(fnet::parseUrl("https://user:secret@93.184.216.34/x", &url));
  FP_CHECK_EQ(url.host, std::string("93.184.216.34"));

  // Bracketed IPv6 literal: brackets are removed for resolution.
  FP_CHECK(fnet::parseUrl("http://[2001:4860:4860::8888]/x", &url));
  FP_CHECK_EQ(url.host, std::string("2001:4860:4860::8888"));
  FP_CHECK_EQ(url.target, std::string("/x"));

  // A fragment-only tail still yields a path to request.
  FP_CHECK(fnet::parseUrl("https://93.184.216.34#frag", &url));
  FP_CHECK_EQ(url.target, std::string("/#frag"));
}

FP_TEST(net_parse_url_rejects_non_http_and_malformed) {
  for (const char* text : {
           "",
           "not a url",
           "//93.184.216.34/x",              // no scheme
           "file:///etc/passwd",             // never file://
           "ftp://93.184.216.34/x",
           "data:text/plain,hello",
           "http:93.184.216.34",             // no "//"
           "http://",                        // empty authority
           "http:///path",                   // empty host
           "http://93.184.216.34:99999/",    // port out of range
           "http://93.184.216.34:port/",     // non-numeric port
           "http://::1/",                    // unbracketed IPv6
           "http://[::1/",                   // unterminated bracket
           "http://[zzzz::1]/",              // not an IPv6 literal
           "http://93.184.216.34/a b",       // Foundation rejected spaces
           "http://exa%6dple.com/",          // percent-encoded host
           "http://93.184.216.34/\xC3\xA9",  // non-ASCII must be encoded
       }) {
    fnet::Url url;
    FP_CHECK(!fnet::parseUrl(text, &url));
  }
}

// ── address table ──────────────────────────────────────────────────────────

FP_TEST(net_blocked_ipv4_table) {
  for (const char* address : {
           "0.0.0.0",        "0.255.255.255", "0.1.2.3",       // 0.0.0.0/8
           "127.0.0.1",      "127.255.255.255",                // loopback
           "169.254.0.1",    "169.254.255.254",                // link-local
           "10.0.0.1",       "10.255.255.255",                 // private
           "172.16.0.1",     "172.31.255.255",                 // private /12
           "192.168.0.1",    "192.168.255.255",                // private
           "224.0.0.1",      "239.255.255.255",                // multicast
       }) {
    FP_CHECK(fnet::isBlockedAddress(address));
  }
  for (const char* address : {
           "93.184.216.34", "8.8.8.8", "1.1.1.1",
           "172.15.0.1",    // just below 172.16/12
           "172.32.0.1",    // just above 172.16/12
           "192.167.255.255", "192.169.0.1",
           "169.253.0.1", "11.0.0.1", "126.255.255.255", "128.0.0.1",
       }) {
    FP_CHECK(!fnet::isBlockedAddress(address));
  }
  // Anything the policy cannot classify fails closed (a resolver can only
  // return numeric text, but the helper must not trust arbitrary input).
  for (const char* address : {"", "garbage", "1.2.3", "01.2.3.4", "1.2.3.4.5",
                              "300.1.1.1", "::gg"}) {
    FP_CHECK(fnet::isBlockedAddress(address));
  }
}

FP_TEST(net_blocked_ipv6_table) {
  for (const char* address : {
           "::",                       // unspecified
           "::1",                      // loopback
           "fe80::1",                  // link-local
           "febf::1",                  // still fe80::/10
           "ff02::1",                  // multicast
           "fc00::1", "fdff::1",       // unique-local fc00::/7
           "::ffff:127.0.0.1",         // IPv4-mapped loopback
           "::ffff:10.0.0.1",          // IPv4-mapped private
           "::ffff:169.254.1.1",       // IPv4-mapped link-local
           "::ffff:0.0.0.0",           // IPv4-mapped 0.0.0.0/8
       }) {
    FP_CHECK(fnet::isBlockedAddress(address));
  }
  for (const char* address : {
           "2001:4860:4860::8888",     // public
           "2606:4700:4700::1111",
           "::ffff:8.8.8.8",           // IPv4-mapped public
           "fec0::1",                  // site-local is not in the Swift table
       }) {
    FP_CHECK(!fnet::isBlockedAddress(address));
  }
}

// ── host names ─────────────────────────────────────────────────────────────

FP_TEST(net_host_names_localhost_and_local_are_refused) {
  // Refused by name before resolution, so these never depend on the resolver.
  for (const char* host : {"localhost", "LOCALHOST", "foo.localhost",
                           "printer.local", "device.LOCAL"}) {
    FP_CHECK(!fnet::hostAllowed(host));
  }
  FP_CHECK(!fnet::hostAllowed(""));
}

FP_TEST(net_public_numeric_hosts_are_allowed) {
  // Numeric addresses need no DNS, so the test stays hermetic.
  FP_CHECK(fnet::hostAllowed("93.184.216.34"));
  FP_CHECK(fnet::hostAllowed("8.8.8.8"));
  FP_CHECK(fnet::hostAllowed("2001:4860:4860::8888"));
  FP_CHECK(!fnet::hostAllowed("127.0.0.1"));
  FP_CHECK(!fnet::hostAllowed("10.1.2.3"));
  FP_CHECK(!fnet::hostAllowed("::1"));
  FP_CHECK(!fnet::hostAllowed("::ffff:127.0.0.1"));
}

// ── the composed policy (what getJson/getBase64 apply) ────────────────────

FP_TEST(net_url_allowed_accepts_http_and_https_public_targets) {
  for (const char* url : {
           "http://93.184.216.34/api",
           "https://93.184.216.34/api",
           "HTTPS://93.184.216.34:8443/api",
           "https://user:pass@93.184.216.34/api",
           "http://[2001:4860:4860::8888]/v1",
       }) {
    FP_CHECK_EQ(parseError(url), std::string("allowed"));
  }
}

FP_TEST(net_url_allowed_rejects_the_ssrf_table) {
  struct Case {
    const char* url;
    const char* reason;
  };
  for (const Case& value : {
           Case{"file:///etc/passwd", "bad url"},
           Case{"ftp://93.184.216.34/x", "bad url"},
           Case{"http://localhost/x", "url not allowed"},
           Case{"http://127.0.0.1/x", "url not allowed"},
           Case{"http://10.1.2.3/x", "url not allowed"},
           Case{"http://172.16.0.1/x", "url not allowed"},
           Case{"http://192.168.1.1/x", "url not allowed"},
           Case{"http://169.254.169.254/latest/meta-data", "url not allowed"},
           Case{"http://[::1]/x", "url not allowed"},
           Case{"http://[::ffff:127.0.0.1]/x", "url not allowed"},
           Case{"http://[::ffff:10.0.0.1]/x", "url not allowed"},
           Case{"http://0.0.0.0/x", "url not allowed"},
           Case{"http://224.0.0.1/x", "url not allowed"},
           Case{"", "bad url"},
           Case{"not a url", "bad url"},
       }) {
    FP_CHECK_EQ(parseError(value.url), std::string(value.reason));
  }
}
