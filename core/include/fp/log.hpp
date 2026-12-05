// FreePlayer core — file diagnostics.
//
// The Swift shell used DebugLog for the same purpose (UI/DebugLog.swift). The
// core cannot depend on the UI, so it carries a tiny thread-safe file logger;
// the host points it at the platform log directory during fp_core_start.
#pragma once

#include <string>

namespace fp {
namespace log {

/// Enable/disable and redirect. Passing an empty path disables file output.
void setFile(const std::string& path);
void setVerbose(bool verbose);
bool enabled();

/// One line: "<iso-ish timestamp> [tag] message". Never throws.
void line(const std::string& tag, const std::string& message);

}  // namespace log
}  // namespace fp
