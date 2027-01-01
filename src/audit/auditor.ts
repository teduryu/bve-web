import { resolveRelativePath, type VirtualFileSystem } from '../vfs/index.ts';
import {
  isScenarioHeader,
  parseScenarioText,
  parseVehicleConfigText,
  type ParsedScenario,
  type ParsedVehicleConfig,
} from './scenarioParser.ts';
import { inspectDirectXHeader, type DirectXFormat } from './xHeader.ts';
import { getDataStartLineIndex } from '../parsers/map/lists.ts';

export interface DiscoveredScenario {
  path: string;
  title: string;
  encoding: string;
  hadFallback: boolean;
  parsed: ParsedScenario;
}

export interface AuditWarning {
  severity: 'info' | 'warn' | 'error';
  category: 'missing_file' | 'encoding' | 'model' | 'audio' | 'plugin' | 'syntax';
  message: string;
  file?: string;
}

export interface DirectXAuditSummary {
  totalFiles: number;
  totalBytes: number;
  byFormat: Record<DirectXFormat, number>;
  templateCounts: Record<string, number>;
  sampleTextModelPath: string | null;
}

export interface AssetFootprintSummary {
  texturesByExt: Record<string, { count: number; bytes: number }>;
  audioByExt: Record<string, { count: number; bytes: number }>;
  totalTextureBytes: number;
  totalAudioBytes: number;
  /** Rough RAM expansion when decoding 16-bit WAV PCM into 32-bit float AudioBuffers (~2x WAV size). */
  estimatedPcmRamBytes: number;
}

export interface PluginAuditSummary {
  atsPath: string | null;
  ats32Path: string | null;
  ats64Path: string | null;
  dllFilesInVfs: string[];
  hasDetailManager: boolean;
  hasBveEx: boolean;
  scenarioUsesBveEx: boolean;
  bveExIndicators: string[];
}

export interface MapAuditSummary {
  scannedFiles: string[];
  includeCount: number;
  variableDeclarations: number;
  statementCounts: Record<string, number>;
  hasPutBetween: boolean;
}

export type ReadinessTier =
  | 'ready_for_ms1'
  | 'needs_binary_x_priority'
  | 'custom_ats_dll_present'
  | 'bveex_detected';

export interface AuditReport {
  generatedAt: string;
  vfsLabel: string;
  totalFilesInVfs: number;
  discoveredScenarios: Array<{ path: string; title: string; encoding: string }>;
  selectedScenarioPath: string | null;
  scenario: ParsedScenario | null;
  vehicle: ParsedVehicleConfig | null;
  map: MapAuditSummary;
  directX: DirectXAuditSummary;
  assets: AssetFootprintSummary;
  plugins: PluginAuditSummary;
  missingFiles: string[];
  warnings: AuditWarning[];
  readinessTier: ReadinessTier;
  recommendations: string[];
}

interface CachedVfsScan {
  discovered: DiscoveredScenario[];
  directX: DirectXAuditSummary;
  assets: AssetFootprintSummary;
  dllFilesInVfs: string[];
  hasDetailManager: boolean;
  bveExIndicators: string[];
  textXPaths: string[];
}

const vfsScanCache = new WeakMap<VirtualFileSystem, CachedVfsScan>();

const TEXTURE_EXTS = new Set(['.png', '.bmp', '.dds', '.jpg', '.jpeg', '.tga', '.gif', '.webp']);
const AUDIO_EXTS = new Set(['.wav', '.ogg', '.mp3', '.flac', '.m4a']);

export async function discoverScenarios(vfs: VirtualFileSystem): Promise<DiscoveredScenario[]> {
  const candidates = vfs.findByExtension('.txt');
  const found: DiscoveredScenario[] = [];

  for (const entry of candidates) {
    // Scenario files are small text files; skip huge files (>256 KB) quickly
    if (entry.size > 256 * 1024) continue;
    try {
      const decoded = await vfs.readText(entry.path);
      if (isScenarioHeader(decoded.text)) {
        const parsed = parseScenarioText(decoded.text);
        found.push({
          path: entry.path,
          title: parsed.title || entry.path,
          encoding: decoded.encoding,
          hadFallback: decoded.hadFallback,
          parsed,
        });
      }
    } catch {
      // Ignore unreadable files during discovery
    }
  }

  return found.sort((a, b) => a.path.localeCompare(b.path));
}

function isEscapedQuoteLocal(str: string, quoteIdx: number): boolean {
  let backslashes = 0;
  for (let j = quoteIdx - 1; j >= 0 && str[j] === '\\'; j--) backslashes += 1;
  return (backslashes & 1) === 1;
}

function stripMapComments(text: string): string {
  // Remove # and // comments while respecting both single- and double-quoted string literals
  const lines = text.split(/\r?\n/);
  const cleaned: string[] = [];

  for (const line of lines) {
    let quote: string | null = null;
    let end = line.length;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quote) {
        if (ch === quote && !isEscapedQuoteLocal(line, i)) quote = null;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === '#' || (ch === '/' && line[i + 1] === '/')) {
        end = i;
        break;
      }
    }
    cleaned.push(line.slice(0, end));
  }

  return cleaned.join('\n');
}

function splitMapStatementsAudit(body: string): string[] {
  const stmts: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && !isEscapedQuoteLocal(body, i)) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === ';') {
      const t = current.trim();
      if (t) stmts.push(t);
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) stmts.push(tail);
  return stmts;
}

function increment(map: Record<string, number>, key: string, delta = 1): void {
  map[key] = (map[key] ?? 0) + delta;
}

async function getOrScanVfs(vfs: VirtualFileSystem): Promise<CachedVfsScan> {
  const cached = vfsScanCache.get(vfs);
  if (cached) return cached;

  const discovered = await discoverScenarios(vfs);

  const directX: DirectXAuditSummary = {
    totalFiles: 0,
    totalBytes: 0,
    byFormat: { txt: 0, bin: 0, tzip: 0, bzip: 0, invalid: 0 },
    templateCounts: {},
    sampleTextModelPath: null,
  };

  const assets: AssetFootprintSummary = {
    texturesByExt: {},
    audioByExt: {},
    totalTextureBytes: 0,
    totalAudioBytes: 0,
    estimatedPcmRamBytes: 0,
  };

  const dllFilesInVfs: string[] = [];
  const bveExIndicators: string[] = [];
  const textXPaths: string[] = [];
  let hasDetailManager = false;

  for (const entry of vfs.listFiles()) {
    const lowerPath = entry.path.toLowerCase();

    if (entry.ext === '.x') {
      directX.totalFiles += 1;
      directX.totalBytes += entry.size;
      const bytes = await entry.readBytes();
      const info = inspectDirectXHeader(bytes);
      directX.byFormat[info.format] += 1;
      for (const tpl of info.templates) {
        increment(directX.templateCounts, tpl);
      }
      if (info.format === 'txt') {
        textXPaths.push(entry.path);
        if (!directX.sampleTextModelPath) {
          directX.sampleTextModelPath = entry.path;
        }
      }
    } else if (TEXTURE_EXTS.has(entry.ext)) {
      const bucket = assets.texturesByExt[entry.ext] ?? { count: 0, bytes: 0 };
      bucket.count += 1;
      bucket.bytes += entry.size;
      assets.texturesByExt[entry.ext] = bucket;
      assets.totalTextureBytes += entry.size;
    } else if (AUDIO_EXTS.has(entry.ext)) {
      const bucket = assets.audioByExt[entry.ext] ?? { count: 0, bytes: 0 };
      bucket.count += 1;
      bucket.bytes += entry.size;
      assets.audioByExt[entry.ext] = bucket;
      assets.totalAudioBytes += entry.size;
      const multiplier = entry.ext === '.wav' ? 2 : 8;
      assets.estimatedPcmRamBytes += entry.size * multiplier;
    } else if (entry.ext === '.dll') {
      dllFilesInVfs.push(entry.path);
    }

    if (lowerPath.includes('detailmanager') || lowerPath.includes('detailmodules')) {
      hasDetailManager = true;
    }
    if (
      lowerPath.includes('bveex') ||
      lowerPath.includes('atsex') ||
      lowerPath.includes('dxdynamictexture')
    ) {
      bveExIndicators.push(entry.path);
    }
  }

  const scan: CachedVfsScan = {
    discovered,
    directX,
    assets,
    dllFilesInVfs: dllFilesInVfs.sort(),
    hasDetailManager,
    bveExIndicators: bveExIndicators.sort(),
    textXPaths: textXPaths.sort(),
  };

  vfsScanCache.set(vfs, scan);
  return scan;
}

export async function getTextDirectXPaths(vfs: VirtualFileSystem): Promise<string[]> {
  const scan = await getOrScanVfs(vfs);
  return scan.textXPaths;
}

export async function auditVfs(vfs: VirtualFileSystem, targetScenarioPath?: string): Promise<AuditReport> {
  const scan = await getOrScanVfs(vfs);
  const warnings: AuditWarning[] = [];
  const missingSet = new Set<string>();
  const { discovered, directX, assets, dllFilesInVfs, hasDetailManager, bveExIndicators } = scan;

  const selected =
    (targetScenarioPath
      ? discovered.find((s) => s.path.toLowerCase() === targetScenarioPath.toLowerCase())
      : undefined) ??
    discovered[0] ??
    null;

  if (!selected) {
    warnings.push({
      severity: 'error',
      category: 'missing_file',
      message: 'BveTs Scenario ヘッダーを持つシナリオファイルが見つかりませんでした。',
    });
  } else if (selected.hadFallback) {
    warnings.push({
      severity: 'info',
      category: 'encoding',
      message: `文字コード指定が省略されていたため Shift_JIS フォールバックで読み込みました (${selected.path})`,
      file: selected.path,
    });
  }

  const mapSummary: MapAuditSummary = {
    scannedFiles: [],
    includeCount: 0,
    variableDeclarations: 0,
    statementCounts: {},
    hasPutBetween: false,
  };

  let vehicleConfig: ParsedVehicleConfig | null = null;
  let scenarioUsesBveEx = false;
  const visitedMaps = new Set<string>();

  async function scanMapFile(mapPath: string): Promise<void> {
    const key = mapPath.toLowerCase();
    if (visitedMaps.has(key)) return;
    visitedMaps.add(key);

    if (!vfs.has(mapPath)) {
      missingSet.add(mapPath);
      return;
    }

    mapSummary.scannedFiles.push(mapPath);
    const decoded = await vfs.readText(mapPath);
    if (decoded.hadFallback) {
      warnings.push({
        severity: 'info',
        category: 'encoding',
        message: `Shift_JIS フォールバックで読み込みました: ${mapPath}`,
        file: mapPath,
      });
    }

    const lines = decoded.text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const startLine = getDataStartLineIndex(lines);
    const body = stripMapComments(lines.slice(startLine).join('\n'));
    const statements = splitMapStatementsAudit(body);

    for (const rawStmt of statements) {
      const stmt = rawStmt.trim();
      if (!stmt) continue;

      // include 'path' (Map 2.02) or include path (Map 1.00)
      const incMatch = /^include\s+(?:['"]([^'"]+)['"]|([^\s;]+))$/i.exec(stmt);
      const incRaw = incMatch?.[1] ?? incMatch?.[2];
      if (incRaw) {
        const incTarget = incRaw.trim();
        // BveEX uses dummy `include '[[BveEx::NOMPI]] ...'` lines to show install errors when BveEX is absent
        if (incTarget.includes('[[BveEx::NOMPI]]') || incTarget.includes('[[AtsEx::NOMPI]]')) {
          scenarioUsesBveEx = true;
          warnings.push({
            severity: 'info',
            category: 'plugin',
            message: `BveEX マッププラグイン要求ダミー include をスキップしました (${mapPath})`,
            file: mapPath,
          });
          continue;
        }
        mapSummary.includeCount += 1;
        increment(mapSummary.statementCounts, 'include');
        const resolved = resolveRelativePath(mapPath, incTarget);
        await scanMapFile(resolved);
        continue;
      }

      // Variable assignment: $foo = ... (including Unicode/Japanese names matching parser.ts)
      if (/^\$[^\s()+\-*/%,;'"#$=]+\s*=/.test(stmt)) {
        mapSummary.variableDeclarations += 1;
        continue;
      }

      // Map element statement: Element[key].Method(...) or Element.Sub.Method(...)
      const elemMatch =
        /^([a-zA-Z][a-zA-Z0-9]*)(?:\[[^\]]*\])?(?:\.([a-zA-Z][a-zA-Z0-9]*))?(?:\.([a-zA-Z][a-zA-Z0-9]*))?\s*\(/.exec(
          stmt,
        );
      if (elemMatch?.[1]) {
        const root = elemMatch[1];
        const sub1 = elemMatch[2];
        const sub2 = elemMatch[3];
        const normalizedKey = sub2 ? `${root}.${sub1}.${sub2}` : sub1 ? `${root}.${sub1}` : root;
        increment(mapSummary.statementCounts, normalizedKey);

        if (root.toLowerCase() === 'structure' && sub1?.toLowerCase() === 'putbetween') {
          mapSummary.hasPutBetween = true;
        }

        // Check Load('...') references (skip dynamic $var or '+' concatenated expressions)
        if (sub1?.toLowerCase() === 'load') {
          const innerMatch = /\(([^)]*)\)/.exec(stmt);
          const innerArg = innerMatch?.[1]?.trim() ?? '';
          const isDynamic =
            innerArg.includes('$') ||
            (innerArg.includes('+') && (innerArg.includes("'") || innerArg.includes('"')));
          if (!isDynamic) {
            const rawTarget = innerArg.replace(/^['"]|['"]$/g, '').trim();
            if (rawTarget) {
              const listPath = resolveRelativePath(mapPath, rawTarget);
              if (!vfs.has(listPath)) {
                missingSet.add(listPath);
              }
            }
          }
        }
      }
    }
  }

  if (selected) {
    if (selected.path.toLowerCase().includes('bveex') || selected.path.toLowerCase().includes('atsex')) {
      scenarioUsesBveEx = true;
    }

    for (const routeEntry of selected.parsed.routes) {
      const routePath = resolveRelativePath(selected.path, routeEntry.path);
      await scanMapFile(routePath);
    }

    for (let i = 0; i < selected.parsed.vehicles.length; i++) {
      const vehRel = selected.parsed.vehicles[i]!.path;
      const vehPath = resolveRelativePath(selected.path, vehRel);
      if (!vfs.has(vehPath)) {
        missingSet.add(vehPath);
      } else {
        const decoded = await vfs.readText(vehPath);
        const parsedVeh = parseVehicleConfigText(decoded.text);
        if (i === 0) vehicleConfig = parsedVeh;
        const atsRefs = [parsedVeh.ats, parsedVeh.ats32, parsedVeh.ats64];
        if (
          atsRefs.some(
            (ref) => ref && (ref.toLowerCase().includes('bveex') || ref.toLowerCase().includes('atsex')),
          )
        ) {
          scenarioUsesBveEx = true;
        }
        const vehicleRefs = [
          parsedVeh.performanceCurve,
          parsedVeh.parameters,
          parsedVeh.panel,
          parsedVeh.sound,
          parsedVeh.motorNoise,
        ];
        for (const ref of vehicleRefs) {
          if (!ref) continue;
          const resolved = resolveRelativePath(vehPath, ref);
          if (!vfs.has(resolved)) {
            missingSet.add(resolved);
          }
        }
      }
    }
  }

  const plugins: PluginAuditSummary = {
    atsPath: vehicleConfig?.ats ?? null,
    ats32Path: vehicleConfig?.ats32 ?? null,
    ats64Path: vehicleConfig?.ats64 ?? null,
    dllFilesInVfs,
    hasDetailManager,
    hasBveEx: bveExIndicators.length > 0,
    scenarioUsesBveEx,
    bveExIndicators,
  };

  const recommendations: string[] = [];
  const binaryOrZipX = directX.byFormat.bin + directX.byFormat.tzip + directX.byFormat.bzip;
  if (binaryOrZipX > 0) {
    warnings.push({
      severity: 'info',
      category: 'model',
      message: `バイナリ/圧縮形式の DirectX .x が ${binaryOrZipX} 件含まれています（bin: ${directX.byFormat.bin}, tzip: ${directX.byFormat.tzip}, bzip: ${directX.byFormat.bzip} — 展開対応済み）。`,
    });
  }

  if (assets.texturesByExt['.dds']) {
    warnings.push({
      severity: 'info',
      category: 'model',
      message: `DDS テクスチャが ${assets.texturesByExt['.dds'].count} 枚あります（DDSLoader で対応済み）。`,
    });
  }

  if (assets.estimatedPcmRamBytes > 256 * 1024 * 1024) {
    const mb = Math.round(assets.estimatedPcmRamBytes / (1024 * 1024));
    warnings.push({
      severity: 'warn',
      category: 'audio',
      message: `VFS 全体の音声を一括デコードすると推定 ${mb} MB の PCM RAM を消費します。MS3 では Sound3D の LRU 遅延デコードが必須です。`,
    });
  }

  if (mapSummary.hasPutBetween) {
    warnings.push({
      severity: 'info',
      category: 'syntax',
      message: 'Structure.PutBetween が使用されています（軌道間頂点変形に対応済み）。',
    });
  }

  const hasScenarioAts = Boolean(plugins.atsPath || plugins.ats32Path || plugins.ats64Path);
  if (scenarioUsesBveEx) {
    warnings.push({
      severity: 'warn',
      category: 'plugin',
      message: '選択中のシナリオは BveEX / AtsEX を使用しています。ブラウザ単体では標準走行モードへフォールバックします。',
    });
    recommendations.push(
      'BveEX 依存機能はブラウザ単体では再現不可のため、MS1〜MS3 は標準 IPlugin（No-op / 標準 ATS）で運転可能にする割り切りを維持してください。',
    );
  } else if (hasScenarioAts) {
    warnings.push({
      severity: 'warn',
      category: 'plugin',
      message: `選択中の車両は ATS プラグインを指定しています（Ats: ${plugins.atsPath ?? 'なし'}, Ats32: ${plugins.ats32Path ?? 'なし'}, Ats64: ${plugins.ats64Path ?? 'なし'}）。`,
    });
    recommendations.push(
      'MS1〜MS3 は TS 標準 IPlugin で進め、実 DLL が必要な場合は MS5 としてローカル WebSocket ブリッジを追加してください。',
    );
  }

  const missingFiles = Array.from(missingSet).sort();
  for (const miss of missingFiles) {
    warnings.push({
      severity: 'error',
      category: 'missing_file',
      message: `参照先ファイルが VFS 内に見つかりません: ${miss}`,
      file: miss,
    });
  }

  let readinessTier: ReadinessTier = 'ready_for_ms1';
  if (scenarioUsesBveEx) {
    readinessTier = 'bveex_detected';
  } else if (hasScenarioAts) {
    readinessTier = 'custom_ats_dll_present';
  }

  if (recommendations.length === 0) {
    recommendations.push(
      '選択中のシナリオは BveEX 非依存で参照解決も完了しています。そのまま MS1 へ進めます。',
    );
  }

  return {
    generatedAt: new Date().toISOString(),
    vfsLabel: vfs.label,
    totalFilesInVfs: vfs.fileCount,
    discoveredScenarios: discovered.map((s) => ({
      path: s.path,
      title: s.title,
      encoding: s.encoding,
    })),
    selectedScenarioPath: selected?.path ?? null,
    scenario: selected?.parsed ?? null,
    vehicle: vehicleConfig,
    map: mapSummary,
    directX,
    assets,
    plugins,
    missingFiles,
    warnings,
    readinessTier,
    recommendations,
  };
}
