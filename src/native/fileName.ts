/**
 * Pure URL → filename derivation for downloads. Kept dependency-free (no
 * react-native / blob-util imports) so it is unit-testable on its own.
 */

/** Sanitize a download filename so path traversal segments cannot escape targetDir. */
export function sanitizeFileName(raw: string, fallback = 'download'): string {
  const withoutControls = Array.from(raw)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('')
    .trim();
  const base = withoutControls.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/\.\.+/g, '.')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned || fallback;
}

/** Derive a download filename from a URL's last path segment. */
export function fileNameFromUrl(url: string, fallback = 'download'): string {
  try {
    const path = new URL(url).pathname;
    const last = decodeURIComponent(path.split('/').filter(Boolean).pop() ?? '');
    return sanitizeFileName(last, fallback);
  } catch {
    return fallback;
  }
}
