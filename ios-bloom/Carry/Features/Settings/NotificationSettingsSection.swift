import SwiftUI

/// Settings > Notifications: every alert switch in one place, the same with pregnancy tracking on or off.
/// When the pregnancy is shared, either partner can set them for themselves, the other partner, or both.
struct NotificationSettingsSection: View {
    @Environment(AppStore.self) private var store
    @Environment(SyncEngine.self) private var sync
    @Environment(\.openURL) private var openURL

    var prefs: NotificationPrefs
    var permission: NotificationPermission

    enum Scope: Hashable { case me, partner, both }
    @State private var scope: Scope = .me
    @State private var saveFailed = false

    private var otherName: String { store.name(for: store.viewerRole.other) }
    private var myName: String { store.name(for: store.viewerRole) }
    private var hasPregnancy: Bool { store.account?.pregnancyID != nil }
    /// Partner switches show once the partner has joined and the server supports editing them.
    private var showsPartner: Bool { store.account?.partnerJoined == true && prefs.canEditPartner && prefs.partner != nil }
    private var effectiveScope: Scope { showsPartner ? scope : .me }

    var body: some View {
        Section {
            permissionRow
            if showsPartner {
                Picker("Settings for", selection: $scope) {
                    Text("Me").tag(Scope.me)
                    Text(otherName).tag(Scope.partner)
                    Text("Both").tag(Scope.both)
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("settings-notif-scope")
            }
            switchRow(.doseReminders, title: "Dose reminders",
                      caption: "At each dose, and when a no-food window starts or ends")
            switchRow(.liveActivity, title: "Live Activity",
                      caption: "Next dose and no-food time on the Lock Screen")
            if hasPregnancy {
                switchRow(.partnerAlerts, title: "Partner alerts", caption: partnerAlertsCaption)
            }
            switchRow(.morningNote, title: "Morning note",
                      caption: morningNoteCaption)
                .disabled(!sync.isSignedIn)
        } header: {
            Text("Notifications")
                .textCase(.uppercase)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Theme.dayMuted)
        } footer: {
            Text(footerText)
        }
        .listRowBackground(Theme.dayCard)
        .animation(.snappy, value: effectiveScope)
        .alert("Couldn't save", isPresented: $saveFailed) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("\(otherName)'s setting didn't change. Check your connection and try again.")
        }
    }

    // MARK: Rows

    private var permissionRow: some View {
        Button {
            Haptics.tap()
            if permission.status == .notDetermined {
                Task { await permission.allow() }
            } else if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                openURL(url)
            }
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Allowed on this iPhone").foregroundStyle(Theme.dayText)
                    if permission.checked && !permission.isOn {
                        Text("Nothing below can alert you until this is on.")
                            .font(.system(size: 13))
                            .foregroundStyle(Theme.dayMuted)
                    }
                }
                Spacer()
                if permission.isOn {
                    Text("On").foregroundStyle(Theme.daySecondary)
                } else if permission.checked {
                    Text("Off \u{00B7} Turn on")
                        .fontWeight(.medium)
                        .foregroundStyle(Theme.rose)
                }
                Image(systemName: "arrow.up.forward")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.dayMuted)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings-notifications")
    }

    private func switchRow(_ which: NotificationPrefs.Switch, title: String, caption: String) -> some View {
        // Signed out, no morning note is sent, so the switch shows off rather than a greyed-out on.
        let mine = which == .morningNote && !sync.isSignedIn ? false : value(which, in: prefs.mine)
        let theirs = prefs.partner.map { value(which, in: $0) }
        let isOn: Bool
        var detail = caption
        switch effectiveScope {
        case .me:
            isOn = mine
        case .partner:
            isOn = theirs ?? true
        case .both:
            isOn = mine && (theirs ?? true)
            if let theirs, theirs != mine {
                detail += "\nNow on for \(mine ? "you" : otherName) only"
            }
        }
        return Toggle(isOn: Binding(get: { isOn }, set: { set(which, $0) })) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(Theme.dayText)
                Text(detail)
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.dayMuted)
            }
        }
        .tint(Theme.rose)
        .accessibilityIdentifier("settings-notif-\(which.rawValue)")
    }

    private var morningNoteCaption: String {
        if !sync.isSignedIn { return "Sign in to get a note each morning" }
        return store.isTrackingPaused ? "A short recap of yesterday's meds" : "How Baby is growing and yesterday's meds"
    }

    private var partnerAlertsCaption: String {
        switch effectiveScope {
        case .me: "When \(otherName) logs a med you follow"
        case .partner: "When you log a med \(otherName) follows"
        case .both: "When either of you logs a med the other follows"
        }
    }

    // MARK: Changes

    private func set(_ which: NotificationPrefs.Switch, _ value: Bool) {
        Haptics.select()
        let scope = effectiveScope
        Task {
            if scope != .partner { await prefs.setMine(which, value) }
            if scope != .me, !(await prefs.setPartner(which, value)) { saveFailed = true }
        }
    }

    private func value(_ which: NotificationPrefs.Switch, in switches: NotificationPrefs.Switches) -> Bool {
        switch which {
        case .doseReminders: switches.doseReminders
        case .liveActivity: switches.liveActivity
        case .partnerAlerts: switches.partnerAlerts
        case .morningNote: switches.morningNote
        }
    }

    // MARK: Summary

    /// "On for you: dose reminders, Live Activity. Off: partner alerts." plus the partner's line.
    private var footerText: String {
        var lines = [summary(prefs.mine, who: "you")]
        if showsPartner, let partner = prefs.partner {
            lines.append(summary(partner, who: otherName))
            if effectiveScope != .me {
                lines.append("Dose reminders and the Live Activity change on \(otherName)'s iPhone next time Carry opens there.")
            }
        }
        if store.isShared {
            lines.append("Choose which of \(otherName)'s meds alert you on each med's page.")
        }
        return lines.joined(separator: "\n")
    }

    private func summary(_ switches: NotificationPrefs.Switches, who: String) -> String {
        var items: [(String, Bool)] = [("dose reminders", switches.doseReminders), ("Live Activity", switches.liveActivity)]
        if hasPregnancy { items.append(("partner alerts", switches.partnerAlerts)) }
        if sync.isSignedIn { items.append(("morning note", switches.morningNote)) }
        let on = items.filter(\.1).map(\.0)
        let off = items.filter { !$0.1 }.map(\.0)
        if off.isEmpty { return "On for \(who): everything." }
        if on.isEmpty { return "Off for \(who): everything." }
        return "On for \(who): \(on.joined(separator: ", ")). Off: \(off.joined(separator: ", "))."
    }
}
