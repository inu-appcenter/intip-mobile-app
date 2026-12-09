import Foundation
import ObjectiveC
import UIKit
import WebKit

/// iOS 26+에서는 WKWebView의 스크롤뷰가 상태 바 위까지 `topEdgeEffect`를 그린다. 투명도 줄이기(Reduce
/// Transparency)가 켜져 있으면 불투명한 띠와 구분선으로 보이는데, 포털 웹이 safe area를 직접 처리하고
/// 자체 상단 fade를 그리므로 WKWebView 쪽만 숨기면 된다.
///
/// react-native-webview의 `RNCWKWebView`만 대상으로 한다. 다른 WKWebView나 UIScrollView는 전혀 건드리지
/// 않기 위해 `didMoveToWindow`는 WKWebView나 UIView 같은 상위 클래스가 아니라 RNCWKWebView에만
/// 추가/교체한다.
final class WebViewEdgeEffectInstaller {
  static let shared = WebViewEdgeEffectInstaller()

  private var installed = false

  private init() {}

  /// 여러 번 불러도 한 번만 설치한다.
  func install() {
    guard !installed else { return }
    installed = true
    // react-native-webview가 링크되어 있지 않으면 아무것도 하지 않는다.
    guard let webViewClass = NSClassFromString("RNCWKWebView") else { return }
    hookDidMoveToWindow(of: webViewClass)
  }

  private func hookDidMoveToWindow(of webViewClass: AnyClass) {
    let selector = #selector(UIView.didMoveToWindow)

    if Self.classOwnsMethod(webViewClass, selector) {
      // RNCWKWebView가 didMoveToWindow를 직접 구현하고 있으면 그 구현만 교체한다.
      guard let ownMethod = class_getInstanceMethod(webViewClass, selector) else { return }
      let originalImp = method_getImplementation(ownMethod)
      method_setImplementation(ownMethod, Self.makeHook(originalImp: originalImp, selector: selector))
    } else {
      // 상속받은 구현이면 RNCWKWebView에만 메서드를 추가하고, 블록 안에서 상위 클래스 구현을 호출한다.
      // WKWebView나 UIView 자체는 절대 수정하지 않는다.
      guard let superclass = class_getSuperclass(webViewClass),
            let superMethod = class_getInstanceMethod(superclass, selector),
            let originalImp = class_getMethodImplementation(superclass, selector),
            let typeEncoding = method_getTypeEncoding(superMethod) else { return }
      class_addMethod(
        webViewClass,
        selector,
        Self.makeHook(originalImp: originalImp, selector: selector),
        typeEncoding
      )
    }
  }

  /// 원래 구현을 호출한 뒤 위쪽 edge effect만 숨기는 훅 IMP를 만든다.
  private static func makeHook(originalImp: IMP, selector: Selector) -> IMP {
    let block: @convention(block) (WKWebView) -> Void = { webView in
      // 원래 구현을 먼저 호출한다. _cmd까지 그대로 넘긴다.
      let callOriginal = unsafeBitCast(originalImp, to: (@convention(c) (AnyObject, Selector) -> Void).self)
      callOriginal(webView, selector)
      guard webView.window != nil else { return }
      #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        // 위쪽 edge effect만 숨긴다. contentInset, 배경색, 나머지 세 edge는 그대로 둔다.
        webView.scrollView.topEdgeEffect.isHidden = true
      }
      #endif
    }
    return imp_implementationWithBlock(block)
  }

  /// 클래스가 해당 selector를 상속이 아니라 직접 구현하는지 확인한다.
  private static func classOwnsMethod(_ cls: AnyClass, _ selector: Selector) -> Bool {
    var count: UInt32 = 0
    guard let methods = class_copyMethodList(cls, &count) else { return false }
    defer { free(methods) }
    for index in 0..<Int(count) where method_getName(methods[index]) == selector {
      return true
    }
    return false
  }
}
