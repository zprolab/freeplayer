// FreePlayer — XCTest unit tests for the bridge dispatch layer.
//
// The webview transport itself is covered by the UI tests; here we exercise the
// WebKit-free rules that decide where a call goes and how its promise settles:
// platform-handler invocation, the one-shot call lifecycle, unknown-method
// rejection, core-owned method delegation (`fp_core_has_method`) and the reply
// JSON serialization (non-finite numbers must become null, bools stay bool).
//
// There is deliberately no registry test any more: the Swift method registry was
// deleted, and the core advertises its own surface.

import XCTest
@testable import FreePlayer

final class BridgeDispatchTests: XCTestCase {

    private func makeHandler() -> BridgeHandler {
        BridgeHandler(platformHandlers: IPadPlatformBridge().handlers())
    }

    private func makeCall(_ method: String, id: NSNumber = 1, args: [Any] = [],
                          reply: @escaping (Any?) -> Void = { _ in },
                          reject: @escaping (String?) -> Void = { _ in }) -> BridgeCall {
        BridgeCall(id: id, method: method, args: args, reply: reply, reject: reject)
    }

    // MARK: - platform layer

    func testPlatformHandlerInvocation() {
        let handler = makeHandler()
        var result: Any?
        var rejected: String?
        handler.route(makeCall("getPlatform",
                               reply: { result = $0 },
                               reject: { rejected = $0 }))
        XCTAssertNil(rejected)
        XCTAssertEqual(result as? String, "ios")
    }

    func testPlatformTableIsExactlyTheNativeSurface() {
        // The 13 methods that genuinely need native code. Everything else is
        // owned by the core and resolved dynamically.
        let expected: Set<String> = [
            "getPlatform", "__dragStart", "openEqWindow", "finishOnboarding",
            "setAppearance", "resetDatabase", "sendPlaybackState",
            "getLoginItemSettings", "setLoginItemSettings", "openPluginsDir",
            "importDialog", "selectLibraryDir", "uploadLrc",
        ]
        XCTAssertEqual(Set(IPadPlatformBridge().handlers().keys), expected)
    }

    func testPlatformHandlerReplyIsOneShot() {
        let handler = makeHandler()
        var replies: [Any] = []
        let call = makeCall("getPlatform", reply: { replies.append($0 ?? NSNull()) })
        handler.route(call)
        // A late second settlement (background task, picker callback) is ignored.
        call.reply("late")
        call.reject("late")
        XCTAssertEqual(replies.count, 1)
        XCTAssertEqual(replies.first as? String, "ios")
    }

    func testAsyncReplySettlesOnce() {
        let exp = expectation(description: "async reply")
        var replies: [Any] = []
        let call = makeCall("async", reply: {
            replies.append($0 ?? NSNull())
            exp.fulfill()
        })
        DispatchQueue.global().async {
            call.reply("later")
            call.reject("ignored")
        }
        wait(for: [exp], timeout: 2)
        XCTAssertEqual(replies.count, 1)
        XCTAssertEqual(replies.first as? String, "later")
    }

    // MARK: - dispatch rules

    func testUnknownMethodRejectsWithNotImplemented() {
        let handler = makeHandler()
        var rejected: String?
        handler.route(makeCall("definitelyNotAMethod",
                               reply: { _ in XCTFail("unexpected reply") },
                               reject: { rejected = $0 }))
        XCTAssertEqual(rejected, "not implemented: definitelyNotAMethod")
    }

    func testCoreOwnedMethodDelegatesToTheCore() {
        // The test host starts the core in its bootstrap; starting it again is a
        // no-op and also lets this file run against a headless test bundle.
        XCTAssertTrue(CoreBridge.start(platformId: "ios", libraryDir: nil,
                                       allowedImportModes: ["copy"]))
        XCTAssertTrue(CoreBridge.hasMethod("getSetting"),
                      "the C++ core must own getSetting; the host has no fallback")
        let exp = expectation(description: "core reply")
        var replied = false
        var rejected: String?
        makeHandler().route(makeCall("getSetting", args: ["library_dir"],
                                     reply: { _ in replied = true; exp.fulfill() },
                                     reject: { rejected = $0; exp.fulfill() }))
        wait(for: [exp], timeout: 5)
        XCTAssertTrue(replied, "core delegation must settle the call, not reject")
        XCTAssertNil(rejected)
    }

    func testCoreMethodWinsOverPlatformTable() {
        XCTAssertTrue(CoreBridge.start(platformId: "ios", libraryDir: nil,
                                       allowedImportModes: ["copy"]))
        // Same name in both layers: the core wins, as it did when the core was
        // registered last over the platform table.
        let handler = BridgeHandler(platformHandlers: [
            "getSetting": { $0.reply("platform") },
        ])
        let exp = expectation(description: "core reply")
        var value: Any?
        handler.route(makeCall("getSetting", args: ["library_dir"],
                               reply: { value = $0; exp.fulfill() },
                               reject: { _ in exp.fulfill() }))
        wait(for: [exp], timeout: 5)
        XCTAssertNotEqual(value as? String, "platform")
    }

    // MARK: - reply serialization

    func testNonFiniteNumbersSerializeAsNull() {
        XCTAssertEqual(BridgeHandler.replyJSON(Double.nan), "null")
        XCTAssertEqual(BridgeHandler.replyJSON(Double.infinity), "null")
        XCTAssertEqual(BridgeHandler.replyJSON(-Double.infinity), "null")
        XCTAssertEqual(BridgeHandler.replyJSON(["gain": Double.nan]),
                       "{\"gain\":null}")
        XCTAssertEqual(BridgeHandler.replyJSON([1.0, Double.infinity]), "[1,null]")
    }

    func testBoolAndPlainValuesSerializeUnchanged() {
        XCTAssertEqual(BridgeHandler.replyJSON(true), "true")
        XCTAssertEqual(BridgeHandler.replyJSON(false), "false")
        XCTAssertEqual(BridgeHandler.replyJSON(NSNull()), "null")
        XCTAssertEqual(BridgeHandler.replyJSON(nil), "null")
        XCTAssertEqual(BridgeHandler.replyJSON("ok"), "\"ok\"")
        XCTAssertEqual(BridgeHandler.replyJSON(42), "42")
        XCTAssertEqual(BridgeHandler.replyJSON(["ok": true]), "{\"ok\":true}")
    }
}
