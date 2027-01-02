import Foundation

extension Client {
    var sync: SyncGateway {
        SyncGateway(request: { try self.request($0) }, fetch: { request, limit in
            do { return try await Transport.fetch(request, limit: limit).0 }
            catch ClientError.http(let status) { throw SyncIssue.http(status) }
        })
    }
}

extension Connection {
    // The home Session is never replaced. Neither pairing, Keychain writes nor
    // personal requests can be redirected through this temporary live client.
    @MainActor
    func openShared(group: String, entry: SharedDirectory.Publication, node: SharedDirectory.Node) async throws
        -> LiveDirectory {
        guard shared == nil, entry.available, entry.isLive, entry.nodes.contains(node) else {
            throw SyncIssue.unavailable
        }
        // Recheck both membership and source availability after the user's choice.
        let current = try await client.sync.directory()
        guard let row = current.groups.first(where: { $0.id == group })?.entries.first(where: { $0.id == entry.id }),
              row.available, row.kind == entry.kind, row.nodes.contains(node) else { throw SyncIssue.unavailable }
        let target: Client
        if let peer = node.peer {
            let grant = try await client.sync.grant(group: group, peer: peer)
            target = try Client(Login(address: grant.origin, token: grant.token))
            guard target.endpoint != client.endpoint else { throw SyncIssue.invalid }
        } else {
            target = client
        }
        let capabilities = try await target.capabilities()
        guard capabilities.liveTv == true, node.peer != nil || capabilities.scope == caps.scope
        else { throw SyncIssue.unavailable }
        let guide = row.kind == "guide"
        let source = SharedLiveSource(title: row.title, owner: node.label, sourceID: guide ? nil : node.localId,
                                      guide: guide, workspace: try await target.sync.workspace(),
                                      historyScope: client.pairingScope + "/" + group + "/" + (node.peer ?? "home") + "/")
        try Task.checkCancellation()
        let temporary = Connection(client: target, caps: capabilities, remembered: false,
                                   shared: source, personal: personal)
        return LiveDirectory(connection: temporary)
    }
}
