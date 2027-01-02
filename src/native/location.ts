/**
 * Reads the device's position without ever prompting.
 *
 * Callers are things the user didn't explicitly ask a location for — a widget
 * refresh, or the web picking a default tab (bridge `getLocation`) — so an OS
 * permission dialog here would be unexplained. Permission is granted through
 * the app's own flows (see `permissions.ts`); this only uses what is already
 * allowed.
 */
import * as Location from 'expo-location';

export type Coordinate = { latitude: number; longitude: number };

/** A fix this recent is reused rather than waiting on a new one. */
const LAST_KNOWN_MAX_AGE_MS = 5 * 60 * 1000;

/** How long to wait for a fresh fix before giving up. */
const CURRENT_POSITION_TIMEOUT_MS = 5_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}

/** The current position, or null without permission or a timely fix. May throw. */
export async function readGrantedPosition(): Promise<Coordinate | null> {
  const { granted } = await Location.getForegroundPermissionsAsync();
  if (!granted) return null;

  const lastKnown = await Location.getLastKnownPositionAsync({ maxAge: LAST_KNOWN_MAX_AGE_MS });
  const fix =
    lastKnown ??
    (await withTimeout(
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      CURRENT_POSITION_TIMEOUT_MS,
    ));
  return fix ? { latitude: fix.coords.latitude, longitude: fix.coords.longitude } : null;
}
