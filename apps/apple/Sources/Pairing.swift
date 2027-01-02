import SwiftUI

#if os(tvOS)
let television = true
#else
let television = false
#endif

extension Color {
    static let tide = Color(red: 0.23, green: 0.83, blue: 0.81)
    static let ocean = Color(red: 0.03, green: 0.08, blue: 0.14)
}

struct Landscape: View {
    @State private var photo: CGImage?
    private static let background = Task.detached(priority: .utility) { () -> CGImage? in
        guard let url = Bundle.main.url(forResource: "fjords", withExtension: "webp"),
              let data = try? Data(contentsOf: url) else { return nil }
        return Artwork.decode(data, size: 1672)
    }

    var body: some View {
        Color.ocean.overlay {
            if let photo {
                Image(decorative: photo, scale: 1).resizable().scaledToFill()
            }
        }
        .clipped()
        .task { photo = await Self.background.value }
        .accessibilityHidden(true)
    }
}

struct Wordmark: View {
    var body: some View {
        HStack(spacing: television ? 18 : 10) {
            ZStack {
                Circle().stroke(.white.opacity(0.45), lineWidth: 1).padding(5)
                Ellipse().inset(by: 1).stroke(.white, lineWidth: 2)
                    .scaleEffect(x: 1.05, y: 0.38).rotationEffect(.degrees(-32))
                Circle().fill(Color.tide).scaleEffect(0.25)
            }
            .frame(width: television ? 66 : 40, height: television ? 66 : 40)
            .accessibilityHidden(true)
            Text("Meridian").font(.system(television ? .title : .title2, design: .rounded, weight: .semibold))
        }
    }
}

#if !os(tvOS)
private struct PairButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(minHeight: 46)
            .foregroundStyle(enabled ? Color.ocean : .white.opacity(0.75))
            .background(enabled ? Color.tide : .white.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
            .opacity(configuration.isPressed ? 0.72 : 1)
            .contentShape(Rectangle())
    }
}
#endif

struct PairingView: View {
    @Bindable var session: Session
    var openLive: () -> Void = {}
    @State private var discovery = Discovery()
    @State private var token = ""
    @State private var manual = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        GeometryReader { bounds in
            let wide = bounds.size.width >= 820 && bounds.size.height >= 500
            ScrollView {
                Group {
                    if wide {
                        HStack(alignment: .center, spacing: 48) {
                            VStack(alignment: .leading, spacing: 18) {
                                Wordmark()
                                Text("浏览共享文件\n看影片和直播")
                                    .font(.system(size: television ? 78 : 45, weight: .bold))
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            panel
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 24) {
                            Wordmark()
                            panel
                        }
                    }
                }
                .padding(.horizontal, wide ? bounds.size.width * 0.065 : 16)
                .padding(.vertical, 24)
                .frame(maxWidth: .infinity, minHeight: bounds.size.height)
            }
        }
        .background {
            Landscape().overlay {
                LinearGradient(colors: [.ocean.opacity(0.52), .ocean.opacity(0.18), .ocean.opacity(0.85)],
                               startPoint: .topLeading, endPoint: .bottomTrailing)
            }.ignoresSafeArea()
        }
        #if os(tvOS)
        .preferredColorScheme(.dark)
        #else
        .foregroundStyle(.white)
        .environment(\.colorScheme, .dark)
        #endif
        .onChange(of: phase, initial: true) { _, value in
            if value == .active { discovery.start() } else { discovery.stop() }
            if value == .background { session.cancel() }
        }
        .onDisappear { discovery.stop() }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: television ? 32 : 18) {
            if let ticket = session.pending {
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
            } else {
                Button {
                    openLive()
                } label: {
                    Label("看直播 · 无需连接电脑", systemImage: "tv")
                        .frame(maxWidth: .infinity, minHeight: television ? 56 : 44)
                }
                #if !os(tvOS)
                .buttonStyle(.bordered)
                #endif
                Divider()
                Text("连接电脑").font(.title.bold())
                Text("在电脑端打开「设置与系统 → 授权设备」，开启网络共享。")
                    .foregroundStyle(.white.opacity(0.82)).fixedSize(horizontal: false, vertical: true)
                if let saved = session.rememberedAddress, !session.busy {
                    Button {
                        Task { await session.reconnect() }
                    } label: {
                        Label("重新连接 \(saved)", systemImage: "arrow.clockwise").frame(maxWidth: .infinity)
                    }
                    Button("忘记已保存的连接", role: .destructive) { Task { await session.forget() } }
                }
                if !discovery.hosts.isEmpty {
                    VStack(alignment: .leading, spacing: television ? 20 : 10) {
                        ForEach(discovery.hosts.keys.sorted(), id: \.self) { address in
                            Button {
                                session.address = address
                                manual = false
                                token = ""
                            } label: {
                                HStack {
                                    Image(systemName: "desktopcomputer")
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(discovery.hosts[address] ?? "Meridian").lineLimit(1).truncationMode(.middle)
                                        Text(address).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                    }
                                    Spacer(minLength: 0)
                                    if session.address == address { Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.tide) }
                                }.frame(minHeight: 44).contentShape(Rectangle())
                            }.disabled(session.busy)
                        }
                    }
                }
                credentials.disabled(session.busy)
                if let failure = session.failure {
                    Label(failure, systemImage: "exclamationmark.circle")
                        .foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                }
                if session.busy {
                    HStack {
                        ProgressView()
                        Text("正在连接…")
                        Spacer()
                        Button("取消") { session.cancel() }
                    }
                } else {
                    Button {
                        session.connect(token: manual ? token : nil)
                        token = ""
                    } label: {
                        HStack {
                            Text(manual ? "连接" : "申请配对").fontWeight(.semibold)
                            Image(systemName: "arrow.right")
                        }.frame(maxWidth: .infinity, minHeight: television ? 56 : 38)
                    }
                    #if !os(tvOS)
                    .buttonStyle(PairButtonStyle())
                    .keyboardShortcut(.defaultAction)
                    #endif
                    .disabled(session.address.isEmpty || (manual && token.isEmpty))
                    Button(manual ? "使用电脑配对" : "已有令牌？手动连接") {
                        manual.toggle()
                        token = ""
                    }
                    #if !os(tvOS)
                    .buttonStyle(.plain).foregroundStyle(Color.tide).frame(minHeight: 44)
                    #endif
                }
            }
            Label("仅在可信局域网使用，HTTP 传输未加密。", systemImage: "network")
                .font(.caption).foregroundStyle(.white.opacity(0.72))
        }
        .padding(television ? 48 : 26)
        .frame(maxWidth: television ? 850 : 410, alignment: .leading)
        .background(Color.ocean.opacity(0.92), in: RoundedRectangle(cornerRadius: 26))
        .overlay { RoundedRectangle(cornerRadius: 26).stroke(.white.opacity(0.16)) }
        #if os(tvOS)
        .onExitCommand(perform: session.busy ? { session.cancel() } : nil)
        #endif
    }

    private var credentials: some View {
        VStack(alignment: .leading, spacing: television ? 20 : 8) {
            Text("电脑地址").font(.headline)
            #if os(iOS)
            TextField("电脑地址", text: $session.address, prompt: Text("192.168.1.20:9001").foregroundColor(.white.opacity(0.65)))
                .padding(.horizontal, 12).frame(minHeight: 46)
                .background(.white.opacity(0.10), in: RoundedRectangle(cornerRadius: 12))
                .keyboardType(.numbersAndPunctuation)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityLabel("电脑的局域网地址和端口")
            #else
            TextField("192.168.1.20:9001", text: $session.address)
                .accessibilityLabel("电脑的局域网地址和端口")
            #endif
            if manual {
                SecureField("访问令牌", text: $token)
                    #if os(iOS)
                    .padding(.horizontal, 12).frame(minHeight: 46)
                    .background(.white.opacity(0.10), in: RoundedRectangle(cornerRadius: 12))
                    #endif
            }
        }
        #if os(iOS)
        .textFieldStyle(.plain)
        #elseif !os(tvOS)
        .textFieldStyle(.roundedBorder).controlSize(.extraLarge)
        #endif
    }
}
