#include <chrono>
#include <string>
#include <thread>

#include "fp/bridge.hpp"
#include "test_util.hpp"

using fp::Json;

namespace {

std::string g_error;

bool invoke(const fp::bridge::Dispatcher& dispatcher, const std::string& method,
            const std::string& argsJson, Json* reply) {
  g_error.clear();
  const Json args = argsJson.empty() ? Json::array() : Json::parse(argsJson);
  return dispatcher.invoke(method, args, reply, &g_error);
}

}  // namespace

FP_TEST(bridge_dispatches_registered_method) {
  fp::bridge::Dispatcher dispatcher;
  dispatcher.add("echo", [](const Json& args) { return args; });
  Json reply;
  FP_CHECK(invoke(dispatcher, "echo", "[1,\"x\",null]", &reply));
  FP_CHECK(reply.isArray());
  FP_CHECK_EQ(reply.size(), 3u);
  FP_CHECK_EQ(reply.at(1).asString(), std::string("x"));
}

FP_TEST(bridge_unknown_method_matches_swift_error_text) {
  // BridgeCore.swift rejected unknown methods with "not implemented: <name>";
  // the renderer's tests and error paths depend on that text.
  fp::bridge::Dispatcher dispatcher;
  Json reply;
  FP_CHECK(!invoke(dispatcher, "nope", "[]", &reply));
  FP_CHECK_EQ(g_error, std::string("not implemented: nope"));
}

FP_TEST(bridge_handler_rejects_without_leaking_cpp_types) {
  fp::bridge::Dispatcher dispatcher;
  dispatcher.add("fail", [](const Json&) -> Json { throw fp::bridge::Reject("bad input"); });
  dispatcher.add("badargs", [](const Json&) -> Json { throw fp::bridge::BadArgs("id required"); });
  Json reply;
  FP_CHECK(!invoke(dispatcher, "fail", "[]", &reply));
  FP_CHECK_EQ(g_error, std::string("bad input"));
  FP_CHECK(!invoke(dispatcher, "badargs", "[]", &reply));
  FP_CHECK_EQ(g_error, std::string("id required"));
}

FP_TEST(bridge_unexpected_exception_is_contained) {
  fp::bridge::Dispatcher dispatcher;
  dispatcher.add("boom", [](const Json&) -> Json { throw std::runtime_error("kaboom"); });
  Json reply;
  FP_CHECK(!invoke(dispatcher, "boom", "[]", &reply));
  FP_CHECK_EQ(g_error, std::string("kaboom"));
}

FP_TEST(bridge_method_list_and_has) {
  fp::bridge::Dispatcher dispatcher;
  dispatcher.add("a", [](const Json&) { return Json::integer(1); });
  dispatcher.add("b", [](const Json&) { return Json::integer(2); });
  FP_CHECK(dispatcher.has("a"));
  FP_CHECK(!dispatcher.has("c"));
  const auto names = dispatcher.methods();
  FP_CHECK_EQ(names.size(), 2u);
  FP_CHECK_EQ(names[0], std::string("a"));
}

FP_TEST(bridge_argument_helpers) {
  const Json args = Json::parse(R"([7, "text", 1.5, true, {"key":"v"}])");
  FP_CHECK_EQ(fp::bridge::argInt(args, 0), static_cast<int64_t>(7));
  FP_CHECK_EQ(fp::bridge::argString(args, 1), std::string("text"));
  FP_CHECK_EQ(fp::bridge::argDouble(args, 2), 1.5);
  FP_CHECK(fp::bridge::argBool(args, 3));
  FP_CHECK(fp::bridge::arg(args, 99).isNull());
  FP_CHECK_EQ(fp::bridge::argString(args, 99, "fallback"), std::string("fallback"));
  // Object payloads are the common shape for updateTrack/setSetting.
  const Json payload = fp::bridge::requireObjectArg(args, 4, "payload");
  FP_CHECK_EQ(payload.getString("key"), std::string("v"));
}

FP_TEST(bridge_require_object_rejects_wrong_type) {
  const Json args = Json::parse("[42]");
  bool threw = false;
  try {
    fp::bridge::requireObjectArg(args, 0, "payload");
  } catch (const fp::bridge::BadArgs&) {
    threw = true;
  }
  FP_CHECK(threw);
}

FP_TEST(bridge_async_handler_replies_later) {
  fp::bridge::Dispatcher dispatcher;
  std::thread worker;
  dispatcher.addAsync("later", [&worker](const Json&, fp::bridge::Done done) {
    worker = std::thread([done] {
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
      done(Json::integer(7), std::string());
    });
  });
  Json reply;
  std::string failure;
  bool completed = false;
  const bool dispatched = dispatcher.dispatch(
      "later", Json::array(),
      [&](Json value, std::string error) {
        reply = std::move(value);
        failure = std::move(error);
        completed = true;
      },
      &g_error);
  FP_CHECK(dispatched);
  // Returns before the worker completes: that is the point of async methods.
  if (worker.joinable()) worker.join();
  FP_CHECK(completed);
  FP_CHECK_EQ(failure, std::string());
  FP_CHECK_EQ(reply.asInt64(), static_cast<int64_t>(7));
}

FP_TEST(bridge_async_handler_can_reject) {
  fp::bridge::Dispatcher dispatcher;
  dispatcher.addAsync("nope", [](const Json&, fp::bridge::Done done) {
    done(Json(), std::string("nope failed"));
  });
  std::string failure;
  const bool dispatched = dispatcher.dispatch(
      "nope", Json::array(),
      [&failure](Json, std::string error) { failure = std::move(error); }, &g_error);
  FP_CHECK(dispatched);
  FP_CHECK_EQ(failure, std::string("nope failed"));
}

FP_TEST(bridge_async_method_is_not_reported_as_sync) {
  fp::bridge::Dispatcher dispatcher;
  dispatcher.addAsync("slow", [](const Json&, fp::bridge::Done done) {
    done(Json(), std::string());
  });
  FP_CHECK(dispatcher.has("slow"));
  FP_CHECK(dispatcher.isAsync("slow"));
  Json reply;
  // invoke() is for synchronous handlers only; an async method must not be
  // silently returned as "no result".
  FP_CHECK(!dispatcher.invoke("slow", Json::array(), &reply, &g_error));
  FP_CHECK(g_error.find("asynchronous") != std::string::npos);
}
