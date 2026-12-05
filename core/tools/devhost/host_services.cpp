// FreePlayer fp_devhost — host services (see host_services.hpp).

#include "host_services.hpp"

#include <cstring>
#include <string>

#include "fp/core.h"

namespace devhost {
namespace {

/// Strict UTF-8 validation: rejects overlong encodings, surrogate code points
/// and values above U+10FFFF, so text that a real host would have to fall back
/// on another encoding for is rejected instead of passed through as mojibake.
bool isValidUtf8(const char* bytes, size_t length) {
  size_t index = 0;
  while (index < length) {
    const unsigned char lead = static_cast<unsigned char>(bytes[index]);
    if (lead < 0x80) {
      ++index;
      continue;
    }
    int extra = 0;
    unsigned int codePoint = 0;
    if ((lead & 0xE0) == 0xC0) {
      extra = 1;
      codePoint = lead & 0x1Fu;
    } else if ((lead & 0xF0) == 0xE0) {
      extra = 2;
      codePoint = lead & 0x0Fu;
    } else if ((lead & 0xF8) == 0xF0) {
      extra = 3;
      codePoint = lead & 0x07u;
    } else {
      return false;
    }
    if (index + static_cast<size_t>(extra) >= length) return false;
    for (int offset = 1; offset <= extra; ++offset) {
      const unsigned char continuation =
          static_cast<unsigned char>(bytes[index + static_cast<size_t>(offset)]);
      if ((continuation & 0xC0) != 0x80) return false;
      codePoint = (codePoint << 6) | (continuation & 0x3Fu);
    }
    if (extra == 1 && codePoint < 0x80) return false;
    if (extra == 2 && codePoint < 0x800) return false;
    if (extra == 3 && codePoint < 0x10000) return false;
    if (codePoint > 0x10FFFF) return false;
    if (codePoint >= 0xD800 && codePoint <= 0xDFFF) return false;
    index += 1 + static_cast<size_t>(extra);
  }
  return true;
}

/// fp_text_decoder::decode: copy validated UTF-8 through. Returns the byte count
/// (excluding NUL) or -1 when this host has no encoding that matches.
long decodeUtf8(void* /*user*/, const char* bytes, size_t length, char* out,
                size_t outCapacity) {
  if (bytes == nullptr) return -1;
  if (length == 0) return 0;
  if (!isValidUtf8(bytes, length)) return -1;
  if (out == nullptr) return static_cast<long>(length);
  if (outCapacity < length) {
    // The core calls back with a bigger buffer when the return exceeds the
    // capacity (see fp::host::decodeText).
    return static_cast<long>(length);
  }
  std::memcpy(out, bytes, length);
  return static_cast<long>(length);
}

}  // namespace

void installHostServices() {
  // The core treats a service as installed only when BOTH `user` and the
  // function pointer are non-null (fp::host::hasTextDecoder/decodeText), so the
  // null-user "no context needed" spelling would silently disable decoding.
  static int kServiceMarker = 0;
  fp_host_services services{};
  services.text_decoder.user = &kServiceMarker;
  services.text_decoder.decode = &decodeUtf8;
  // decoder / image_codec / http_client stay zeroed: see host_services.hpp.
  fp_core_set_host_services(&services);
}

}  // namespace devhost
