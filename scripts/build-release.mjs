import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PACKAGE_ID,
  collectPackage,
  encodePackage,
  releaseBundleName,
  releaseZipName,
  sha256
} from '../server/package.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const outDir = resolve(process.argv[2] || join(root, 'dist', 'release'));

const project = JSON.parse(readFileSync(join(root, 'project.json'), 'utf8'));
const bundle = collectPackage(root);
const bytes = encodePackage(bundle);
const bundleName = releaseBundleName(bundle.version);
const checksumHex = sha256(bytes);
const zipName = releaseZipName(bundle.version);

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, bundleName), bytes);
writeFileSync(join(outDir, `${bundleName}.sha256`), `${checksumHex}  ${bundleName}\n`, 'utf8');

// Build standard uncompressed ZIP for manual installation (OTA uses the validated .bundle.gz)
function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const locals = [];
const central = [];
let offset = 0;
for (const file of bundle.files) {
  const data = Buffer.from(file.data, 'base64');
  const filename = Buffer.from(`${PACKAGE_ID}-v${bundle.version}/${file.path}`, 'utf8');
  const crc = crc32(data);
  const header = Buffer.alloc(30);
  const entry = Buffer.alloc(46);

  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x800, 6);
  header.writeUInt16LE(33, 12);
  header.writeUInt32LE(crc, 14);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(filename.length, 26);

  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(20, 4);
  entry.writeUInt16LE(20, 6);
  entry.writeUInt16LE(0x800, 8);
  entry.writeUInt16LE(33, 14);
  entry.writeUInt32LE(crc, 16);
  entry.writeUInt32LE(data.length, 20);
  entry.writeUInt32LE(data.length, 24);
  entry.writeUInt16LE(filename.length, 28);
  entry.writeUInt32LE(offset, 42);

  locals.push(header, filename, data);
  central.push(entry, filename);
  offset += header.length + filename.length + data.length;
}

const directory = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(bundle.files.length, 8);
end.writeUInt16LE(bundle.files.length, 10);
end.writeUInt32LE(directory.length, 12);
end.writeUInt32LE(offset, 16);
writeFileSync(join(outDir, zipName), Buffer.concat([...locals, directory, end]));

// Build release manifest.json
let baseDownloadUrl = '';
if (process.env.AGY_RELEASE_BASE_URL) {
  baseDownloadUrl = process.env.AGY_RELEASE_BASE_URL.replace(/\/+$/, '');
} else if (project.provider === 'gitlab' && project.gitlabUrl) {
  baseDownloadUrl = `${project.gitlabUrl.replace(/\/+$/, '')}/-/releases/v${bundle.version}/downloads`;
} else if (project.githubUrl) {
  baseDownloadUrl = `${project.githubUrl.replace(/\/+$/, '')}/releases/download/v${bundle.version}`;
}

let releaseNotes = process.env.AGY_RELEASE_NOTES || '';
if (!releaseNotes) {
  try {
    const lines = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').replace(/\r\n?/g, '\n').split('\n');
    const escaped = bundle.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const headingRe = new RegExp(`^##\\s+v?${escaped}(?:$|\\s)`, 'i');
    const startIdx = lines.findIndex((l) => headingRe.test(l.trim()));
    if (startIdx >= 0) {
      const body = [];
      for (let i = startIdx + 1; i < lines.length; i++) {
        if (/^##\s+/.test(lines[i].trim())) break;
        body.push(lines[i]);
      }
      releaseNotes = body.join('\n').trim();
    }
  } catch {}
}

const manifest = {
  id: PACKAGE_ID,
  version: bundle.version,
  channel: project.channel || 'stable',
  bundleName,
  bundleUrl: baseDownloadUrl ? `${baseDownloadUrl}/${bundleName}` : bundleName,
  checksumUrl: baseDownloadUrl ? `${baseDownloadUrl}/${bundleName}.sha256` : `${bundleName}.sha256`,
  zipUrl: baseDownloadUrl ? `${baseDownloadUrl}/${zipName}` : zipName,
  sha256: checksumHex,
  sizeBytes: bytes.length,
  releaseNotes,
  minNodeVersion: project.minNodeVersion || '22.13.0',
  publishedAt: new Date().toISOString()
};

writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log(
  JSON.stringify(
    {
      version: bundle.version,
      files: bundle.files.length,
      bundle: bundleName,
      sizeKB: Number((bytes.length / 1024).toFixed(1)),
      sha256: checksumHex,
      zip: zipName,
      manifest: 'manifest.json'
    },
    null,
    2
  )
);
