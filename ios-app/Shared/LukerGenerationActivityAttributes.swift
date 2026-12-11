// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import ActivityKit
import Foundation

struct LukerGenerationActivityAttributes: ActivityAttributes, Sendable {
    enum ActivityState: String, Codable, Hashable, Sendable {
        case generating
        case done
        case stopped
        case failed
    }

    struct ContentState: Codable, Hashable, Sendable {
        var state: ActivityState
        var characterName: String
        var charCount: Int
        var previewText: String
        var timerStartDate: Date
        var completedElapsedSeconds: Int?

        var displayCharacterName: String {
            let trimmed = characterName.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "Luker" : trimmed
        }

        var characterInitial: String {
            let name = displayCharacterName
            return name.first.map { String($0).uppercased() } ?? "L"
        }

        /// Clamps `timerStartDate` to `[now - 24h, now]` so ActivityKit
        /// `Text(timerInterval:countsDown:)` receives a valid lower bound even
        /// under clock skew, matching the 24-hour finite range in the widget.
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
