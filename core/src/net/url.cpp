// FreePlayer core — URL parsing and the SSRF address policy.
//
// Port of HttpClient.urlAllowed() / ipv4IsBlocked() in
// shell/Sources/Bridge/HttpClient.swift:20-104 (S6). The Swift version handed
// the host name to getaddrinfo() and rejected the URL unless EVERY returned
// address was public; this file keeps that rule and adds the parser the C ABI
// needs (Swift got URL parsing from Foundation, the core cannot).
//
// The address table is the Swift one:
//   0.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16, 10.0.0.0/8, 172.16.0.0/12,
//   192.168.0.0/16, 224.0.0.0/4, and for IPv6 ::, ::1, fe80::/10, ff00::/8,
//   fc00::/7, plus ::ffff:a.b.c.d checked against the IPv4 list.
// One documented tightening: the Swift code tested `v == 0` although its own
// comment said 0.0.0.0/8; the whole /8 is refused here.

#include "fp/net.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

#include "fp/platform.hpp"

namespace fp {
namespace net {
namespace {

using Ipv6 = std::array<std::uint8_t, 16>;

std::string lowerAscii(const std::string& text) {
  std::string out = text;
  for (char& c : out) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return out;
}

bool endsWith(const std::string& text, const std::string& suffix) {
  return text.size() >= suffix.size() &&
         text.compare(text.size() - suffix.size(), suffix.size(), suffix) == 0;
}

bool isDigit(char c) { return c >= '0' && c <= '9'; }

int hexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

/// Strict dotted-quad: four decimal octets 0..255, no leading zeros (inet_ntop
/// and InetNtopW never print them, so any other spelling is not an address the
/// resolver produced and is refused).
bool parseIpv4(const std::string& text, std::array<std::uint8_t, 4>* out) {
  std::array<std::uint8_t, 4> bytes{};
  std::size_t index = 0;
  std::size_t start = 0;
  while (true) {
    const std::size_t dot = text.find('.', start);
    const std::string part =
        text.substr(start, dot == std::string::npos ? std::string::npos : dot - start);
    if (part.empty() || part.size() > 3) return false;
    if (part.size() > 1 && part[0] == '0') return false;
    unsigned value = 0;
    for (char c : part) {
      if (!isDigit(c)) return false;
      value = value * 10 + static_cast<unsigned>(c - '0');
    }
    if (value > 255 || index >= 4) return false;
    bytes[index++] = static_cast<std::uint8_t>(value);
    if (dot == std::string::npos) break;
    start = dot + 1;
  }
  if (index != 4) return false;
  *out = bytes;
  return true;
}

/// Parse one colon-separated run of IPv6 groups. `allowTrailingV4` lets the last
/// token be an embedded dotted quad ("::ffff:127.0.0.1"), which consumes two
/// 16-bit groups.
bool parseIpv6Run(const std::string& run, bool allowTrailingV4,
                  std::vector<std::uint16_t>* groups) {
  groups->clear();
  if (run.empty()) return true;
  std::size_t start = 0;
  while (true) {
    const std::size_t colon = run.find(':', start);
    const std::string token =
        run.substr(start, colon == std::string::npos ? std::string::npos : colon - start);
    if (token.empty()) return false;  // "::" is handled by the caller
    if (token.find('.') != std::string::npos) {
      if (!allowTrailingV4 || colon != std::string::npos) return false;
      std::array<std::uint8_t, 4> v4{};
      if (!parseIpv4(token, &v4)) return false;
      groups->push_back(static_cast<std::uint16_t>((v4[0] << 8) | v4[1]));
      groups->push_back(static_cast<std::uint16_t>((v4[2] << 8) | v4[3]));
    } else {
      if (token.size() > 4) return false;
      unsigned value = 0;
      for (char c : token) {
        const int digit = hexValue(c);
        if (digit < 0) return false;
        value = value * 16 + static_cast<unsigned>(digit);
      }
      groups->push_back(static_cast<std::uint16_t>(value));
    }
    if (colon == std::string::npos) break;
    start = colon + 1;
  }
  return true;
}

/// Parse the IPv6 text forms inet_ntop produces: full or "::"-compressed
/// groups, optionally ending in an embedded IPv4 dotted quad.
bool parseIpv6(const std::string& text, Ipv6* out) {
  if (text.empty() || text.size() > 45) return false;
  const std::size_t compressed = text.find("::");
  if (compressed != std::string::npos && text.find("::", compressed + 1) != std::string::npos) {
    return false;  // only one "::" is legal
  }

  Ipv6 bytes{};
  if (compressed == std::string::npos) {
    std::vector<std::uint16_t> groups;
    if (!parseIpv6Run(text, true, &groups) || groups.size() != 8) return false;
    for (std::size_t i = 0; i < 8; ++i) {
      bytes[i * 2] = static_cast<std::uint8_t>(groups[i] >> 8);
      bytes[i * 2 + 1] = static_cast<std::uint8_t>(groups[i] & 0xFF);
    }
  } else {
    const std::string left = text.substr(0, compressed);
    const std::string right = text.substr(compressed + 2);
    std::vector<std::uint16_t> head;
    std::vector<std::uint16_t> tail;
    if (!parseIpv6Run(left, false, &head)) return false;
    if (!parseIpv6Run(right, true, &tail)) return false;
    // "::" must stand for at least one zero group.
    if (head.size() + tail.size() > 7) return false;
    std::size_t index = 0;
    for (std::uint16_t group : head) {
      bytes[index * 2] = static_cast<std::uint8_t>(group >> 8);
      bytes[index * 2 + 1] = static_cast<std::uint8_t>(group & 0xFF);
      ++index;
    }
    index = 8 - tail.size();
    for (std::uint16_t group : tail) {
      bytes[index * 2] = static_cast<std::uint8_t>(group >> 8);
      bytes[index * 2 + 1] = static_cast<std::uint8_t>(group & 0xFF);
      ++index;
    }
  }
  *out = bytes;
  return true;
}

/// The shared IPv4 block list (HttpClient.swift:28-38). 0.0.0.0/8 covers the
/// Swift `v == 0` case documented as 0.0.0.0/8.
bool ipv4IsBlocked(const std::uint8_t* bytes) {
  const std::uint32_t value = (static_cast<std::uint32_t>(bytes[0]) << 24) |
                              (static_cast<std::uint32_t>(bytes[1]) << 16) |
                              (static_cast<std::uint32_t>(bytes[2]) << 8) |
                              static_cast<std::uint32_t>(bytes[3]);
  return (value >> 24) == 0        // 0.0.0.0/8
         || (value >> 24) == 127   // loopback
         || (value >> 16) == 0xA9FE  // 169.254.0.0/16 link-local
         || (value >> 24) == 10    // 10.0.0.0/8
         || (value >> 20) == 0xAC1  // 172.16.0.0/12
         || (value >> 16) == 0xC0A8  // 192.168.0.0/16
         || (value >> 28) == 0xE;  // 224.0.0.0/4 multicast
}

/// HttpClient.swift:52-96: unspecified, loopback, link-local (fe80::/10),
/// multicast (ff00::/8), unique-local (fc00::/7) and IPv4-mapped addresses
/// classified by the IPv4 table.
bool ipv6IsBlocked(const Ipv6& bytes) {
  bool allZero = true;
  for (std::uint8_t byte : bytes) {
    if (byte != 0) {
      allZero = false;
      break;
    }
  }
  const bool loopback = bytes[15] == 1;
  bool loopbackPrefix = true;
  for (std::size_t i = 0; i < 15; ++i) {
    if (bytes[i] != 0) {
      loopbackPrefix = false;
      break;
    }
  }
  const bool linkLocal = bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80;
  const bool multicast = bytes[0] == 0xFF;
  const bool uniqueLocal = (bytes[0] & 0xFE) == 0xFC;
  bool mappedPrefix = true;
  for (std::size_t i = 0; i < 10; ++i) {
    if (bytes[i] != 0) {
      mappedPrefix = false;
      break;
    }
  }
  const bool v4Mapped =
      mappedPrefix && bytes[10] == 0xFF && bytes[11] == 0xFF;
  const bool mappedBlocked = v4Mapped && ipv4IsBlocked(&bytes[12]);
  return allZero || (loopback && loopbackPrefix) || linkLocal || multicast ||
         uniqueLocal || mappedBlocked;
}

/// Host-name characters this client accepts: letters, digits, '-', '.', '_'
/// and '~'. Anything else (percent-encoding, spaces, non-ASCII, wildcards) is
/// not something a real plugin endpoint needs and not something the resolver
/// agrees on across platforms.
bool isPlainHostName(const std::string& host) {
  if (host.empty()) return false;
  for (char c : host) {
    const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                    (c >= '0' && c <= '9') || c == '-' || c == '.' ||
                    c == '_' || c == '~';
    if (!ok) return false;
  }
  return true;
}

bool validPort(const std::string& port) {
  if (port.empty()) return true;  // "http://host:/" leaves the default port
  if (port.size() > 5) return false;
  unsigned value = 0;
  for (char c : port) {
    if (!isDigit(c)) return false;
    value = value * 10 + static_cast<unsigned>(c - '0');
  }
  return value >= 1 && value <= 65535;
}

}  // namespace

bool parseUrl(const std::string& text, Url* out) {
  if (out == nullptr || text.empty()) return false;
  // Foundation's URL(string:) rejected spaces/controls and required
  // percent-encoding for non-ASCII; keeping the same rule means a URL the
  // policy cannot reason about is never handed to the transport.
  for (char c : text) {
    const unsigned char byte = static_cast<unsigned char>(c);
    if (byte <= 0x20 || byte >= 0x7F) return false;
  }

  const std::size_t schemeEnd = text.find("://");
  if (schemeEnd == std::string::npos || schemeEnd == 0) return false;
  const std::string scheme = lowerAscii(text.substr(0, schemeEnd));
  for (std::size_t i = 0; i < scheme.size(); ++i) {
    const char c = scheme[i];
    const bool alpha = c >= 'a' && c <= 'z';
    if (i == 0 && !alpha) return false;
    if (!alpha && !(c >= '0' && c <= '9') && c != '+' && c != '-' && c != '.') {
      return false;
    }
  }
  // The policy only ever transports http and https (HttpClient.swift's client
  // is https-only; the portable core keeps http for local development
  // endpoints but runs both through the same SSRF table).
  if (scheme != "http" && scheme != "https") return false;

  const std::string remainder = text.substr(schemeEnd + 3);
  const std::size_t authorityEnd = remainder.find_first_of("/?#");
  std::string authority =
      remainder.substr(0, authorityEnd == std::string::npos ? std::string::npos
                                                            : authorityEnd);
  std::string target;
  if (authorityEnd == std::string::npos) {
    target = "/";
  } else {
    target = remainder.substr(authorityEnd);
    if (target.empty() || target[0] == '?' || target[0] == '#') target = "/" + target;
  }
  if (authority.empty()) return false;

  // Strip userinfo ("user:pass@host") the way Foundation's url.host did.
  const std::size_t at = authority.find_last_of('@');
  if (at != std::string::npos) authority = authority.substr(at + 1);
  if (authority.empty()) return false;

  std::string host;
  std::string port;
  if (authority.front() == '[') {
    const std::size_t close = authority.find(']');
    if (close == std::string::npos || close == 1) return false;
    host = authority.substr(1, close - 1);
    const std::string rest = authority.substr(close + 1);
    if (!rest.empty()) {
      if (rest.front() != ':') return false;
      port = rest.substr(1);
    }
    // Validate the literal shape now: parseIpv6() is also what
    // isBlockedAddress() will run on the resolver's output.
    Ipv6 literal{};
    if (!parseIpv6(host, &literal)) return false;
  } else {
    const std::size_t colon = authority.find(':');
    if (colon != std::string::npos) {
      // A second colon without brackets is an unbracketed IPv6 literal, which
      // this client does not accept (Foundation rejected it too).
      if (authority.find(':', colon + 1) != std::string::npos) return false;
      host = authority.substr(0, colon);
      port = authority.substr(colon + 1);
    } else {
      host = authority;
    }
    if (!isPlainHostName(host)) return false;
  }
  if (!validPort(port)) return false;

  Url parsed;
  parsed.scheme = scheme;
  parsed.host = lowerAscii(host);
  parsed.port = port;
  parsed.target = target;
  *out = std::move(parsed);
  return true;
}

bool isBlockedAddress(const std::string& address) {
  std::array<std::uint8_t, 4> v4{};
  if (parseIpv4(address, &v4)) return ipv4IsBlocked(v4.data());
  Ipv6 v6{};
  if (parseIpv6(address, &v6)) return ipv6IsBlocked(v6);
  // An address the policy cannot classify is refused, not trusted.
  return true;
}

bool hostAllowed(const std::string& host) {
  if (host.empty()) return false;
  const std::string name = lowerAscii(host);
  // Names that are loopback/local by definition: getaddrinfo would resolve
  // localhost to 127.0.0.1/::1 (caught below anyway), but refusing them by name
  // also covers hosts whose resolver is configured differently. ".local" is
  // mDNS (the local link) and never a valid target for this client.
  if (name == "localhost" || endsWith(name, ".localhost") || endsWith(name, ".local")) {
    return false;
  }
  std::vector<std::string> addresses;
  if (!platform::resolveHost(name, &addresses)) return false;
  if (addresses.empty()) return false;
  for (const std::string& address : addresses) {
    if (isBlockedAddress(address)) return false;
  }
  return true;
}

bool urlAllowed(const Url& url) {
  const std::string scheme = lowerAscii(url.scheme);
  if (scheme != "http" && scheme != "https") return false;
  return hostAllowed(url.host);
}

}  // namespace net
}  // namespace fp
