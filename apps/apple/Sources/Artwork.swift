import Foundation
import ImageIO

actor Artwork {
    private struct Pending {
        let task: Task<CGImage?, Never>
        var viewers: Set<UUID>
    }

    private let cache = NSCache<NSString, CGImage>()
    private var unavailable: [String: ContinuousClock.Instant] = [:]
    private var pending: [String: Pending] = [:]
    #if CHECKS
    private(set) var loads = 0
    #endif

    init() {
        cache.totalCostLimit = 32 * 1024 * 1024
        cache.countLimit = 120
    }

    func image(client: Client, entry: Entry, size: Int) async -> CGImage? {
        let key = "\(size):\(entry.poster ?? 0):\(entry.size):\(entry.modifiedAt):\(entry.path)"
        return await shared(key: key, cacheMisses: size < 1600 || entry.kind == "video") {
            await self.load(client: client, entry: entry, size: size)
        }
    }

    func liveLogo(_ channel: LiveChannel, workspace: String, gateway: LiveGateway) async -> CGImage? {
        guard let logo = channel.logo, let request = try? gateway.logoRequest(channel) else { return nil }
        return await shared(key: "logo:\(workspace):\(logo)", cacheMisses: true) {
            do { try await Task.sleep(for: .milliseconds(80)) } catch { return nil }
            guard let (bytes, _) = try? await Transport.fetch(request, limit: 512 * 1024, pool: Transport.images),
                  !Task.isCancelled else { return nil }
            return Self.decode(bytes, size: 160)
        }
    }

    private func shared(key: String, cacheMisses: Bool,
                        load: @Sendable @escaping () async -> CGImage?) async -> CGImage? {
        if let cached = cache.object(forKey: key as NSString) { return cached }
        if let retry = unavailable[key], retry > .now { return nil }
        guard !Task.isCancelled else { return nil }
        let id = UUID()
        let task: Task<CGImage?, Never>
        if let existing = pending[key] {
            pending[key]?.viewers.insert(id)
            task = existing.task
        } else {
            #if CHECKS
            loads += 1
            #endif
            task = Task { await load() }
            pending[key] = Pending(task: task, viewers: [id])
        }
        return await withTaskCancellationHandler {
            let image = await task.value
            if let image, !Task.isCancelled {
                cache.setObject(image, forKey: key as NSString, cost: image.bytesPerRow * image.height)
            } else if !task.isCancelled && !Task.isCancelled && cacheMisses {
                // Avoid retrying an unavailable poster on every scroll pass.
                if unavailable.count >= 180 { unavailable.removeAll(keepingCapacity: true) }
                unavailable[key] = .now + .seconds(30)
            }
            release(key, id: id)
            return image
        } onCancel: {
            Task { await self.release(key, id: id) }
        }
    }

    private func release(_ key: String, id: UUID) {
        guard pending[key]?.viewers.remove(id) != nil else { return }
        if pending[key]?.viewers.isEmpty == true {
            pending.removeValue(forKey: key)?.task.cancel()
        }
    }

    private func load(client: Client, entry: Entry, size: Int) async -> CGImage? {
        // Only delay new grid requests. A returning card can immediately reuse
        // a cached image, a negative result or the same in-flight request.
        if size < 1600 {
            do { try await Task.sleep(for: .milliseconds(80)) } catch { return nil }
        }
        var candidates = [(URLRequest, Int)]()
        let limit = 8 * 1024 * 1024
        if let poster = entry.poster, let request = try? client.request("videos/\(poster)/thumb") {
            candidates.append((request, limit))
        }
        if let thumb = try? client.request("files/thumb", ["path": entry.path, "size": String(size)]) {
            candidates.append((thumb, limit))
        }
        // Some hosts cannot generate photo thumbnails. Only the explicit detail
        // view can fall back to a bounded original, never a scrolling list.
        if size == 1600 && entry.kind == "image" && entry.size <= 2 * limit,
           let raw = try? client.request("files/raw", ["path": entry.path]) {
            candidates.append((raw, 2 * limit))
        }
        for (request, budget) in candidates {
            guard !Task.isCancelled else { break }
            guard let (bytes, _) = try? await Transport.fetch(request, limit: budget, pool: Transport.images),
                  !Task.isCancelled, let image = Self.decode(bytes, size: size) else { continue }
            return image
        }
        return nil
    }

    static func decode(_ data: Data, size: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: size
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    // The TV artwork is a 3 x 3 sheet. Share its decoded backing between all
    // missing-poster cards in this connection. Photo previews never use it.
    private var tiles: [CGImage]?

    func placeholder(for entry: Entry) -> CGImage? {
        if tiles == nil {
            guard let url = Bundle.main.url(forResource: "scenes", withExtension: "webp"),
                  let data = try? Data(contentsOf: url), let sheet = Self.decode(data, size: 1672)
            else { return nil }
            tiles = (0..<9).compactMap { slot in
                sheet.cropping(to: CGRect(x: sheet.width * (slot % 3) / 3 + 2,
                                         y: sheet.height * (slot / 3) / 3 + 2,
                                         width: sheet.width / 3 - 4, height: sheet.height / 3 - 4))
            }
        }
        guard let tiles, !tiles.isEmpty else { return nil }
        if let index = entry.fallbackIndex, index >= 0 { return tiles[index % tiles.count] }
        let slot = entry.path.utf8.reduce(0) { ($0 * 31 + Int($1)) % tiles.count }
        return tiles[slot]
    }
}
