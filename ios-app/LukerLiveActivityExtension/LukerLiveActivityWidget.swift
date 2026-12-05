// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import ActivityKit
import SwiftUI
import WidgetKit

@available(iOS 16.2, *)
@main
struct LukerLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        LukerLiveActivityWidget()
    }
}

@available(iOS 16.2, *)
struct LukerLiveActivityWidget: Widget {
    private static let accentColor = Color(red: 0.45, green: 0.64, blue: 1.0)
    private static let doneColor = Color(red: 0.30, green: 0.85, blue: 0.52)
    private static let stoppedColor = Color(red: 0.96, green: 0.68, blue: 0.30)

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: LukerGenerationActivityAttributes.self) { context in
            LukerLockScreenLiveActivityView(state: context.state)
                .activityBackgroundTint(Color(red: 0.09, green: 0.10, blue: 0.12).opacity(0.88))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            let state = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 8) {
                        LukerAvatarBadge(
                            initial: state.characterInitial,
                            phase: state.phase,
                            size: 28
                        )
                        Text(state.displayCharacterName)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                    }
                    .padding(.leading, 2)
                }

                DynamicIslandExpandedRegion(.trailing) {
                    LukerLiveTimerText(
                        state: state,
                        font: .subheadline.weight(.semibold)
                    )
                    .padding(.trailing, 2)
                }

                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(Self.phaseColor(state.phase))
                                .frame(width: 6, height: 6)
                            Text(Self.statusSummary(for: state))
                                .font(.caption.weight(.medium))
                                .foregroundStyle(.white.opacity(0.85))
                                .lineLimit(1)
                            Spacer(minLength: 0)
                        }

                        if !state.previewText.isEmpty {
                            Text(state.previewText)
                                .font(.caption)
                                .foregroundStyle(.white.opacity(0.72))
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(.top, 2)
                }
            } compactLeading: {
                LukerPulseStatusIcon(phase: state.phase, fontSize: 10.5)
            } compactTrailing: {
                if state.phase == .generating {
                    Text("00:00")
                        .font(.system(size: 11, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .hidden()
                        .overlay(alignment: .trailing) {
                            Text(
                                timerInterval: state.safeTimerStartDate...state.safeTimerStartDate.addingTimeInterval(3599),
                                countsDown: false
                            )
                            .monospacedDigit()
                            .font(.system(size: 11, weight: .semibold, design: .rounded))
                            .foregroundStyle(Self.accentColor)
                            .multilineTextAlignment(.trailing)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                        }
                } else {
                    Text(state.formattedCompletedDuration)
                        .monospacedDigit()
                        .font(.system(size: 11, weight: .semibold, design: .rounded))
                        .foregroundStyle(Self.phaseColor(state.phase))
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
            } minimal: {
                LukerPulseStatusIcon(phase: state.phase, fontSize: 10.5)
            }
            .contentMargins(.horizontal, 4, for: .compactLeading)
            .contentMargins(.vertical, 2, for: .compactLeading)
            .contentMargins(.horizontal, 4, for: .compactTrailing)
            .contentMargins(.vertical, 2, for: .compactTrailing)
            .contentMargins(.all, 2, for: .minimal)
            .keylineTint(Self.phaseColor(state.phase))
        }
    }

    fileprivate static func phaseColor(_ phase: LukerGenerationActivityAttributes.Phase) -> Color {
        switch phase {
        case .generating:
            return accentColor
        case .done:
            return doneColor
        case .stopped:
            return stoppedColor
        }
    }

    fileprivate static func statusSummary(for state: LukerGenerationActivityAttributes.ContentState) -> String {
        switch state.phase {
        case .generating:
            if state.charCount > 0 {
                return String(
                    format: NSLocalizedString("live_activity_generating_with_count", comment: ""),
                    state.charCount
                )
            }
            return NSLocalizedString("live_activity_generating", comment: "")
        case .done:
            if state.charCount > 0 {
                return String(
                    format: NSLocalizedString("live_activity_done_with_count", comment: ""),
                    state.charCount
                )
            }
            return NSLocalizedString("live_activity_done", comment: "")
        case .stopped:
            return NSLocalizedString("live_activity_stopped", comment: "")
        }
    }
}

@available(iOS 16.2, *)
private struct LukerLockScreenLiveActivityView: View {
    let state: LukerGenerationActivityAttributes.ContentState

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 10) {
                LukerAvatarBadge(
                    initial: state.characterInitial,
                    phase: state.phase,
                    size: 32
                )

                VStack(alignment: .leading, spacing: 2) {
                    Text(state.displayCharacterName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)

                    HStack(spacing: 5) {
                        Circle()
                            .fill(LukerLiveActivityWidget.phaseColor(state.phase))
                            .frame(width: 6, height: 6)
                        Text(LukerLiveActivityWidget.statusSummary(for: state))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.white.opacity(0.82))
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 8)

                LukerLiveTimerText(
                    state: state,
                    font: .callout.weight(.semibold)
                )
            }

            if !state.previewText.isEmpty {
                Text(state.previewText)
                    .font(.caption)
                    .foregroundStyle(.white.opacity(0.75))
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }
}

@available(iOS 16.2, *)
private struct LukerLiveTimerText: View {
    let state: LukerGenerationActivityAttributes.ContentState
    let font: Font

    var body: some View {
        if state.phase == .generating {
            Text(
                timerInterval: state.safeTimerStartDate...state.safeTimerStartDate.addingTimeInterval(3599),
                countsDown: false
            )
            .monospacedDigit()
            .font(font)
            .foregroundStyle(LukerLiveActivityWidget.phaseColor(.generating))
            .multilineTextAlignment(.trailing)
            .frame(maxWidth: 68, alignment: .trailing)
        } else {
            HStack(spacing: 4) {
                Image(systemName: state.phase == .done ? "checkmark.circle.fill" : "stop.circle.fill")
                    .font(.caption.weight(.semibold))
                Text(state.formattedCompletedDuration)
                    .monospacedDigit()
                    .font(font)
            }
            .foregroundStyle(LukerLiveActivityWidget.phaseColor(state.phase))
        }
    }
}

@available(iOS 16.2, *)
private struct LukerAvatarBadge: View {
    let initial: String
    let phase: LukerGenerationActivityAttributes.Phase
    let size: CGFloat

    var body: some View {
        ZStack {
            Circle()
                .fill(LukerLiveActivityWidget.phaseColor(phase).opacity(0.22))
            Circle()
                .strokeBorder(LukerLiveActivityWidget.phaseColor(phase).opacity(0.55), lineWidth: 1)
            Text(initial)
                .font(.system(size: size * 0.46, weight: .bold, design: .rounded))
                .foregroundStyle(.white)
        }
        .frame(width: size, height: size)
    }
}

@available(iOS 16.2, *)
private struct LukerPulseStatusIcon: View {
    let phase: LukerGenerationActivityAttributes.Phase
    let fontSize: CGFloat

    var body: some View {
        let symbolName: String = {
            switch phase {
            case .generating: return "sparkles"
            case .done: return "checkmark.circle.fill"
            case .stopped: return "stop.circle.fill"
            }
        }()
        let base = Image(systemName: symbolName)
            .font(.system(size: fontSize, weight: .semibold))
            .foregroundStyle(LukerLiveActivityWidget.phaseColor(phase))

        if #available(iOS 17.0, *) {
            base.symbolEffect(.pulse, isActive: phase == .generating)
        } else {
            base
        }
    }
}
