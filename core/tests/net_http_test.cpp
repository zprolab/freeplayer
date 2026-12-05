// FreePlayer core — httpGetJson / httpGetBase64 reply-shape tests.
//
// Ports FPBridge+Network.swift and the GET pipeline in
// shell/Sources/Bridge/HttpClient.swift:106-186 with a fake host transport:
// canned bodies prove the JSON/base64 shaping, status propagation, the size cap
// and the failure replies; the SSRF rejections prove a refused URL never
// reaches the transport at all.

#include <cstdint>
#include <cstring>
#include <string>

#include "fp/core.h"
#include "fp/json.hpp"
#include "fp/net.hpp"
#include "test_util.hpp"

namespace fnet = fp::net;
using fp::Json;

namespace {

// ── fake host transport ────────────────────────────────────────────────────

struct FakeTransport {
  bool ok = true;
  int status = 200;
  std::string body;
  std::string error;

  int calls = 0;
  std::string lastUrl;
};

void fakeGet(void* user, const char* url, fp_http_done done, void* ctx) {
  auto* transport = static_cast<FakeTransport*>(user);
  ++transport->calls;
  transport->lastUrl = url;
  done(ctx, transport->ok ? 1 : 0, transport->status, transport->body.data(),
       transport->body.size(), transport->error.c_str());
}

struct HostServices {
  HostServices() { fp_core_set_host_services(nullptr); }
  ~HostServices() { fp_core_set_host_services(nullptr); }

  void installHttpClient(FakeTransport* transport) {
    fp_host_services services{};
    services.http_client.user = transport;
    services.http_client.get = &fakeGet;
    fp_core_set_host_services(&services);
  }
};

std::string jsonString(const Json& value) {
  return value.isString() ? value.asString() : std::string();
}

/// Every rejected URL must produce this error and must not reach the transport.
void expectRejected(FakeTransport* transport, const std::string& url,
                    const std::string& expectedError) {
  const Json reply = fnet::getJson(url);
  FP_CHECK_EQ(reply.getBool("ok"), false);
  FP_CHECK_EQ(jsonString(reply["error"]), expectedError);
  FP_CHECK_EQ(reply.has("status"), false);
  FP_CHECK_EQ(reply.has("body"), false);
  FP_CHECK_EQ(transport != nullptr ? transport->calls : 0, 0);
}

}  // namespace

// ── success shapes ─────────────────────────────────────────────────────────

FP_TEST(net_get_json_returns_parsed_body) {
  HostServices services;
  FakeTransport transport;
  transport.body = R"({"result":{"count":3},"list":[1,2,3]})";
  services.installHttpClient(&transport);

  const Json reply = fnet::getJson("https://93.184.216.34/api/v1/search?q=x");
  FP_CHECK_EQ(reply.getBool("ok"), true);
  FP_CHECK_EQ(reply["status"].asInt64(), static_cast<int64_t>(200));
  FP_CHECK(reply["body"].isObject());
  FP_CHECK_EQ(reply["body"]["result"]["count"].asInt64(), static_cast<int64_t>(3));
  FP_CHECK_EQ(reply["body"]["list"].size(), static_cast<std::size_t>(3));
  FP_CHECK_EQ(transport.calls, 1);
  FP_CHECK_EQ(transport.lastUrl,
              std::string("https://93.184.216.34/api/v1/search?q=x"));
}

FP_TEST(net_get_json_allows_plain_http) {
  HostServices services;
  FakeTransport transport;
  transport.body = R"({"ok":true})";
  services.installHttpClient(&transport);

  const Json reply = fnet::getJson("http://93.184.216.34/local");
  FP_CHECK_EQ(reply.getBool("ok"), true);
  FP_CHECK_EQ(transport.calls, 1);
}

FP_TEST(net_get_json_non_json_body_is_null) {
  HostServices services;
  FakeTransport transport;
  services.installHttpClient(&transport);

  // Invalid JSON -> JSONSerialization threw -> the Swift reply carried NSNull.
  transport.body = "definitely not json";
  Json reply = fnet::getJson("https://93.184.216.34/broken");
  FP_CHECK_EQ(reply.getBool("ok"), true);
  FP_CHECK(reply["body"].isNull());

  // A bare JSON scalar is a fragment: JSONSerialization rejected it unless
  // .fragmentsAllowed was set, and the Swift handler did not set it.
  transport.body = "42";
  reply = fnet::getJson("https://93.184.216.34/scalar");
  FP_CHECK_EQ(reply.getBool("ok"), true);
  FP_CHECK(reply["body"].isNull());

  // An empty body is the same NSNull case.
  transport.body.clear();
  reply = fnet::getJson("https://93.184.216.34/empty");
  FP_CHECK_EQ(reply.getBool("ok"), true);
  FP_CHECK(reply["body"].isNull());
}

FP_TEST(net_get_base64_encodes_raw_body) {
  HostServices services;
  FakeTransport transport;
  services.installHttpClient(&transport);

  transport.body = "hello";
  Json reply = fnet::getBase64("https://93.184.216.34/art.jpg");
  FP_CHECK_EQ(reply.getBool("ok"), true);
  FP_CHECK_EQ(jsonString(reply["base64"]), std::string("aGVsbG8="));
  FP_CHECK_EQ(reply.has("body"), false);

  // Binary payload with zero/high bytes (a JPEG would look like this).
  transport.body = std::string("\x00\x01\xFF", 3);
  reply = fnet::getBase64("https://93.184.216.34/art2.jpg");
  FP_CHECK_EQ(jsonString(reply["base64"]), std::string("AAH/"));

  transport.body.clear();
  reply = fnet::getBase64("https://93.184.216.34/empty.jpg");
  FP_CHECK_EQ(reply.getBool("ok"), true);
  FP_CHECK_EQ(jsonString(reply["base64"]), std::string());
}

FP_TEST(net_success_status_is_preserved) {
  HostServices services;
  FakeTransport transport;
  services.installHttpClient(&transport);

  transport.status = 204;
  transport.body.clear();
  const Json reply = fnet::getJson("https://93.184.216.34/nocontent");
  FP_CHECK_EQ(reply.getBool("ok"), true);
  FP_CHECK_EQ(reply["status"].asInt64(), static_cast<int64_t>(204));

  // A transport that reports no status is treated as HTTP 200 (Swift's
  // `http?.statusCode ?? 200`).
  transport.status = 0;
  const Json noStatus = fnet::getJson("https://93.184.216.34/nostatus");
  FP_CHECK_EQ(noStatus["status"].asInt64(), static_cast<int64_t>(200));
}

// ── error shapes ───────────────────────────────────────────────────────────

FP_TEST(net_http_error_status_is_kept) {
  HostServices services;
  FakeTransport transport;
  services.installHttpClient(&transport);

  for (int status : {403, 404, 429, 500}) {
    transport.status = status;
    transport.body = "server said no";
    const Json reply = fnet::getJson("https://93.184.216.34/api");
    FP_CHECK_EQ(reply.getBool("ok"), false);
    FP_CHECK_EQ(reply["status"].asInt64(), static_cast<int64_t>(status));
    FP_CHECK_EQ(jsonString(reply["error"]), std::string("http error"));
    // No body for an error reply, exactly like the Swift dictionary.
    FP_CHECK_EQ(reply.has("body"), false);
    // retryAfter comes from a response header the C transport cannot expose; it
    // must be absent rather than invented.
    FP_CHECK_EQ(reply.has("retryAfter"), false);
  }
}

FP_TEST(net_http_error_status_is_kept_from_status_first_transport) {
  HostServices services;
  FakeTransport transport;
  services.installHttpClient(&transport);

  // The macOS URLSession adapter reports an HTTP response as ok=0 with the
  // status code set (only ok=0/status=0 means a transport failure). The status
  // must survive either way: the renderer uses 403/429 for backoff.
  transport.ok = false;
  transport.status = 429;
  transport.body.clear();
  transport.error.clear();
  const Json reply = fnet::getJson("https://93.184.216.34/limited");
  FP_CHECK_EQ(reply.getBool("ok"), false);
  FP_CHECK_EQ(reply["status"].asInt64(), static_cast<int64_t>(429));
  FP_CHECK_EQ(jsonString(reply["error"]), std::string("http error"));
  FP_CHECK_EQ(reply.has("body"), false);

  // A 3xx under the same convention is the unfollowed-redirect case.
  transport.status = 301;
  const Json redirect = fnet::getJson("https://93.184.216.34/moved");
  FP_CHECK_EQ(redirect.getBool("ok"), false);
  FP_CHECK_EQ(jsonString(redirect["error"]),
              std::string("redirect not followed"));

  // ok=0 with a 2xx status is still a transport-level failure.
  transport.status = 200;
  transport.error = "response body truncated";
  const Json broken = fnet::getJson("https://93.184.216.34/partial");
  FP_CHECK_EQ(broken.getBool("ok"), false);
  FP_CHECK_EQ(jsonString(broken["error"]), std::string("response body truncated"));
  FP_CHECK_EQ(broken.has("status"), false);
}

FP_TEST(net_redirect_is_not_treated_as_success) {
  HostServices services;
  FakeTransport transport;
  transport.status = 302;
  transport.body = "<html>moved</html>";
  services.installHttpClient(&transport);

  // The host transport follows redirects; a 3xx that reaches the core was not
  // followed and cannot be re-validated against the SSRF table here.
  const Json reply = fnet::getJson("https://93.184.216.34/redirect");
  FP_CHECK_EQ(reply.getBool("ok"), false);
  FP_CHECK_EQ(reply["status"].asInt64(), static_cast<int64_t>(302));
  FP_CHECK_EQ(jsonString(reply["error"]), std::string("redirect not followed"));
}

FP_TEST(net_transport_error_is_reported) {
  HostServices services;
  FakeTransport transport;
  transport.ok = false;
  transport.status = 0;
  transport.error = "The Internet connection appears to be offline.";
  services.installHttpClient(&transport);

  const Json reply = fnet::getJson("https://93.184.216.34/api");
  FP_CHECK_EQ(reply.getBool("ok"), false);
  FP_CHECK_EQ(jsonString(reply["error"]), transport.error);
  FP_CHECK_EQ(reply.has("status"), false);
  FP_CHECK_EQ(reply.has("body"), false);
}

FP_TEST(net_response_too_large_is_refused) {
  HostServices services;
  FakeTransport transport;
  // The H5 cap is 8 MiB; one byte over must be refused.
  transport.body = std::string(fnet::kMaxResponseBytes + 1, 'x');
  services.installHttpClient(&transport);

  const Json reply = fnet::getJson("https://93.184.216.34/huge");
  FP_CHECK_EQ(reply.getBool("ok"), false);
  FP_CHECK_EQ(jsonString(reply["error"]), std::string("response too large"));
  FP_CHECK_EQ(reply.has("body"), false);
}

FP_TEST(net_missing_transport_fails_closed) {
  HostServices services;  // zeroed: the host installed no HTTP client
  const Json reply = fnet::getJson("https://93.184.216.34/api");
  FP_CHECK_EQ(reply.getBool("ok"), false);
  FP_CHECK_EQ(jsonString(reply["error"]),
              std::string("http transport not available"));
}

// ── policy gate happens before the transport ───────────────────────────────

FP_TEST(net_rejects_the_ssrf_table_without_calling_transport) {
  HostServices services;
  FakeTransport transport;
  services.installHttpClient(&transport);

  struct Case {
    const char* url;
    const char* error;
  };
  for (const Case& value : {
           Case{"", "empty url"},
           Case{"not a url", "bad url"},
           Case{"file:///etc/passwd", "bad url"},
           Case{"ftp://93.184.216.34/x", "bad url"},
           Case{"http://", "bad url"},
           Case{"http://localhost/x", "url not allowed"},
           Case{"http://printer.local/x", "url not allowed"},
           Case{"http://127.0.0.1/x", "url not allowed"},
           Case{"http://127.1.2.3/x", "url not allowed"},
           Case{"http://10.1.2.3/x", "url not allowed"},
           Case{"http://172.20.0.1/x", "url not allowed"},
           Case{"http://192.168.1.1/x", "url not allowed"},
           Case{"http://169.254.169.254/latest/meta-data", "url not allowed"},
           Case{"http://0.0.0.0/x", "url not allowed"},
           Case{"http://224.0.0.1/x", "url not allowed"},
           Case{"http://[::1]/x", "url not allowed"},
           Case{"http://[::ffff:127.0.0.1]/x", "url not allowed"},
           Case{"http://[fd00::1]/x", "url not allowed"},
       }) {
    expectRejected(&transport, value.url, value.error);
  }
}
