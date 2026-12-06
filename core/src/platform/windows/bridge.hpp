// FreePlayer Windows host — bridge dispatcher.
//
// Exactly the same routing rule the Apple hosts use: a method the portable core
// advertises (`fp_core_has_method`) is encoded as the positional JSON array and
// handed to `fp_core_invoke`; only platform-only methods (pickers, tray, login
// item, windows) are implemented here. Unknown methods reject with
// `not implemented: <method>`, matching BridgeHandler.swift so the renderer sees
// one error vocabulary on every platform.
#pragma once

#include <memory>
#include <string>

namespace fp {
namespace win {

struct WebViewState;
class WebViewWindow;

/// One decoded `{id, method, args}` message from window.chrome.webview.
void HandleBridgeMessage(const std::shared_ptr<WebViewState>& target,
                         const std::string& json);

/// Installs the core -> renderer event sink (EQ sync, track-changed, media keys).
void InstallCoreEventSink();

}  // namespace win
}  // namespace fp
