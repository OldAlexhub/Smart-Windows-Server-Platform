import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

const relativeDll = "components/python/3.12.14+20260924/DLLs/zlib1.dll";
const vendorDll = resolve("vendor/python/3.12.14+20260924/DLLs/zlib1.dll");

it.skipIf(!existsSync(vendorDll))(
  "repairs only the known detached signature metadata, preserving every byte of DLL code",
  async () => {
    const module = "../scripts/prepare-windows-signing.mjs";
    const { prepareWindowsSigning } = await import(module);
    const temporary = mkdtempSync(join(tmpdir(), "nexus-signing-payload-"));
    try {
      const staged = join(temporary, relativeDll);
      mkdirSync(dirname(staged), { recursive: true });
      copyFileSync(vendorDll, staged);
      const original = readFileSync(vendorDll);
      const directory = original.readUInt32LE(0x3c) + 24 + 112 + 32;
      expect(prepareWindowsSigning(temporary)).toBe(true);
      const repaired = readFileSync(staged);
      expect(repaired.length).toBe(original.length);
      expect(repaired.subarray(0, directory)).toEqual(original.subarray(0, directory));
      expect(repaired.subarray(directory, directory + 8)).toEqual(Buffer.alloc(8));
      expect(repaired.subarray(directory + 8)).toEqual(original.subarray(directory + 8));
      expect(readFileSync(vendorDll)).toEqual(original);
      expect(prepareWindowsSigning(temporary)).toBe(false);
      // A different or damaged binary must never be silently normalized.
      const unknown = Buffer.from(original);
      unknown[original.length - 1] = unknown[original.length - 1]! ^ 1;
      writeFileSync(staged, unknown);
      expect(prepareWindowsSigning(temporary)).toBe(false);
      expect(readFileSync(staged)).toEqual(unknown);
    } finally {
      if (dirname(temporary) !== resolve(tmpdir())) throw new Error("Unexpected cleanup path");
      rmSync(temporary, { recursive: true, force: true });
    }
  },
);
