// Installers for Windows, macOS and Linux (npm run package). The app is packaged from release/app, which
// scripts/package-desktop.mjs fills with the built files and only the runtime dependencies (PGlite, electron-updater);
// everything else is already bundled into dist/ and dist-electron/.
// Unsigned for now: Windows shows SmartScreen ("More info → Run anyway"), macOS needs right-click → Open, and macOS
// can't update itself (electron/updater.ts only tells about a new version there).
/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId: "com.hadesflow.kontomate",
  productName: "KontoMate",
  copyright: "Copyright © 2026 HadesFlow. MIT License.",
  directories: { app: "release/app", output: "release/out", buildResources: "build-resources" },
  fileOptions: { files: ["dist/**", "dist-electron/**", "!**/*.map", "package.json", "node_modules/**"] },
  // Plain Node runs the MCP bridge (AI apps start it), and it can't read inside app.asar; PGlite loads its WebAssembly
  // files from disk.
  asar: { unpack: ["dist-electron/mcp.mjs", "node_modules/@electric-sql/pglite/**"] },
  // Switches inside Electron's own program file: the app runs only its own, unchanged app.asar, without NODE_OPTIONS or
  // a debugger from outside. (Linux doesn't check the archive.) runAsNode has to stay on: AI apps start the MCP bridge
  // with it. Cookies stay unencrypted: the only one opens the local server, and its token is in the data folder anyway.
  electronFuses: {
    runAsNode: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
    // Changing the program file breaks its signature, and Apple silicon runs nothing without a valid one. This puts an
    // ad-hoc signature (no certificate) back.
    resetAdHocDarwinSignature: true,
  },
  artifactName: "KontoMate-${version}-${os}-${arch}.${ext}",
  publish: [{ provider: "github", owner: "hadesflow-ai", repo: "kontomate", releaseType: "draft" }],
  // The update files must stay readable by electron-updater 6: installed copies (and this app) use it, and 7 is still
  // an alpha. electron-builder 27 then writes the JSON block map that 6 understands.
  electronUpdaterCompatibility: ">=6",
  // No Ed25519 key signs latest.yml yet: only electron-updater 7 checks one. Same as electron-builder 26 did.
  updateManifest: false,
  // Unsigned builds (by choice): there is no certificate publisher to check updates against. electron-updater 6
  // skipped that check for an unsigned app anyway; electron-builder 27 wants it said.
  win: { target: [{ target: "nsis", arch: ["x64"] }], verifyUpdateCodeSignature: false },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    // Uninstalling keeps the data folder: removing it is the user's choice (Settings → Your data).
    deleteAppDataOnUninstall: false,
    artifactName: "KontoMate-Setup-${version}.${ext}",
  },
  mac: { target: [{ target: "dmg", arch: ["arm64", "x64"] }], category: "public.app-category.finance", sign: { identity: null } },
  dmg: { artifactName: "KontoMate-${version}-mac-${arch}.${ext}" },
  linux: {
    target: [{ target: "AppImage", arch: ["x64"] }, { target: "deb", arch: ["x64"] }],
    category: "Finance",
    maintainer: "HadesFlow",
    synopsis: "Your money in one place, on your own computer",
  },
};
