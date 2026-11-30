'use strict';
/**
 * 零依赖纯 Node.js VS Code 扩展 (.vsix) 构建与打包脚本 (build-vscode.js)
 * 职责：
 * 1. 将 ide/vscode/ 与运行所需核心模块暂存至 dist/vscode/extension/；
 * 2. 生成标准 [Content_Types].xml 与 extension.vsixmanifest；
 * 3. 使用内置 zlib + CRC32 打包为标准 ZIP/VSIX（统一使用 POSIX '/' 路径分隔符）。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const VSCODE_EXTENSION_FILES = [
  'package.json',
  'extension.js',
  'status-bar.js',
  'webview-html.js',
  'webview-bootstrap.js',
  'media/icon.svg'
];

const VSCODE_RUNTIME_FILES = [
  'ide-bridge.js',
  'local-api.js',
  'meter-collector.js',
  'meter-core.js',
  'meter-accounts.js',
  'meter-storage.js',
  'meter-proxy.js',
  'meter-cli-launcher.js',
  'meter-cli-monitor.js',
  'meter-cli-ui.js',
  'meter-context-unlock.js',
  'meter-enhance.js',
  'modular-installer.js',
  'asar-engine.js',
  'modules-config.js',
  'macos-binary-utils.js',
  'meter-renderer.js',
  'attachment_scan.py',
  'package.json'
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(mtimeMs = Date.now()) {
  const d = new Date(mtimeMs);
  const year = Math.max(1980, d.getFullYear());
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function escapeXml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildContentTypesXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".py" ContentType="text/plain" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".txt" ContentType="text/plain" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
`;
}

function buildVsixManifestXml(extPkg) {
  const id = escapeXml(extPkg.name || 'antigravity-context-viewer');
  const publisher = escapeXml(extPkg.publisher || 'elviscjn-cjn');
  const version = escapeXml(extPkg.version || '0.9.3');
  const displayName = escapeXml(extPkg.displayName || 'Antigravity Context Viewer');
  const description = escapeXml(extPkg.description || '');
  const engine = escapeXml(extPkg.engines?.vscode || '^1.90.0');
  const categories = escapeXml((extPkg.categories || ['Visualization', 'Other']).join(','));

  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${id}" Version="${version}" Publisher="${publisher}" />
    <DisplayName>${displayName}</DisplayName>
    <Description xml:space="preserve">${description}</Description>
    <Tags>antigravity,context,token,quota,ai</Tags>
    <Categories>${categories}</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${engine}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`;
}

/**
 * 零依赖纯 Node.js ZIP 打包器（UTF-8 条目名 + DEFLATE 压缩 + 标准 EOCD）。
 */
function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const entryName = String(entry.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(entryName, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
    const compressedBuf = zlib.deflateRawSync(rawBuf, { level: 6 });
    const useStore = compressedBuf.length >= rawBuf.length;
    const method = useStore ? 0 : 8;
    const payloadBuf = useStore ? rawBuf : compressedBuf;
    const crc = crc32(rawBuf);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtimeMs);
    const flags = 0x0800; // UTF-8 filename flag

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(flags, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(payloadBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, payloadBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(flags, 8);
    centralHdr.writeUInt16LE(method, 10);
    centralHdr.writeUInt16LE(dosTime, 12);
    centralHdr.writeUInt16LE(dosDate, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(payloadBuf.length, 20);
    centralHdr.writeUInt32LE(rawBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + payloadBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function collectFilesRecursively(dirPath, prefix = '') {
  const results = [];
  const items = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    const abs = path.join(dirPath, item.name);
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) {
      results.push(...collectFilesRecursively(abs, rel));
    } else if (item.isFile()) {
      const st = fs.statSync(abs);
      results.push({
        name: rel,
        data: fs.readFileSync(abs),
        mtimeMs: st.mtimeMs
      });
    }
  }
  return results;
}

/**
 * 构建并打包 VS Code 扩展 (.vsix)。
 */
function buildVsix(options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : path.resolve(__dirname, '..');
  const vscodeSrcDir = options.vscodeSrcDir ? path.resolve(options.vscodeSrcDir) : path.join(rootDir, 'ide', 'vscode');
  const outDir = options.outDir ? path.resolve(options.outDir) : path.join(rootDir, 'dist', 'vscode');
  const stageDir = path.join(outDir, 'extension');
  const runtimeOutDir = path.join(stageDir, 'runtime');

  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const extPkg = JSON.parse(fs.readFileSync(path.join(vscodeSrcDir, 'package.json'), 'utf8'));
  const version = String(rootPkg.version || extPkg.version || '0.9.3').trim();
  const syncedExtPkg = { ...extPkg, version };

  if (fs.existsSync(outDir)) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(runtimeOutDir, { recursive: true });

  for (const rel of VSCODE_EXTENSION_FILES) {
    const src = path.join(vscodeSrcDir, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing VS Code extension source file: ${src}`);
    }
    const dst = path.join(stageDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (rel === 'package.json') {
      fs.writeFileSync(dst, JSON.stringify(syncedExtPkg, null, 2) + '\n', 'utf8');
    } else {
      fs.copyFileSync(src, dst);
    }
  }

  for (const rel of VSCODE_RUNTIME_FILES) {
    const src = path.join(rootDir, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing VS Code runtime dependency file: ${src}`);
    }
    const dst = path.join(runtimeOutDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  for (const docName of ['README.md', 'LICENSE']) {
    const src = path.join(rootDir, docName);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(stageDir, docName));
    }
  }

  const contentTypesXml = buildContentTypesXml();
  const vsixManifestXml = buildVsixManifestXml(syncedExtPkg);
  fs.writeFileSync(path.join(outDir, '[Content_Types].xml'), contentTypesXml, 'utf8');
  fs.writeFileSync(path.join(outDir, 'extension.vsixmanifest'), vsixManifestXml, 'utf8');

  const stagedEntries = collectFilesRecursively(stageDir, 'extension');
  const zipEntries = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: 'extension.vsixmanifest', data: Buffer.from(vsixManifestXml, 'utf8') },
    ...stagedEntries
  ];

  const vsixFileName = `${syncedExtPkg.name}-${version}.vsix`;
  const vsixPath = path.join(outDir, vsixFileName);
  const zipBuf = createZipBuffer(zipEntries);
  fs.writeFileSync(vsixPath, zipBuf);

  return {
    ok: true,
    version,
    outDir,
    stageDir,
    vsixPath,
    entryCount: zipEntries.length,
    bytes: zipBuf.length
  };
}

if (require.main === module) {
  const res = buildVsix();
  console.log(`[构建成功] VS Code 扩展打包完成: ${res.vsixPath} (v${res.version}, ${res.entryCount} 个条目, ${res.bytes} 字节)`);
}

module.exports = {
  VSCODE_EXTENSION_FILES,
  VSCODE_RUNTIME_FILES,
  createZipBuffer,
  buildContentTypesXml,
  buildVsixManifestXml,
  buildVsix
};
