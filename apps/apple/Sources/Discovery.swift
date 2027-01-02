import Foundation
import Network
import Observation
import dnssd

struct NearbyComputer: Identifiable, Equatable, Sendable {
    let name: String
    let address: String
    var id: String { address }

    // Advertisements are untrusted. Resolve locally and retain only addresses
    // accepted by the regular LAN client. Loopback is for manual/test use only.
    static func addresses(_ records: [Data], port: Int) -> Set<String> {
        var result = Set<String>()
        guard (1...65535).contains(port) else { return result }
        for record in records where record.count >= MemoryLayout<sockaddr_in>.size {
            let v4 = record.withUnsafeBytes { $0.loadUnaligned(as: sockaddr_in.self) }
            guard v4.sin_family == AF_INET else { continue }
            let ip = withUnsafeBytes(of: v4.sin_addr) { $0.map(String.init).joined(separator: ".") }
            guard !ip.hasPrefix("127."), let endpoint = try? Endpoint("\(ip):\(port)") else { continue }
            result.insert(endpoint.address)
        }
        return result
    }

    static func list(_ records: [String: Set<String>]) -> [Self] {
        var seen = Set<String>()
        var hosts = [Self]()
        for name in records.keys.sorted() {
            let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
            let safe = title.isEmpty || title.rangeOfCharacter(from: .controlCharacters) != nil
                ? "Meridian" : String(title.prefix(63))
            for address in (records[name] ?? []).sorted() where seen.insert(address).inserted {
                hosts.append(Self(name: safe, address: address))
                if hosts.count == 32 { return hosts }
            }
        }
        return hosts
    }
}

// Browse only the Meridian service, without connecting to advertised ports.
// Use NetService for address resolution so discovery never needs credentials.
@MainActor @Observable
final class Discovery: NSObject, @preconcurrency NetServiceDelegate {
    enum State: Equatable {
        case idle, searching, found, empty, unresolved, restricted, unavailable
    }

    private(set) var state: State = .idle
    private(set) var hosts = [NearbyComputer]()
    @ObservationIgnored private var browser: NWBrowser?
    @ObservationIgnored private var services = [String: NetService]()
    @ObservationIgnored private var records = [String: Set<String>]()
    @ObservationIgnored private var deadline: Task<Void, Never>?
    @ObservationIgnored private var settled = false
    private static let type = "_meridian._tcp"

    func start() {
        guard state == .idle else { return }
        #if DEBUG && targetEnvironment(simulator)
        if let port = Session.fixturePort {
            // Isolated UI tests must never discover or contact real hosts.
            hosts = [NearbyComputer(name: "Meridian 测试电脑", address: "127.0.0.1:\(port)")]
            state = .found
            return
        }
        #endif

        let browser = NWBrowser(for: .bonjour(type: Self.type, domain: "local."), using: .tcp)
        self.browser = browser
        state = .searching
        browser.stateUpdateHandler = { [weak self, weak browser] state in
            Task { @MainActor in
                guard let self, let browser, browser === self.browser else { return }
                switch state {
                case .ready:
                    self.beginSearch()
                    self.sync(browser.browseResults)
                case .waiting(let error), .failed(let error):
                    self.clearResults()
                    self.state = Self.failureState(error)
                default: break
                }
            }
        }
        browser.browseResultsChangedHandler = { [weak self, weak browser] _, _ in
            Task { @MainActor in
                guard let self, let browser, browser === self.browser, case .ready = browser.state else { return }
                self.sync(browser.browseResults)
            }
        }
        browser.start(queue: .main)
    }

    static func failureState(_ error: NWError) -> State {
        if case .dns(let code) = error, code == kDNSServiceErr_PolicyDenied { return .restricted }
        return .unavailable
    }

    private func beginSearch() {
        deadline?.cancel()
        settled = false
        update()
        deadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            self?.settled = true
            self?.update()
        }
    }

    func refresh() {
        stop()
        start()
    }

    func stop() {
        browser?.cancel()
        browser = nil
        clearResults()
        state = .idle
    }

    private func clearResults() {
        deadline?.cancel()
        deadline = nil
        settled = false
        for service in services.values {
            service.delegate = nil
            service.stop()
        }
        services.removeAll()
        records.removeAll()
        hosts.removeAll()
    }

    private func sync(_ results: Set<NWBrowser.Result>) {
        let advertised = results.compactMap { result -> String? in
            guard case let .service(name, _, _, _) = result.endpoint else { return nil }
            return name
        }
        let names = Set(Set(advertised).sorted().prefix(32))
        for name in Set(services.keys).subtracting(names) {
            let service = services.removeValue(forKey: name)
            service?.delegate = nil
            service?.stop()
            records[name] = nil
        }
        for name in names where services[name] == nil {
            let service = NetService(domain: "local.", type: Self.type + ".", name: name)
            services[name] = service
            service.delegate = self
            service.resolve(withTimeout: 5)
        }
        update()
    }

    private func update() {
        let list = NearbyComputer.list(records)
        if hosts != list { hosts = list }
        if !list.isEmpty { state = .found }
        else if !settled { state = .searching }
        else { state = services.isEmpty ? .empty : .unresolved }
    }

    func netServiceDidResolveAddress(_ sender: NetService) {
        guard services[sender.name] === sender else { return }
        records[sender.name] = NearbyComputer.addresses(sender.addresses ?? [], port: sender.port)
        update()
    }

    func netService(_ sender: NetService, didNotResolve errorDict: [String: NSNumber]) {
        guard services[sender.name] === sender else { return }
        records[sender.name] = []
        update()
    }
}
