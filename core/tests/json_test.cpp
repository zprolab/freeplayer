#include <cmath>
#include <string>

#include "fp/json.hpp"
#include "test_util.hpp"

using fp::Json;

FP_TEST(json_parse_basics) {
  std::string error;
  Json value = Json::parse(R"({"a":1,"b":true,"c":null,"d":"x"})", &error);
  FP_CHECK(error.empty());
  FP_CHECK(value.isObject());
  FP_CHECK_EQ(value["a"].asInt64(), 1);
  FP_CHECK(value["b"].asBool());
  FP_CHECK(value["c"].isNull());
  FP_CHECK_EQ(value["d"].asString(), std::string("x"));
}

FP_TEST(json_integers_stay_integers) {
  // Row ids are int64 and the renderer must never see them as reals: JSON
  // number 1 and 1.0 both parse as doubles in JS, but our serializer must keep
  // the integer form for 1 so `typeof id === 'number'` checks stay stable.
  Json v = Json::parse("[1, -42, 9007199254740993]");
  FP_CHECK(v.at(0).isInteger());
  FP_CHECK(v.at(0).dump() == "1");
  FP_CHECK(v.at(1).dump() == "-42");
  // Beyond 2^53 still round-trips as an integer on the wire.
  FP_CHECK_EQ(v.at(2).asInt64(), static_cast<int64_t>(9007199254740993LL));
}

FP_TEST(json_reals_round_trip) {
  Json v = Json::parse("[0.5, -18.25, 1e-3]");
  FP_CHECK(!v.at(0).isInteger());
  FP_CHECK(std::fabs(v.at(0).asDouble() - 0.5) < 1e-12);
  FP_CHECK(std::fabs(v.at(1).asDouble() + 18.25) < 1e-12);
  FP_CHECK(std::fabs(v.at(2).asDouble() - 0.001) < 1e-12);
  // Re-serialising and re-parsing preserves the value.
  Json again = Json::parse(v.dump());
  FP_CHECK(std::fabs(again.at(1).asDouble() + 18.25) < 1e-12);
}

FP_TEST(json_string_escapes) {
  Json v = Json::parse(R"(["quote\"back\\slash\nnew\ttab","\u4e2d\u6587","\ud83c\udfb5"])");
  FP_CHECK_EQ(v.at(0).asString(), std::string("quote\"back\\slash\nnew\ttab"));
  FP_CHECK_EQ(v.at(1).asString(), std::string("\xe4\xb8\xad\xe6\x96\x87"));
  FP_CHECK_EQ(v.at(2).asString(), std::string("\xf0\x9f\x8e\xb5"));  // U+1F3B5
  // Control characters are re-escaped, never emitted raw.
  Json ctl = Json::string(std::string("a\x01") + "b");
  FP_CHECK(ctl.dump() == "\"a\\u0001b\"");
}

FP_TEST(json_unicode_round_trip) {
  const std::string text = "caf\xc3\xa9 \xe4\xb8\xad\xe6\x96\x87 \xf0\x9f\x8e\xb5";
  Json v = Json::array();
  v.push(Json::string(text));
  Json again = Json::parse(v.dump());
  FP_CHECK_EQ(again.at(0).asString(), text);
}

FP_TEST(json_invalid_inputs_are_rejected) {
  const char* bad[] = {
      "",          "{",        "[1,]",  "{\"a\"}",  "{\"a\":1,}",
      "nul",       "01",       "1.",    "-",        "\"unterminated",
      "[1] junk",  "\"\x01\"", "{\"a\":1}x",
  };
  for (const char* text : bad) {
    std::string error;
    Json::parse(text, &error);
    FP_CHECK(!error.empty());
  }
  // Invalid UTF-8 inside a string is rejected (JSONSerialization did too).
  std::string error;
  Json::parse(std::string("\"\xff\"", 3), &error);
  FP_CHECK(!error.empty());
}

FP_TEST(json_parse_errors_report_sane_offset) {
  // fail() used to compute `p_ - start_` before checking start_ != nullptr.
  // start_ stayed null, so every parse error shifted a null pointer (UB) and
  // the message carried a garbage offset. The offset must be relative to the
  // input buffer, deterministic, and never crash under ASan/UBSan.
  std::string error;
  FP_CHECK(Json::parse("[1,2 3]", &error).isNull());
  FP_CHECK_EQ(error, std::string("expected ',' or ']' in array at offset 5"));

  error.clear();
  FP_CHECK(Json::parse("{\"a\":1 \"b\":2}", &error).isNull());
  FP_CHECK_EQ(error, std::string("expected ',' or '}' in object at offset 7"));

  error.clear();
  FP_CHECK(Json::parse("[1] junk", &error).isNull());
  FP_CHECK_EQ(error, std::string("trailing characters after JSON value at offset 4"));

  error.clear();
  FP_CHECK(Json::parse("", &error).isNull());
  FP_CHECK_EQ(error, std::string("unexpected end of JSON at offset 0"));

  // Every rejected document must report an offset inside its own buffer, never
  // a negative or absurd value from pointer arithmetic on a null base.
  const char* bad[] = {"", "{", "[1,]", "{\"a\"}", "{\"a\":1,}", "nul", "01", "1.",
                       "-", "\"unterminated", "[1] junk", "{\"a\":1}x"};
  for (const char* text : bad) {
    error.clear();
    FP_CHECK(Json::parse(text, &error).isNull());
    const std::string marker = "at offset ";
    const size_t at = error.rfind(marker);
    FP_CHECK(at != std::string::npos);
    const long long offset = std::stoll(error.substr(at + marker.size()));
    FP_CHECK(offset >= 0);
    FP_CHECK(static_cast<size_t>(offset) <= std::string(text).size());
  }
}

FP_TEST(json_depth_limit) {
  std::string deep;
  for (int i = 0; i < 300; ++i) deep.push_back('[');
  for (int i = 0; i < 300; ++i) deep.push_back(']');
  std::string error;
  Json::parse(deep, &error);
  FP_CHECK(!error.empty());
}

FP_TEST(json_non_finite_degrades_to_null) {
  // BridgeHandler.swift turns NaN/Infinity into null instead of letting
  // JSONSerialization abort the process; the core serializer must do the same.
  Json v = Json::real(std::nan(""));
  FP_CHECK_EQ(v.dump(), std::string("null"));
  Json inf = Json::real(INFINITY);
  FP_CHECK_EQ(inf.dump(), std::string("null"));
}

FP_TEST(json_object_helpers) {
  Json obj = Json::object();
  obj.set("key", Json::string("value"));
  obj.set("n", Json::integer(7));
  FP_CHECK(obj.has("key"));
  FP_CHECK(!obj.has("missing"));
  FP_CHECK_EQ(obj["missing"].type(), Json::Type::Null);
  FP_CHECK_EQ(obj.getInt64("n", -1), 7);
  FP_CHECK_EQ(obj.getInt64("missing", -1), -1);
  FP_CHECK_EQ(obj.getString("missing", "fallback"), std::string("fallback"));
  FP_CHECK_EQ(obj.keys().size(), 2u);
  obj.erase("n");
  FP_CHECK(!obj.has("n"));
}

FP_TEST(json_parse_accepts_null_and_empty_array) {
  FP_CHECK(Json::parse("null").isNull());
  Json arr = Json::parse("[]");
  FP_CHECK(arr.isArray());
  FP_CHECK_EQ(arr.size(), 0u);
  Json obj = Json::parse("{}");
  FP_CHECK(obj.isObject());
  FP_CHECK_EQ(obj.size(), 0u);
}

FP_TEST(json_arg_array_shapes_used_by_bridge) {
  // The shapes the injected bridge actually posts: [id], [{...}], [id, text].
  Json single = Json::parse("[42]");
  FP_CHECK_EQ(single.at(0).asInt64(), 42);
  Json object = Json::parse(R"([{"key":"volume","value":0.5}])");
  FP_CHECK_EQ(object.at(0).getString("key"), std::string("volume"));
  FP_CHECK_EQ(object.at(0).at(0).type(), Json::Type::Null);  // object has no index
  FP_CHECK(std::fabs(object.at(0).getDouble("value") - 0.5) < 1e-12);
  Json pair = Json::parse(R"([7,"lyrics text"])");
  FP_CHECK_EQ(pair.at(0).asInt64(), 7);
  FP_CHECK_EQ(pair.at(1).asString(), std::string("lyrics text"));
}
