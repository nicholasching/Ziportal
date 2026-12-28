// Shared by Settings, pairing and status exchange. Never infer a personal hostname.
export const deviceNameLimit = 120;

export function deviceName(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > deviceNameLimit ||
    /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value) ||
    !/[^\p{Z}\p{C}\p{M}]/u.test(value)
  )
    return;
  return value.trim();
}

export function defaultDeviceName(platform?: string) {
  switch (platform) {
    case 'macos':
    case 'darwin':
      return 'Mac';
    case 'windows':
    case 'win32':
      return 'Windows PC';
    case 'linux':
      return 'Linux PC';
    default:
      return 'Paired computer';
  }
}
