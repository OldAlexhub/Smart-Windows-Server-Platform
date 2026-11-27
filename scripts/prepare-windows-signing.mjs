import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// This exact pinned Python DLL has a certificate directory at EOF, but no
// certificate bytes. Windows can load its code, but SignTool rejects the dangling
// directory (0x800700C1), and `signtool remove /s` cannot remove it either.
// Repair only this known input in staging; never change the downloaded vendor copy
// or normalize an unknown/corrupted binary. Subsequent signed copies are untouched.
export function prepareWindowsSigning(appDirectory) {
  const file = join(appDirectory, "components/python/3.12.14+20260924/DLLs/zlib1.dll");
  if (!existsSync(file)) return false;
  const bytes = readFileSync(file);
  if (
    createHash("sha256").update(bytes).digest("hex") !==
    "6d4697d8007bdd2e918c5227dad630e7a56d83847af005b7fd60a5c6de6065ca"
  )
    return false;
  const certificateDirectory = bytes.readUInt32LE(0x3c) + 24 + 112 + 4 * 8;
  if (
    bytes.readUInt32LE(certificateDirectory) !== bytes.length ||
    bytes.readUInt32LE(certificateDirectory + 4) !== 12064
  ) {
    throw new Error("Unexpected certificate directory in the pinned Python zlib DLL.");
  }
  bytes.fill(0, certificateDirectory, certificateDirectory + 8);
  writeFileSync(file, bytes);
  console.log("Prepared the pinned Python zlib DLL's detached certificate metadata for signing.");
  return true;
}
