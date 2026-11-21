// FreePlayer — iPad web container. Sets up the WKWebView (scheme handlers,
// bridge injection) exactly like the macOS shell, loads the bundled React
// assets from <bundle>/web via app://, and wires the iPad platform bridge.

import UIKit
import WebKit
import AVFoundation
import os

private let log = Logger(subsystem: "com.zprolab.FreePlayer", category: "web")

final class WebViewController: UIViewController, WKNavigationDelegate {

    private var webView: WKWebView!

    /// P4: Diagnostics only in DEBUG builds to avoid writing to disk in release.
    private func diag(_ msg: String) {
        DebugLog.file(msg, to: "diag.log")
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        Host.viewController = self
        AppContext.shared.platformBridge = IPadPlatformBridge()
        // Re-grant security-scoped access to folders picked in previous
        // sessions and re-register them as trusted scan roots.
        IPadPlatformBridge.restorePickedFolders()
        diag("viewDidLoad: platform bridge wired")

        // Background audio: allow the webview to play without user action and
        // keep audio alive while the app is in the background (Info.plist
        // declares UIBackgroundModes=audio).
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
        try? AVAudioSession.sharedInstance().setActive(true)

        // A phone call, Siri or another app taking the audio session silences
        // the WebView while the page keeps "playing"; after the interruption the
        // Web Audio context can stay suspended (and the element routed into it
        // stays inaudible). Tell the renderer when the session comes back and
        // when the output route changes, so its watchdog does not have to wait.
        let session = AVAudioSession.sharedInstance()
        NotificationCenter.default.addObserver(
            self, selector: #selector(audioSessionInterruption(_:)),
            name: AVAudioSession.interruptionNotification, object: session)
        NotificationCenter.default.addObserver(
            self, selector: #selector(audioSessionRouteChange(_:)),
            name: AVAudioSession.routeChangeNotification, object: session)

        let config = WKWebViewConfiguration()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        // app:// + media:// served from the single source of truth
        let scheme = SchemeHandler()
        AppContext.shared.schemeHandler = scheme
        config.setURLSchemeHandler(scheme, forURLScheme: "media")
        config.setURLSchemeHandler(scheme, forURLScheme: "fpapp")
        let bridge = BridgeHandler()
        config.userContentController.add(bridge, name: "freeplayer")
        config.userContentController.addUserScript(
            WKUserScript(source: BridgeScript.source,
                         injectionTime: .atDocumentStart,
                         forMainFrameOnly: true))

        webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.navigationDelegate = self
        view.addSubview(webView)
        // The renderer owns safe-area spacing (including iPhone's home
        // indicator). Prevent UIKit from applying a second inset.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.delaysContentTouches = false
        // Register with AppContext: BridgeHandler.isAppWebView() rejects every
        // message from a webview that is not one of ours, and the macOS shell
        // assigns this in its AppDelegate — without it all bridge calls from
        // the page (isSetup/getSetting/getTracks/…) hang forever.
        AppContext.shared.webView = webView

        // Open the SQLite database first (macOS does this in AppDelegate.applicationDidFinishLaunching).
        if !Database.isOpen {
            let opened = Database.open(Database.defaultDbPath())
            diag("Database.open(\(Database.defaultDbPath())) -> \(opened)")
        }
        
        // Library location is fixed on iOS (in-sandbox) — make it exists and
        // is recorded, so isSetup/import work even before any folder is picked.
        // P: Must set library_dir BEFORE opening tracks DB so it goes in the right place.
        let lib = IPadPlatformBridge.ensureLibraryDir()
        diag("library_dir=\(lib)")
        
        // P: Open tracks database in library root (after library_dir is set)
        if Database.tracksDbPath() == nil {
            Database.openTracksDb(Database.defaultTracksDbPath())
        }
        // P: carry pre-split library data (tracks/playlists/history) into tracks.db
        Database.migrateToSplitDb()

        // Bundled web assets: Xcode packs dist/ as a folder reference, so it
        // lands at <bundle>/dist (the macOS bundle calls it "web"). Accept both.
        let candidates = ["web", "dist"]
            .compactMap { Bundle.main.resourceURL?.appendingPathComponent($0) }
        if let webRoot = candidates.first(where: { FileManager.default.fileExists(atPath: $0.path) }) {
            AppContext.shared.webRoot = webRoot.path
            AppContext.shared.mainLoadURL = URL(string: "fpapp://localhost/index.html")!
            diag("loading webRoot=\(webRoot.path) url=\(AppContext.shared.mainLoadURL!.absoluteString)")
            webView.load(URLRequest(url: AppContext.shared.mainLoadURL!))
        } else {
            diag("web assets NOT FOUND; candidates=\(candidates.map { $0.path }.joined(separator: ","))")
        }
    }

    // MARK: - WKNavigationDelegate

    // S1 (iOS parity): macOS installs NavGate, but this controller is its own
    // navigationDelegate and had no policy method — WKWebView's default .allow
    // let any script (or a future XSS) navigate the main frame to an attacker
    // page while the freeplayer bridge user script + handler stayed attached,
    // handing it the full native surface. Only the bundled fpapp:// UI (or the
    // dev origin for non-bundled builds) may be the main frame.
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let frame = navigationAction.targetFrame else {
            decisionHandler(.cancel); return
        }
        guard frame.isMainFrame else {
            decisionHandler(.allow); return
        }
        if NavGate.allowsMainFrame(navigationAction.request.url) {
            decisionHandler(.allow); return
        }
        diag("blocked main-frame navigation to \(navigationAction.request.url?.absoluteString ?? "?")")
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        diag("didFinish: \(webView.url?.absoluteString ?? "?")")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        diag("didFail: \(webView.url?.absoluteString ?? "?") error=\(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        diag("didFailProvisional: \(error.localizedDescription) url=\(webView.url?.absoluteString ?? "?")")
    }

    // MARK: - Audio session

    @objc private func audioSessionInterruption(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        guard type == .ended else { return }
        // The session must be active again before the page can render audio.
        try? AVAudioSession.sharedInstance().setActive(true)
        resumeWebAudio(reason: "interruption-ended")
    }

    @objc private func audioSessionRouteChange(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
        switch reason {
        case .oldDeviceUnavailable, .newDeviceAvailable, .override:
            // An output-route change rebinds the audio session; the page's
            // existing graph can stay bound to the old route, so force a rebuild.
            resumeWebAudio(reason: "route-change", force: true)
        default:
            break
        }
    }

    private func resumeWebAudio(reason: String, force: Bool = false) {
        // AVAudioSession notifications do not arrive on the main queue, and
        // evaluateJavaScript is main-thread only.
        let js = "window.__freeplayerAudioRecovery && "
            + "window.__freeplayerAudioRecovery('\(reason)', \(force ? "true" : "false"));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js)
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        // stop media playback when leaving the container
        webView?.evaluateJavaScript("document.querySelectorAll('audio,video').forEach(a => a.pause())")
    }
}
