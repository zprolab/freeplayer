// FreePlayer shell — host-facing diagnostics shim.
//
// The portable core owns the diagnostics directory, the `diagnostics_enabled`
// gate and the 20 MiB rotation, and serializes every writer behind one lock.
// This type only forwards; there is no file I/O, queue or rotation here, so the
// renderer's toggle and every host writer cannot diverge.

import Foundation
import FPCore

enum DebugLog {
    /// Core-owned log line (`freeplayer-diagnostics.log`).
    static func file(_ msg: String) {
        msg.withCString { fp_core_diagnostic($0) }
    }

    /// Per-feature channel, e.g. `"scheme-diag.log"` →
    /// `<diagnostics>/scheme-diag.log`, with the same enable flag and rotation.
    static func file(_ msg: String, to filename: String) {
        let channel = filename.hasSuffix(".log") ? String(filename.dropLast(4)) : filename
        msg.withCString { message in
            channel.withCString { fp_core_diagnostic_channel($0, message) }
        }
    }
}
