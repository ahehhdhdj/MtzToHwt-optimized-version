import JSZip from 'jszip';
import {
  extractMtzTileMask,
  readPngWidth,
  RecolorPalette,
  TileMask,
  tileMaskToPng,
} from './iconRecolorer';
import { createIconProcessor } from './iconWorkerPool';

export interface ConversionStats {
  replaced: number;
  addedFromDonor: number;
  recolored: number;
}

export interface ConversionResult {
  hwtBlob: Blob;
  stats: ConversionStats;
  previewUrls: string[];
}

const ICONS_ENTRY = 'icons';
const DESC_ENTRY = 'description.xml';
const SPECIAL_PREFIXES = ['background', 'icon_', 'portal_ring', 'ic_onekey'];

const ALIAS_GROUPS: string[][] = [
  ['com.android.settings', 'com.hihonor.settings', 'com.huawei.settings'],
  [
    'com.android.contacts',
    'com.hihonor.contacts',
    'com.huawei.contacts',
    'com.android.contacts.activities.dialtactsactivity',
  ],
  [
    'com.android.deskclock',
    'com.hihonor.deskclock',
    'com.huawei.deskclock',
    'com.google.android.deskclock',
  ],
  ['com.android.mms', 'com.hihonor.mms', 'com.huawei.mms'],
  ['com.android.soundrecorder', 'com.hihonor.soundrecorder', 'com.huawei.soundrecorder'],
  ['com.hihonor.camera', 'com.huawei.camera', 'com.android.camera', 'com.google.android.GoogleCamera'],
  [
    'com.hihonor.notepad',
    'com.huawei.notepad',
    'com.android.notepad',
    'com.example.android.notepad',
  ],
  [
    'com.hihonor.photos',
    'com.huawei.photos',
    'com.android.photos',
    'com.android.gallery3d',
    'com.google.android.apps.photos',
  ],
  [
    'com.google.android.calendar',
    'com.android.calendar',
    'com.hihonor.calendar',
    'com.huawei.calendar',
  ],
  [
    'com.android.thememanager',
    'com.android.android.thememanager',
    'com.hihonor.android.thememanager',
    'com.huawei.android.thememanager',
  ],
  [
    'com.hihonor.calculator',
    'com.huawei.calculator',
    'com.android.calculator2',
    'com.google.android.calculator',
  ],
  [
    'com.hihonor.filemanager',
    'com.huawei.filemanager',
    'com.android.filemanager',
  ],
];

function isSpecial(name: string): boolean {
  return SPECIAL_PREFIXES.some((p) => name.startsWith(p));
}

function sanitizeZipPath(raw: string): string | null {
  const norm = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.split('/').some((seg) => seg === '..')) return null;
  return norm;
}

function fileNameWithoutExt(path: string): string {
  const base = path.split('/').pop() ?? path;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function baseName(path: string): string {
  return path.split('/').pop() ?? path;
}

function parentDirName(path: string): string {
  const parts = path.split('/');
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

async function extractEntriesParallel(
  entries: Array<{ path: string; entry: JSZip.JSZipObject }>,
  map: Map<string, Uint8Array>
): Promise<void> {
  const batchSize = 64;
  for (let i = 0; i < entries.length; i += batchSize) {
    const chunk = entries.slice(i, i + batchSize);
    const results = await Promise.all(
      chunk.map(async ({ path, entry }) => ({
        path,
        bytes: await entry.async('uint8array'),
      }))
    );
    for (const { path, bytes } of results) {
      map.set(path, bytes);
    }
  }
}

async function extractIconsFromZip(zip: JSZip): Promise<Map<string, Uint8Array>> {
  const map = new Map<string, Uint8Array>();

  const nestedIcons = zip.file(ICONS_ENTRY);
  if (nestedIcons && !nestedIcons.dir) {
    const nestedBytes = await nestedIcons.async('uint8array');
    const innerZip = await JSZip.loadAsync(nestedBytes);
    const list: Array<{ path: string; entry: JSZip.JSZipObject }> = [];
    for (const [rawName, entry] of Object.entries(innerZip.files)) {
      if (entry.dir) continue;
      const clean = sanitizeZipPath(rawName);
      if (clean) list.push({ path: clean, entry });
    }
    await extractEntriesParallel(list, map);
    return map;
  }

  const allEntries = Object.entries(zip.files).filter(([, e]) => !e.dir);
  const hasIconsDir = allEntries.some(([name]) => name.replace(/\\/g, '/').startsWith('icons/'));
  const hasResDir = allEntries.some(([name]) =>
    name.replace(/\\/g, '/').startsWith('res/drawable-xxhdpi/')
  );

  const list: Array<{ path: string; entry: JSZip.JSZipObject }> = [];
  for (const [rawName, entry] of allEntries) {
    const clean = sanitizeZipPath(rawName);
    if (!clean) continue;
    if (hasIconsDir) {
      if (clean.startsWith('icons/')) {
        const rel = clean.slice('icons/'.length);
        if (rel) list.push({ path: rel, entry });
      }
    } else if (hasResDir) {
      if (clean.startsWith('res/drawable-xxhdpi/')) {
        const rel = clean.slice('res/drawable-xxhdpi/'.length);
        if (rel) list.push({ path: rel, entry });
      }
    } else {
      list.push({ path: clean, entry });
    }
  }

  await extractEntriesParallel(list, map);
  return map;
}

function detectTargetSize(iconMap: Map<string, Uint8Array>): number {
  const counts = new Map<number, number>();
  let checked = 0;
  for (const [path, bytes] of iconMap.entries()) {
    if (path.includes('/') || !path.toLowerCase().endsWith('.png') || isSpecial(path)) continue;
    const w = readPngWidth(bytes);
    if (w) {
      counts.set(w, (counts.get(w) ?? 0) + 1);
      checked++;
      if (checked >= 25) break;
    }
  }
  let bestSize = 240;
  let bestCount = 0;
  for (const [size, count] of counts.entries()) {
    if (count > bestCount) {
      bestCount = count;
      bestSize = size;
    }
  }
  return bestSize;
}

function buildDonorMap(
  mtzIcons: Map<string, Uint8Array> | null
): Map<string, { fileName: string; bytes: Uint8Array }> {
  const donor = new Map<string, { fileName: string; bytes: Uint8Array }>();
  if (!mtzIcons) return donor;
  for (const [path, bytes] of mtzIcons.entries()) {
    if (!path.toLowerCase().endsWith('.png')) continue;
    const fileName = baseName(path);
    const key = fileNameWithoutExt(fileName).toLowerCase();
    donor.set(key, { fileName, bytes });
  }
  return donor;
}

function patchDescriptionTitle(xml: string, newTitle: string): string {
  const escaped = newTitle
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const patched = xml.replace(/<title>[^<]*<\/title>/, `<title>${escaped}</title>`);
  if (patched === xml) {
    return xml.replace(/<HwTheme[^>]*>/, (m) => `${m}\n    <title>${escaped}</title>`);
  }
  return patched;
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function runThemeConversion(params: {
  mtzFile: File | null;
  hwtFile: File;
  themeName: string;
  palette: RecolorPalette;
  onProgress: (message: string, progress: number) => void;
}): Promise<ConversionResult> {
  const { mtzFile, hwtFile, themeName, palette, onProgress } = params;

  onProgress('Распаковка шаблона…', 0.05);
  const hwtZip = await JSZip.loadAsync(await hwtFile.arrayBuffer());
  const hwtIcons = await extractIconsFromZip(hwtZip);

  let mtzIcons: Map<string, Uint8Array> | null = null;
  if (mtzFile) {
    onProgress('Распаковка .mtz…', 0.12);
    const mtzZip = await JSZip.loadAsync(await mtzFile.arrayBuffer());
    mtzIcons = await extractIconsFromZip(mtzZip);
  }

  const outIcons = new Map<string, Uint8Array>(hwtIcons);
  for (const key of Array.from(outIcons.keys())) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith('dynamic_icons/com.android.calendar/') ||
      lower.startsWith('dynamic_icons/com.hihonor.calendar/') ||
      lower.startsWith('dynamic_icons/com.huawei.calendar/') ||
      lower.startsWith('dynamic_icons/calendar/')
    ) {
      outIcons.delete(key);
    }
  }

  const donor = buildDonorMap(mtzIcons);
  const aliasToDonor = new Map<string, string>();
  for (const group of ALIAS_GROUPS) {
    const matchedDonorKey = group.find((name) => donor.has(name));
    if (matchedDonorKey) {
      for (const name of group) {
        if (!donor.has(name)) {
          aliasToDonor.set(name, matchedDonorKey);
        }
      }
    }
  }

  const targetSize = detectTargetSize(outIcons);
  const maskBytes = outIcons.get('icon_mask.png') ?? null;

  let mtzMask: TileMask | null = null;
  if (donor.size > 0) {
    const maskSamples: Uint8Array[] = [];
    for (const entry of donor.values()) {
      if (!isSpecial(entry.fileName)) {
        maskSamples.push(entry.bytes);
        if (maskSamples.length >= 30) break;
      }
    }
    mtzMask = await extractMtzTileMask(maskSamples, targetSize);
    if (mtzMask && outIcons.has('icon_mask.png')) {
      outIcons.set('icon_mask.png', await tileMaskToPng(mtzMask));
    }
  }

  interface WorkItem {
    key: string;
    outName: string;
    flatBytes: Uint8Array | null;
    bgBytes: Uint8Array | null;
    fgBytes: Uint8Array | null;
  }

  const items: WorkItem[] = [];
  const topFolders = new Set<string>();

  for (const [path, bytes] of outIcons.entries()) {
    if (!path.includes('/')) {
      if (path.toLowerCase().endsWith('.png') && !isSpecial(path)) {
        items.push({
          key: fileNameWithoutExt(path).toLowerCase(),
          outName: path,
          flatBytes: bytes,
          bgBytes: null,
          fgBytes: null,
        });
      }
    } else {
      const folder = path.split('/')[0];
      if (folder !== 'dynamic_icons' && folder !== 'icon_masks' && folder !== 'icon_folders') {
        topFolders.add(folder);
      }
    }
  }

  const foldersToDelete = new Set<string>();
  for (const folder of topFolders) {
    const fgBytes = outIcons.get(`${folder}/foreground.png`);
    const bgBytes = outIcons.get(`${folder}/background.png`);
    if (fgBytes && bgBytes) {
      foldersToDelete.add(folder);
      items.push({
        key: folder.toLowerCase(),
        outName: `${folder}.png`,
        flatBytes: null,
        bgBytes,
        fgBytes,
      });
    }
  }

  if (foldersToDelete.size > 0) {
    for (const k of Array.from(outIcons.keys())) {
      const slash = k.indexOf('/');
      if (slash > 0 && foldersToDelete.has(k.slice(0, slash))) {
        outIcons.delete(k);
      }
    }
  }

  let replaced = 0;
  let recolored = 0;
  let added = 0;
  const handled = new Set<string>();
  const total = Math.max(1, items.length + donor.size);
  let processed = 0;
  let lastProgressReport = performance.now();

  const processor = createIconProcessor({
    palette,
    targetSize,
    mtzMask,
    maskBytes,
  });

  try {
    onProgress('Слияние и перекраска иконок шаблона…', 0.15);
    await yieldFrame();

    await processor.runAll(items, async (item) => {
      handled.add(item.key);
      const aliasKey = aliasToDonor.get(item.key);
      const donorEntry = donor.get(item.key) ?? (aliasKey ? donor.get(aliasKey) : undefined);

      if (donorEntry) {
        const resized = await processor.resize(donorEntry.bytes, targetSize);
        outIcons.set(item.outName, resized);
        replaced++;
      } else if (item.flatBytes) {
        const rec = await processor.recolor(item.flatBytes, targetSize, true);
        outIcons.set(item.outName, rec);
        recolored++;
      } else if (item.bgBytes && item.fgBytes) {
        const rec = await processor.compositeAndRecolor(item.bgBytes, item.fgBytes);
        outIcons.set(item.outName, rec);
        recolored++;
      }

      processed++;
      const now = performance.now();
      if (now - lastProgressReport > 120 || processed === items.length) {
        lastProgressReport = now;
        onProgress('Слияние и перекраска иконок шаблона…', 0.15 + 0.55 * (processed / total));
      }
    });

    // Dynamic icons handling (deskclock dials and hands, weather backgrounds and glyphs)
    const dynamicIconEntries = Array.from(outIcons.entries()).filter(
      ([path]) => path.startsWith('dynamic_icons/') && path.toLowerCase().endsWith('.png')
    );

    const clockFoldersFound = new Set<string>();

    await processor.runAll(dynamicIconEntries, async ([path, bytes]) => {
      const fname = baseName(path).toLowerCase();
      const parent = parentDirName(path).toLowerCase();

      if (parent.includes('deskclock') || parent.includes('clock')) {
        clockFoldersFound.add(parent);
        const isHandOrDot =
          fname.includes('hour') ||
          fname.includes('minute') ||
          fname.includes('second') ||
          fname.includes('hand') ||
          fname.includes('dot') ||
          fname.includes('pin') ||
          fname.includes('center') ||
          fname.includes('axis');

        if (isHandOrDot) {
          outIcons.set(path, await processor.tintGlyph(bytes));
        } else {
          outIcons.set(path, await processor.recolor(bytes, targetSize, true));
        }
      } else if (parent.includes('totemweather') || parent.includes('weather')) {
        if (fname.includes('background') || fname.includes('bg')) {
          outIcons.set(path, await processor.fillSolid(bytes, true));
        } else {
          outIcons.set(path, await processor.tintGlyph(bytes));
        }
      } else {
        if (
          fname.includes('background') ||
          fname.includes('bg') ||
          fname.includes('dial') ||
          fname.includes('plate') ||
          fname.includes('face')
        ) {
          outIcons.set(path, await processor.recolor(bytes, targetSize, true));
        } else {
          outIcons.set(path, await processor.tintGlyph(bytes));
        }
      }
    });

    // Ensure dynamic clock exists across all canonical package folders so that
    // Honor (UniHomeLauncher looking for com.hihonor.deskclock), Huawei (com.huawei.deskclock),
    // and AOSP (com.android.deskclock) all find the recolored dynamic clock!
    const canonicalClockFolders = [
      'com.hihonor.deskclock',
      'com.huawei.deskclock',
      'com.android.deskclock',
    ];

    if (clockFoldersFound.size > 0) {
      const sourceFolder = Array.from(clockFoldersFound)[0];
      const sourcePrefix = `dynamic_icons/${sourceFolder}/`;
      const sourceFiles = Array.from(outIcons.entries()).filter(([p]) =>
        p.toLowerCase().startsWith(sourcePrefix.toLowerCase())
      );

      for (const targetFolder of canonicalClockFolders) {
        if (!clockFoldersFound.has(targetFolder.toLowerCase())) {
          for (const [p, b] of sourceFiles) {
            const subPath = p.slice(sourcePrefix.length);
            outIcons.set(`dynamic_icons/${targetFolder}/${subPath}`, b);
          }
        }
      }
    }

    const remainingDonorEntries = Array.from(donor.entries()).filter(
      ([key]) => !handled.has(key) && !key.includes(' ')
    );

    await processor.runAll(remainingDonorEntries, async ([, entry]) => {
      const resized = await processor.resize(entry.bytes, targetSize);
      outIcons.set(entry.fileName, resized);
      added++;
      processed++;
      const now = performance.now();
      if (now - lastProgressReport > 120 || processed === total) {
        lastProgressReport = now;
        onProgress('Добавление иконок из .mtz…', 0.75 + 0.15 * (processed / total));
      }
    });

    // Synchronize static clock icons and all alias groups across Honor, Huawei, and Android
    for (const group of ALIAS_GROUPS) {
      let groupBytes: Uint8Array | null = null;
      for (const pkg of group) {
        const b = outIcons.get(`${pkg}.png`);
        if (b) {
          groupBytes = b;
          break;
        }
      }
      if (groupBytes) {
        for (const pkg of group) {
          if (!outIcons.has(`${pkg}.png`)) {
            outIcons.set(`${pkg}.png`, groupBytes);
          }
        }
      }
    }
  } finally {
    processor.dispose();
  }

  onProgress('Упаковка иконок (STORED)…', 0.9);
  await yieldFrame();

  const iconsZip = new JSZip();
  const sortedPaths = Array.from(outIcons.keys()).sort();
  for (const path of sortedPaths) {
    const bytes = outIcons.get(path);
    if (bytes) {
      iconsZip.file(path, bytes, { compression: 'STORE' });
    }
  }
  const iconsBytes = await iconsZip.generateAsync({
    type: 'uint8array',
    compression: 'STORE',
  });

  onProgress('Сборка итогового .hwt…', 0.95);
  await yieldFrame();

  const outHwtZip = new JSZip();
  for (const [rawName, entry] of Object.entries(hwtZip.files)) {
    if (entry.dir) continue;
    if (rawName === ICONS_ENTRY) {
      outHwtZip.file(ICONS_ENTRY, iconsBytes, { compression: 'STORE' });
    } else if (rawName === DESC_ENTRY) {
      const xml = await entry.async('string');
      const patched = patchDescriptionTitle(xml, themeName);
      outHwtZip.file(DESC_ENTRY, patched, { compression: 'DEFLATE' });
    } else {
      const rawBytes = await entry.async('uint8array');
      outHwtZip.file(rawName, rawBytes, { compression: 'DEFLATE' });
    }
  }

  if (!hwtZip.file(ICONS_ENTRY)) {
    outHwtZip.file(ICONS_ENTRY, iconsBytes, { compression: 'STORE' });
  }

  const hwtBlob = await outHwtZip.generateAsync({
    type: 'blob',
    mimeType: 'application/octet-stream',
    compression: 'DEFLATE',
  });

  // Pick up to 10 random preview icons (5-column grid)
  const previewCandidates = Array.from(outIcons.entries()).filter(
    ([path]) => !path.includes('/') && path.toLowerCase().endsWith('.png') && !isSpecial(path)
  );
  for (let i = previewCandidates.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [previewCandidates[i], previewCandidates[j]] = [previewCandidates[j], previewCandidates[i]];
  }
  const previewUrls = previewCandidates.slice(0, 10).map(([, bytes]) => {
    const blob = new Blob([new Uint8Array(bytes)], { type: 'image/png' });
    return URL.createObjectURL(blob);
  });

  onProgress('Готово!', 1);

  return {
    hwtBlob,
    stats: {
      replaced,
      addedFromDonor: added,
      recolored,
    },
    previewUrls,
  };
}
