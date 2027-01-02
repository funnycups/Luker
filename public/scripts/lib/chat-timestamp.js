// SPDX-License-Identifier: AGPL-3.0-or-later

// Unix epoch range [1e8, 1e11) unambiguously identifies second-precision
// timestamps between 1973-03-03T09:46:40Z (1e8 s) and 5138-11-16T09:46:40Z
// (1e11 s). Multiplying by 1000 maps [1e8, 1e11) onto [1e11, 1e14), which is
// the millisecond representation of the exact same calendar span and does not
// overlap [1e8, 1e11), making normalization deterministic and strictly idempotent.
export const EPOCH_SECONDS_LOWER_BOUND = 100_000_000;
export const EPOCH_SECONDS_UPPER_BOUND = 100_000_000_000;

export function normalizeChatTimestampMs(timestamp) {
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
        return timestamp;
    }
    if (timestamp >= EPOCH_SECONDS_LOWER_BOUND && timestamp < EPOCH_SECONDS_UPPER_BOUND) {
        return timestamp * 1000;
    }
    return timestamp;
}
