#include "fp/bridge.hpp"

#include <algorithm>
#include <utility>

namespace fp {
namespace bridge {

void Dispatcher::add(const std::string& method, Handler handler) {
  handlers_[method] = std::move(handler);
  asyncHandlers_.erase(method);
}

void Dispatcher::addAsync(const std::string& method, AsyncHandler handler) {
  asyncHandlers_[method] = std::move(handler);
  handlers_.erase(method);
}

bool Dispatcher::isAsync(const std::string& method) const {
  return asyncHandlers_.find(method) != asyncHandlers_.end();
}

bool Dispatcher::has(const std::string& method) const {
  return handlers_.find(method) != handlers_.end() ||
         asyncHandlers_.find(method) != asyncHandlers_.end();
}

std::vector<std::string> Dispatcher::methods() const {
  std::vector<std::string> names;
  names.reserve(handlers_.size() + asyncHandlers_.size());
  for (const auto& kv : handlers_) names.push_back(kv.first);
  for (const auto& kv : asyncHandlers_) names.push_back(kv.first);
  return names;
}

bool Dispatcher::dispatch(const std::string& method, const Json& args, Done done,
                          std::string* error) const {
  try {
    const auto sync = handlers_.find(method);
    if (sync != handlers_.end()) {
      Json result = sync->second(args);
      if (done) done(std::move(result), std::string());
      return true;
    }
    const auto async = asyncHandlers_.find(method);
    if (async != asyncHandlers_.end()) {
      async->second(args, std::move(done));
      return true;
    }
    if (error != nullptr) *error = "not implemented: " + method;
    return false;
  } catch (const Reject& reject) {
    if (done) done(Json(), reject.what());
    return true;
  } catch (const std::exception& e) {
    if (done) done(Json(), e.what());
    return true;
  } catch (...) {
    if (done) done(Json(), "internal error in " + method);
    return true;
  }
}

bool Dispatcher::invoke(const std::string& method, const Json& args, Json* reply,
                        std::string* error) const {
  if (handlers_.find(method) == handlers_.end()) {
    if (asyncHandlers_.find(method) != asyncHandlers_.end()) {
      if (error != nullptr) *error = "method is asynchronous: " + method;
      return false;
    }
    if (error != nullptr) *error = "not implemented: " + method;
    return false;
  }
  bool ok = false;
  Json result;
  std::string failure;
  ok = dispatch(method, args,
                [&result, &failure](Json value, std::string err) {
                  result = std::move(value);
                  failure = std::move(err);
                },
                error);
  if (!ok) return false;
  if (!failure.empty()) {
    if (error != nullptr) *error = failure;
    return false;
  }
  if (reply != nullptr) *reply = std::move(result);
  return true;
}

const Json& arg(const Json& args, size_t index) {
  return args.at(index);
}

Json requireArg(const Json& args, size_t index, const char* what) {
  if (!args.isArray() || index >= args.size()) {
    throw BadArgs(std::string("missing argument: ") + what);
  }
  return args.at(index);
}

int64_t argInt(const Json& args, size_t index, int64_t fallback) {
  const Json& value = arg(args, index);
  return value.isNumber() ? value.asInt64(fallback) : fallback;
}

double argDouble(const Json& args, size_t index, double fallback) {
  const Json& value = arg(args, index);
  return value.isNumber() ? value.asDouble(fallback) : fallback;
}

std::string argString(const Json& args, size_t index, const std::string& fallback) {
  const Json& value = arg(args, index);
  return value.isString() ? value.asString() : fallback;
}

bool argBool(const Json& args, size_t index, bool fallback) {
  const Json& value = arg(args, index);
  if (value.isBool()) return value.asBool();
  if (value.isNumber()) return value.asInt64() != 0;
  return fallback;
}

Json requireObjectArg(const Json& args, size_t index, const char* what) {
  const Json& value = arg(args, index);
  if (!value.isObject()) throw BadArgs(std::string(what) + " must be an object");
  return value;
}

}  // namespace bridge
}  // namespace fp
