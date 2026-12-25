export interface InstallHint {
  /** Most likely full path of pak0.pk3. */
  path: string;
  /** Other places worth trying. */
  others: string[];
  /** How to use a copied path in this system's file dialog. */
  how: string;
}

/**
 * Default locations used by the ET:Legacy installers. Browsers cannot open a file dialog in a given folder,
 * but every desktop dialog accepts a pasted path.
 */
export function installHint(platform: string): InstallHint | null {
  if (/android|iphone|ipad/i.test(platform)) return null;
  if (/win/i.test(platform)) {
    return {
      path: 'C:\\Program Files\\ETLegacy\\etmain\\pak0.pk3',
      others: [
        'C:\\Program Files (x86)\\ETLegacy\\etmain\\pak0.pk3',
        'C:\\Program Files (x86)\\Wolfenstein - Enemy Territory\\etmain\\pak0.pk3',
      ],
      how: 'paste it into "File name" and press Enter',
    };
  }
  if (/mac/i.test(platform)) {
    return {
      path: '~/Library/Application Support/etlegacy/etmain/pak0.pk3',
      others: ['/Applications/ET Legacy/etmain/pak0.pk3'],
      how: 'press Cmd+Shift+G, paste it and press Enter',
    };
  }
  return {
    path: '~/.etlegacy/etmain/pak0.pk3',
    others: ['~/etlegacy/etmain/pak0.pk3', '/usr/local/games/enemy-territory/etmain/pak0.pk3'],
    how: 'press Ctrl+L, paste it and press Enter',
  };
}

export function currentPlatform(): string {
  const data = (navigator as Navigator & { userAgentData?: { platform: string } }).userAgentData;
  return /android|iphone|ipad/i.test(navigator.userAgent) ? navigator.userAgent : data?.platform || navigator.platform;
}
