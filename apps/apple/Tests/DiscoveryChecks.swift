import Foundation
import Network
import dnssd

extension Checks {
    static func discoveryChecks() throws {
        func ipv4(_ text: String) -> Data {
            var address = sockaddr_in()
            address.sin_family = sa_family_t(AF_INET)
            address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            precondition(inet_pton(AF_INET, text, &address.sin_addr) == 1)
            return withUnsafeBytes(of: address) { Data($0) }
        }

        let valid = ["192.168.0.10", "10.0.0.5", "172.31.20.1", "100.64.1.2"]
        let rejected = ["127.0.0.1", "0.0.0.0", "8.8.8.8", "100.128.1.2", "172.32.20.1", "169.254.0.1"]
        var v6 = sockaddr_in6()
        v6.sin6_family = sa_family_t(AF_INET6)
        let records = (valid + rejected + valid).map(ipv4) + [Data([1]), withUnsafeBytes(of: v6) { Data($0) }]
        let addresses = NearbyComputer.addresses(records, port: 9321)
        try check(addresses == Set(valid.map { $0 + ":9321" }), "Bonjour IP filtering or service port")
        for port in [-1, 0, 65536] {
            try check(NearbyComputer.addresses(records, port: port).isEmpty, "Invalid discovery port")
        }

        var services: [String: Set<String>] = [
            "A": ["10.0.0.2:9001", "10.0.0.3:9001"], "B": ["10.0.0.2:9001"], "C": []
        ]
        let first = NearbyComputer.list(services)
        try check(first.map(\.address) == ["10.0.0.2:9001", "10.0.0.3:9001"], "Duplicate host rows")
        services["A"] = nil
        try check(NearbyComputer.list(services) == [NearbyComputer(name: "B", address: "10.0.0.2:9001")],
                  "Losing a service removed another announcement for the same endpoint")
        services["B"] = nil
        try check(NearbyComputer.list(services).isEmpty, "Stale discovery result")
        let many = Set((1...50).map { "10.0.0.\($0):9001" })
        try check(NearbyComputer.list(["Many": many]).count == 32, "Unbounded discovery results")
        try check(Discovery.failureState(.dns(DNSServiceErrorType(kDNSServiceErr_PolicyDenied))) == .restricted &&
                  Discovery.failureState(.posix(.ENETDOWN)) == .unavailable, "Discovery error state")
        print("Passed Bonjour address filtering, deduplication, removal, limits and privacy states")
    }

    // The login is supplied by the ephemeral Rust test host. Treating it as a
    // restored grant avoids Keychain reads and writes in the test process.
    static func checkPairingSwitch(_ login: Login) async throws {
        let session = Session()
        session.connect(saved: login)
        for _ in 0..<200 where session.busy { try await Task.sleep(for: .milliseconds(20)) }
        guard let previous = session.active else { throw ClientError.invalid }
        session.pair(with: NearbyComputer(name: "Current", address: login.address))
        try check(!session.busy && session.pending == nil, "Re-paired the current host")
        session.pair(with: NearbyComputer(name: "Other", address: "127.0.0.1:1"))
        try check(session.busy && session.active?.id == previous.id, "Disconnected while switching")
        session.cancel()
        await Task.yield()
        try check(!session.busy && session.address == login.address && session.active?.id == previous.id,
                  "Cancelled switch lost the current host")
        session.pair(with: NearbyComputer(name: "Invalid", address: "invalid"))
        for _ in 0..<50 where session.busy { try await Task.sleep(for: .milliseconds(10)) }
        try check(session.failure != nil && session.address == login.address &&
                  session.active?.id == previous.id && session.rememberedAddress == login.address,
                  "Failed switch replaced saved authorization")
        print("Passed current, cancelled and rejected host changes")
    }
}
