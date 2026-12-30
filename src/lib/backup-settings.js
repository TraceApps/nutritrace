/**
 * The settings a backup or an export has: all of them, but
 * - keys and passwords (a backup is a file in the open, in Documents or
 *   Downloads);
 * - what is this device's alone: its backup schedule, fingerprint sign-in,
 *   its camera, how far each wearable was read;
 * - another account's, kept in the same browser.
 * The same when restoring: older files had the keys, and those on the device
 * stay as they are.
 */
import { WRITE_ONLY_SETTINGS, ENCRYPTED_SETTINGS } from '../../server/lib/secret-setting-keys.js';

const THIS_DEVICE = new Set(['biometricLoginEnabled', 'scanCamId', 'scanEngine', 'aiKeyVerified']);

export const inBackup = key => !WRITE_ONLY_SETTINGS.has(key) && !ENCRYPTED_SETTINGS.has(key)
  && !THIS_DEVICE.has(key) && !/^localBackup|^wellness_lastSync_|^u\d+(@[^_]*)?_/.test(key);

export const backupSettings = all => Object.fromEntries(
  Object.entries(all && typeof all === 'object' && !Array.isArray(all) ? all : {}).filter(([k]) => inBackup(k)));
