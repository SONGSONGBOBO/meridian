import SwiftUI

struct NearbyComputers: View {
    let current: String?
    let choose: (NearbyComputer) -> Void
    @State private var discovery = Discovery()
    @State private var visible = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(alignment: .leading, spacing: television ? 26 : 14) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: television ? 32 : 12) {
                    heading
                    Spacer(minLength: 0)
                    refresh
                }
                VStack(alignment: .leading, spacing: 10) {
                    heading
                    refresh
                }
            }
            if discovery.hosts.isEmpty {
                status
                    .font(television ? .body : .callout)
                    .foregroundStyle(Color.primary.opacity(0.82))
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("nearby.status")
            } else {
                ForEach(discovery.hosts) { host in
                    if host.address == current {
                        row(host, connected: true)
                            .accessibilityElement(children: .combine)
                            .accessibilityIdentifier("nearby.current")
                    } else {
                        Button { choose(host) } label: { row(host, connected: false) }
                            .accessibilityIdentifier("nearby.pair")
                            #if os(tvOS)
                            .buttonStyle(.card)
                            #else
                            .buttonStyle(.plain)
                            #endif
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onAppear {
            visible = true
            if phase == .active { discovery.start() }
        }
        .onChange(of: phase) { _, next in
            if visible && next == .active { discovery.start() }
            else { discovery.stop() }
        }
        .onDisappear {
            visible = false
            discovery.stop()
        }
    }

    private var heading: some View {
        Text("附近的电脑")
            .font(television ? .title3.bold() : .headline)
            .fixedSize(horizontal: true, vertical: true)
            .accessibilityAddTraits(.isHeader)
    }

    private var refresh: some View {
        Button { discovery.refresh() } label: {
            Label("重新扫描", systemImage: "arrow.clockwise")
                .font(television ? .body : .callout)
                .fixedSize()
                .frame(minHeight: 44)
        }
        .accessibilityIdentifier("nearby.refresh")
        #if !os(tvOS)
        .buttonStyle(.plain)
        #endif
    }

    @ViewBuilder private var status: some View {
        switch discovery.state {
        case .idle, .searching:
            HStack(spacing: 14) {
                ProgressView().controlSize(.small)
                Text("正在查找 Meridian 电脑…")
            }
        case .empty:
            Text("未发现电脑。请确认设备在同一局域网，并在电脑上开启网络共享。")
        case .restricted:
            Text("本地网络访问受限。请检查系统的网络访问权限后重新扫描。")
        case .unresolved:
            Text("发现了电脑，但没有可用的局域网 IPv4 地址。请检查电脑端显示的共享地址。")
        case .unavailable:
            Text("暂时无法扫描。请检查网络后重试，或手动输入电脑地址。")
        case .found:
            EmptyView()
        }
    }

    private func row(_ host: NearbyComputer, connected: Bool) -> some View {
        HStack(spacing: television ? 18 : 10) {
            Image(systemName: "desktopcomputer")
                .font(television ? .title3 : .body)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(host.name).font(.headline).lineLimit(1)
                    .minimumScaleFactor(0.76).truncationMode(.middle)
                Text(host.address).font(.caption.monospacedDigit())
                    .foregroundStyle(Color.primary.opacity(0.8)).lineLimit(1).minimumScaleFactor(0.75)
            }
            Spacer(minLength: 0)
            if connected {
                Label("已连接", systemImage: "checkmark.circle.fill")
                    .font(.callout).foregroundStyle(Color.tide)
            } else {
                Text("申请配对").font(.callout.weight(.semibold)).fixedSize()
            }
        }
        .padding(television ? 26 : 12)
        .frame(maxWidth: .infinity, minHeight: television ? 104 : 64, alignment: .leading)
        .background(Color.primary.opacity(0.09), in: RoundedRectangle(cornerRadius: television ? 18 : 12))
        .contentShape(Rectangle())
    }
}

struct PairingApproval: View {
    let session: Session
    let ticket: Ticket

    var body: some View {
        Text("确认配对").font(.title.bold())
        Text(ticket.code)
            .font(.system(size: television ? 96 : 42, weight: .semibold, design: .monospaced))
            .tracking(television ? 10 : 5)
            .foregroundStyle(Color.tide)
            .minimumScaleFactor(0.65).lineLimit(1)
            .accessibilityLabel(ticket.code.map(String.init).joined(separator: " "))
        Text("在电脑的「授权设备」中核对这六位数字，然后批准 \(Session.device) 访问。申请 5 分钟内有效。")
            .fixedSize(horizontal: false, vertical: true)
        Button("取消申请") { session.cancel() }
            .accessibilityIdentifier("session.cancel")
    }
}
