import { expect, it } from 'vitest';
import { installHint } from '../src/ui/install-paths';

it('picks the path for the operating system', () => {
  expect(installHint('Win32')!.path).toMatch(/^C:\\Program Files\\ETLegacy\\etmain/);
  expect(installHint('Windows')!.path).toMatch(/^C:/);
  expect(installHint('MacIntel')!.path).toMatch(/Library\/Application Support/);
  expect(installHint('Linux x86_64')!.path).toBe('~/.etlegacy/etmain/pak0.pk3');
  expect(installHint('Mozilla/5.0 (Linux; Android 16)')).toBeNull();
});
