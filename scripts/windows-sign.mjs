import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One signer for staged helpers and Tauri's app, uninstaller, and installer. */
export function createWindowsSigner(root, required = false, local = false) {
  const configured = Object.keys(process.env).some((key) => key.startsWith("NEXUS_SIGN_") && process.env[key]);
  if (!required && !configured && !local) return null;
  if (process.platform !== "win32") throw new Error("Signed Nexus builds require Windows.");
  if (required && local)
    throw new Error("Choose --signed for public signing or --local-sign for privately managed PCs.");
  const cmd = join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    join(root, "scripts/windows-sign.ps1"),
  ];
  let identity;
  const localDirectory = join(root, ".nexus-dev/local-signing");
  if (local) {
    if (configured) throw new Error("Clear NEXUS_SIGN_* settings before using the managed local signing identity.");
    execFileSync(
      cmd,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(root, "scripts/setup-local-signing.ps1"),
        "-Directory",
        localDirectory,
      ],
      { stdio: "inherit", windowsHide: true },
    );
    identity = JSON.parse(readFileSync(join(localDirectory, "identity.json"), "utf8").replace(/^\uFEFF/, ""));
    process.env.NEXUS_SIGN_CERT_THUMBPRINT = identity.Thumbprint;
    process.env.NEXUS_SIGN_CERT_STORE = "CurrentUser";
    args.push("-AllowLocalCertificate");
  }
  const run = (action, file) =>
    execFileSync(cmd, [...args, "-Action", action, ...(file ? ["-Path", file] : [])], {
      stdio: "inherit",
      windowsHide: true,
    });
  // Fail before build.mjs clears or replaces any existing output.
  run("Check");
  return {
    sign: (file) => run("Sign", file),
    verify: (file) => run("Verify", file),
    // Separate arguments preserve paths containing spaces and shell metacharacters.
    tauriConfig: { signCommand: { cmd, args: [...args, "-Action", "Sign", "-Path", "%1"] } },
    exportLocalTrust: () => {
      if (!local) return;
      const destination = join(root, "dist/LocalSigning");
      mkdirSync(destination, { recursive: true });
      cpSync(join(localDirectory, "NexusLocalSigning.cer"), join(destination, "NexusLocalSigning.cer"));
      const script = readFileSync(join(root, "scripts/trust-local-signing.ps1"), "utf8").replace(
        "__NEXUS_LOCAL_THUMBPRINT__",
        identity.Thumbprint,
      );
      const scriptPath = join(destination, "Trust-NexusCertificate.ps1");
      writeFileSync(scriptPath, script);
      run("Sign", scriptPath);
      writeFileSync(
        join(destination, "Trust Nexus on this PC.cmd"),
        [
          "@echo off",
          'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Trust-NexusCertificate.ps1" > "%~dp0Trust-Install.log" 2>&1',
          'set "NEXUS_TRUST_RESULT=%ERRORLEVEL%"',
          'type "%~dp0Trust-Install.log"',
          "pause",
          "exit /b %NEXUS_TRUST_RESULT%",
          "",
        ].join("\r\n"),
      );
      writeFileSync(
        join(destination, "README.txt"),
        [
          "Nexus Server - signing for privately managed PCs",
          "",
          `Certificate: ${identity.Subject}`,
          `Thumbprint: ${identity.Thumbprint}`,
          `Expires: ${identity.Expires}`,
          "",
          "Copy this entire LocalSigning folder and NexusSetup.exe to each PC you own.",
          'Right-click "Trust Nexus on this PC.cmd" and choose Run as administrator.',
          "Or use the PowerShell command below:",
          "Open PowerShell as administrator in this folder and run:",
          "powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\Trust-NexusCertificate.ps1",
          "",
          "Then run NexusSetup.exe. Trust applies to code signed by this certificate on this PC.",
          "The .cer file contains ONLY the public certificate. The private key stays on the build PC.",
          "Keep the build PC and Windows account: the private key is deliberately non-exportable.",
          "Local trust does not bypass SmartScreen or Smart App Control. No Windows protection is disabled.",
          "The Bypass option applies only to running this bootstrap script; it does not change the system policy.",
          "",
          "To remove this machine's trust later, run the same command with -Remove appended.",
          "The build account also has CurrentUser trust; remove that separately using -Scope CurrentUser -Remove.",
          "",
        ].join("\r\n"),
      );
      console.log(`Local certificate and trust instructions: ${destination}`);
    },
  };
}
