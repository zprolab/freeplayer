#include "host.hpp"

#include <cstring>
#include <memory>
#include <mutex>
#include <string>

#include "fp/log.hpp"

namespace fp {
namespace host {
namespace {

std::mutex& mutex() {
  static std::mutex m;
  return m;
}

fp_host_services& services() {
  static fp_host_services table{};
  return table;
}

template <typename T>
bool installed(const T& entry) { return entry.user != nullptr; }

}  // namespace

void install(const fp_host_services* table) {
  std::lock_guard<std::mutex> lock(mutex());
  if (table == nullptr) {
    services() = fp_host_services{};
    return;
  }
  services() = *table;
}

bool hasDecoder() {
  std::lock_guard<std::mutex> lock(mutex());
  return services().decoder.user != nullptr && services().decoder.open != nullptr &&
         services().decoder.read != nullptr && services().decoder.close != nullptr;
}

bool hasTextDecoder() {
  std::lock_guard<std::mutex> lock(mutex());
  return services().text_decoder.user != nullptr &&
         services().text_decoder.decode != nullptr;
}

bool hasImageCodec() {
  std::lock_guard<std::mutex> lock(mutex());
  return services().image_codec.user != nullptr &&
         services().image_codec.to_jpeg != nullptr;
}

bool hasHttpClient() {
  std::lock_guard<std::mutex> lock(mutex());
  return services().http_client.user != nullptr && services().http_client.get != nullptr;
}

fp_decoder decoder() {
  std::lock_guard<std::mutex> lock(mutex());
  return services().decoder;
}

fp_text_decoder textDecoder() {
  std::lock_guard<std::mutex> lock(mutex());
  return services().text_decoder;
}

fp_image_codec imageCodec() {
  std::lock_guard<std::mutex> lock(mutex());
  return services().image_codec;
}

fp_http_client httpClient() {
  std::lock_guard<std::mutex> lock(mutex());
  return services().http_client;
}

bool decodeText(const std::string& bytes, std::string* utf8) {
  if (utf8 == nullptr) return false;
  const fp_text_decoder decoderTable = textDecoder();
  if (decoderTable.user == nullptr || decoderTable.decode == nullptr) return false;
  std::string buffer;
  buffer.resize(bytes.size() * 4 + 32);
  for (int attempt = 0; attempt < 2; ++attempt) {
    const long written = decoderTable.decode(decoderTable.user, bytes.data(),
                                             bytes.size(), buffer.data(), buffer.size());
    if (written < 0) return false;
    if (static_cast<size_t>(written) <= buffer.size()) {
      buffer.resize(static_cast<size_t>(written));
      *utf8 = buffer;
      return true;
    }
    buffer.resize(static_cast<size_t>(written) + 1);
  }
  return false;
}

bool imageToJpeg(const std::string& bytes, std::string* jpeg) {
  if (jpeg == nullptr) return false;
  const fp_image_codec codec = imageCodec();
  if (codec.user == nullptr || codec.to_jpeg == nullptr) return false;
  long needed = codec.to_jpeg(codec.user, bytes.data(), bytes.size(), nullptr, 0);
  if (needed <= 0) return false;
  std::string buffer(static_cast<size_t>(needed), '\0');
  needed = codec.to_jpeg(codec.user, bytes.data(), bytes.size(), buffer.data(),
                         buffer.size());
  if (needed <= 0 || static_cast<size_t>(needed) > buffer.size()) return false;
  buffer.resize(static_cast<size_t>(needed));
  *jpeg = buffer;
  return true;
}

namespace {

struct HttpCall {
  std::function<void(bool, int, std::string, std::string)> done;
  std::mutex mutex;
  bool finished = false;
};

void httpComplete(void* ctx, int ok, int status, const char* body, size_t body_len,
                  const char* error) {
  auto* call = static_cast<HttpCall*>(ctx);
  std::function<void(bool, int, std::string, std::string)> done;
  {
    std::lock_guard<std::mutex> lock(call->mutex);
    if (call->finished) return;
    call->finished = true;
    done = call->done;
  }
  std::string payload = (ok != 0 && body != nullptr) ? std::string(body, body_len)
                                                     : std::string();
  std::string message = error != nullptr ? std::string(error) : std::string();
  if (done) done(ok != 0, status, std::move(payload), std::move(message));
  delete call;
}

}  // namespace

void httpGet(const std::string& url,
             std::function<void(bool, int, std::string, std::string)> done) {
  const fp_http_client client = httpClient();
  if (client.user == nullptr || client.get == nullptr) {
    if (done) done(false, 0, std::string(), "http transport not available");
    return;
  }
  auto* call = new HttpCall{std::move(done), {}, false};
  // The URL pointer is only valid during this call by contract; the host
  // implementation copies what it needs before returning.
  client.get(client.user, url.c_str(), httpComplete, call);
}

}  // namespace host
}  // namespace fp
