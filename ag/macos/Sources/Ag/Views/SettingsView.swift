import AgKit
import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(Prefs.self) private var prefs
    @State private var login = Login.on
    @State private var refused = false

    var body: some View {
        @Bindable var prefs = prefs
        Form {
            Section("Dash") { DashField() }
            Section("Menu Bar") {
                Toggle("Show in menu bar", isOn: $prefs.menuBar)
                Toggle("Count of questions", isOn: $prefs.menuBarCount).disabled(!prefs.menuBar)
                Toggle("Show in Dock", isOn: $prefs.dock).disabled(!prefs.menuBar)
                Toggle("Badge on the Dock icon", isOn: $prefs.badge).disabled(!prefs.dock)
            }
            Section("Notifications") {
                Toggle("Questions", isOn: Binding(get: { prefs.notifyQuestions }, set: { prefs.notifyQuestions = $0; ask($0) }))
                Toggle("Agents that stop", isOn: Binding(get: { prefs.notifyStopped }, set: { prefs.notifyStopped = $0; ask($0) }))
                if refused { Button("Notifications are off for ag in System Settings…") { NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")!) }.buttonStyle(.link) }
            }
            Section("General") {
                Toggle("Open at login", isOn: Binding(get: { login }, set: { Login.on = $0; login = Login.on }))
                Toggle("Questions from anywhere with ⌃⌥A", isOn: $prefs.hotKey)
                LabeledContent("Version") {
                    if Update.shared.ready { Button("Restart to Update") { Update.shared.restart() } }
                    Text("\(Update.version) (\(Update.build))").textSelection(.enabled).help(Update.date?.formatted(date: .abbreviated, time: .shortened) ?? "")
                }
            }
        }
        .formStyle(.grouped)
        .frame(width: 460)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func ask(_ on: Bool) { if on { Task { refused = !(await model.notifier.ask()) } } }
}

/// The dash's address, and its token where it wants one. What is typed is tried before it is kept.
struct DashField: View {
    @Environment(Dash.self) private var dash
    @Environment(Prefs.self) private var prefs
    @State private var typed = ""
    @State private var token = ""
    @State private var wants = false
    @State private var trying = false
    @State private var wrong: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                TextField("Address", text: $typed, prompt: Text(prefs.managed.isEmpty ? "name:7795" : Endpoint(prefs.managed)?.label ?? prefs.managed)).labelsHidden().textFieldStyle(.roundedBorder).onSubmit(connect)
                if trying { ProgressView().controlSize(.small) } else { Button("Connect", action: connect).disabled(Endpoint(typed.isEmpty ? prefs.managed : typed) == nil) }
            }
            if wants || dash.trouble?.locked == true { SecureField("Token", text: $token).textFieldStyle(.roundedBorder).onSubmit(connect) }
            if let wrong { Text(wrong).font(.caption).foregroundStyle(Color.bad) }
            else if dash.reached, dash.trouble == nil, let at = dash.at { Label("\(at.label)\(dash.summary.version.isEmpty ? "" : " · ag \(dash.summary.version)")", systemImage: "checkmark.circle.fill").font(.caption).foregroundStyle(Color.ok) }
        }
        .onAppear { typed = prefs.address }
    }

    private func connect() {
        let address = typed.trimmingCharacters(in: .whitespaces), name = address.isEmpty ? prefs.managed : address
        guard let at = Endpoint(name, token: token.isEmpty ? Keychain.token(for: name) : token) else { wrong = "That is no address"; return }
        trying = true; wrong = nil
        Task {
            defer { trying = false }
            let net = Net(at)
            defer { net.close() }
            do {
                let o = try await net.get("/api/state?part=version")
                guard o.has("version") else { throw DashError(text: "\(at.label) isn't a dash") }
                // A link that carried a token: the token is kept apart from the address.
                let kept = address.isEmpty ? "" : at.port == Endpoint.defaultPort && at.scheme == "http" ? at.host : at.origin
                if let secret = at.token { Keychain.set(secret, for: kept.isEmpty ? prefs.managed : kept) }
                prefs.address = kept; typed = kept; token = ""; wants = false
                dash.connect(at)
            } catch {
                let e = DashError.of(error, at)
                wants = e.locked; wrong = e.text
            }
        }
    }
}
