// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

// Consumer-wiring integration coverage for the shared
// `inspect_bound_preset` tool. Verifies `iteration-library/tools/index.js`
// re-exports the shared module as `characterPresetsReads`.
//
// The shared executor itself is covered exhaustively in
// `inspect-bound-preset-tool.test.js`.

test('iteration-library/tools/index.js re-exports characterPresetsReads namespace', async () => {
    const mod = await import('/scripts/iteration-library/tools/index.js');
    expect(mod.characterPresetsReads).toBeDefined();
    expect(mod.characterPresetsReads.CHARACTER_PRESET_READ_TOOL_NAMES).toContain('inspect_bound_preset');
    expect(typeof mod.characterPresetsReads.isCharacterPresetReadTool).toBe('function');
    expect(typeof mod.characterPresetsReads.runCharacterPresetReadTool).toBe('function');
    expect(Array.isArray(mod.characterPresetsReads.CHARACTER_PRESET_READ_TOOL_DEFS)).toBe(true);
});
