import AVFoundation
import UniformTypeIdentifiers

extension Client {
    func segment(_ entry: Entry, start: Int64, end: Int64) async throws -> Data {
        guard start >= 0, start < end, end <= entry.size, end - start <= 1024 * 1024 else {
            throw ClientError.invalid
        }
        var req = try request("files/raw", ["path": entry.path])
        req.setValue("bytes=\(start)-\(end - 1)", forHTTPHeaderField: "Range")
        req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let (data, response) = try await Transport.fetch(req, limit: Int(end - start))
        guard response.statusCode == 206, data.count == end - start,
              response.value(forHTTPHeaderField: "Content-Range") == "bytes \(start)-\(end - 1)/\(entry.size)"
        else { throw ClientError.changed }
        return data
    }
}

// AVPlayer sees a local, opaque asset URL. The device credential stays in
// URLSession header fields, including on seeks and requests for the file tail.
@MainActor
final class Stream: NSObject, @preconcurrency AVAssetResourceLoaderDelegate {
    let asset: AVURLAsset
    private let client: Client
    private let entry: Entry
    private let type: UTType
    private var jobs = [ObjectIdentifier: Task<Void, Never>]()

    init(client: Client, entry: Entry) throws {
        let suffix = (entry.path as NSString).pathExtension
        guard let type = UTType(filenameExtension: suffix), type.conforms(to: .audiovisualContent),
              let url = URL(string: "meridian://play/\(UUID().uuidString)") else {
            throw ClientError.unsupported
        }
        self.client = client
        self.entry = entry
        self.type = type
        asset = AVURLAsset(url: url.appendingPathExtension(suffix))
        super.init()
        asset.resourceLoader.setDelegate(self, queue: .main)
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        if let info = request.contentInformationRequest {
            info.contentType = type.identifier
            info.contentLength = entry.size
            info.isByteRangeAccessSupported = true
        }
        guard let data = request.dataRequest else {
            request.finishLoading()
            return true
        }
        let id = ObjectIdentifier(request)
        jobs[id] = Task { [weak self, client, entry] in
            defer { self?.jobs[id] = nil }
            do {
                let start = data.requestedOffset
                guard start >= 0, start <= entry.size, data.requestedLength >= 0 else {
                    throw ClientError.invalid
                }
                let end = data.requestsAllDataToEndOfResource ? entry.size :
                    start + min(Int64(data.requestedLength), entry.size - start)
                var cursor = max(start, data.currentOffset)
                while cursor < end {
                    let next = cursor + min(1024 * 1024, end - cursor)
                    let bytes = try await client.segment(entry, start: cursor, end: next)
                    guard !Task.isCancelled, !request.isCancelled else { return }
                    data.respond(with: bytes)
                    cursor = next
                }
                if !request.isCancelled { request.finishLoading() }
            } catch {
                if !request.isCancelled { request.finishLoading(with: error) }
            }
        }
        return true
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        didCancel request: AVAssetResourceLoadingRequest) {
        jobs.removeValue(forKey: ObjectIdentifier(request))?.cancel()
    }

    func stop() {
        asset.resourceLoader.setDelegate(nil, queue: nil)
        for task in jobs.values { task.cancel() }
        jobs.removeAll()
    }
}
