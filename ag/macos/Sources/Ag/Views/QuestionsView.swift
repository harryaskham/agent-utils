import AgKit
import SwiftUI

struct QuestionsView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash

    var body: some View {
        @Bindable var model = model
        let all = dash.questions
        Group {
            if !dash.reached { Reading() }
            else if all.isEmpty { ContentUnavailableView("Nothing waits on you", systemImage: "checkmark.circle") }
            else {
                HSplitView {
                    List(selection: $model.question) {
                        ForEach(all) { c in QuestionRow(choice: c).tag(c.id) }
                    }
                    .listStyle(.inset)
                    .frame(minWidth: 230, idealWidth: 300, maxWidth: 420)
                    Group {
                        if let c = all.first(where: { $0.id == model.question }) { QuestionDetail(choice: c).id(c.id + c.revision) }
                    }
                    .frame(minWidth: 380, maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .navigationTitle("Questions")
        .navigationSubtitle(all.isEmpty ? "" : "\(all.count) waiting")
        .follows(.pulse)
        // The one shown is answered or gone: on to the next.
        .onChange(of: all.map(\.id), initial: true) { old, new in
            guard model.question.map(new.contains) != true else { return }
            let at = model.question.flatMap(old.firstIndex) ?? 0
            model.question = new.isEmpty ? nil : new[min(at, new.count - 1)]
        }
    }
}

private struct QuestionRow: View {
    let choice: Choice
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(choice.title).lineLimit(2)
            HStack(spacing: 6) {
                Text(choice.agent).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                NodeName(choice.node)
                Spacer(minLength: 4)
                Ago(Words.millis(choice.modifiedAt)).font(.caption).foregroundStyle(.tertiary)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

struct QuestionDetail: View {
    let choice: Choice
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @FocusState private var typing: String?

    private var draft: Binding<Draft> { Binding(get: { dash.drafts[choice.id] ?? Draft() }, set: { dash.drafts[choice.id] = $0 }) }
    private var busy: Bool { dash.sending.contains(choice.id) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 8) {
                    Text(choice.agent).font(.headline)
                    NodeName(choice.host)
                    if let cwd = choice.cwd ?? choice.project { Text(Words.path(cwd)).font(.caption.monospaced()).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.head) }
                    Spacer()
                    if busy { ProgressView().controlSize(.small) }
                }
                Text(choice.title).font(.title2.weight(.semibold)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                if let m = choice.message { Prose(m) }
                if let w = choice.formWords { Prose(w) }
                if let form = choice.form.flatMap({ URL(string: $0.url) }) {
                    Button { form.openIfTrusted() } label: { Label("Open the Form", systemImage: "arrow.up.forward.app") }.help(choice.form?.name ?? "")
                }
                if let link = choice.url.flatMap(URL.init) { Link(destination: link) { Text(link.absoluteString).lineLimit(1) } }
                Attachments(items: choice.attachments)
                if let single = choice.single { options(single, instant: true) } else { questions }
                if !choice.takesText || choice.single == nil, !choice.questions.isEmpty || choice.kind != "chatInput" { submit }
            }
            .frame(maxWidth: 680, alignment: .leading)
            .padding(28)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .disabled(busy)
        .toolbar {
            ToolbarItem {
                SureButton("Decline", icon: "hand.thumbsdown", ask: "Decline this question?") { Task { await dash.answer(choice, Draft.decline(choice)) } }.help("Decline this question")
            }
        }
    }

    // MARK: one press

    private func options(_ q: Question, instant: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(q.options.enumerated()), id: \.element.id) { i, o in
                OptionButton(option: o, number: i + 1, multi: q.kind == "multi-select", on: draft.wrappedValue.picked[q.id]?.contains(o.id) == true) {
                    if instant { Task { await dash.answer(choice, Draft.option(choice, o.id)) } } else { pick(q, o) }
                }
                .modifier(NumberKey(number: instant && typing == nil ? i + 1 : nil))
            }
            if q.freeform {
                HStack(spacing: 8) {
                    field(q, prompt: "In your own words")
                    if instant { Button("Send") { sendText(q) }.disabled(words(q).isEmpty) }
                }
            }
        }
    }

    private func pick(_ q: Question, _ o: AskOption) {
        var now = draft.wrappedValue.picked[q.id] ?? []
        if let i = now.firstIndex(of: o.id) { now.remove(at: i) } else if q.kind == "multi-select" { now.append(o.id) } else { now = [o.id] }
        draft.wrappedValue.picked[q.id] = now
    }

    private func words(_ q: Question) -> String { (draft.wrappedValue.typed[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    private func sendText(_ q: Question) { let t = words(q); if !t.isEmpty { Task { await dash.answer(choice, Draft.text(choice, t)) } } }

    private func field(_ q: Question, prompt: String) -> some View {
        TextField(prompt, text: Binding(get: { draft.wrappedValue.typed[q.id] ?? "" }, set: { draft.wrappedValue.typed[q.id] = $0 }), axis: q.number ? .horizontal : .vertical)
            .textFieldStyle(.roundedBorder).lineLimit(1...8)
            .frame(maxWidth: q.number ? 160 : .infinity)
            .focused($typing, equals: q.id)
            .onSubmit { if choice.takesText { sendText(q) } else if draft.wrappedValue.ready(choice) { accept() } }
    }

    // MARK: several questions

    @ViewBuilder private var questions: some View {
        ForEach(choice.questions) { q in
            VStack(alignment: .leading, spacing: 8) {
                let head = q.title ?? (choice.questions.count > 1 || q.message != choice.title ? q.message : "")
                if !head.isEmpty { Text(head).font(.headline) }
                if let t = q.title, t != q.message, q.message != choice.title { Text(q.message).foregroundStyle(.secondary) }
                switch q.kind {
                case "single-select", "multi-select": options(q, instant: false)
                case "boolean":
                    Picker(head, selection: Binding(get: { draft.wrappedValue.yesNo[q.id] }, set: { draft.wrappedValue.yesNo[q.id] = $0 })) {
                        Text("Yes").tag(true as Bool?); Text("No").tag(false as Bool?)
                    }
                    .pickerStyle(.segmented).labelsHidden().fixedSize()
                default: field(q, prompt: q.required ? "Your answer" : "Your answer, if any")
                }
            }
        }
    }

    private func accept() { let d = draft.wrappedValue; Task { await dash.answer(choice, d.accept(choice)) } }

    private var submit: some View {
        Button(choice.questions.isEmpty ? "Accept" : "Send Answer", action: accept)
            .buttonStyle(.borderedProminent).keyboardShortcut(.return, modifiers: .command)
            .disabled(!draft.wrappedValue.ready(choice))
    }
}

/// ⌘ and a number would go to a view; a number alone picks an option, but only while no
/// field has the keys: a figure typed in an answer must never send another one.
private struct NumberKey: ViewModifier {
    let number: Int?
    func body(content: Content) -> some View {
        if let number, number < 10 { content.keyboardShortcut(KeyEquivalent(Character("\(number)")), modifiers: []) } else { content }
    }
}

struct OptionButton: View {
    let option: AskOption
    let number: Int
    var multi = false
    var on = false
    let act: () -> Void
    @State private var over = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button(action: act) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    if multi { Image(systemName: on ? "checkmark.square.fill" : "square").foregroundStyle(on ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary)) }
                    else { Text("\(number)").font(.callout.monospacedDigit().weight(.semibold)).foregroundStyle(on ? AnyShapeStyle(.tint) : AnyShapeStyle(.tertiary)).frame(width: 14) }
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 8) {
                            Text(option.label).fontWeight(.medium).multilineTextAlignment(.leading)
                            if option.recommended { Tag("recommended", .accentColor) }
                        }
                        if let d = option.description { Text(d).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.leading) }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12).padding(.vertical, 9)
                .contentShape(.rect(cornerRadius: 8))
            }
            .buttonStyle(.plain)
            .background(on ? AnyShapeStyle(.tint.opacity(0.14)) : AnyShapeStyle(.quaternary.opacity(over ? 0.8 : 0.45)), in: .rect(cornerRadius: 8))
            .overlay { if on { RoundedRectangle(cornerRadius: 8).strokeBorder(.tint, lineWidth: 1.5) } }
            .onHover { over = $0 }
            .accessibilityAddTraits(on ? .isSelected : [])
            Attachments(items: option.attachments).padding(.leading, 36)
        }
    }
}

/// What an agent wrote, with the emphasis, code and links it wrote it with.
struct Prose: View {
    let text: String
    init(_ text: String) { self.text = text }
    static func read(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible))) ?? AttributedString(text)
    }
    var body: some View {
        Text(Prose.read(text)).textSelection(.enabled).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
            .environment(\.openURL, OpenURLAction { $0.openIfTrusted(); return .handled })
    }
}

/// Links and diffs shown with a question. The dash gives pictures no address, so only what they are called is said.
private struct Attachments: View {
    let items: [Attachment]
    var body: some View {
        ForEach(Array(items.enumerated()), id: \.offset) { _, a in
            switch a.kind {
            case "link":
                if let u = a.url.flatMap(URL.init) { Button { u.openIfTrusted() } label: { Label(a.title ?? u.absoluteString, systemImage: "link") }.buttonStyle(.link).help(a.description ?? u.absoluteString) }
            case "diff":
                DisclosureGroup(a.title ?? "Diff") { Diff(text: a.text ?? "") }
            default: Label(a.title ?? "Picture", systemImage: "photo").foregroundStyle(.secondary).help(a.description ?? "")
            }
        }
    }
}

private struct Diff: View {
    let text: String
    var body: some View {
        ScrollView(.horizontal) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(text.split(separator: "\n", omittingEmptySubsequences: false).prefix(400).enumerated()), id: \.offset) { _, line in
                    Text(line.isEmpty ? " " : String(line)).font(.callout.monospaced())
                        .foregroundStyle(line.hasPrefix("+") ? Color.ok : line.hasPrefix("-") ? .bad : line.hasPrefix("@") ? .secondary : .primary)
                }
            }
            .textSelection(.enabled).padding(10)
        }
        .background(.quaternary.opacity(0.4), in: .rect(cornerRadius: 6))
    }
}
