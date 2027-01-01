/**
 * File downloads.
 * Swift ref: `WKDownloadDelegate` -> "다운로드 완료" / "파일이 저장되었습니다.".
 *
 * iOS:     fired from `<WebView onFileDownload>`; we pull the file with
 *          react-native-blob-util into the app's document directory.
 * Android: `onFileDownload` is not emitted, so the WebView detects a
 *          downloadable navigation (Content-Disposition / known extension) and
 *          calls `saveDownload`, which hands off to the system DownloadManager
 *          (scoped storage, with a progress notification).
 */
import { Platform } from 'react-native';
import ReactNativeBlobUtil from 'react-native-blob-util';
import { nativeAlert } from '../../modules/intip-native-dialog';
import { STRINGS } from '../webview/constants';
import { fileNameFromUrl, sanitizeFileName } from './fileName';

function notifyComplete(): void {
  nativeAlert(STRINGS.download.title, STRINGS.download.message);
}

function stripDataUrlPrefix(base64OrDataUrl: string): string {
  const commaIdx = base64OrDataUrl.indexOf(',');
  return base64OrDataUrl.startsWith('data:') && commaIdx >= 0
    ? base64OrDataUrl.slice(commaIdx + 1)
    : base64OrDataUrl;
}

/**
 * Save base64 file content (e.g. fetched inside an authenticated WebView) to Downloads/Documents.
 * Throws on failure so callers such as the agent action executor can report errors accurately.
 */
export async function saveBase64DownloadOrThrow(
  base64Data: string,
  suggestedName: string,
): Promise<string> {
  const filename = sanitizeFileName(suggestedName || 'download_file', 'download_file');
  const { dirs } = ReactNativeBlobUtil.fs;
  const targetDir = Platform.OS === 'android' ? dirs.DownloadDir : dirs.DocumentDir;
  const targetPath = `${targetDir}/${filename}`;
  const cleanBase64 = stripDataUrlPrefix(base64Data);
  await ReactNativeBlobUtil.fs.writeFile(targetPath, cleanBase64, 'base64');
  if (Platform.OS === 'android') {
    try {
      await ReactNativeBlobUtil.fs.scanFile([{ path: targetPath, mime: 'application/pdf' }]);
    } catch {
      // MediaScanner notification is best-effort
    }
  }
  notifyComplete();
  return targetPath;
}

/**
 * Download `url` to the device and throw on failure.
 */
export async function saveDownloadOrThrow(url: string, suggestedName?: string): Promise<void> {
  const filename = suggestedName
    ? sanitizeFileName(suggestedName, 'download')
    : fileNameFromUrl(url);

  if (Platform.OS === 'android') {
    const { dirs } = ReactNativeBlobUtil.fs;
    await ReactNativeBlobUtil.config({
      addAndroidDownloads: {
        useDownloadManager: true,
        notification: true,
        mediaScannable: true,
        title: filename,
        path: `${dirs.DownloadDir}/${filename}`,
      },
    }).fetch('GET', url);
  } else {
    const { dirs } = ReactNativeBlobUtil.fs;
    const res = await ReactNativeBlobUtil.config({
      path: `${dirs.DocumentDir}/${filename}`,
    }).fetch('GET', url);
    const status = res.info()?.status ?? 200;
    if (status < 200 || status >= 300) {
      throw new Error(`다운로드 실패 (HTTP ${status})`);
    }
  }
  notifyComplete();
}

/**
 * Download `url` to the device. Routes to the Android DownloadManager (scoped
 * storage + notification) or to the iOS document directory.
 */
export async function saveDownload(url: string, suggestedName?: string): Promise<void> {
  try {
    await saveDownloadOrThrow(url, suggestedName);
  } catch (err) {
    console.warn('[downloads] failed', err);
  }
}
