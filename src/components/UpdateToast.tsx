import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { consumeJustUpdated, useOtaSnapshot } from "../native/otaUpdate";

const MESSAGE = "최신 버전으로 업데이트했어요";
const FADE_MS = 200;
const VISIBLE_MS = 2500;
/** Bottom offset above the safe area, clear of the web's bottom tab bar. */
const BOTTOM_OFFSET = 88;

/**
 * One-shot toast shown after the app restarted into a new OTA bundle. Waits
 * until the launch splash is gone so it is not hidden behind it, then fades in,
 * stays briefly and fades out. Never takes touches.
 */
export default function UpdateToast() {
  const { justUpdated, launchRevealed } = useOtaSnapshot();
  const insets = useSafeAreaInsets();
  const [visible, setVisible] = useState(false);
  const [opacity] = useState(() => new Animated.Value(0));
  const animationRef = useRef<Animated.CompositeAnimation | null>(null);

  useEffect(() => {
    if (!justUpdated || !launchRevealed || animationRef.current) return;
    // Consuming flips `justUpdated` and re-runs this effect, so the animation
    // must not be tied to this effect's cleanup (see the unmount effect below).
    consumeJustUpdated();
    setVisible(true);
    AccessibilityInfo.announceForAccessibility(MESSAGE);

    const animation = Animated.sequence([
      Animated.timing(opacity, { toValue: 1, duration: FADE_MS, useNativeDriver: true }),
      Animated.delay(VISIBLE_MS),
      Animated.timing(opacity, { toValue: 0, duration: FADE_MS, useNativeDriver: true }),
    ]);
    animationRef.current = animation;
    animation.start(() => setVisible(false));
  }, [justUpdated, launchRevealed, opacity]);

  useEffect(() => () => animationRef.current?.stop(), []);

  if (!visible) return null;

  return (
    <View
      pointerEvents="none"
      style={[styles.container, { bottom: insets.bottom + BOTTOM_OFFSET }]}
    >
      <Animated.View style={[styles.toast, { opacity }]}>
        <Text style={styles.text}>{MESSAGE}</Text>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    left: 24,
    right: 24,
    alignItems: "center",
  },
  toast: {
    backgroundColor: "rgba(28, 28, 30, 0.92)",
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  text: {
    color: "#FFFFFF",
    fontSize: 14,
    fontWeight: "500",
  },
});
