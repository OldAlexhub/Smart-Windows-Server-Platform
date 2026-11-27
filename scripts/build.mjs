#!/usr/bin/env node
/**
 * Builds the complete Nexus installation and the NexusSetup.exe installer.
 *
 *   node scripts/build.mjs              # stage dist/app + build installer
 *   node scripts/build.mjs --no-installer
 *   node scripts/build.mjs --skip-portable # leave an in-use portable copy and its data untouched
 *   node scripts/build.mjs --installer-only # package the already staged and verified dist/app
 *   node scripts/build.mjs --bundle-only # retry packaging the same staged app and compiled desktop
 *   node scripts/build.mjs --signed # require trusted, timestamped Windows signatures
 *   node scripts/build.mjs --local-sign # self-sign for PCs whose certificate trust you manage
 *
 * dist/app/ (installed to <Program Files>\Nexus Server\app):
 *   node/            node.exe + npm + corepack (runtime for Nexus and for Node applications)
 *   server/          main.mjs (bundled Core Service) + service-config.mjs
 *   ui/              control center (static files served by the service)
 *   components/      PostgreSQL, MongoDB, FerretDB, DuckDB extensions, Caddy, WinSW (pinned in components.json)
 *   helpers/         python/nexus, r/nexusR — imported by pipeline scripts
 *   scripts/         service.mjs (register / upgrade / remove the Windows service)
 */
import { execFileSync, execSync } from "node:child_process";
import { cpSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { packagePortable } from "./package-portable.mjs";
import { buildProcessHelper } from "./build-process-helper.mjs";
import { stageNpm, verifyNpm } from "./stage-npm.mjs";
import { createWindowsSigner } from "./windows-sign.mjs";
import { prepareWindowsSigning } from "./prepare-windows-signing.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist", "app");
const args = process.argv.slice(2);
const reuseStaging = args.includes("--installer-only") || args.includes("--bundle-only");
const step = (m) => console.log(`\n▸ ${m}`);
const npm = (a, cwd = root) => execSync(`npm ${a.join(" ")}`, { cwd, stdio: "inherit" });

// ---------------------------------------------------------------- brand
const brandSrc = readFileSync(join(root, "packages/shared/src/brand.ts"), "utf8");
const brand = (key) => brandSrc.match(new RegExp(`${key}:\\s*"([^"]+)"`))?.[1];
const productName = brand("productName");
const installerName = brand("installerName");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

step(`Building ${productName} ${version}`);
const signer = createWindowsSigner(root, args.includes("--signed"), args.includes("--local-sign"));
if (!signer) console.warn("Unsigned development build. Use npm run build:signed for a signed release.");
if (reuseStaging) {
  if (args.includes("--bundle-only") && !existsSync(join(root, "apps/desktop/src-tauri/target/release/Nexus.exe"))) throw new Error("Build the desktop app before retrying with --bundle-only.");
  if (!existsSync(join(out, "VERSION")) || !existsSync(join(out, "server", "main.mjs"))) throw new Error("Build dist/app before using --installer-only.");
  verifyNpm(join(out, "node"));
  if (signer) prepareWindowsSigning(out);
  signer?.sign(join(out, "helpers", "NexusProcess.exe"));
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `& { $ErrorActionPreference = 'Stop'; . '${join(out, "scripts/ensure-runtime.ps1").replaceAll("'", "''")}'; Assert-NexusNativeComponents -Path '${out.replaceAll("'", "''")}' }`], { stdio: "inherit", windowsHide: true });
} else {
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// ---------------------------------------------------------------- components
step("Components (PostgreSQL, MongoDB, FerretDB, DuckDB extensions, Caddy, WinSW)");
execFileSync(process.execPath, [join(root, "scripts/fetch-components.mjs")], { stdio: "inherit" });
const manifest = JSON.parse(readFileSync(join(root, "components.json"), "utf8"));
for (const [name, c] of Object.entries(manifest.components)) {
  if (name === "npm") continue; // Installed under node/node_modules, never copied from the host.
  const src = join(root, "vendor", name, c.version);
  if (!existsSync(join(src, ".complete"))) throw new Error(`Component ${name} ${c.version} is missing.`);
  cpSync(src, join(out, "components", name, c.version), {
    recursive: true,
    // MongoDB's archive includes multi-gigabyte debugger symbols and mongos. Nexus needs only the
    // local mongod server plus its notices, keeping the offline installer reasonably sized.
    filter: name === "mongodb" ? (path) => !/\.(pdb)$/i.test(path) && !/[\\/]mongos\.exe$/i.test(path) && !/[\\/]vc_redist\.x64\.exe$/i.test(path) && !/[\\/]Install-Compass\.ps1$/i.test(path) : undefined,
  });
}

// ---------------------------------------------------------------- UI
step("Control center UI");
npm(["run", "build", "-w", "@nexus/ui"]);
cpSync(join(root, "apps/ui/dist"), join(out, "ui"), { recursive: true, filter: (p) => !p.endsWith(".map") });

// ---------------------------------------------------------------- server
step("Core Service bundle");
const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: "linked",
  legalComments: "none",
  // ESM output still needs `require` for bundled CommonJS dependencies.
  banner: {
    js: `import { createRequire as __nexusCreateRequire } from "node:module"; const require = __nexusCreateRequire(import.meta.url);`,
  },
  // DuckDB ships a native binary (.node) that can't be bundled; it is copied next to the bundle below.
  external: ["pg-native", "@duckdb/*"],
  logLevel: "warning",
};
await build({ ...common, entryPoints: [join(root, "apps/server/src/main.ts")], outfile: join(out, "server/main.mjs") });
await build({
  ...common,
  entryPoints: [join(root, "apps/server/src/service/winsw.ts")],
  outfile: join(out, "server/service-config.mjs"),
  sourcemap: false,
});
// Helper libraries pipeline scripts import (Python "nexus", R "nexusR").
cpSync(join(root, "packages/pipelines/helpers"), join(out, "helpers"), { recursive: true, filter: (p) => !/__pycache__/.test(p) });
buildProcessHelper(join(out, "helpers", "NexusProcess.exe"));
for (const pkg of readdirSync(join(root, "node_modules", "@duckdb"))) {
  if (pkg.startsWith("node-bindings-") && pkg !== `node-bindings-${process.platform}-${process.arch}`) continue;
  cpSync(join(root, "node_modules", "@duckdb", pkg), join(out, "server", "node_modules", "@duckdb", pkg), { recursive: true, dereference: true });
}
mkdirSync(join(out, "scripts"), { recursive: true });
cpSync(join(root, "scripts/service.mjs"), join(out, "scripts/service.mjs"));
cpSync(join(root, "scripts/service-settings.mjs"), join(out, "scripts/service-settings.mjs"));
cpSync(join(root, "scripts/desktop-user.mjs"), join(out, "scripts/desktop-user.mjs"));
cpSync(join(root, "scripts/ensure-runtime.ps1"), join(out, "scripts/ensure-runtime.ps1"));

// ---------------------------------------------------------------- node runtime
step("Node.js runtime");
const nodeDir = dirname(process.execPath);
mkdirSync(join(out, "node"), { recursive: true });
cpSync(process.execPath, join(out, "node", "node.exe"));
stageNpm(root, join(out, "node"), manifest.components.npm);
for (const tool of ["corepack"]) {
  const src = join(nodeDir, "node_modules", tool);
  if (existsSync(src)) cpSync(src, join(out, "node", "node_modules", tool), { recursive: true });
}
for (const f of ["LICENSE"]) if (existsSync(join(nodeDir, f))) cpSync(join(nodeDir, f), join(out, "node", f));

// ---------------------------------------------------------------- smoke test of the staged app
if (signer) prepareWindowsSigning(out);
step("Smoke test of the staged installation");
verifyNpm(join(out, "node"));
execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `& { . '${join(out, "scripts/ensure-runtime.ps1").replaceAll("'", "''")}'; Assert-NexusNativeComponents -Path '${out.replaceAll("'", "''")}' }`], { stdio: "inherit", windowsHide: true });
const smoke = await import(pathToFileURL(join(out, "server/service-config.mjs")).href);
if (
  !smoke.renderWinswXml({ installDir: out, nodeExe: "x", entry: "y", home: "z", logDir: "w", port: 1 }).includes("<id>")
) {
  throw new Error("service-config.mjs is broken");
}
writeFileSync(join(out, "VERSION"), `${productName} ${version}\n`);
signer?.sign(join(out, "helpers", "NexusProcess.exe"));

// ---------------------------------------------------------------- portable copy
// The same app folder plus start/stop scripts: runs from any folder or USB drive, nothing installed.
// A portable copy may itself be the running development server, so installer-only rebuilds can
// explicitly leave it (and the user data stored inside it) untouched.
if (!args.includes("--skip-portable")) {
  step("Portable copy");
  console.log(`  ${packagePortable(root)}`);
}

if (args.includes("--no-installer")) {
  signer?.exportLocalTrust();
  console.log(`\n✔ Staged ${out}`);
  process.exit(0);
}
}

// ---------------------------------------------------------------- installer
step("Installer (NSIS)");
const confPath = join(root, "apps/desktop/src-tauri/tauri.conf.json");
const conf = JSON.parse(readFileSync(confPath, "utf8"));
conf.productName = productName;
conf.version = version;
conf.app.windows[0].title = productName;
writeFileSync(confPath, JSON.stringify(conf, null, 2) + "\n");

const tauriConf = JSON.stringify({
  bundle: {
    active: true,
    targets: ["nsis"],
    publisher: brand("publisher"),
    copyright: brand("copyright"),
    shortDescription: brand("tagline"),
    resources: { "../../../dist/app/": "app/" },
    windows: {
      ...signer?.tauriConfig,
      nsis: {
        installMode: "perMachine",
        installerHooks: "installer-hooks.nsh",
        displayLanguageSelector: false,
        installerIcon: "icons/icon.ico",
      },
      webviewInstallMode: { type: "downloadBootstrapper", silent: true },
    },
  },
});
execFileSync(process.execPath, [join(root, "node_modules/@tauri-apps/cli/tauri.js"), args.includes("--bundle-only") ? "bundle" : "build", "--config", tauriConf], {
  cwd: join(root, "apps/desktop"),
  stdio: "inherit",
});

const bundleDir = join(root, "apps/desktop/src-tauri/target/release/bundle/nsis");
const built = readdirSync(bundleDir).find((f) => f.endsWith(`_${version}_x64-setup.exe`));
if (!built) throw new Error("The NSIS installer was not produced.");
if (signer) {
  signer.verify(join(out, "helpers", "NexusProcess.exe"));
  signer.verify(join(root, "apps/desktop/src-tauri/target/release", `${conf.mainBinaryName}.exe`));
  signer.verify(join(bundleDir, built));
  signer.exportLocalTrust();
}
mkdirSync(join(root, "dist"), { recursive: true });
const target = join(root, "dist", installerName);
// Publish only after the new installer exists. Keep older executables outside dist.
const previous = readdirSync(join(root, "dist"), { withFileTypes: true }).filter((f) => f.isFile() && /\.exe$/i.test(f.name));
if (previous.length) {
  const archive = join(root, ".nexus-dev", "release-archive", `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`);
  mkdirSync(archive, { recursive: true });
  for (const file of previous) renameSync(join(root, "dist", file.name), join(archive, file.name));
  console.log(`Previous installers archived: ${archive}`);
}
renameSync(join(bundleDir, built), target);
const sha256 = async (file) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
};
const portablePath = join(root, "dist", "NexusPortable.zip");
writeFileSync(join(root, "dist", "RELEASE.json"), JSON.stringify({
  installer: installerName,
  sha256: await sha256(target),
  verifiedAt: new Date().toISOString(),
  verificationScope: signer ? "build and Authenticode signatures" : "build",
  signing: signer ? {
    kind: args.includes("--local-sign") ? "privately-trusted" : "configured-signer",
    certificateThumbprint: process.env.NEXUS_SIGN_CERT_THUMBPRINT ?? null,
    timestampRequired: true,
  } : { kind: "unsigned" },
  ...(existsSync(portablePath) ? {
    portable: "NexusPortable.zip",
    portableSha256: await sha256(portablePath),
    portableRebuilt: !reuseStaging && !args.includes("--skip-portable"),
  } : {}),
}, null, 2) + "\n");
console.log(`\n✔ ${target}`);
