// FreePlayer — XCTest unit tests for the scheme-handler platform split.
//
// The MIME table, percent-decoding, Range parser and path policy moved into the
// portable core (covered by core/tests/host_serve_test.cpp), so the host-side
// surface that still needs a test is which UI scheme this platform registers and
// that both bundled spellings reach the asset branch.

import XCTest
@testable import FreePlayer

final class SchemeHandlerTests: XCTestCase {

    func testUISchemeMatchesPlatform() {
#if os(iOS)
        // iOS reserves app://.
        XCTAssertEqual(UIScheme.current, "fpapp")
#else
        XCTAssertEqual(UIScheme.current, "app")
#endif
    }

    func testBothBundledSchemesReachTheAssetBranch() {
        XCTAssertTrue(UIScheme.isAsset("app"))
        XCTAssertTrue(UIScheme.isAsset("fpapp"))
    }

    func testMediaAndForeignSchemesAreNotAssets() {
        XCTAssertFalse(UIScheme.isAsset("media"))
        XCTAssertFalse(UIScheme.isAsset("http"))
        XCTAssertFalse(UIScheme.isAsset(nil))
    }
}
