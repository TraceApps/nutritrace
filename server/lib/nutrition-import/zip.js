/**
 * Reads the one CSV an import needs out of an uploaded ZIP, refusing the
 * archive before anything is unpacked when it would take too much memory.
 *
 * A ZIP of a few megabytes can unpack to gigabytes, so the sizes each entry
 * declares in the archive's directory are checked first. A directory that
 * declares less than the data really holds gains nothing: adm-zip stops
 * unpacking at the declared size and throws, and stored (uncompressed)
 * entries can never be larger than the upload itself.
 */
import AdmZip from 'adm-zip';
import { IMPORT_LIMITS, ImportTooLargeError } from './common.js';

const mb = bytes => `${Math.round(bytes / (1024 * 1024))} MB`;

// A stored entry is copied as it is, whatever size it declares.
const declaredSize = entry => Math.max(entry.header.size, entry.header.compressedSize);

/**
 * @param {Buffer} buffer  the uploaded archive
 * @param {(names: string[]) => string|null} pick  chooses the entry to read
 * @param {typeof IMPORT_LIMITS} [limits]
 * @returns {string} the chosen entry as UTF-8 text
 */
export function readZipText(buffer, pick, limits = IMPORT_LIMITS) {
  let zip;
  let entries;
  try {
    zip = new AdmZip(buffer);
    // Read from the end of the archive, before one object per entry is made.
    if (zip.getEntryCount() > limits.zipEntries) {
      throw new ImportTooLargeError(`This ZIP has too many files to import (more than ${limits.zipEntries.toLocaleString('en-US')}).`);
    }
    entries = zip.getEntries().filter(e => !e.isDirectory);
  } catch (e) {
    if (e instanceof ImportTooLargeError) throw e;
    throw new Error(`Could not read ZIP: ${e.message}`);
  }

  let total = 0;
  for (const entry of entries) {
    total += declaredSize(entry);
    if (total > limits.zipTotalBytes) {
      throw new ImportTooLargeError(`This ZIP is too large to import. Its files can be ${mb(limits.zipTotalBytes)} at most once unpacked.`);
    }
  }

  const target = pick(entries.map(e => e.entryName));
  if (!target) {
    throw new Error('No meal-nutrition CSV found in the ZIP. Expected a file named "Nutritional Information.csv" or "Meal Level Nutrition Details.csv"');
  }
  const entry = entries.find(e => e.entryName === target);
  const tooLarge = () => new ImportTooLargeError(`The CSV in this ZIP is too large to import. The limit is ${mb(limits.zipEntryBytes)} once unpacked.`);
  if (declaredSize(entry) > limits.zipEntryBytes) throw tooLarge();

  let data;
  try { data = entry.getData(); }
  catch (e) { throw new Error(`Could not read ZIP: ${e.message}`); }
  if (data.length > limits.zipEntryBytes) throw tooLarge();
  return data.toString('utf8');
}
