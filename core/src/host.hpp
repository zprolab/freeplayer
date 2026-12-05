// FreePlayer core — host-provided platform services (internal API).
//
// The C structs live in fp/core.h because the Swift/Win32 host owns them. This
// header is the C++ face: accessors that report whether a service is installed,
// plus thin wrappers that adapt the C callbacks to the interfaces the portable
// modules consume (PcmSource, text decode, image transcode, async HTTP).
#pragma once

#include <cstdint>
#include <functional>
#include <string>

#include "fp/core.h"

namespace fp {
namespace host {

/// Install/replace the host service tables (see fp_core_set_host_services).
void install(const fp_host_services* services);

/// True when the host installed that service (and it has a non-null entry).
bool hasDecoder();
bool hasTextDecoder();
bool hasImageCodec();
bool hasHttpClient();

/// Copy of the installed tables (zeroed when absent).
fp_decoder decoder();
fp_text_decoder textDecoder();
fp_image_codec imageCodec();
fp_http_client httpClient();

/// Decode `bytes` to UTF-8 with the host's encoding chain. Returns false when
/// no decoder is installed or the host rejects the bytes.
bool decodeText(const std::string& bytes, std::string* utf8);

/// Validate + re-encode an image as JPEG. Returns false when unsupported.
bool imageToJpeg(const std::string& bytes, std::string* jpeg);

/// Run one HTTP GET through the host transport. `done` is called exactly once,
/// possibly on another thread before this function returns.
void httpGet(const std::string& url,
             std::function<void(bool ok, int status, std::string body,
                                std::string error)> done);

}  // namespace host
}  // namespace fp
