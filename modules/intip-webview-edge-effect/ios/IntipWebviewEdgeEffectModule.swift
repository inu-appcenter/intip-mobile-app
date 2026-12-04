import ExpoModulesCore

/// 오토링킹용 빈 모듈. 실제 동작은 앱 실행 시점에 `WebViewEdgeEffectInstaller`가 설치한다.
public class IntipWebviewEdgeEffectModule: Module {
  public func definition() -> ModuleDefinition {
    Name("IntipWebviewEdgeEffect")
  }
}
