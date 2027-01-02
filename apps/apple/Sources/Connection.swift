import Foundation
import Observation
import Security

actor Keychain {
    private let account: String

    init(account: String = "paired-host") {
        self.account = account
    }

    private var key: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "dev.meridian.viewer",
         kSecAttrAccount as String: account]
    }

    func load<T: Decodable & Sendable>(_ type: T.Type) -> T? {
        var query = key
        query[kSecReturnData as String] = true
        var value: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess,
              let data = value as? Data else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    func save<T: Encodable & Sendable>(_ value: T) -> Bool {
        guard let data = try? JSONEncoder().encode(value) else { return false }
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        let status = SecItemUpdate(key as CFDictionary, attributes as CFDictionary)
        if status != errSecItemNotFound { return status == errSecSuccess }
        let new = key.merging(attributes) { _, value in value }
        return SecItemAdd(new as CFDictionary, nil) == errSecSuccess
    }

    func forget() -> Bool {
        let status = SecItemDelete(key as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}

struct Connection: Identifiable {
    let id = UUID()
    let client: Client
    let caps: Capabilities
    let images = Artwork()
    let remembered: Bool
}

@Observable @MainActor
final class Session {
    var address = ""
    private(set) var active: Connection?
    private(set) var pending: Ticket?
    private(set) var busy = false
    private(set) var failure: String?
    private(set) var rememberedAddress: String?

    @ObservationIgnored private let keychain = Keychain()
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var restored = false

    static var device: String {
        #if os(tvOS)
        "Apple TV"
        #elseif os(macOS)
        "Mac"
        #else
        UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        #endif
    }

    func restore() async {
        guard !restored else { return }
        restored = true
        busy = true
        let saved = await keychain.load(Login.self)
        busy = false
        guard let saved else { return }
        rememberedAddress = saved.address
        address = saved.address
        connect(saved: saved)
    }

    func reconnect() async {
        guard let saved = await keychain.load(Login.self), !busy, saved.address == rememberedAddress else { return }
        address = saved.address
        connect(saved: saved)
    }

    func connect(token: String? = nil, saved: Login? = nil) {
        guard !busy else { return }
        failure = nil
        busy = true
        let input = address
        work = Task {
            defer {
                if !Task.isCancelled {
                    busy = false
                    pending = nil
                    work = nil
                }
            }
            do {
                let endpoint = try Endpoint(input)
                let login: Login
                if let saved {
                    login = saved
                } else if let token {
                    login = Login(address: endpoint.address, token: token.trimmingCharacters(in: .whitespacesAndNewlines))
                } else {
                    let ticket = try await Transport.apply(endpoint, name: Self.device)
                    try Task.checkCancellation()
                    pending = ticket
                    let deadline = ContinuousClock.now + .seconds(ticket.expiresIn)
                    var credential: String?
                    while credential == nil && ContinuousClock.now < deadline {
                        try await Task.sleep(for: .seconds(2))
                        credential = try await Transport.poll(endpoint, ticket: ticket)
                    }
                    guard let credential else { throw ClientError.http(410) }
                    login = Login(address: endpoint.address, token: credential)
                }
                let client = try Client(login)
                let caps = try await client.capabilities()
                try Task.checkCancellation()
                var remembered = saved != nil
                if !remembered { remembered = await keychain.save(login) }
                try Task.checkCancellation()
                if remembered { rememberedAddress = login.address }
                active = Connection(client: client, caps: caps, remembered: remembered)
            } catch {
                if !Task.isCancelled { failure = message(for: error) }
            }
        }
    }

    func cancel() {
        work?.cancel()
        work = nil
        busy = false
        pending = nil
        failure = nil
    }

    func disconnect() {
        cancel()
        active = nil
    }

    func forget() async {
        disconnect()
        busy = true
        if await keychain.forget() {
            rememberedAddress = nil
            address = ""
        } else {
            failure = "无法清除钥匙串，请在电脑上吊销此设备的授权。"
        }
        busy = false
    }

    func revalidate(_ connection: Connection) async {
        do {
            let caps = try await connection.client.capabilities()
            guard active?.id == connection.id, !Task.isCancelled else { return }
            if caps.scope != connection.caps.scope || caps.library != connection.caps.library ||
                caps.liveTv != connection.caps.liveTv {
                active = Connection(client: connection.client, caps: caps, remembered: connection.remembered)
            }
        } catch ClientError.http(401) {
            if active?.id == connection.id {
                disconnect()
                failure = "此设备的授权已失效，请重新配对。"
            }
        } catch { /* An offline host can be retried without dropping the pairing. */ }
    }
}

#if os(iOS)
import UIKit
#endif

// NetServiceBrowser schedules callbacks on the main run loop. Only display
// validated IPv4 endpoints. An advertisement can never initiate a login.
@Observable
final class Discovery: NSObject, NetServiceBrowserDelegate, NetServiceDelegate {
    private(set) var hosts: [String: String] = [:]
    @ObservationIgnored private var browser: NetServiceBrowser?
    @ObservationIgnored private var services = [NetService]()

    func start() {
        guard browser == nil else { return }
        let browser = NetServiceBrowser()
        self.browser = browser
        browser.delegate = self
        browser.searchForServices(ofType: "_meridian._tcp.", inDomain: "local.")
    }

    func stop() {
        browser?.stop()
        browser = nil
        services.forEach { $0.stop() }
        services.removeAll()
        hosts.removeAll()
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        guard browser === self.browser, services.count < 32 else { return }
        services.append(service)
        service.delegate = self
        service.resolve(withTimeout: 5)
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        services.removeAll { $0 == service }
        hosts = hosts.filter { $0.value != service.name }
    }

    func netServiceDidResolveAddress(_ sender: NetService) {
        guard services.contains(sender) else { return }
        for value in sender.addresses ?? [] where value.count >= MemoryLayout<sockaddr_in>.size {
            let address = value.withUnsafeBytes { $0.loadUnaligned(as: sockaddr_in.self) }
            guard address.sin_family == AF_INET else { continue }
            let ip = String(cString: inet_ntoa(address.sin_addr))
            if let endpoint = try? Endpoint("\(ip):\(sender.port)") {
                hosts[endpoint.address] = sender.name
            }
        }
    }
}
