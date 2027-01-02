#if os(macOS)
import SwiftUI

extension Checks {
    private static func signingReport() throws -> SigningReport {
        let now = Date().timeIntervalSince1970
        let fixtures: [[String: Any]] = [
            ["id": "tv", "name": "客厅", "platform": "tvOS", "kind": "Apple TV", "model": "Apple TV 4K",
             "osVersion": "27.3", "online": true, "activity": "running", "version": "0.2.0",
             "installed": true, "enabled": true, "expiry": now + 28 * 3600, "next": now + 900,
             "candidate": now + 7 * 86400, "checked": now, "outcome": "waiting",
             "message": "已准备新签名，将在应用退出后重新检查。"],
            ["id": "phone", "name": "iPhone", "platform": "iOS", "kind": "iPhone", "model": "iPhone 17",
             "osVersion": "27.3", "online": true, "activity": "idle", "version": "0.2.0",
             "installed": true, "expiry": now + 6 * 86400, "checked": now],
            ["id": "watch", "name": "Apple Watch", "platform": "watchOS", "kind": "Apple Watch",
             "model": "Apple Watch SE", "osVersion": "27.3", "online": false, "activity": "unknown"]
        ]
        let json = try JSONSerialization.data(withJSONObject: ["devices": fixtures, "message": ""])
        return try JSONDecoder().decode(SigningReport.self, from: json)
    }

    static func signingChecks() throws {
        let center = SigningCenter()
        center.accept(try signingReport())
        try check(center.managedCount == 1 && center.menuVisible, "Sign-in menu state")
        try check(center.selected?.menuStatus == "等待应用退出", "Signing menu did not report playback protection")
        try check(center.selected?.canInstall == false && center.selected?.canRenew == true,
                  "Must permit local signing but defer replacement during playback")
        center.selection = "phone"
        try check(center.selected?.canInstall == true, "Idle device blocked")
        center.selection = "watch"
        try check(center.selected?.canInstall == false && center.selected?.canRenew == false,
                  "Watch app must be managed with the phone")
        center.accept(SigningReport(devices: [], message: "", error: "离线"))
        try check(center.managedCount == 1 && center.warning != nil, "Lost preferences after a tool error")
        print("Passed Mac signing window, playback protection and companion state checks")
    }

    static func signingScreens(_ directory: URL) async throws {
        _ = NSApplication.shared
        let center = SigningCenter()
        center.accept(try signingReport())
        for (name, appearance) in [("tv", ColorScheme.light), ("phone", .dark), ("watch", .light)] {
            center.selection = name
            try await capture(SigningView(center: center).environment(\.colorScheme, appearance),
                              CGSize(width: name == "tv" ? 946 : 856, height: name == "tv" ? 658 : 595),
                              directory.appendingPathComponent("signing-\(name).png"))
        }
    }
}
#endif
