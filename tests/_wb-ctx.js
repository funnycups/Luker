// SPDX-License-Identifier: AGPL-3.0-or-later
// Test helper: the Workbench is no longer a `context.workbench` member; plugins reach
// it through `getContext().getExtensionApi('workbench')`. Tests that keep a plain
// `workbench: { ... }` mock on their fake context wrap it with this helper so the
// mock is served through that public entry point.

export function attachWorkbench(ctx) {
    const inner = ctx.getExtensionApi;
    ctx.getExtensionApi = (name, ...rest) => {
        if (name === 'workbench') {
            const wb = ctx.workbench;
            return wb ? { apiVersion: 1, ...wb } : null;
        }
        return typeof inner === 'function' ? inner(name, ...rest) : null;
    };
    return ctx;
}
