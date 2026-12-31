import AgKit
import AppKit
import UserNotifications

/// A notification for each question an agent is waiting on, answered in place, and for each agent that stops.
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    private weak var model: AppModel?
    private var told: Set<String> = []
    private var stopped: Set<String>?
    private var allowed = false
    /// Questions are told of only once one list has been read: what waited before the app opened is in the window.
    private var first = true

    func start(_ model: AppModel) {
        self.model = model
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories([Notifier.stoppedKind])
        if model.prefs.notifyQuestions || model.prefs.notifyStopped { Task { await ask() } }
    }

    @discardableResult func ask() async -> Bool {
        allowed = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        return allowed
    }

    private static let stoppedKind = UNNotificationCategory(identifier: "stopped", actions: [
        UNNotificationAction(identifier: "continue", title: "Continue"),
        UNTextInputNotificationAction(identifier: "message", title: "Message…", options: [], textInputButtonTitle: "Send", textInputPlaceholder: "Message"),
    ], intentIdentifiers: [])

    func questions(_ all: [Choice], on: Bool, seen: Bool) {
        let center = UNUserNotificationCenter.current(), open = Set(all.map(\.id))
        // A question answered anywhere takes its notification with it.
        Task {
            let gone = await center.deliveredNotifications().map(\.request).filter { r in (r.content.userInfo["question"] as? String).map { !open.contains($0) } ?? false }.map(\.identifier)
            if !gone.isEmpty { center.removeDeliveredNotifications(withIdentifiers: gone) }
        }
        let fresh = all.filter { !told.contains($0.id) }
        told = open
        if first { first = false; return }
        guard on, allowed, !seen else { return }
        for c in fresh { Task { await post(c) } }
    }

    private func post(_ c: Choice) async {
        let center = UNUserNotificationCenter.current()
        // Its options are its buttons; a typed reply where it takes one.
        var actions: [UNNotificationAction] = (c.single?.options ?? []).prefix(c.takesText ? 3 : 4).map { UNNotificationAction(identifier: "option:\($0.id)", title: Words.line($0.label, 40)) }
        if c.takesText { actions.append(UNTextInputNotificationAction(identifier: "text", title: "Reply…", options: [], textInputButtonTitle: "Send", textInputPlaceholder: "Your answer")) }
        let kind = UNNotificationCategory(identifier: "question-\(c.id.hashValue)", actions: actions, intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: "\(c.agent) is waiting on you", options: [])
        let old = await center.notificationCategories()
        // Those of questions no longer asked are let go.
        let live = Set(await center.deliveredNotifications().map(\.request.content.categoryIdentifier))
        center.setNotificationCategories(old.filter { !$0.identifier.hasPrefix("question-") || live.contains($0.identifier) }.union([kind]))
        let n = UNMutableNotificationContent()
        n.title = c.agent; n.subtitle = c.node; n.body = [c.title, c.message.map { Words.line($0, 200) }].compactMap { $0 }.joined(separator: "\n")
        n.sound = .default; n.threadIdentifier = "questions"; n.categoryIdentifier = kind.identifier; n.userInfo = ["question": c.id]; n.interruptionLevel = .timeSensitive
        try? await center.add(UNNotificationRequest(identifier: c.id, content: n, trigger: nil))
    }

    func sessions(_ s: Sessions, on: Bool) {
        let now = Sessions.stopped(s.sessions).filter { $0.stopped?.kind != "asked" }, keys = Set(now.map { "\($0.key)@\($0.stopped!.sinceMs)" })
        defer { stopped = keys }
        guard on, allowed, let before = stopped else { return }
        for x in now where !before.contains("\(x.key)@\(x.stopped!.sinceMs)") {
            let n = UNMutableNotificationContent()
            n.title = "\(x.title) stopped"; n.subtitle = x.host; n.body = x.stopped!.why; n.categoryIdentifier = "stopped"; n.threadIdentifier = "stopped"; n.userInfo = ["session": x.key]
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "stopped-\(x.key)", content: n, trigger: nil))
        }
    }

    // MARK: what is pressed

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent n: UNNotification) async -> UNNotificationPresentationOptions { [.banner, .list, .sound] }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive r: UNNotificationResponse) async {
        let info = r.notification.request.content.userInfo, action = r.actionIdentifier
        let question = info["question"] as? String, session = info["session"] as? String, text = (r as? UNTextInputNotificationResponse)?.userText
        await act(action, question: question, session: session, text: text)
    }

    private func act(_ action: String, question: String?, session: String?, text: String?) async {
        guard let model, action != UNNotificationDismissActionIdentifier else { return }
        if let id = question {
            guard let c = model.dash.questions.first(where: { $0.id == id }), action != UNNotificationDefaultActionIdentifier else { model.show(.questions, id); return }
            let body = action.hasPrefix("option:") ? Draft.option(c, String(action.dropFirst(7))) : Draft.text(c, text ?? "")
            let receipt = await model.dash.answer(c, body, quietly: true)
            if receipt?.settled != true { failed(c.agent, receipt?.said ?? "Not sent: \(model.dash.trouble?.text ?? "no answer from the dash")", ["question": id]) }
        } else if let key = session {
            switch action {
            case "continue": await model.dash.sessions("continue", [key], SessionActs.act([key], "continue"))
            case "message": if let text, !text.isEmpty { await model.dash.sessions("message", [key], SessionActs.message([key], text, steer: true)) }
            default: model.show(.sessions, key); return
            }
            if let n = model.dash.notice, n.bad { failed(n.text, n.detail.first ?? "", ["session": key]) }
        }
    }

    /// Nothing given on a notification is quietly dropped: it says why it was not sent.
    private func failed(_ title: String, _ why: String, _ info: [String: String]) {
        let n = UNMutableNotificationContent()
        n.title = title; n.body = why; n.userInfo = info
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: n, trigger: nil))
    }
}
