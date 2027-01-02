import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { readGrantedPosition } from '../location';

type Fix = { coords: { latitude: number; longitude: number } };
const mockGetPermission = jest.fn<() => Promise<{ granted: boolean }>>();
const mockRequestPermission = jest.fn();
const mockLastKnown = jest.fn<() => Promise<Fix | null>>();
const mockCurrent = jest.fn<() => Promise<Fix>>();

jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  getForegroundPermissionsAsync: () => mockGetPermission(),
  requestForegroundPermissionsAsync: () => mockRequestPermission(),
  getLastKnownPositionAsync: () => mockLastKnown(),
  getCurrentPositionAsync: () => mockCurrent(),
}));

const CAMPUS = { latitude: 37.37469, longitude: 126.6327 };

describe('readGrantedPosition', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGetPermission.mockResolvedValue({ granted: true });
    mockLastKnown.mockResolvedValue(null);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns null without prompting when permission is not granted', async () => {
    mockGetPermission.mockResolvedValue({ granted: false });
    expect(await readGrantedPosition()).toBeNull();
    expect(mockRequestPermission).not.toHaveBeenCalled();
    expect(mockCurrent).not.toHaveBeenCalled();
  });

  it('reuses a recent fix', async () => {
    mockLastKnown.mockResolvedValue({ coords: CAMPUS });
    expect(await readGrantedPosition()).toEqual(CAMPUS);
    expect(mockCurrent).not.toHaveBeenCalled();
  });

  it('asks for a fresh fix when there is no recent one', async () => {
    mockCurrent.mockResolvedValue({ coords: CAMPUS });
    expect(await readGrantedPosition()).toEqual(CAMPUS);
  });

  it('gives up when a fresh fix takes too long', async () => {
    jest.useFakeTimers();
    mockCurrent.mockReturnValue(new Promise(() => {}));
    const result = readGrantedPosition();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(await result).toBeNull();
  });
});
