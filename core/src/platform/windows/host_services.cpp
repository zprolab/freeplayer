#include "host_services.hpp"

#include <winsock2.h>
#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <shlwapi.h>
#include <wincodec.h>
#include <winhttp.h>

#include <wrl/client.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <iterator>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "fp/core.h"
#include "win_util.hpp"

using Microsoft::WRL::ComPtr;

namespace fp {
namespace win {
namespace {

constexpr size_t kMaxHttpBody = 32u * 1024u * 1024u;

/// Media Foundation and WIC both need COM on the calling thread. The core calls
/// these from its worker pool (threads it owns), so initialise lazily and keep
/// the apartment for the thread's lifetime; a second call on an already
/// initialised thread returns S_FALSE / RPC_E_CHANGED_MODE, both harmless here.
void ensureCom() {
  const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  (void)hr;
}

// ── PCM decoder (Media Foundation) ──────────────────────────────────────────

/// One decode session. The ABI carries no per-session pointer, so this state is
/// a singleton: the core runs one loudness measurement at a time (its sweep is
/// sequential), and open() defensively releases a previous session.
struct MfDecoderState {
  std::mutex mutex;
  ComPtr<IMFSourceReader> reader;
  std::vector<float> pending;
  size_t pendingOffset = 0;
  uint32_t channels = 0;
  bool eof = false;
  bool open = false;
};

MfDecoderState& decoderState() {
  static MfDecoderState state;
  return state;
}

void ensureMediaFoundation() {
  static std::once_flag once;
  std::call_once(once, [] {
    const HRESULT hr = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
    if (FAILED(hr)) {
      std::fprintf(stderr, "[mf] MFStartup failed: 0x%08lx\n",
                   static_cast<unsigned long>(hr));
    }
  });
}

void releaseDecoder(MfDecoderState* state) {
  if (state->reader) state->reader.Reset();
  state->pending.clear();
  state->pendingOffset = 0;
  state->channels = 0;
  state->eof = false;
  state->open = false;
}

int mfOpen(void* user, const char* path, uint32_t* sampleRate, uint16_t* channels,
           double* durationSeconds) {
  auto* state = static_cast<MfDecoderState*>(user);
  if (state == nullptr || path == nullptr || *path == '\0') return 0;
  std::lock_guard<std::mutex> lock(state->mutex);
  releaseDecoder(state);
  ensureCom();
  ensureMediaFoundation();

  ComPtr<IMFAttributes> attributes;
  MFCreateAttributes(&attributes, 1);
  if (attributes) {
    // Decoding the file must not require the network stack.
    attributes->SetUINT32(MF_SOURCE_READER_DISABLE_DXVA, TRUE);
  }
  ComPtr<IMFSourceReader> reader;
  HRESULT hr = MFCreateSourceReaderFromURL(win::widen(path).c_str(), attributes.Get(),
                                           &reader);
  if (FAILED(hr) || !reader) return 0;

  reader->SetStreamSelection(static_cast<DWORD>(MF_SOURCE_READER_ALL_STREAMS), FALSE);
  reader->SetStreamSelection(static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM),
                             TRUE);

  ComPtr<IMFMediaType> native;
  hr = reader->GetNativeMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM),
                                  0, &native);
  if (FAILED(hr) || !native) return 0;
  UINT32 rate = 0;
  UINT32 channelCount = 0;
  native->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &rate);
  native->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &channelCount);
  if (rate == 0 || channelCount == 0) return 0;

  ComPtr<IMFMediaType> output;
  hr = MFCreateMediaType(&output);
  if (FAILED(hr) || !output) return 0;
  output->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
  output->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_Float);
  output->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, channelCount);
  output->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, rate);
  output->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 32);
  output->SetUINT32(MF_MT_AUDIO_BLOCK_ALIGNMENT, channelCount * 4);
  output->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, rate * channelCount * 4);
  hr = reader->SetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM),
                                   nullptr, output.Get());
  if (FAILED(hr)) {
    // The source refused float at the native rate. Media Foundation can convert
    // for almost every supported codec, so retry asking for float with the
    // stream's own attributes unconstrained and report what the reader actually
    // produced: the meter uses the returned rate, so a resampled stream stays
    // self-consistent.
    ComPtr<IMFMediaType> fallback;
    if (FAILED(MFCreateMediaType(&fallback)) || !fallback) return 0;
    fallback->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
    fallback->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_Float);
    if (FAILED(reader->SetCurrentMediaType(
            static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM), nullptr,
            fallback.Get()))) {
      return 0;
    }
    if (SUCCEEDED(reader->GetCurrentMediaType(
            static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM), &output)) &&
        output) {
      output->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &rate);
      output->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &channelCount);
    }
  }
  if (rate == 0 || channelCount == 0) return 0;

  double duration = 0.0;
  PROPVARIANT durationValue;
  PropVariantInit(&durationValue);
  if (SUCCEEDED(reader->GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE,
                                                 MF_PD_DURATION, &durationValue))) {
    if (durationValue.vt == VT_UI8) {
      duration = static_cast<double>(durationValue.uhVal.QuadPart) / 10000000.0;
    }
  }
  PropVariantClear(&durationValue);

  state->reader = std::move(reader);
  state->channels = channelCount;
  state->eof = false;
  state->open = true;
  if (sampleRate != nullptr) *sampleRate = rate;
  if (channels != nullptr) *channels = static_cast<uint16_t>(std::min<UINT32>(channelCount, 0xFFFFu));
  if (durationSeconds != nullptr) *durationSeconds = duration;
  return 1;
}

long mfRead(void* user, float* interleaved, uint32_t maxFrames) {
  auto* state = static_cast<MfDecoderState*>(user);
  if (state == nullptr || interleaved == nullptr || maxFrames == 0) return -1;
  std::lock_guard<std::mutex> lock(state->mutex);
  if (!state->open || !state->reader) return -1;
  const size_t channels = state->channels == 0 ? 1 : state->channels;
  const size_t wantedSamples = static_cast<size_t>(maxFrames) * channels;
  size_t written = 0;
  size_t emptyReads = 0;

  while (written < wantedSamples) {
    const size_t available = state->pending.size() - state->pendingOffset;
    if (available > 0) {
      const size_t take = std::min(available, wantedSamples - written);
      std::memcpy(interleaved + written, state->pending.data() + state->pendingOffset,
                  take * sizeof(float));
      state->pendingOffset += take;
      written += take;
      continue;
    }
    if (state->eof) break;
    state->pending.clear();
    state->pendingOffset = 0;

    DWORD streamFlags = 0;
    LONGLONG timestamp = 0;
    ComPtr<IMFSample> sample;
    const HRESULT hr = state->reader->ReadSample(
        static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM), 0, nullptr,
        &streamFlags, &timestamp, &sample);
    if (FAILED(hr)) return -1;
    if ((streamFlags & MF_SOURCE_READERF_ENDOFSTREAM) != 0) {
      state->eof = true;
      break;
    }
    if ((streamFlags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED) != 0) {
      // Keep going: the next samples are still float because we requested a
      // fixed output type; a mid-stream format change only shifts timestamps.
    }
    if (!sample) {
      // A gap (no data at this timestamp). Bound the number of consecutive
      // gaps so a broken source cannot pin this worker forever.
      if (++emptyReads > 256) return -1;
      continue;
    }
    emptyReads = 0;

    ComPtr<IMFMediaBuffer> buffer;
    if (FAILED(sample->ConvertToContiguousBuffer(&buffer)) || !buffer) return -1;
    BYTE* data = nullptr;
    DWORD length = 0;
    if (FAILED(buffer->Lock(&data, nullptr, &length)) || data == nullptr) return -1;
    const size_t floatCount = static_cast<size_t>(length / sizeof(float));
    if (floatCount > 0) {
      state->pending.assign(reinterpret_cast<float*>(data),
                            reinterpret_cast<float*>(data) + floatCount);
    }
    buffer->Unlock();
    if (floatCount == 0) continue;
  }

  if (written == 0) return 0;
  const size_t frames = written / channels;
  return static_cast<long>(frames);
}

void mfClose(void* user) {
  auto* state = static_cast<MfDecoderState*>(user);
  if (state == nullptr) return;
  std::lock_guard<std::mutex> lock(state->mutex);
  releaseDecoder(state);
}

// ── LRC text decoder (Win32 code page chain) ────────────────────────────────

long decodeText(void* /*user*/, const char* bytes, size_t length, char* out,
                size_t outCapacity) {
  if (bytes == nullptr) return -1;
  if (length == 0) return 0;
  struct EncodingStep {
    UINT codePage;
    DWORD flags;
  };
  // Same order the Swift host used: strict UTF-8, then the CJK chains.
  const EncodingStep steps[] = {
      {CP_UTF8, MB_ERR_INVALID_CHARS},
      {54936, MB_ERR_INVALID_CHARS},  // GB18030
      {932, MB_ERR_INVALID_CHARS},    // Shift_JIS
      {949, MB_ERR_INVALID_CHARS},    // EUC-KR
      {950, MB_ERR_INVALID_CHARS},    // Big5
  };
  for (const EncodingStep& step : steps) {
    const bool strictRequired = step.codePage == CP_UTF8 || step.codePage == 54936;
    int wideLength = MultiByteToWideChar(step.codePage, step.flags, bytes,
                                         static_cast<int>(length), nullptr, 0);
    if (wideLength <= 0 && step.flags != 0 && !strictRequired) {
      // Some legacy code pages reject MB_ERR_INVALID_CHARS on older Windows
      // builds; retry leniently rather than dropping the language entirely.
      // UTF-8 itself is never retried leniently: that would turn every invalid
      // byte into U+FFFD and silently steal the file from the GBK chain.
      wideLength = MultiByteToWideChar(step.codePage, 0, bytes,
                                       static_cast<int>(length), nullptr, 0);
    }
    if (wideLength <= 0) continue;
    std::wstring wide(static_cast<size_t>(wideLength), L'\0');
    if (MultiByteToWideChar(step.codePage, step.flags, bytes,
                            static_cast<int>(length), wide.data(),
                            wideLength) <= 0) {
      if (strictRequired) continue;
      if (MultiByteToWideChar(step.codePage, 0, bytes, static_cast<int>(length),
                              wide.data(), wideLength) <= 0) {
        continue;
      }
    }
    const int utf8Length = WideCharToMultiByte(CP_UTF8, 0, wide.data(), wideLength,
                                               nullptr, 0, nullptr, nullptr);
    if (utf8Length <= 0) continue;
    if (out == nullptr || outCapacity < static_cast<size_t>(utf8Length)) {
      return static_cast<long>(utf8Length);  // caller grows the buffer
    }
    WideCharToMultiByte(CP_UTF8, 0, wide.data(), wideLength, out, utf8Length,
                        nullptr, nullptr);
    return static_cast<long>(utf8Length);
  }
  return -1;
}

// ── Image codec (WIC) ───────────────────────────────────────────────────────

bool copyHGlobalToBytes(IStream* stream, std::string* out) {
  if (stream == nullptr || out == nullptr) return false;
  HGLOBAL memory = nullptr;
  if (FAILED(GetHGlobalFromStream(stream, &memory)) || memory == nullptr) return false;
  const SIZE_T size = GlobalSize(memory);
  if (size == 0 || size > 16u * 1024u * 1024u) return false;
  void* data = GlobalLock(memory);
  if (data == nullptr) return false;
  out->assign(static_cast<const char*>(data), size);
  GlobalUnlock(memory);
  return true;
}

bool wicEncodeJpeg(IWICImagingFactory* factory, IWICBitmapSource* source,
                   std::string* jpeg) {
  ComPtr<IWICBitmapEncoder> encoder;
  if (FAILED(factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder)) ||
      !encoder) {
    return false;
  }
  ComPtr<IStream> stream;
  if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)) || !stream) return false;
  if (FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache))) return false;

  ComPtr<IWICBitmapFrameEncode> frame;
  ComPtr<IPropertyBag2> options;
  if (FAILED(encoder->CreateNewFrame(&frame, &options)) || !frame) return false;
  if (options) {
    // IPropertyBag2::Write takes a PROPBAG2 descriptor array, not a name/value
    // pair. ImageQuality is the JPEG encoder's documented 0..1 option.
    PROPBAG2 property{};
    property.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
    VARIANT quality;
    VariantInit(&quality);
    quality.vt = VT_R4;
    quality.fltVal = 0.85f;
    options->Write(1, &property, &quality);
  }
  if (FAILED(frame->Initialize(options.Get()))) return false;

  UINT width = 0;
  UINT height = 0;
  if (FAILED(source->GetSize(&width, &height)) || width == 0 || height == 0) {
    return false;
  }
  if (FAILED(frame->SetSize(width, height))) return false;
  WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
  if (FAILED(frame->SetPixelFormat(&format))) return false;
  if (FAILED(frame->WriteSource(source, nullptr))) return false;
  if (FAILED(frame->Commit())) return false;
  if (FAILED(encoder->Commit())) return false;
  return copyHGlobalToBytes(stream.Get(), jpeg);
}

long imageToJpeg(void* /*user*/, const char* bytes, size_t length, char* out,
                 size_t outCapacity) {
  if (bytes == nullptr || length == 0) return -1;
  ensureCom();
  ComPtr<IStream> stream;
  stream.Attach(SHCreateMemStream(reinterpret_cast<const BYTE*>(bytes),
                                  static_cast<UINT>(length)));
  if (!stream) return -1;

  ComPtr<IWICImagingFactory> factory;
  if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                              IID_PPV_ARGS(&factory))) ||
      !factory) {
    return -1;
  }
  ComPtr<IWICBitmapDecoder> decoder;
  if (FAILED(factory->CreateDecoderFromStream(stream.Get(), nullptr,
                                              WICDecodeMetadataCacheOnDemand,
                                              &decoder)) ||
      !decoder) {
    return -1;
  }
  GUID container = {};
  if (FAILED(decoder->GetContainerFormat(&container))) return -1;

  const bool isJpeg = IsEqualGUID(container, GUID_ContainerFormatJpeg) != 0;
  const bool known = isJpeg || IsEqualGUID(container, GUID_ContainerFormatPng) ||
                     IsEqualGUID(container, GUID_ContainerFormatGif) ||
                     IsEqualGUID(container, GUID_ContainerFormatTiff) ||
                     IsEqualGUID(container, GUID_ContainerFormatBmp) ||
                     IsEqualGUID(container, GUID_ContainerFormatWebp);
  if (!known) return -1;

  std::string jpeg;
  if (isJpeg) {
    jpeg.assign(bytes, length);
  } else {
    ComPtr<IWICBitmapFrameDecode> frame;
    if (FAILED(decoder->GetFrame(0, &frame)) || !frame) return -1;
    ComPtr<IWICFormatConverter> converter;
    if (FAILED(factory->CreateFormatConverter(&converter)) || !converter) return -1;
    if (FAILED(converter->Initialize(frame.Get(), GUID_WICPixelFormat24bppBGR,
                                     WICBitmapDitherTypeNone, nullptr, 0.0,
                                     WICBitmapPaletteTypeCustom))) {
      return -1;
    }
    if (!wicEncodeJpeg(factory.Get(), converter.Get(), &jpeg)) return -1;
  }
  if (jpeg.empty()) return -1;
  if (out == nullptr || outCapacity < jpeg.size()) {
    return static_cast<long>(jpeg.size());  // caller sizes/grows its buffer
  }
  std::memcpy(out, jpeg.data(), jpeg.size());
  return static_cast<long>(jpeg.size());
}

// ── HTTP transport (WinHTTP) ────────────────────────────────────────────────

struct HttpCompletion {
  fp_http_done done = nullptr;
  void* context = nullptr;
  std::once_flag once;

  void finish(bool ok, int status, const std::string& body,
              const std::string& error) {
    std::call_once(once, [&] {
      if (done != nullptr) {
        done(context, ok ? 1 : 0, status, body.empty() ? nullptr : body.data(),
             body.size(), error.empty() ? nullptr : error.c_str());
      }
    });
  }
};

std::string lastWinHttpError(const char* what) {
  const DWORD code = GetLastError();
  wchar_t* buffer = nullptr;
  const DWORD length =
      FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
                         FORMAT_MESSAGE_IGNORE_INSERTS,
                     nullptr, code, 0,
                     reinterpret_cast<wchar_t*>(&buffer), 0, nullptr);
  std::wstring message;
  if (length != 0 && buffer != nullptr) message.assign(buffer, length);
  if (buffer != nullptr) LocalFree(buffer);
  while (!message.empty() && (message.back() == L'\r' || message.back() == L'\n')) {
    message.pop_back();
  }
  return std::string(what) + ": winhttp error " + std::to_string(code) +
         (message.empty() ? std::string() : ": " + win::narrow(message));
}

void httpGetWorker(const std::string& url, HttpCompletion* completion) {
  const std::wstring wideUrl = win::widen(url);
  URL_COMPONENTS components{};
  components.dwStructSize = sizeof(components);
  wchar_t scheme[16] = {0};
  wchar_t host[256] = {0};
  wchar_t path[4096] = {0};
  wchar_t extra[2048] = {0};
  components.lpszScheme = scheme;
  components.dwSchemeLength = static_cast<DWORD>(std::size(scheme));
  components.lpszHostName = host;
  components.dwHostNameLength = static_cast<DWORD>(std::size(host));
  components.lpszUrlPath = path;
  components.dwUrlPathLength = static_cast<DWORD>(std::size(path));
  components.lpszExtraInfo = extra;
  components.dwExtraInfoLength = static_cast<DWORD>(std::size(extra));
  if (!WinHttpCrackUrl(wideUrl.c_str(), static_cast<DWORD>(wideUrl.size()), 0,
                       &components)) {
    completion->finish(false, 0, std::string(), lastWinHttpError("WinHttpCrackUrl"));
    return;
  }

  // MusicBrainz and friends ask callers to identify the application *and* give
  // them a way to make contact, so the UA carries the project URL.
  const std::wstring userAgent =
      L"FreePlayer/" + win::widen(FP_CORE_VERSION) +
      L" (https://github.com/zprolab/freeplayer)";
  HINTERNET session = WinHttpOpen(
      userAgent.c_str(),
      WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME,
      WINHTTP_NO_PROXY_BYPASS, 0);
  if (session == nullptr) {
    completion->finish(false, 0, std::string(), lastWinHttpError("WinHttpOpen"));
    return;
  }
  WinHttpSetTimeouts(session, 15000, 15000, 20000, 30000);
  // The core's SSRF policy validated the original URL; a redirect would be a
  // second, unchecked hop, so refuse to follow any.
  DWORD redirectPolicy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
  WinHttpSetOption(session, WINHTTP_OPTION_REDIRECT_POLICY, &redirectPolicy,
                   sizeof(redirectPolicy));

  HINTERNET connection = WinHttpConnect(session, host, components.nPort, 0);
  if (connection == nullptr) {
    completion->finish(false, 0, std::string(), lastWinHttpError("WinHttpConnect"));
    WinHttpCloseHandle(session);
    return;
  }
  std::wstring target(path);
  target += extra;
  const DWORD flags = components.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0;
  HINTERNET request = WinHttpOpenRequest(connection, L"GET", target.c_str(), nullptr,
                                         WINHTTP_NO_REFERER,
                                         WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
  if (request == nullptr) {
    completion->finish(false, 0, std::string(), lastWinHttpError("WinHttpOpenRequest"));
    WinHttpCloseHandle(connection);
    WinHttpCloseHandle(session);
    return;
  }
  const BOOL sent = WinHttpSendRequest(request, WINHTTP_NO_ADDITIONAL_HEADERS, 0,
                                       WINHTTP_NO_REQUEST_DATA, 0, 0, 0);
  if (!sent || !WinHttpReceiveResponse(request, nullptr)) {
    completion->finish(false, 0, std::string(),
                       lastWinHttpError(sent ? "WinHttpReceiveResponse"
                                             : "WinHttpSendRequest"));
    WinHttpCloseHandle(request);
    WinHttpCloseHandle(connection);
    WinHttpCloseHandle(session);
    return;
  }

  DWORD status = 0;
  DWORD statusSize = sizeof(status);
  WinHttpQueryHeaders(request,
                      WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                      WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusSize,
                      WINHTTP_NO_HEADER_INDEX);

  std::string body;
  for (;;) {
    DWORD available = 0;
    if (!WinHttpQueryDataAvailable(request, &available)) {
      completion->finish(false, static_cast<int>(status), body,
                         lastWinHttpError("WinHttpQueryDataAvailable"));
      WinHttpCloseHandle(request);
      WinHttpCloseHandle(connection);
      WinHttpCloseHandle(session);
      return;
    }
    if (available == 0) break;
    if (body.size() + available > kMaxHttpBody) {
      completion->finish(false, static_cast<int>(status), std::string(),
                         "response too large");
      WinHttpCloseHandle(request);
      WinHttpCloseHandle(connection);
      WinHttpCloseHandle(session);
      return;
    }
    const size_t oldSize = body.size();
    body.resize(oldSize + available);
    DWORD read = 0;
    if (!WinHttpReadData(request, body.data() + oldSize, available, &read)) {
      completion->finish(false, static_cast<int>(status), std::string(),
                         lastWinHttpError("WinHttpReadData"));
      WinHttpCloseHandle(request);
      WinHttpCloseHandle(connection);
      WinHttpCloseHandle(session);
      return;
    }
    body.resize(oldSize + read);
  }

  WinHttpCloseHandle(request);
  WinHttpCloseHandle(connection);
  WinHttpCloseHandle(session);
  const bool ok = status >= 200 && status < 300;
  completion->finish(ok, static_cast<int>(status), body, std::string());
}

void httpGet(void* /*user*/, const char* url, fp_http_done done, void* context) {
  if (url == nullptr) {
    if (done != nullptr) done(context, 0, 0, nullptr, 0, "invalid url");
    return;
  }
  const std::string requestUrl(url);
  ensureCom();
  // The completion may run synchronously or later from any thread; the core
  // copies what it needs. A dedicated thread keeps a slow server from blocking
  // the core worker that is waiting for this one call.
  std::thread([requestUrl, done, context] {
    auto* completion = new HttpCompletion();
    completion->done = done;
    completion->context = context;
    httpGetWorker(requestUrl, completion);
    delete completion;
  }).detach();
}

}  // namespace

void InstallHostServices() {
  // Non-null `user` is the ABI's "installed" flag; the statics live forever.
  static int marker = 0;
  MfDecoderState& decoder = decoderState();
  fp_host_services services{};
  services.decoder.user = &decoder;
  services.decoder.open = &mfOpen;
  services.decoder.read = &mfRead;
  services.decoder.close = &mfClose;
  services.text_decoder.user = &marker;
  services.text_decoder.decode = &decodeText;
  services.image_codec.user = &marker;
  services.image_codec.to_jpeg = &imageToJpeg;
  services.http_client.user = &marker;
  services.http_client.get = &httpGet;
  fp_core_set_host_services(&services);
}

}  // namespace win
}  // namespace fp
