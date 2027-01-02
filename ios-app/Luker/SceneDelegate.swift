// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import UIKit

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        installQuickActions()

        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = ViewController()
        window.makeKeyAndVisible()
        self.window = window

        for context in connectionOptions.urlContexts {
            LukerDeepLinkRouter.shared.handle(context.url)
        }
        if let shortcutItem = connectionOptions.shortcutItem {
            _ = handleShortcutItem(shortcutItem)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            LukerDeepLinkRouter.shared.handle(context.url)
        }
    }

    func windowScene(
        _ windowScene: UIWindowScene,
        performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(handleShortcutItem(shortcutItem))
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        LukerRuntimeManager.shared.refreshSystemProxy()
        (window?.rootViewController as? ViewController)?.handleSceneWillEnterForeground()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        LukerRuntimeManager.shared.refreshSystemProxy()
        LukerNotificationManager.shared.refreshAuthorizationStatus()
        LukerNotificationManager.shared.clearDeliveredNotifications()
        LukerKeepAliveManager.shared.handleAppDidBecomeActive()
        LukerLiveActivityController.shared.handleAppDidBecomeActive()
        (window?.rootViewController as? ViewController)?.handleSceneDidBecomeActive()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        (window?.rootViewController as? ViewController)?.handleSceneDidEnterBackground()
        LukerKeepAliveManager.shared.handleAppDidEnterBackground()
    }

    private func installQuickActions() {
        let bundleId = Bundle.main.bundleIdentifier
            ?? (LukerBuildFlavor.isLite ? "com.luker.app.lite" : "com.luker.app")
        let endpointShortcut = UIApplicationShortcutItem(
            type: bundleId + LukerDeepLinkRouter.endpointShortcutTypeSuffix,
            localizedTitle: NSLocalizedString("endpoint_shortcut_title", comment: ""),
            localizedSubtitle: LukerEndpointConfig.shared.selection.customBaseURL?.host,
            icon: UIApplicationShortcutIcon(systemImageName: "network")
        )
        UIApplication.shared.shortcutItems = [endpointShortcut]
    }

    private func handleShortcutItem(_ shortcutItem: UIApplicationShortcutItem) -> Bool {
        if shortcutItem.type.hasSuffix(LukerDeepLinkRouter.endpointShortcutTypeSuffix) {
            LukerDeepLinkRouter.shared.requestEndpointSettings()
            return true
        }
        return false
    }
}
