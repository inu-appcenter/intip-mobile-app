import ExpoModulesCore
import UIKit

/// 앱 실행 직후 edge effect 설치를 한 번만 한다. UIScene 기반 앱도 이 콜백은 받는다.
public class IntipWebviewEdgeEffectAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    WebViewEdgeEffectInstaller.shared.install()
    return true
  }
}
