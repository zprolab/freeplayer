// FreePlayer — XCTest unit tests for the loudness meter (dynamic volume).
//
// The reference numbers are the values pyloudnorm (a well-known BS.1770
// implementation) reports for the same synthetic signals: a stereo 1 kHz sine
// at -20 dBFS RMS per channel reads -17.02 LUFS (the channels' energies add),
// and its mono counterpart reads -20.03 LUFS. Locking those two in catches a
// wrong channel sum, a wrong sample-rate-dependent coefficient and a missing
// -0.691 offset in one test.

import XCTest
@testable import FreePlayer

final class LoudnessTests: XCTestCase {

    private func sine(sampleRate: Double, frequency: Double, rmsDb: Double,
                      seconds: Double, channels: Int) -> [Float] {
        let amplitude = sqrt(2.0) * pow(10.0, rmsDb / 20.0)
        let frames = Int(sampleRate * seconds)
        var samples = [Float](repeating: 0, count: frames * channels)
        for frame in 0..<frames {
            let value = Float(amplitude * sin(2 * Double.pi * frequency * Double(frame) / sampleRate))
            for channel in 0..<channels {
                samples[frame * channels + channel] = value
            }
        }
        return samples
    }

    private func measure(_ samples: [Float], channels: Int,
                         sampleRate: Double) -> (lufs: Double?, peak: Double) {
        let meter = LoudnessMeter(sampleRate: sampleRate, channelCount: channels)
        samples.withUnsafeBufferPointer { buffer in
            meter.process(interleaved: buffer.baseAddress!, frameCount: samples.count / channels)
        }
        return (meter.integratedLoudness, meter.peak)
    }

    // MARK: - calibration

    func testStereoSineMatchesReferenceLoudness() {
        let samples = sine(sampleRate: 48_000, frequency: 1_000, rmsDb: -20,
                           seconds: 5, channels: 2)
        let (lufs, peak) = measure(samples, channels: 2, sampleRate: 48_000)
        XCTAssertNotNil(lufs)
        XCTAssertEqual(lufs ?? 0, -17.02, accuracy: 0.1)
        XCTAssertEqual(peak, sqrt(2) * 0.1, accuracy: 0.001)
    }

    func testMonoSineMatchesReferenceLoudness() {
        let samples = sine(sampleRate: 48_000, frequency: 1_000, rmsDb: -23,
                           seconds: 5, channels: 1)
        let (lufs, _) = measure(samples, channels: 1, sampleRate: 48_000)
        XCTAssertEqual(lufs ?? 0, -23.03, accuracy: 0.1)
    }

    func testSampleRateDoesNotChangeTheReading() {
        // 44.1 kHz and 96 kHz versions of the same tone must agree: the filter
        // coefficients are derived per rate, not hard-coded at 48 kHz.
        for rate in [44_100.0, 96_000.0] {
            let samples = sine(sampleRate: rate, frequency: 1_000, rmsDb: -20,
                               seconds: 3, channels: 2)
            let (lufs, _) = measure(samples, channels: 2, sampleRate: rate)
            XCTAssertEqual(lufs ?? 0, -17.02, accuracy: 0.15, "rate \(rate)")
        }
    }

    func testSilenceHasNoMeasurement() {
        let samples = [Float](repeating: 0, count: 44_100 * 2 * 3)
        let (lufs, peak) = measure(samples, channels: 2, sampleRate: 44_100)
        XCTAssertNil(lufs, "silence must not produce a loudness value")
        XCTAssertEqual(peak, 0)
    }

    func testShortFileHasNoMeasurement() {
        // Shorter than one 400 ms block.
        let samples = sine(sampleRate: 48_000, frequency: 1_000, rmsDb: -20,
                           seconds: 0.3, channels: 2)
        XCTAssertNil(measure(samples, channels: 2, sampleRate: 48_000).lufs)
    }

    // MARK: - chunking and gating

    func testChunkedDeliveryMatchesOneShot() {
        let samples = sine(sampleRate: 48_000, frequency: 440, rmsDb: -18,
                           seconds: 3, channels: 2)
        let whole = measure(samples, channels: 2, sampleRate: 48_000).lufs

        // Odd chunk size so a frame straddles the boundary between calls.
        let meter = LoudnessMeter(sampleRate: 48_000, channelCount: 2)
        var offset = 0
        let frameStep = 1_001
        while offset < samples.count {
            let end = Swift.min(offset + frameStep * 2, samples.count)
            samples.withUnsafeBufferPointer { buffer in
                meter.process(interleaved: buffer.baseAddress! + offset,
                              frameCount: (end - offset) / 2)
            }
            offset = end
        }
        XCTAssertNotNil(whole)
        XCTAssertEqual(meter.integratedLoudness ?? 0, whole ?? 0, accuracy: 0.000_001)
    }

    func testRelativeGateIgnoresAQuietTail() {
        // 10 s at -10 dBFS followed by 20 s below the relative gate: the result
        // stays with the loud section instead of being dragged down by silence.
        var samples = sine(sampleRate: 48_000, frequency: 1_000, rmsDb: -10,
                           seconds: 10, channels: 2)
        samples += sine(sampleRate: 48_000, frequency: 1_000, rmsDb: -75,
                        seconds: 20, channels: 2)
        let (lufs, _) = measure(samples, channels: 2, sampleRate: 48_000)
        XCTAssertEqual(lufs ?? 0, -7.09, accuracy: 0.1)
    }

    // MARK: - channel weights

    func testSurroundWeightsFollowTheStandard() {
        XCTAssertEqual(LoudnessMath.channelWeights(1), [1])
        XCTAssertEqual(LoudnessMath.channelWeights(2), [1, 1])
        XCTAssertEqual(LoudnessMath.channelWeights(6), [1, 1, 1, 0, 1.41, 1.41])
        XCTAssertEqual(LoudnessMath.channelWeights(8), [1, 1, 1, 0, 1.41, 1.41, 1.41, 1.41])
    }

    func testUnknownChannelLayoutFallsBackToUnitWeights() {
        XCTAssertEqual(LoudnessMath.channelWeights(0), [1])
        XCTAssertEqual(LoudnessMath.channelWeights(3), [1, 1, 1])
    }
}
