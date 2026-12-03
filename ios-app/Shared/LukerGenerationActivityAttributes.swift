// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import ActivityKit
import Foundation

@available(iOS 16.2, *)
struct LukerGenerationActivityAttributes: ActivityAttributes, Sendable {
    enum Phase: String, Codable, Hashable, Sendable {
        case generating
        case done
        case stopped
    }

    struct ContentState: Codable, Hashable, Sendable {
        var phase: Phase
        var characterName: String
        var charCount: Int
        var previewText: String
        var timerStartDate: Date
        var completedElapsedSeconds: Int?

        var displayCharacterName: String {
            let trimmed = characterName.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "Luker" : trimmed
        }

        /// Compact badge label (up to 4 characters for CJK or 6 for ASCII) so
        /// the Dynamic Island compact leading slot never clips the timer.
        var compactLeadingTitle: String {
            let name = displayCharacterName
            let containsNonASCII = name.unicodeScalars.contains { !$0.isASCII }
            let limit = containsNonASCII ? 3 : 6
            if name.count <= limit {
                return name
            }
            return String(name.prefix(limit))
        }

        var characterInitial: String {
            let name = displayCharacterName
            return name.first.map { String($0).uppercased() } ?? "L"
        }

        /// Clamps `timerStartDate` to `<= now` and `< Date.distantFuture` so
        /// `safeTimerStartDate...Date.distantFuture` can never trap on clock skew.
        var safeTimerStartDate: Date {
            let now = Date()
            let earliest = now.addingTimeInterval(-86_400)
            return min(now, max(earliest, timerStartDate))
        }

        var formattedCompletedDuration: String {
            let rawSeconds = max(0, completedElapsedSeconds ?? Int(Date().timeIntervalSince(safeTimerStartDate)))
            let hours = rawSeconds / 3600
            let minutes = (rawSeconds % 3600) / 60
            let seconds = rawSeconds % 60
            if hours > 0 {
                return String(format: "%d:%02d:%02d", hours, minutes, seconds)
            }
            return String(format: "%d:%02d", minutes, seconds)
        }
    }

    var sessionId: String
}
