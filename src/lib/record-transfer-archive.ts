import {
  strToU8,
  Unzip,
  UnzipInflate,
  UnzipPassThrough,
  unzipSync,
  zipSync,
} from "fflate";
import {
  TRANSFER_MAX_BYTES,
  TRANSFER_README,
  transferFilesSchema,
  type TransferFile,
} from "./record-transfer";

const MAX_ARCHIVE_FILES = 60;
const STREAM_CHUNK_BYTES = 16 * 1024;
// Preserve any leading UTF-8 BOM verbatim so recordCsv() payloads round-trip losslessly.
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function createRecordArchive(files: TransferFile[]) {
  const entries = Object.create(null) as Record<string, Uint8Array>;
  const seen = new Set<string>();
  entries["README.txt"] = strToU8(TRANSFER_README);
  for (const file of files) {
    if (!/^[A-Za-z]+\.csv$/.test(file.name) || seen.has(file.name)) {
      throw new Error("ZIP contains an unsupported or duplicate filename.");
    }
    seen.add(file.name);
    entries[file.name] = strToU8(file.text);
  }
  return zipSync(entries, { level: 1 });
}

/** Validate central-directory structure without decompressing, then stream-decompress
 * while enforcing actual per-entry and total byte counters to defeat spoofed-header ZIP bombs. */
export function readRecordArchive(bytes: Uint8Array): TransferFile[] {
  if (bytes.length > TRANSFER_MAX_BYTES)
    throw new Error("The ZIP must be at most 5 MiB.");
  let declaredSize = 0;
  let declaredCount = 0;
  const expectedNames = new Set<string>();
  // Phase 1: parse EOCD, central directory, and ZIP64 extra fields without inflating any entry.
  unzipSync(bytes, {
    filter: (entry) => {
      if (entry.name === "README.txt") return false;
      declaredSize += entry.originalSize;
      declaredCount++;
      if (!/^[A-Za-z]+\.csv$/.test(entry.name) || expectedNames.has(entry.name))
        throw new Error("ZIP contains an unsupported or duplicate filename.");
      expectedNames.add(entry.name);
      if (declaredSize > TRANSFER_MAX_BYTES || declaredCount > MAX_ARCHIVE_FILES)
        throw new Error("Expanded CSV data exceeds the import limits.");
      return false;
    },
  });

  // Phase 2: stream-decompress local entries and enforce actual decompressed byte limits
  // per entry and in total so a forged header claiming a small originalSize cannot exhaust memory.
  const files: TransferFile[] = [];
  const seenNames = new Set<string>();
  let actualTotalBytes = 0;
  let actualCount = 0;
  const state: { failure: Error | null } = { failure: null };
  let unfinishedEntries = 0;

  const unzipper = new Unzip((file) => {
    if (state.failure) return;
    if (file.name === "README.txt") return;
    actualCount++;
    if (
      !/^[A-Za-z]+\.csv$/.test(file.name) ||
      seenNames.has(file.name) ||
      !expectedNames.has(file.name)
    ) {
      state.failure = new Error(
        "ZIP contains an unsupported or duplicate filename.",
      );
      return;
    }
    seenNames.add(file.name);
    if (actualCount > MAX_ARCHIVE_FILES) {
      state.failure = new Error("Expanded CSV data exceeds the import limits.");
      return;
    }
    unfinishedEntries++;
    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    let completed = false;
    file.ondata = (err, chunk, final) => {
      if (state.failure) {
        file.terminate();
        return;
      }
      if (err) {
        state.failure = err instanceof Error ? err : new Error(String(err));
        file.terminate();
        return;
      }
      entryBytes += chunk.byteLength;
      actualTotalBytes += chunk.byteLength;
      if (
        entryBytes > TRANSFER_MAX_BYTES ||
        actualTotalBytes > TRANSFER_MAX_BYTES
      ) {
        state.failure = new Error(
          "Expanded CSV data exceeds the import limits.",
        );
        file.terminate();
        return;
      }
      if (chunk.byteLength > 0) chunks.push(chunk);
      if (final) {
        completed = true;
        unfinishedEntries--;
        const merged = new Uint8Array(entryBytes);
        let offset = 0;
        for (const part of chunks) {
          merged.set(part, offset);
          offset += part.byteLength;
        }
        files.push({ name: file.name, text: utf8Decoder.decode(merged) });
      }
    };
    try {
      file.start();
    } catch (error) {
      state.failure =
        error instanceof Error ? error : new Error(String(error));
    }
    if (
      !state.failure &&
      !completed &&
      file.compression === 0 &&
      file.size === 0
    ) {
      // Streaming Unzip emits empty chunks on final; leave unfinishedEntries tracking intact.
    }
  });
  unzipper.register(UnzipInflate);
  unzipper.register(UnzipPassThrough);

  for (let offset = 0; offset < bytes.length; offset += STREAM_CHUNK_BYTES) {
    const end = Math.min(offset + STREAM_CHUNK_BYTES, bytes.length);
    unzipper.push(bytes.subarray(offset, end), end === bytes.length);
    if (state.failure) throw state.failure;
  }
  if (bytes.length === 0) unzipper.push(bytes, true);
  if (state.failure) throw state.failure;
  if (unfinishedEntries !== 0 || seenNames.size !== expectedNames.size) {
    throw new Error("ZIP archive is truncated or mismatched.");
  }
  return transferFilesSchema.parse(files);
}
