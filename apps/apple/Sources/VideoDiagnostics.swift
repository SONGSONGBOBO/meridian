import AVFoundation
import VideoToolbox

enum VideoDiagnostics {
    static func capability(_ type: CMVideoCodecType) -> String {
        VTIsHardwareDecodeSupported(type) ? "支持硬解" : "未报告硬解支持"
    }

    static var general: String {
        let avc = capability(kCMVideoCodecType_H264)
        let hevc = capability(kCMVideoCodecType_HEVC)
        return "设备能力 · H.264 \(avc) · HEVC \(hevc) · 实际解码器未知"
    }

    @MainActor
    static func inspect(_ item: AVPlayerItem) async -> String {
        // Use the enabled item's track, not the first advertised HLS variant.
        // VideoToolbox can query codec support. AVPlayer doesn't expose its
        // VTDecompressionSession or the session's hardware-in-use flag.
        let track = item.tracks.first { $0.isEnabled && $0.assetTrack?.mediaType == .video }?.assetTrack
        guard let track, let formats = try? await track.load(.formatDescriptions),
              let format = formats.first else { return general }
        let codec = CMFormatDescriptionGetMediaSubType(format)
        let name: String
        switch codec {
        case kCMVideoCodecType_H264: name = "H.264"
        case kCMVideoCodecType_HEVC: name = "HEVC"
        case kCMVideoCodecType_AV1: name = "AV1"
        default: name = String(format: "视频格式 0x%08X", codec)
        }
        return "视频轨 \(name) · \(capability(codec)) · 实际解码器未知"
    }
}

@MainActor
final class LiveFrames {
    // Keep the native renderer and native pixel format. Polling only samples
    // timestamps. It never copies frames into CPU-side images or stores them.
    let output = AVPlayerItemVideoOutput(outputSettings: nil)

    init(item: AVPlayerItem) {
        output.suppressesPlayerRendering = false
        item.add(output)
    }

    func timestamp(at time: CMTime) -> Double? {
        guard time.isNumeric, output.hasNewPixelBuffer(forItemTime: time) else { return nil }
        #if compiler(>=6.2)
        if #available(iOS 26, macOS 26, tvOS 26, *) {
            let result = output.pixelBufferAndDisplayTime(forItemTime: time)
            return result.pixelBuffer == nil ? nil : result.itemTimeForDisplay.seconds
        }
        #endif
        var displayed = CMTime.invalid
        guard output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: &displayed) != nil else { return nil }
        return displayed.seconds
    }
}
