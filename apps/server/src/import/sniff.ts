import { inflateRawSync } from "node:zlib";
import { errorIssue, type Checked, type Rejected } from "./table.js";

// Checks an upload's content against its extension (ARCHITECTURE.md section 7: magic bytes for
// XLSX/ZIP and XLS/OLE, a UTF-8 text check for CSV and JSON), and looks inside ZIP files before a
// parser does, so a small file that expands to gigabytes is refused first.

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/** Most bytes a workbook's ZIP entries may expand to, together: 100 MiB (PROPOSAL, D39). */
export const ZIP_MAX_EXPANDED_BYTES = 100 * 1024 * 1024;

/** Most entries in a workbook's ZIP (PROPOSAL, D39). */
const ZIP_MAX_ENTRIES = 10_000;

export const isZip = (bytes: Buffer) => bytes.subarray(0, 4).equals(ZIP_MAGIC);
export const isOle = (bytes: Buffer) => bytes.subarray(0, 8).equals(OLE_MAGIC);

/**
 * The bytes as UTF-8 text: a NUL byte or an invalid UTF-8 sequence means the file is not the
 * text format its extension claims. A byte order mark is dropped.
 */
export function readUtf8Text(bytes: Buffer, format: "CSV" | "JSON"): Checked<string> {
  if (bytes.length === 0) {
    return { ok: false, issues: [errorIssue("empty_file", "The file is empty.")] };
  }
  let text: string;
  try {
    if (bytes.includes(0)) throw new TypeError("NUL byte");
    // `fatal` rejects invalid UTF-8; the byte order mark, if any, is dropped.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      issues: [
        errorIssue(
          "content_mismatch",
          `The file is not UTF-8 text, so it is not a ${format} file. Save it as ${format} (UTF-8) and try again.`,
        ),
      ],
    };
  }
  if (text.trim() === "") {
    return { ok: false, issues: [errorIssue("empty_file", "The file is empty.")] };
  }
  return { ok: true, value: text };
}

const unreadableZip = (): Rejected => ({
  ok: false,
  issues: [errorIssue("unparseable", "The workbook is damaged and could not be read.")],
});

/**
 * Lists a ZIP file's entry names after checking that every entry really expands to the size its
 * central directory states, and that together they stay under `ZIP_MAX_EXPANDED_BYTES`. Each
 * entry is inflated with that size as a hard cap, so a stated size cannot hide a larger payload.
 * ZIP64 archives, encrypted entries, and methods other than store and deflate are refused.
 */
export function inspectZip(bytes: Buffer): Checked<string[]> {
  // The end of central directory record: 22 bytes plus a comment of up to 65,535 bytes.
  const searchFrom = Math.max(0, bytes.length - 22 - 0xffff);
  let end = -1;
  for (let at = bytes.length - 22; at >= searchFrom; at -= 1) {
    if (bytes.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) return unreadableZip();
  const entries = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  if (entries > ZIP_MAX_ENTRIES) {
    return { ok: false, issues: [errorIssue("unparseable", "The workbook has too many parts.")] };
  }
  const names: string[] = [];
  let expanded = 0;
  try {
    for (let index = 0; index < entries; index += 1) {
      if (bytes.readUInt32LE(at) !== 0x02014b50) return unreadableZip();
      const flags = bytes.readUInt16LE(at + 8);
      const method = bytes.readUInt16LE(at + 10);
      const compressedSize = bytes.readUInt32LE(at + 20);
      const size = bytes.readUInt32LE(at + 24);
      const nameLength = bytes.readUInt16LE(at + 28);
      const extraLength = bytes.readUInt16LE(at + 30);
      const commentLength = bytes.readUInt16LE(at + 32);
      const localHeader = bytes.readUInt32LE(at + 42);
      const name = bytes.toString("utf8", at + 46, at + 46 + nameLength);
      at += 46 + nameLength + extraLength + commentLength;
      if (size === 0xffffffff || compressedSize === 0xffffffff || (flags & 0x1) !== 0) {
        return unreadableZip();
      }
      expanded += size;
      if (expanded > ZIP_MAX_EXPANDED_BYTES) {
        return {
          ok: false,
          issues: [
            errorIssue(
              "file_too_large",
              `The workbook expands to more than ${ZIP_MAX_EXPANDED_BYTES / (1024 * 1024)} MB.`,
            ),
          ],
        };
      }
      if (bytes.readUInt32LE(localHeader) !== 0x04034b50) return unreadableZip();
      const dataStart =
        localHeader +
        30 +
        bytes.readUInt16LE(localHeader + 26) +
        bytes.readUInt16LE(localHeader + 28);
      const data = bytes.subarray(dataStart, dataStart + compressedSize);
      if (data.length !== compressedSize) return unreadableZip();
      let actual: number;
      if (method === 0) actual = data.length;
      else if (method === 8)
        actual = inflateRawSync(data, { maxOutputLength: Math.max(size, 1) }).length;
      else return unreadableZip();
      if (actual !== size) return unreadableZip();
      names.push(name);
    }
  } catch {
    // Reads past the end of the file, or an entry that inflates past its stated size.
    return unreadableZip();
  }
  return { ok: true, value: names };
}
