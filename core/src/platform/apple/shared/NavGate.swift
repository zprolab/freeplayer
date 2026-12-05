// FreePlayer shell — navigation lockdown (S1).
// The bridge user script is injected on every main-frame load and the bridge
// stays registered across navigations, so a renderer redirect to any https://
// page would hand the attacker the whole window.freeplayer surface.
//
// The policy itself is portable and lives in the core
// (`fp_core_navigation_allowed`): main-frame navigations may only target the
// bundled UI scheme (`app` on macOS, `fpapp` on iOS) or, in dev binaries, the
// same origin the shell was configured to load. This class is only the
// WKNavigationDelegate plus the small marshalling of that decision.

import Foundation
import WebKit
import FPCore

final class NavGate: NSObject, WKNavigationDelegate {

    /// The single policy both transports share: a main-frame navigation is
    /// allowed only to the bundled UI or, for dev binaries, the origin the
    /// shell was configured to load. Anything else (https://…, file://…,
    /// data:…) is a bridge-hijack vector and is blocked.
    static func allowsMainFrame(_ url: URL?) -> Bool {
        guard let url else { return false }
        // A bundled .app is production; a bare CMake binary / simulator dev
        // build keeps the configured dev origin reachable.
        let bundled = Bundle.main.bundlePath.hasSuffix(".app")
        let main = AppContext.shared.mainLoadURL?.absoluteString ?? ""
        return url.absoluteString.withCString { target in
            main.withCString { mainURL in
                UIScheme.current.withCString { schemes in
                    fp_core_navigation_allowed(target, mainURL, schemes,
                                               bundled ? 1 : 0) != 0
                }
            }
        }
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        // New-window requests (target=_blank / window.open): never open them
        guard let frame = navigationAction.targetFrame else {
            decisionHandler(.cancel); return
        }
        // Subframes get no bridge (S2) — their navigations are harmless
        guard frame.isMainFrame else {
            decisionHandler(.allow); return
        }
        let url = navigationAction.request.url
        if NavGate.allowsMainFrame(url) {
            decisionHandler(.allow)
            return
        }
        NSLog("[shell] blocked main-frame navigation to %@", url?.absoluteString ?? "?")
        decisionHandler(.cancel)
    }
}
