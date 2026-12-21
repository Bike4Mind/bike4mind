import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Tag a saved copy as downloaded (macOS quarantine, Windows Mark-of-the-Web), so apps such as
 * Office open it in Protected View. Best effort: a failure leaves the file usable, untagged.
 */
export async function markDownloaded(path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  try {
    if (platform === 'darwin') {
      const stamp = Math.floor(Date.now() / 1000).toString(16);
      await execFileAsync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${stamp};Bike4Mind;`, path]);
    } else if (platform === 'win32') {
      await writeFile(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    }
  } catch (error) {
    console.warn('[files] could not mark a downloaded file', error);
  }
}
