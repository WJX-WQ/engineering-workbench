module.exports = {
  appId: 'cn.engineering.workbench',
  productName: '工程工作台',
  directories: {
    app: 'desktop',
    buildResources: 'desktop/assets',
    output: 'release',
  },
  files: [
    'package.json',
    'dist/**',
    // Desktop JS is bundled; the only native backend dependencies are copied
    // explicitly into resources/runtime below. Do not collect workspace deps.
    '!**/node_modules{,/**/*}',
  ],
  extraResources: [
    {
      from: 'desktop/runtime',
      to: 'runtime',
      filter: ['**/*'],
    },
    // An explicit source root preserves native dependencies that the default
    // extraResources matcher otherwise excludes as a nested node_modules tree.
    {
      from: 'desktop/runtime/node_modules',
      to: 'runtime/node_modules',
      filter: ['**/*'],
    },
    {
      from: 'client/dist',
      to: 'client',
      filter: ['**/*'],
    },
  ],
  // Reuse the version installed and verified by electron/install.js.
  electronDist: 'node_modules/electron/dist',
  asar: true,
  electronLanguages: ['zh-CN', 'en-US'],
  compression: 'normal',
  npmRebuild: false,
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  artifactName: '${productName}-${version}-${arch}.${ext}',
  win: {
    icon: 'desktop/assets/workbench.ico',
    target: [
      { target: 'dir', arch: ['x64'] },
      { target: 'nsis', arch: ['x64'] },
    ],
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    // ZIP extracts directly into INSTDIR; avoids the LZMA staging/copy path.
    // differentialPackage must be false or electron-builder ignores useZip.
    differentialPackage: false,
    useZip: true,
    installerLanguages: ['zh_CN'],
    language: '2052',
    include: 'desktop/installer.nsh',
    perMachine: false,
    allowElevation: false,
    packElevateHelper: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: '工程工作台',
    runAfterFinish: false,
    deleteAppDataOnUninstall: false,
  },
};
