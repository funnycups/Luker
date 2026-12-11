// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        LukerDiagnosticsCenter.shared.start()
        LukerNotificationManager.shared.configure()
        LukerMetricKitSubscriber.shared.start()
        LukerLiveActivityController.shared.cleanupOrphanedActivities()
        #if DEBUG
        LukerDebugSmoke.runEarlyCrashTestIfRequested()
        #endif
        return true
    }

    func applicationWillTerminate(_ application: UIApplication) {
        LukerKeepAliveManager.shared.forceResetForProcessTermination()
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}
