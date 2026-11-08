// FreePlayer — SSRF guard tests. The HTTP helper is used only by plugins, so
// every non-public destination must be rejected before a request is started.

import XCTest
@testable import FreePlayer

final class HttpClientTests: XCTestCase {

    private func allowed(_ s: String) -> Bool {
        guard let url = URL(string: s) else { return false }
        return HttpClient.urlAllowed(url)
    }

    func testRejectsPlainHTTP() {
        XCTAssertFalse(allowed("http://example.com/"))
        XCTAssertFalse(allowed("http://localhost:8080/admin"))
        XCTAssertFalse(allowed("http://127.0.0.1:8080/"))
    }

    func testRejectsLoopbackAndPrivateAddresses() {
        XCTAssertFalse(allowed("https://127.0.0.1/"))
        XCTAssertFalse(allowed("https://[::1]/"))
        XCTAssertFalse(allowed("https://10.0.0.1/"))
        XCTAssertFalse(allowed("https://172.16.0.1/"))
        XCTAssertFalse(allowed("https://192.168.1.1/"))
        XCTAssertFalse(allowed("https://169.254.1.1/"))
        XCTAssertFalse(allowed("https://localhost/"))
    }

    func testAllowsPublicHTTPS() {
        XCTAssertTrue(allowed("https://1.1.1.1/"))
        XCTAssertTrue(allowed("https://8.8.8.8/path?q=1"))
    }
}
