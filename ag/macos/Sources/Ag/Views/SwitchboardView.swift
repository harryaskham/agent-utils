import AgKit
import SwiftUI

/// Who speaks through which sink and who listens on which microphone. A cable is dragged from an agent's jack to a sink
/// or a microphone, or from one of those to an agent; a press on a jack switches it.
struct SwitchboardView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @Environment(Prefs.self) private var prefs
    @State private var query = ""
    @State private var gone = false
    @State private var every = false
    @State private var inspecting = false
    /// A gesture that reaches many agents, waiting to be confirmed.
    @State private var asking: [Command]?

    var body: some View {
        @Bindable var prefs = prefs
        let board = dash.board
        Group {
            if let board {
                BoardField(board: board, agents: board.matching(query).filter { gone || !$0.gone }, sinks: board.sinks.filter { $0.pinned || every }, mics: board.sources.filter { $0.pinned || every }, run: run)
                    .overlay { if board.agents.isEmpty { ContentUnavailableView("No agent has spoken lately", systemImage: "waveform.slash") } }
            } else { Reading() }
        }
        .navigationTitle("Switchboard")
        .navigationSubtitle(board.map { b in
            ([dash.asOf(.board), Words.count(b.live.count, "agent"), "\(b.routed) routed", b.calls > 0 ? "\(b.calls) on a call" : nil].compactMap { $0 } + b.troubles.prefix(1)).joined(separator: " · ") } ?? "")
        .searchable(text: $query, placement: .toolbar, prompt: "Agent, node or #slot")
        .toolbar {
            ToolbarItem {
                Menu {
                    Picker("A microphone starts", selection: $prefs.voiceKind) { ForEach(["call", "stt", "ptt"], id: \.self) { Text($0).tag($0) } }.pickerStyle(.inline)
                    Toggle("One Agent at a Time", isOn: $prefs.oneAtATime)
                    Divider()
                    Toggle("Every Sink and Microphone", isOn: $every)
                    Toggle("Agents That Have Gone", isOn: $gone)
                    Divider()
                    Button("Ask Assumed Routes") { probe(board?.assumed.map(\.key) ?? []) }.disabled(board?.assumed.isEmpty != false)
                    Button("Renumber Slots") { Task { await dash.change("/api/switchboard/repin", [:], "Renumbered") } }
                } label: { Label("Board", systemImage: "slider.horizontal.3") }
                .help("What the board shows and starts")
            }
            ToolbarItem { Button { inspecting.toggle() } label: { Label("Speech", systemImage: "sidebar.trailing") }.help("How agents speak") }
        }
        .inspector(isPresented: $inspecting) {
            Group {
                if let board {
                    let keys = board.live.map(\.key).filter(model.routed.contains)
                    if keys.isEmpty { DefaultsInspector(board: board) } else { SoundInspector(board: board, keys: keys) }
                }
            }
            .inspectorColumnWidth(min: 270, ideal: 310, max: 420)
        }
        .follows(.board, .pulse)
        .confirmationDialog(asking.map { Plan.describe(board, $0) } ?? "", isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } })) {
            Button("Send to \(asking.map(Plan.reach) ?? 0) Agents") { if let c = asking { Task { await dash.send(c) } } }
        }
    }

    private func run(_ commands: [Command]?) {
        guard let commands else { dash.say("That name can't be sent in a command", bad: true); return }
        guard !commands.isEmpty else { dash.say("Nobody there to send it to", bad: true); return }
        if Plan.reach(commands) > Plan.confirmOver { asking = commands } else { Task { await dash.send(commands) } }
    }
    private func probe(_ keys: [String]) { Task { await dash.change("/api/switchboard/probe", ["agents": .strings(Array(keys.prefix(128)))], "Asked \(Words.count(keys.count, "agent"))") } }
}

/// The board itself.
struct BoardField: View {
    let board: Board
    let agents: [Agent]
    let sinks: [SoundPort]
    let mics: [SoundPort]
    let run: ([Command]?) -> Void
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @Environment(Prefs.self) private var prefs
    @State private var size = CGSize.zero
    @State private var scrolls = Scrolls()
    @State private var cable: Cable?
    /// The port whose routes stand out.
    @State private var pointed: BoardGeometry.End?
    @State private var anchor: String?
    @FocusState private var focused: Bool

    struct Cable: Equatable { var from: BoardGeometry.End; var at: CGPoint; var over: BoardGeometry.End? }

    /// How far each list is scrolled. Apart from the view, so that a scroll draws the wires again and not every row.
    @Observable final class Scrolls {
        var agents = 0.0
        var sinks = 0.0
        var mics = 0.0
        func on(_ g: BoardGeometry) -> BoardGeometry { var g = g; g.scroll = agents; g.sinkScroll = sinks; g.micScroll = mics; return g }
    }

    /// Where everything is with nothing scrolled.
    private var still: BoardGeometry {
        var g = BoardGeometry()
        g.width = size.width; g.height = size.height; g.agents = agents.map(\.key); g.sinks = sinks.map(\.id); g.mics = mics.map(\.id)
        return g
    }

    var body: some View {
        let g = still
        ZStack(alignment: .topLeading) {
            Wires(board: board, agents: agents, still: g, scrolls: scrolls, picked: model.routed, pointed: pointed, cable: cable)
            HStack(spacing: 0) {
                column("Microphones", mics, mic: true, g) { scrolls.mics = $0 }.frame(width: g.side)
                Spacer(minLength: 0).frame(width: g.gap)
                rows.frame(maxWidth: .infinity)
                Spacer(minLength: 0).frame(width: g.gap)
                column("Sinks", sinks, mic: false, g) { scrolls.sinks = $0 }.frame(width: g.side)
            }
        }
        .coordinateSpace(.named("board"))
        .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
        .contentShape(.rect)
        .onTapGesture { model.routed = []; pointed = nil }
        .focusable().focusEffectDisabled().focused($focused)
        .onKeyPress(keys: [.upArrow, .downArrow], phases: [.down, .repeat]) { step($0.key == .upArrow ? -1 : 1, extend: $0.modifiers.contains(.shift)); return .handled }
        .onKeyPress(.escape) { model.routed = []; return .handled }
        .onCommand(#selector(NSResponder.selectAll(_:))) { model.routed = Set(agents.filter { !$0.gone }.map(\.key)) }
        .onChange(of: cable == nil) { dash.held = cable != nil }
        .onChange(of: agents.map(\.key)) { _, keys in model.routed.formIntersection(keys) }
        .padding(.horizontal, 14)
        .animation(.snappy(duration: 0.18), value: cable?.over)
    }

    // MARK: agents

    private var rows: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(agents) { a in
                        AgentRow(agent: a, board: board, picked: model.routed.contains(a.key), over: cable?.over == .agent(a.key), kind: prefs.voiceKind, press: { press(a, $0) }, cable: drag)
                            .frame(height: BoardGeometry.row)
                            .onTapGesture { pick(a.key) }
                            .contextMenu { AgentMenu(board: board, keys: along(a.key), run: run) }
                            .accessibilityAddTraits(model.routed.contains(a.key) ? .isSelected : [])
                    }
                }
                .padding(.bottom, 60)
            }
            .scrollIndicators(.never)
            .onScrollGeometryChange(for: Double.self) { $0.contentOffset.y + $0.contentInsets.top } action: { scrolls.agents = $1 }
            .padding(.top, BoardGeometry.top)
            .onAppear { if let k = model.routed.first { reader.scrollTo(k, anchor: .center) } }
            .onChange(of: anchor) { if let anchor { reader.scrollTo(anchor) } }
        }
    }

    private func pick(_ key: String) {
        focused = true
        let flags = NSEvent.modifierFlags
        if flags.contains(.command) { model.routed.formSymmetricDifference([key]) }
        else if flags.contains(.shift), let from = anchor.flatMap({ a in agents.firstIndex { $0.key == a } }), let to = agents.firstIndex(where: { $0.key == key }) {
            model.routed.formUnion(agents[min(from, to)...max(from, to)].filter { !$0.gone }.map(\.key)); return
        } else { model.routed = [key] }
        anchor = key
    }
    private func step(_ by: Int, extend: Bool) {
        guard !agents.isEmpty else { return }
        let at = anchor.flatMap { a in agents.firstIndex { $0.key == a } } ?? (by > 0 ? -1 : agents.count)
        let key = agents[min(max(at + by, 0), agents.count - 1)].key
        if extend { model.routed.insert(key) } else { model.routed = [key] }
        anchor = key
    }
    /// The agent, and those picked with it where it is one of them.
    private func along(_ key: String) -> [String] { model.routed.contains(key) ? [key] + agents.map(\.key).filter { model.routed.contains($0) && $0 != key } : [key] }

    private func press(_ a: Agent, _ end: BoardGeometry.End) {
        switch end {
        case .jack(_, let c): run(Plan.turn(board, along(a.key), [c], on: !a.channel(c).on))
        case .mic:
            if a.call != nil { run(Plan.hangUp(board, along(a.key))) }
            else if let mic = mics.first(where: \.running) ?? mics.first { run(Plan.plugIn(board, along(a.key), mic, kind: prefs.voiceKind, exclusive: prefs.oneAtATime)) }
        default: break
        }
    }

    // MARK: ports

    private func column(_ title: String, _ ports: [SoundPort], mic: Bool, _ g: BoardGeometry, _ scrolled: @escaping (Double) -> Void) -> some View {
        ScrollView {
            VStack(spacing: BoardGeometry.portGap) {
                ForEach(ports) { p in
                    let end = BoardGeometry.End.port(p.id, mic: mic)
                    PortBox(port: p, mic: mic, routed: board.routed(to: p).count, over: cable?.over == end, pointed: pointed == end)
                        .frame(height: BoardGeometry.portHeight)
                        .onHover { over in if cable == nil { if over { pointed = end } else if pointed == end { pointed = nil } } }
                        .gesture(drag(end))
                        .contextMenu { portMenu(p, mic) }
                }
                let off = BoardGeometry.End.off(mic: mic)
                Label(mic ? "Hang up" : "Off", systemImage: mic ? "phone.down" : "speaker.slash")
                    .font(.callout).foregroundStyle(cable?.over == off ? AnyShapeStyle(Color.bad) : AnyShapeStyle(.tertiary))
                    .frame(maxWidth: .infinity, minHeight: BoardGeometry.portHeight)
                    .background { RoundedRectangle(cornerRadius: 8).strokeBorder(style: .init(lineWidth: 1, dash: [4, 4])).foregroundStyle(cable?.over == off ? AnyShapeStyle(Color.bad) : AnyShapeStyle(.quaternary)) }
                    .contentShape(.rect)
                    .contextMenu {
                        let keys = agents.map(\.key).filter(model.routed.contains)
                        Button(mic ? "Hang Up the Selection" : "Silence the Selection") { run(mic ? Plan.hangUp(board, keys) : Plan.turn(board, keys, [.tts, .narrate], on: false)) }.disabled(keys.isEmpty)
                    }
            }
            .padding(.bottom, 60)
        }
        .scrollIndicators(.never)
        .scrollBounceBehavior(.basedOnSize)
        .onScrollGeometryChange(for: Double.self) { $0.contentOffset.y + $0.contentInsets.top } action: { scrolled($1) }
        .padding(.top, BoardGeometry.top)
        .overlay(alignment: .topLeading) { Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary).padding(.top, 10).padding(.leading, 4) }
    }

    @ViewBuilder private func portMenu(_ p: SoundPort, _ mic: Bool) -> some View {
        let picked = agents.map(\.key).filter(model.routed.contains), here = board.routed(to: p).map(\.key)
        if mic { Button("\(prefs.voiceKind.capitalized) from the Selection") { run(Plan.plugIn(board, picked, p, kind: prefs.voiceKind, exclusive: prefs.oneAtATime)) }.disabled(picked.isEmpty) }
        else {
            Button("Speech and Narration of the Selection Here") { run(Plan.route(board, picked, [.tts, .narrate], to: p)) }.disabled(picked.isEmpty)
            Button("Speech Here") { run(Plan.route(board, picked, [.tts], to: p)) }.disabled(picked.isEmpty)
            Button("Narration Here") { run(Plan.route(board, picked, [.narrate], to: p)) }.disabled(picked.isEmpty)
        }
        Divider()
        Button("Select Everyone on It") { model.routed = Set(here) }.disabled(here.isEmpty)
        Button("Copy Name") { NSPasteboard.copy(p.name) }
    }

    // MARK: cables

    private func drag(_ from: BoardGeometry.End) -> some Gesture {
        DragGesture(minimumDistance: 4, coordinateSpace: .named("board"))
            .onChanged { d in cable = Cable(from: from, at: d.location, over: scrolls.on(still).drop(from, x: d.location.x, y: d.location.y)) }
            .onEnded { d in
                let to = scrolls.on(still).drop(from, x: d.location.x, y: d.location.y)
                cable = nil
                if let to { run(BoardGeometry.commands(board, from, to, with: model.routed, kind: prefs.voiceKind, exclusive: prefs.oneAtATime)) }
            }
    }
}

/// Every route as a wire, and the cable in hand.
private struct Wires: View {
    let board: Board
    let agents: [Agent]
    let still: BoardGeometry
    let scrolls: BoardField.Scrolls
    let picked: Set<String>
    let pointed: BoardGeometry.End?
    let cable: BoardField.Cable?

    var body: some View {
        let g = scrolls.on(still)
        Canvas { ctx, size in
            func wire(_ a: (x: Double, y: Double)?, _ b: (x: Double, y: Double)?, _ color: Color, live: Bool, assumed: Bool, strong: Bool, faint: Bool) {
                guard let a, let b, max(a.y, b.y) > 0, min(a.y, b.y) < size.height else { return }
                ctx.stroke(Wires.path(a, b), with: .color(color.opacity(faint ? 0.09 : strong ? 0.95 : live ? 0.8 : 0.34)),
                           style: .init(lineWidth: strong || live ? 2.2 : 1.4, lineCap: .round, dash: assumed ? [5, 5] : []))
            }
            // Of a long board only the rows in view have their wires drawn, and those picked.
            let shown = g.shown, some = !picked.isEmpty || pointed != nil
            for (i, a) in agents.enumerated() where !a.gone && (shown.contains(i) || picked.contains(a.key)) {
                for c in VoiceChannel.allCases {
                    let ch = a.channel(c)
                    guard ch.on, let port = ch.port else { continue }
                    let end = BoardGeometry.End.port(port, mic: false), strong = picked.contains(a.key) || pointed == end
                    wire(g.mouth(.jack(a.key, c)), g.anchor(end), c.color, live: ch.live && !ch.muted, assumed: ch.assumed, strong: strong, faint: some && !strong)
                }
                if let call = a.call, let source = call.source {
                    let end = BoardGeometry.End.port(source, mic: true), strong = picked.contains(a.key) || pointed == end
                    wire(g.mouth(.mic(a.key)), g.anchor(end), .voice, live: !call.muted, assumed: false, strong: strong, faint: some && !strong)
                }
            }
            if let cable, let from = g.anchor(cable.from) {
                let to = cable.over.flatMap(g.anchor) ?? (cable.at.x, cable.at.y)
                ctx.stroke(Wires.path(from, to), with: .color(cable.color), style: .init(lineWidth: 3, lineCap: .round))
                ctx.fill(Path(ellipseIn: CGRect(x: to.0 - 5, y: to.1 - 5, width: 10, height: 10)), with: .color(cable.color))
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .mask(alignment: .top) { VStack(spacing: 0) { Color.clear.frame(height: BoardGeometry.top); Color.black } }
    }

    nonisolated static func path(_ a: (x: Double, y: Double), _ b: (x: Double, y: Double)) -> Path {
        Path { p in
            let bend = max(abs(b.x - a.x) * 0.5, 24) * (b.x > a.x ? 1 : -1)
            p.move(to: CGPoint(x: a.x, y: a.y))
            p.addCurve(to: CGPoint(x: b.x, y: b.y), control1: CGPoint(x: a.x + bend, y: a.y), control2: CGPoint(x: b.x - bend, y: b.y))
        }
    }
}

extension BoardField.Cable {
    var color: Color { switch from { case .jack(_, let c): c.color; case .port(_, mic: false): .accentColor; default: .voice } }
}

private struct AgentRow<G: Gesture>: View {
    let agent: Agent
    let board: Board
    let picked: Bool
    let over: Bool
    let kind: String
    let press: (BoardGeometry.End) -> Void
    let cable: (BoardGeometry.End) -> G

    var body: some View {
        HStack(spacing: 8) {
            Jack(letter: "mic", on: agent.call != nil, live: agent.call.map { !$0.muted } ?? false, assumed: false, color: .voice,
                 help: agent.call.map { "\($0.kind) \($0.muted ? "muted" : $0.phase). Press to hang up." } ?? "Press to start a \(kind), or drag to a microphone") { press(.mic(agent.key)) }
                .gesture(cable(.mic(agent.key)))
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    WorkingDot(working: agent.working)
                    Text(agent.title).lineLimit(1).fontWeight(.medium)
                    if agent.solo { Tag("solo", .accentColor) } else if agent.focus { Tag("focus", .accentColor) }
                }
                HStack(spacing: 6) {
                    NodeName("\(agent.host) #\(agent.slot)")
                    let own = board.own(agent)
                    if !own.isEmpty { Text(own.joined(separator: " · ")).font(.caption).foregroundStyle(.tertiary).lineLimit(1) }
                }
            }
            Spacer(minLength: 4)
            HStack(spacing: 4) { jack(.tts); jack(.narrate) }
        }
        .padding(.horizontal, 4)
        .frame(maxHeight: .infinity)
        .opacity(agent.gone ? 0.4 : 1)
        .contentShape(.rect)
        .background(picked ? AnyShapeStyle(.tint.opacity(0.18)) : over ? AnyShapeStyle(.tint.opacity(0.3)) : AnyShapeStyle(.background.secondary.opacity(0.7)), in: .rect(cornerRadius: 8).inset(by: 1.5))
        .disabled(agent.gone)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(agent.title), \(agent.host)")
    }

    private func jack(_ c: VoiceChannel) -> some View {
        let ch = agent.channel(c), port = ch.port.flatMap(board.sink)
        return Jack(letter: c == .tts ? "waveform" : "text.bubble", on: ch.on, live: ch.live && !ch.muted, assumed: ch.assumed, color: c.color,
                    help: "\(c.label): \(ch.on ? port?.name ?? "on" : "off")\(ch.assumed ? " (assumed)" : "")\(ch.muted ? ", muted" : ""). Press to switch it \(ch.on ? "off" : "on"), or drag to a sink.") { press(.jack(agent.key, c)) }
            .gesture(cable(.jack(agent.key, c)))
    }
}

/// One of an agent's sockets: filled while its route is on, ringed with dashes where the route is only assumed.
private struct Jack: View {
    let letter: String
    let on: Bool
    let live: Bool
    let assumed: Bool
    let color: Color
    let help: String
    let press: () -> Void
    @State private var over = false
    var body: some View {
        Button(action: press) {
            Image(systemName: letter).font(.system(size: 10, weight: .semibold)).foregroundStyle(on ? AnyShapeStyle(live ? AnyShapeStyle(.background) : AnyShapeStyle(color)) : AnyShapeStyle(.tertiary))
                .frame(width: BoardGeometry.jack - 4, height: BoardGeometry.jack - 4)
                .background { Circle().fill(on ? AnyShapeStyle(live ? color : color.opacity(0.16)) : AnyShapeStyle(.quaternary.opacity(0.5))) }
                .overlay { Circle().strokeBorder(on || over ? color : .secondary.opacity(0.3), style: .init(lineWidth: over ? 2 : 1.3, dash: assumed && on ? [3, 3] : [])) }
                .contentShape(.circle.inset(by: -4))
        }
        .buttonStyle(.plain).onHover { over = $0 }.help(help).accessibilityLabel(help).accessibilityValue(on ? "on" : "off")
        .frame(width: BoardGeometry.jack)
    }
}

private struct PortBox: View {
    let port: SoundPort
    let mic: Bool
    let routed: Int
    let over: Bool
    let pointed: Bool
    var body: some View {
        let color: Color = mic ? .voice : .ok
        HStack(spacing: 6) {
            Image(systemName: "circle.fill").font(.system(size: 6)).foregroundStyle(port.running || port.live > 0 ? AnyShapeStyle(color) : AnyShapeStyle(.quaternary))
            VStack(alignment: .leading, spacing: 0) {
                Text(mic ? port.mic : port.short).font(.callout.weight(.medium)).lineLimit(1).truncationMode(.middle)
                let uses = port.uses.joined(separator: " · ")
                if !uses.isEmpty { Text(uses).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
            }
            Spacer(minLength: 2)
            if routed > 0 { Text("\(routed)").font(.caption.monospacedDigit().weight(.semibold)).foregroundStyle(.secondary) }
        }
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(over ? AnyShapeStyle(.tint.opacity(0.3)) : AnyShapeStyle(.background.secondary), in: .rect(cornerRadius: 8))
        .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(over || pointed ? AnyShapeStyle(.tint) : AnyShapeStyle(.separator), lineWidth: over ? 2 : 1) }
        .contentShape(.rect)
        .help([port.name, port.description.isEmpty ? nil : port.description, port.state, port.others.isEmpty ? nil : "also \(port.others.joined(separator: ", "))"].compactMap { $0 }.joined(separator: " · "))
        .accessibilityElement(children: .combine)
    }
}

/// Everything that can be done to some agents, as a menu.
struct AgentMenu: View {
    let board: Board
    let keys: [String]
    let run: ([Command]?) -> Void
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @Environment(Prefs.self) private var prefs

    var body: some View {
        let these = keys.compactMap(board.agent), sinks = board.sinks.filter(\.pinned), mics = board.sources.filter(\.pinned)
        if let a = these.first {
            ForEach(VoiceChannel.allCases, id: \.self) { c in
                Toggle(c.label, isOn: Binding(get: { a.channel(c).on }, set: { run(Plan.turn(board, keys, [c], on: $0)) }))
                Menu("\(c.label) To") { ForEach(sinks) { s in Toggle(s.name, isOn: Binding(get: { a.channel(c).on && a.channel(c).port == s.id }, set: { _ in run(Plan.route(board, keys, [c], to: s)) })) } }
            }
            Toggle("Focus", isOn: Binding(get: { a.focus }, set: { run(Plan.mode(board, keys, "focus", on: $0)) }))
            Toggle("Solo", isOn: Binding(get: { a.solo }, set: { run(Plan.mode(board, keys, "solo", on: $0)) }))
            Divider()
            if let call = a.call {
                Button(call.muted ? "Unmute" : "Mute") { run(Plan.voiceVerb(board, keys, call.muted ? "unmute" : "mute")) }
                if call.mode == "ptt" { Button(call.talking ? "Send" : "Talk") { run(Plan.voiceVerb(board, keys, call.talking ? "send" : "talk")) } }
                Button("Hang Up") { run(Plan.hangUp(board, keys)) }
            } else {
                Menu("\(prefs.voiceKind.capitalized) From") { ForEach(mics) { m in Button(m.mic) { run(Plan.plugIn(board, keys, m, kind: prefs.voiceKind, exclusive: prefs.oneAtATime)) } } }
            }
            Divider()
            Button("Ask Its Routes") { Task { await dash.change("/api/switchboard/probe", ["agents": .strings(keys)], "Asked \(keys.count == 1 ? a.title : Words.count(keys.count, "agent"))") } }
            Button("Show in Sessions") { model.picked = Set(keys); model.show(.sessions) }
        }
    }
}
