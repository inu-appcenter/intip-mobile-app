Pod::Spec.new do |s|
  s.name           = 'IntipWebviewEdgeEffect'
  s.version        = '1.0.0'
  s.summary        = 'Hides the WKWebView top edge effect that iOS 26 draws over the status bar'
  s.description    = 'On iOS 26+, UIKit draws the WKWebView scrollView topEdgeEffect over the status bar, which becomes an opaque strip with a hairline when Reduce Transparency is on. This pod hides it at runtime for react-native-webview instances only'
  s.author         = ''
  s.homepage       = 'https://docs.expo.dev/modules/'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.frameworks = 'WebKit', 'UIKit'

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }

  s.source_files = "**/*.{h,m,swift}"
end
