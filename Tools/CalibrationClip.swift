import AVFoundation
import Foundation
import UniformTypeIdentifiers

// Remux the video and, only on explicit request, its original audio.
// No other tracks, original file tags or disk output.
private final class VideoStream: NSObject, AVAssetWriterDelegate, AVAssetResourceLoaderDelegate {
    var data = Data()

    func assetWriter(_ writer: AVAssetWriter, didOutputSegmentData segment: Data,
                     segmentType: AVAssetSegmentType) {
        data.append(segment)
    }

    // Let AVFoundation read back the completed stream from memory for validation.
    func resourceLoader(_ loader: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        if let info = request.contentInformationRequest {
            info.contentType = UTType.mpeg4Movie.identifier
            info.contentLength = Int64(data.count)
            info.isByteRangeAccessSupported = true
        }
        if let read = request.dataRequest {
            let start = Int(read.currentOffset)
            let end = read.requestsAllDataToEndOfResource ? data.count :
                min(data.count, Int(read.requestedOffset) + read.requestedLength)
            if start >= 0 && start < end { read.respond(with: data[start..<end]) }
        }
        request.finishLoading()
        return true
    }
}

@main private struct CalibrationClip {
    enum Failure: Error { case invalid }

    static func main() async {
        do {
            guard CommandLine.arguments.count == 3, ["--silent","--audio"].contains(CommandLine.arguments[2]),
                  isatty(STDOUT_FILENO) == 0 else { throw Failure.invalid }
            let includeAudio = CommandLine.arguments[2] == "--audio"
            let source = AVURLAsset(url: URL(fileURLWithPath: CommandLine.arguments[1]))
            let tracks = try await source.loadTracks(withMediaType: .video)
            guard tracks.count == 1, let track = tracks.first,
                  let format = try await track.load(.formatDescriptions).first else { throw Failure.invalid }
            let duration = try await track.load(.timeRange).duration.seconds
            guard duration > 0, duration <= 900 else { throw Failure.invalid }
            let reader = try AVAssetReader(asset: source)
            let video = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
            let stream = VideoStream()
            let writer = AVAssetWriter(contentType: .mpeg4Movie)
            writer.delegate = stream
            writer.outputFileTypeProfile = includeAudio ? .mpeg4AppleHLS : .mpeg4CMAFCompliant
            // Apple HLS passthrough needs a single segment for interleaved A/V.
            writer.preferredOutputSegmentInterval = includeAudio ? .indefinite : CMTime(seconds: 5, preferredTimescale: 600)
            writer.initialSegmentStartTime = includeAudio ? .invalid : .zero
            let input = AVAssetWriterInput(mediaType: .video, outputSettings: nil, sourceFormatHint: format)
            input.transform = try await track.load(.preferredTransform)
            guard reader.canAdd(video), writer.canAdd(input) else { throw Failure.invalid }
            reader.add(video)
            writer.add(input)
            var streams = [(video, input)]
            if includeAudio {
                let microphones = try await source.loadTracks(withMediaType: .audio)
                guard microphones.count == 1, let mic = microphones.first,
                      let description = try await mic.load(.formatDescriptions).first,
                      CMFormatDescriptionGetMediaSubType(description) == kAudioFormatMPEG4AAC,
                      abs(try await mic.load(.timeRange).duration.seconds - duration) < 1
                else { throw Failure.invalid }
                let sound = AVAssetReaderTrackOutput(track: mic, outputSettings: nil)
                let audio = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: description)
                guard reader.canAdd(sound), writer.canAdd(audio) else { throw Failure.invalid }
                reader.add(sound)
                writer.add(audio)
                streams.append((sound, audio))
            }
            guard reader.startReading(), writer.startWriting() else { throw Failure.invalid }
            writer.startSession(atSourceTime: .zero)
            // Drain both tracks together so one cannot block waiting for the other.
            while !streams.isEmpty {
                guard writer.status == .writing else { throw Failure.invalid }
                var progressed = false
                for index in streams.indices.reversed() {
                    let (output, sink) = streams[index]
                    guard sink.isReadyForMoreMediaData else { continue }
                    if let sample = output.copyNextSampleBuffer() {
                        guard sink.append(sample) else { throw Failure.invalid }
                    } else {
                        sink.markAsFinished()
                        streams.remove(at: index)
                    }
                    progressed = true
                }
                if !progressed { try await Task.sleep(nanoseconds: 1_000_000) }
            }
            await writer.finishWriting()
            guard reader.status == .completed, writer.status == .completed else { throw Failure.invalid }

            let check = AVURLAsset(url: URL(string: "memory://local/observation.mp4")!,
                options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
            check.resourceLoader.setDelegate(stream, queue: DispatchQueue(label: "verify"))
            let exported = try await check.load(.tracks)
            guard exported.count == (includeAudio ? 2 : 1),
                  let picture = exported.first(where: { $0.mediaType == .video }),
                  abs(try await picture.load(.timeRange).duration.seconds - duration) < 0.15
            else { throw Failure.invalid }
            if includeAudio {
                guard let audio = exported.first(where: { $0.mediaType == .audio }),
                      abs(try await audio.load(.timeRange).duration.seconds - duration) < 0.25,
                      abs(try await audio.load(.timeRange).start.seconds - picture.load(.timeRange).start.seconds) < 0.25
                else { throw Failure.invalid }
            }
            var ms = UInt32((duration * 1000).rounded()).bigEndian
            withUnsafeBytes(of: &ms) { FileHandle.standardOutput.write(Data($0)) }
            FileHandle.standardOutput.write(stream.data)
        } catch {
            FileHandle.standardError.write(Data("Recording verification failed.\n".utf8))
            exit(1)
        }
    }
}
