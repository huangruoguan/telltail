import AVFoundation
import CryptoKit
import Vision

enum ClipError: LocalizedError {
    case invalidVideo, noDate, duplicate
    var errorDescription: String? {
        switch self {
        case .invalidVideo: "This file has no readable video. Try an original Ring MP4."
        case .noDate: "Set the time this recording began."
        case .duplicate: "This recording is already in the diary."
        }
    }
}

struct RingExport {
    static func timestamp(_ url: URL, zone: TimeZone) -> Date? {
        let name = url.deletingPathExtension().lastPathComponent
        guard let range = name.range(of: #"[0-9]{8}_[0-9]{6}"#, options: .regularExpression) else { return nil }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone
        f.dateFormat = "yyyyMMdd_HHmmss"
        return f.date(from: String(name[range]))
    }

    static func suggestedDate(_ url: URL, zone: TimeZone) async -> Date? {
        if let date = timestamp(url, zone: zone) { return date }
        let asset = AVURLAsset(url: url)
        if let creation = try? await asset.load(.creationDate) {
            return try? await creation.load(.dateValue)
        }
        return nil
    }

    static func fingerprint(_ url: URL) throws -> String {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var digest = SHA256()
        while let chunk = try file.read(upToCount: 1 << 20), !chunk.isEmpty { digest.update(data: chunk) }
        return digest.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

struct ClipAnalyzer {
    var detector: any VisitDetector = FeedingDetector()

    func analyze(_ url: URL, start: Date, excluding: Set<String> = [],
                 progress: @escaping @Sendable (Double) -> Void = { _ in }) async throws -> Recording {
        let identifier = try RingExport.fingerprint(url)
        guard !excluding.contains(identifier) else { throw ClipError.duplicate }
        let asset = AVURLAsset(url: url)
        let seconds = try await asset.load(.duration).seconds
        guard seconds.isFinite, seconds > 0, !(try await asset.loadTracks(withMediaType: .video)).isEmpty
        else { throw ClipError.invalidVideo }

        let sound = (try? await AudioPeaks.read(asset)) ?? [:]
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 852, height: 640)
        let tolerance = CMTime(seconds: 0.12, preferredTimescale: 600)
        generator.requestedTimeToleranceBefore = tolerance
        generator.requestedTimeToleranceAfter = tolerance
        var samples: [Sighting] = []
        let vision = AnimalTracker()
        for s in 0..<max(1, Int(seconds.rounded())) {
            try Task.checkCancellation()
            let time = CMTime(seconds: Double(s), preferredTimescale: 600)
            let (image, _) = try await generator.image(at: time)
            if let frame = try autoreleasepool(invoking: {
                try vision.sample(image, second: s, pulses: sound[s, default: 0])
            }) { samples.append(frame) }
            progress(min(1, Double(s + 1) / seconds))
        }
        return Recording(id: identifier, cameraID: Camera.feeding.id, recordedAt: start, seconds: seconds,
                         visits: detector.detect(samples, start: start, seconds: seconds))
    }
}

private final class AnimalTracker {
    let animals = VNRecognizeAnimalsRequest()
    let poses = VNDetectAnimalBodyPoseRequest()
    var lastCat: (box: CGRect, second: Int)?
    var lastPatch: [UInt8] = []

    func sample(_ image: CGImage, second: Int, pulses: Int) throws -> Sighting? {
        try VNImageRequestHandler(cgImage: image).perform([animals, poses])
        let cat = animals.results?.first { animal in
            guard let label = animal.labels.first else { return false }
            return label.identifier.lowercased() == "cat" && label.confidence >= 0.55
        }
        if let b = cat?.boundingBox {
            lastCat = (CGRect(x: b.minX, y: 1 - b.maxY, width: b.width, height: b.height), second)
        }
        let patch = bowlPatch(image)
        defer { lastPatch = patch }
        guard let anchor = lastCat, second - anchor.second <= 5 else { return nil }
        let nose = poses.results?.compactMap { pose -> CGPoint? in
            guard let p = try? pose.recognizedPoint(.nose), p.confidence >= 0.12 else { return nil }
            let point = CGPoint(x: p.x, y: 1 - p.y)
            return anchor.box.insetBy(dx: -0.055, dy: -0.09).contains(point) ? point : nil
        }.first
        guard cat != nil || nose != nil else { return nil }
        let motion = zip(lastPatch, patch).reduce(0.0) { $0 + abs(Double($1.0) - Double($1.1)) }
            / Double(max(1, patch.count))
        return Sighting(second: second, cat: cat != nil, box: anchor.box,
                        nose: nose, motion: motion, audioPulses: pulses)
    }

    private func bowlPatch(_ image: CGImage) -> [UInt8] {
        let w = Double(image.width), h = Double(image.height)
        guard let crop = image.cropping(to: CGRect(x: 0.71*w, y: 0.32*h, width: 0.25*w, height: 0.27*h))
        else { return [] }
        var bytes = [UInt8](repeating: 0, count: 48*32)
        bytes.withUnsafeMutableBytes { buffer in
            let ctx = CGContext(data: buffer.baseAddress, width: 48, height: 32, bitsPerComponent: 8,
                                bytesPerRow: 48, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0)
            ctx?.draw(crop, in: CGRect(x: 0, y: 0, width: 48, height: 32))
        }
        return bytes
    }
}

/// Audio is supporting evidence only. Loud transients are not labeled as
/// crunching, sniffing or licking without examples of those sounds.
private enum AudioPeaks {
    static func read(_ asset: AVAsset) async throws -> [Int: Int] {
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else { return [:] }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false
        ])
        guard reader.canAdd(output) else { return [:] }
        reader.add(output)
        guard reader.startReading() else { return [:] }
        var peaks: [Int: Int] = [:]
        var baseline = 100.0, last = -1.0
        while let sample = output.copyNextSampleBuffer() {
            try Task.checkCancellation()
            guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
            let count = CMBlockBufferGetDataLength(block)
            var pcm = [Int16](repeating: 0, count: count / 2)
            guard count >= 2, count.isMultiple(of: 2), pcm.withUnsafeMutableBytes({ buffer in
                CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: count, destination: buffer.baseAddress!)
            }) == kCMBlockBufferNoErr else { continue }
            let t = CMSampleBufferGetPresentationTimeStamp(sample).seconds
            guard t.isFinite else { continue }
            for i in stride(from: 0, to: pcm.count, by: 320) {
                let slice = pcm[i..<min(i + 320, pcm.count)]
                let energy = slice.reduce(0.0) { $0 + abs(Double($1)) } / Double(slice.count)
                let time = t + Double(i) / 16000
                if energy > max(60, baseline * 2.1), time - last >= 0.11 {
                    peaks[Int(time), default: 0] += 1
                    last = time
                }
                baseline = 0.93 * baseline + 0.07 * energy
            }
        }
        return peaks
    }
}
