import SwiftUI

/// The "Paused" tab while pregnancy tracking is paused: what's hidden, what keeps working, and the way back.
/// Dismiss hides the tab until tracking is paused again.
struct PausedView: View {
    @Environment(AppStore.self) private var store
    var onDismiss: () -> Void

    private var pausedLine: String {
        let when = (store.profile?.trackingPausedAt ?? store.now).formatted(.dateTime.month(.wide).day())
        let who = store.role(of: store.profile?.trackingPausedBy.flatMap(UUID.init)).map { store.name(for: $0) }
        return "Paused\(who.map { " by \($0)" } ?? "") on \(when)."
    }

    var body: some View {
        ZStack {
            Theme.dayCanvas.ignoresSafeArea()
            CenteredScroll {
                VStack(spacing: 16) {
                    CarryEmptyMark(size: 56)
                        .padding(.bottom, 4)
                    Text("Pregnancy tracking is paused")
                        .font(.system(size: 30, weight: .bold))
                        .foregroundStyle(Theme.dayText)
                        .multilineTextAlignment(.center)
                    Text("\(pausedLine) The timeline, weeks and baby updates are hidden on both phones. Meds, reminders and the morning note keep working.")
                        .font(.system(size: 17))
                        .foregroundStyle(Theme.daySecondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 420)
                    Button {
                        Haptics.tap()
                        store.setTrackingPaused(false)
                    } label: {
                        Text("Turn tracking back on")
                    }
                    .buttonStyle(BloomPrimaryButtonStyle())
                    .frame(maxWidth: 360)
                    .padding(.top, 6)
                    .accessibilityIdentifier("paused-resume")
                    Button {
                        Haptics.select()
                        onDismiss()
                    } label: {
                        Text("Dismiss")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(Theme.rose)
                            .frame(maxWidth: 360, minHeight: 44)
                    }
                    .buttonStyle(PressableStyle())
                    .accessibilityIdentifier("paused-dismiss")
                    Text("Dismiss hides this tab. You can turn tracking back on anytime in Settings.")
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.dayMuted)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 360)
                }
                .padding(32)
            }
        }
    }
}
