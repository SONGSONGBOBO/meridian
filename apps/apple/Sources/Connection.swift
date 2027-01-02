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
    let personal: PersonalSync
    let shared: SharedLiveSource?

    @MainActor
    init(client: Client, caps: Capabilities, remembered: Bool, shared: SharedLiveSource? = nil,
         personal: PersonalSync? = nil) {
        self.client = client
        self.caps = caps
        self.remembered = remembered
        self.shared = shared
        self.personal = personal ?? PersonalSync(api: client.sync, scope: client.pairingScope + "\n" + caps.scope)
    }
}

@Observable @MainActor
final class Session {
    var address = ""
    private(set) var active: Connection? {
        didSet { oldValue?.personal.suspend() }
    }
    private(set) var pending: Ticket?
    private(set) var busy = false
    private(set) var failure: String?
    private(set) var rememberedAddress: String?

    // Simulator UI tests advertise only the temporary loopback fixture in the
    // list. They use ordinary pairing and never touch the user's Keychain.
    #if DEBUG && targetEnvironment(simulator)
    static let fixturePort = ProcessInfo.processInfo.environment["MERIDIAN_UI_PORT"].flatMap(UInt16.init)
    #else
    private static let fixturePort: UInt16? = nil
    #endif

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
        if let fixturePort = Self.fixturePort {
            address = "127.0.0.1:\(fixturePort)"
            return
        }
        busy = true
        let saved = await keychain.load(Login.self)
        busy = false
        guard let saved else { return }
        rememberedAddress = saved.address
        connect(saved: saved)
    }

    func reconnect() async {
        guard let saved = await keychain.load(Login.self), !busy, saved.address == rememberedAddress else { return }
        connect(saved: saved)
    }

    // Only an explicit choice starts a fresh pairing. The current connection
    // stays usable until the new grant and its capabilities are verified.
    func pair(with host: NearbyComputer) {
        guard !busy, active?.client.endpoint.address != host.address else { return }
        address = host.address
        connect()
    }

    func connect(token: String? = nil, saved: Login? = nil) {
        guard !busy else { return }
        if let saved { address = saved.address }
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
                try Task.checkCancellation()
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
                // Delegated grants only live inside a single shared-source view.
                guard !login.token.hasPrefix("mg1.") else { throw ClientError.token }
                let client = try Client(login)
                let caps = try await client.capabilities()
                try Task.checkCancellation()
                var remembered = saved != nil
                if !remembered && Self.fixturePort == nil { remembered = await keychain.save(login) }
                try Task.checkCancellation()
                if remembered { rememberedAddress = login.address }
                active = Connection(client: client, caps: caps, remembered: remembered)
            } catch {
                if !Task.isCancelled {
                    if let active { address = active.client.endpoint.address }
                    failure = message(for: error)
                }
            }
        }
    }

    func cancel() {
        work?.cancel()
        work = nil
        busy = false
        pending = nil
        failure = nil
        if let active { address = active.client.endpoint.address }
    }

    func disconnect() {
        cancel()
        active = nil
    }

    func forget() async {
        active?.personal.disable()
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
                connection.personal.disable()
                disconnect()
                failure = "此设备的授权已失效，请重新配对。"
            }
        } catch { /* An offline host can be retried without dropping the pairing. */ }
    }
}

#if os(iOS)
import UIKit
#endif
