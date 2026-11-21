// FreePlayer shell — output-route monitor (macOS, CoreAudio).
//
// Why this exists: WebKit binds its media audio unit to the current default
// output device. Two things the page cannot see can leave it "playing" silently:
//
//   1. the default output device changes (a virtual/aggregate device, a
//      Bluetooth headset taking over, a DAW switching to its own device); and
//   2. another process takes exclusive ("hog") access to that device. While the
//      hog is held nothing can reach the speakers; when it is released the
//      existing audio unit does not necessarily start again.
//
// A silent-but-running AudioContext is invisible to JS — the state says
// 'running' and the clock may keep advancing — so the shell watches CoreAudio
// itself and tells the renderer to rebuild its graph on the current device.
//
// Only changes are reported (not the initial state), and the device monitor
// treats a released hog as the recovery point: there is no point rebuilding
// while another process still owns the device.

import CoreAudio
import Foundation

final class AudioRouteMonitor {

    /// Called on the main queue when the output device changed or another
    /// process released exclusive access to it.
    private var onChange: (() -> Void)?
    private var listener: AudioObjectPropertyListenerBlock?
    private var lastDevice = AudioObjectID(0)

    /// The device whose hog mode is being watched, plus the last hog PID seen.
    /// -1 means "not hogged"; 0 is a device that does not expose the property.
    private var hogDevice = AudioObjectID(0)
    private var hogPID: pid_t = -1
    private var hogListener: AudioObjectPropertyListenerBlock?

    private let queue = DispatchQueue.main
    /// The HAL system object. Swift does not import the C `AudioObjectSystemObject`
    /// constant, so it is built from the exported ID constant.
    private static let systemObject = AudioObjectID(kAudioObjectSystemObject)

    deinit {
        stop()
    }

    func start(onChange: @escaping () -> Void) {
        guard listener == nil else { return }
        self.onChange = onChange
        lastDevice = Self.defaultOutputDevice() ?? 0

        var address = Self.defaultDeviceAddress()
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self else { return }
            let current = Self.defaultOutputDevice() ?? 0
            guard current != self.lastDevice else { return }
            self.lastDevice = current
            self.rewatchHogMode()
            self.onChange?()
        }
        if AudioObjectAddPropertyListenerBlock(
            Self.systemObject, &address, queue, block) == noErr {
            listener = block
        }
        rewatchHogMode()
    }

    func stop() {
        var address = Self.defaultDeviceAddress()
        if let listener {
            AudioObjectRemovePropertyListenerBlock(
                Self.systemObject, &address, queue, listener)
        }
        listener = nil
        removeHogListener()
        onChange = nil
    }

    // MARK: - hog mode

    private func rewatchHogMode() {
        removeHogListener()
        hogDevice = lastDevice
        guard hogDevice != 0 else {
            hogPID = -1
            return
        }
        hogPID = Self.hogPID(of: hogDevice) ?? -1
        var address = Self.hogAddress()
        guard AudioObjectHasProperty(hogDevice, &address) else { return }
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self else { return }
            let pid = Self.hogPID(of: self.hogDevice) ?? -1
            let released = self.hogPID >= 0 && pid < 0
            self.hogPID = pid
            // Acquisition means the device is now unavailable to everyone else;
            // only its release is actionable.
            if released { self.onChange?() }
        }
        if AudioObjectAddPropertyListenerBlock(hogDevice, &address, queue, block) == noErr {
            hogListener = block
        }
    }

    private func removeHogListener() {
        guard let hogListener, hogDevice != 0 else { return }
        var address = Self.hogAddress()
        AudioObjectRemovePropertyListenerBlock(hogDevice, &address, queue, hogListener)
        self.hogListener = nil
    }

    // MARK: - CoreAudio queries

    private static func defaultDeviceAddress() -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
    }

    private static func hogAddress() -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyHogMode,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
    }

    private static func defaultOutputDevice() -> AudioObjectID? {
        var address = defaultDeviceAddress()
        var device = AudioObjectID(0)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(
            Self.systemObject, &address, 0, nil, &size, &device)
        return status == noErr ? device : nil
    }

    /// PID of the process holding exclusive access, or -1 when free. nil when
    /// the device does not expose hog mode at all.
    private static func hogPID(of device: AudioObjectID) -> pid_t? {
        var address = hogAddress()
        guard AudioObjectHasProperty(device, &address) else { return nil }
        var pid: pid_t = -1
        var size = UInt32(MemoryLayout<pid_t>.size)
        let status = AudioObjectGetPropertyData(device, &address, 0, nil, &size, &pid)
        return status == noErr ? pid : nil
    }
}
