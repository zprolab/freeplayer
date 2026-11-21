// FreePlayer shell — loudness measurement maths (no AVFoundation, no DB).
//
// Dynamic volume needs one number per track: its integrated loudness. A tag
// would be better, but most files carry none, so the shell measures the file
// itself. This file is the measurement half, split from Loudness.swift (which
// owns decoding) so the filters and gating can be unit-tested without an audio
// device or a media file.
//
// Reference: ITU-R BS.1770-4 — K-weighting (a high shelf followed by a
// high-pass) and the two-stage gating model. The coefficients are derived for
// the actual sample rate instead of being hard-coded at 48 kHz, because a
// 44.1 kHz library must measure on the same scale as a 48 kHz one.
//
// Layout of the meter:
//   * audio arrives as interleaved Float32 PCM, in arbitrary chunk sizes;
//   * each channel is K-weighted by its own biquad pair;
//   * the weighted signal is summed into 100 ms "hops";
//   * a 400 ms block is the last four hops (75 % overlap, as the standard says);
//   * gating happens once, at the end, over the recorded block energies.

import Foundation

enum LoudnessMath {

    /// One biquad in Direct Form II transposed, coefficients normalised by a0.
    struct Biquad {
        var b0: Double
        var b1: Double
        var b2: Double
        var a1: Double
        var a2: Double
        private var z1 = 0.0
        private var z2 = 0.0

        mutating func process(_ x: Double) -> Double {
            let y = b0 * x + z1
            z1 = b1 * x - a1 * y + z2
            z2 = b2 * x - a2 * y
            return y
        }
    }

    /// Offset in the loudness definition: a full-scale 1 kHz sine reads about
    /// -3 LUFS, which is what the -18 LUFS target is calibrated against.
    static let loudnessOffset = -0.691

    /// Loudness, in LUFS, of a weighted mean-square value `z`.
    /// Zero energy is genuinely silent, so it returns -infinity (filtered out by
    /// the absolute gate rather than being special-cased here).
    static func loudness(_ z: Double) -> Double {
        guard z > 0 else { return -.infinity }
        return loudnessOffset + 10 * log10(z)
    }

    /// K-weighting filter pair for `sampleRate`.
    ///
    /// Stage 1 is the high-shelf ("head effect"), stage 2 the RLB high-pass.
    /// The magic constants are the analog prototype parameters from the
    /// standard; the bilinear transform is applied at the real sample rate.
    static func kWeightingFilters(sampleRate: Double) -> (shelf: Biquad, highPass: Biquad) {
        let fs = sampleRate.isFinite && sampleRate > 0 ? sampleRate : 48_000

        // Stage 1 — high shelf.
        let shelfF0 = 1681.974450955533
        let shelfGain = 3.999843853973347
        let shelfQ = 0.7071752369554196
        let kShelf = tan(Double.pi * shelfF0 / fs)
        let vh = pow(10.0, shelfGain / 20.0)
        let vb = pow(vh, 0.4996667741545416)
        let shelfA0 = 1.0 + kShelf / shelfQ + kShelf * kShelf
        let shelf = Biquad(
            b0: (vh + vb * kShelf / shelfQ + kShelf * kShelf) / shelfA0,
            b1: 2.0 * (kShelf * kShelf - vh) / shelfA0,
            b2: (vh - vb * kShelf / shelfQ + kShelf * kShelf) / shelfA0,
            a1: 2.0 * (kShelf * kShelf - 1.0) / shelfA0,
            a2: (1.0 - kShelf / shelfQ + kShelf * kShelf) / shelfA0
        )

        // Stage 2 — RLB high-pass.
        let highPassF0 = 38.13547087602444
        let highPassQ = 0.5003270373238773
        let kHighPass = tan(Double.pi * highPassF0 / fs)
        let highPassA0 = 1.0 + kHighPass / highPassQ + kHighPass * kHighPass
        let highPass = Biquad(
            b0: 1.0 / highPassA0,
            b1: -2.0 / highPassA0,
            b2: 1.0 / highPassA0,
            a1: 2.0 * (kHighPass * kHighPass - 1.0) / highPassA0,
            a2: (1.0 - kHighPass / highPassQ + kHighPass * kHighPass) / highPassA0
        )

        return (shelf, highPass)
    }

    /// BS.1770 channel weights. Surround channels count 1.41 (+1.5 dB), the LFE
    /// is excluded. Everything else (mono, stereo, quad) counts once per
    /// channel; an unusual layout is measured as an unweighted average.
    static func channelWeights(_ channelCount: Int) -> [Double] {
        switch channelCount {
        case 6: return [1, 1, 1, 0, 1.41, 1.41]
        case 8: return [1, 1, 1, 0, 1.41, 1.41, 1.41, 1.41]
        default: return Array(repeating: 1, count: max(1, channelCount))
        }
    }
}

/// Streaming loudness meter: feed it PCM chunks, read the result at the end.
///
/// Memory is O(number of 100 ms hops) — about 1.4 KB per minute of stereo
/// audio at 44.1 kHz — so a long track does not grow the app's footprint.
final class LoudnessMeter {

    private static let blockSeconds = 0.4
    private static let hopSeconds = 0.1
    private static let absoluteGateLUFS = -70.0
    private static let relativeGateOffset = -10.0

    private let channelCount: Int
    private let hopFrames: Int
    private let weights: [Double]

    private var shelf: [LoudnessMath.Biquad]
    private var highPass: [LoudnessMath.Biquad]
    private var hopSums: [Double]
    private var hopsUntilComplete: Int
    /// The last up-to-four completed hops, each holding one energy sum per
    /// channel. Four of them make one 400 ms block.
    private var recentHops: [[Double]] = []
    private var blockEnergies: [Double] = []

    /// Highest absolute sample value seen, before any weighting. Linear, not dB.
    private(set) var peak: Double = 0

    init(sampleRate: Double, channelCount: Int) {
        let channels = max(1, channelCount)
        let rate = sampleRate.isFinite && sampleRate > 0 ? sampleRate : 44_100
        let filters = LoudnessMath.kWeightingFilters(sampleRate: rate)
        self.channelCount = channels
        self.hopFrames = max(1, Int((rate * LoudnessMeter.hopSeconds).rounded()))
        self.hopsUntilComplete = self.hopFrames
        self.weights = LoudnessMath.channelWeights(channels)
        self.shelf = Array(repeating: filters.shelf, count: channels)
        self.highPass = Array(repeating: filters.highPass, count: channels)
        self.hopSums = Array(repeating: 0, count: channels)
    }

    /// Feed `frameCount` interleaved frames. Chunks may be any length; a frame
    /// may straddle two calls.
    func process(interleaved samples: UnsafePointer<Float>, frameCount: Int) {
        guard frameCount > 0 else { return }
        var frame = 0
        while frame < frameCount {
            let chunk = Swift.min(hopsUntilComplete, frameCount - frame)
            for f in 0..<chunk {
                let base = (frame + f) * channelCount
                for c in 0..<channelCount {
                    let raw = Double(samples[base + c])
                    let magnitude = abs(raw)
                    if magnitude > peak { peak = magnitude }
                    let weighted = highPass[c].process(shelf[c].process(raw))
                    hopSums[c] += weighted * weighted
                }
            }
            frame += chunk
            hopsUntilComplete -= chunk
            if hopsUntilComplete == 0 {
                completeHop()
                hopsUntilComplete = hopFrames
            }
        }
    }

    /// Integrated loudness in LUFS, or nil for a track with no block above the
    /// absolute gate (silence, or a file shorter than one block).
    var integratedLoudness: Double? {
        let aboveAbsolute = blockEnergies.filter {
            LoudnessMath.loudness($0) > LoudnessMeter.absoluteGateLUFS
        }
        guard !aboveAbsolute.isEmpty else { return nil }

        let absoluteMean = aboveAbsolute.reduce(0, +) / Double(aboveAbsolute.count)
        let relativeGate = LoudnessMath.loudness(absoluteMean) + LoudnessMeter.relativeGateOffset

        var gatedSum = 0.0
        var gatedCount = 0
        for energy in blockEnergies {
            let level = LoudnessMath.loudness(energy)
            if level > LoudnessMeter.absoluteGateLUFS && level > relativeGate {
                gatedSum += energy
                gatedCount += 1
            }
        }
        guard gatedCount > 0 else { return nil }
        return LoudnessMath.loudness(gatedSum / Double(gatedCount))
    }

    // MARK: - hops

    private func completeHop() {
        recentHops.append(hopSums)
        if recentHops.count > 4 { recentHops.removeFirst() }
        hopSums = Array(repeating: 0, count: channelCount)

        guard recentHops.count == 4 else { return }
        var weightedEnergy = 0.0
        let framesInBlock = Double(4 * hopFrames)
        for c in 0..<channelCount {
            var channelSum = 0.0
            for hop in recentHops { channelSum += hop[c] }
            weightedEnergy += weights[c] * channelSum / framesInBlock
        }
        blockEnergies.append(weightedEnergy)
    }
}
