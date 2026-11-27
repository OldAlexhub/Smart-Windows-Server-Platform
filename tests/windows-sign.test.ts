import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("NEXUS_SIGN")));

describe.skipIf(process.platform !== "win32")("Windows release signing", () => {
  let temporary: string;
  let helper: string;
  beforeAll(async () => {
    temporary = mkdtempSync(join(tmpdir(), "nexus-sign-test-"));
    helper = join(temporary, "unsigned [helper] & test.exe");
    const module = "../scripts/build-process-helper.mjs";
    (await import(module)).buildProcessHelper(helper);
  });
  afterAll(() => {
    if (dirname(temporary) !== resolve(tmpdir())) throw new Error("Unexpected test cleanup path");
    rmSync(temporary, { recursive: true, force: true });
  });

  function run(action = "Check", env: NodeJS.ProcessEnv = {}, file?: string) {
    return spawnSync(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(root, "scripts/windows-sign.ps1"),
        "-Action",
        action,
        ...(file ? ["-Path", file] : []),
      ],
      { env: { ...cleanEnv, ...env }, encoding: "utf8", windowsHide: true },
    );
  }

  it("requires a signing identity rather than silently producing an unsigned release", () => {
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No signing identity configured");
  });

  it("rejects incomplete cloud setup and ambiguous identities", () => {
    const partial = run("Check", { NEXUS_SIGN_METADATA: "missing.json" });
    expect(partial.status).toBe(1);
    expect(partial.stderr).toContain("requires both");
    const ambiguous = run("Check", { NEXUS_SIGN_METADATA: "missing.json", NEXUS_SIGN_CERT_THUMBPRINT: "A".repeat(40) });
    expect(ambiguous.status).toBe(1);
    expect(ambiguous.stderr).toContain("not both");
  });

  it("rejects a certificate which is not installed", () => {
    const result = run("Check", { NEXUS_SIGN_CERT_THUMBPRINT: "0".repeat(40) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("certificate was not found");
  });

  it("validates cloud metadata before invoking the signing provider", () => {
    const metadata = join(temporary, "metadata.json");
    writeFileSync(metadata, JSON.stringify({ Endpoint: "https://eus.codesigning.azure.net" }));
    const result = run("Check", { NEXUS_SIGN_DLIB: helper, NEXUS_SIGN_METADATA: metadata });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing CodeSigningAccountName");
  });

  it("rejects unsigned binaries without modifying them, including paths with special characters", () => {
    const before = readFileSync(helper);
    const result = run("Verify", {}, helper);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("verification failed");
    expect(readFileSync(helper)).toEqual(before);
  });

  it("aborts the actual signed build before changing existing staged files", () => {
    // Existing staged files are optional on clean checkouts.
    const paths = ["dist/app/VERSION", "dist/app/helpers/NexusProcess.exe", "dist/NexusSetup.exe"];
    const snapshot = () =>
      paths.map((path) => {
        try {
          const s = statSync(join(root, path));
          return [s.size, s.mtimeMs];
        } catch {
          return null;
        }
      });
    const before = snapshot();
    const result = spawnSync(process.execPath, [join(root, "scripts/build.mjs"), "--signed"], {
      env: cleanEnv,
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("No signing identity configured");
    expect(snapshot()).toEqual(before);
  });
});
