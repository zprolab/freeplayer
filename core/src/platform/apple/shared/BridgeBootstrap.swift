// FreePlayer shell — bridge composition root.
//
// The bridge is assembled from exactly two layers: the host's platform methods
// (dialogs, tray, media keys, window management) and the core-owned
// data/business methods. There is no third Swift business layer any more — that
// code now lives in core/ and is shared with every platform.
//
// `BridgeHandler` resolves a call against the core first (`fp_core_has_method`),
// so a method the core owns always wins over a host implementation with the
// same name, then falls back to the platform table captured at construction.

import Foundation

enum BridgeBootstrap {
    /// A fresh transport handler for one WKWebView (their message handlers are
    /// per-controller, so the Equalizer and onboarding windows need their own)
    /// sharing the platform method table.
    static func makeHandler() -> BridgeHandler {
        BridgeHandler(platformHandlers: AppContext.shared.platformBridge?.handlers() ?? [:])
    }

    /// The app-wide handler for the main window; idempotent.
    @discardableResult
    static func install() -> BridgeHandler {
        if let existing = AppContext.shared.bridgeHandler { return existing }
        let handler = makeHandler()
        AppContext.shared.bridgeHandler = handler
        return handler
    }
}
