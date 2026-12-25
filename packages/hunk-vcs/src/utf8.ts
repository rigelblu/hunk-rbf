/** Preserves literal UTF-8 data and refuses malformed UTF-16 before encoding. */
import { createHash } from "node:crypto";

/** Tests UTF-16 without repairing lone surrogates into replacement characters. */
export function isValidUtf16(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

/** Computes a literal input receipt; the caller keeps it out of diagnostics. */
export function utf8Receipt(text: string) {
  if (!isValidUtf16(text)) throw new Error("Invalid UTF-16 input.");
  const bytes = new TextEncoder().encode(text);
  return {
    encoding: "utf-8" as const,
    byteLength: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** Decodes complete native bytes strictly, preserving a literal leading BOM. */
export function decodeStrictUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
