import { resolveRelativePath, type VirtualFileSystem } from '../vfs/index.ts';
import {
  isScenarioHeader,
  parseScenarioText,
  parseVehicleConfigText,
  type ParsedScenario,
  type ParsedVehicleConfig,
} from './scenarioParser.ts';
import { inspectDirectXHeader, type DirectXFormat } from './xHeader.ts';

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
  ats32Path: string | null;
  ats64Path: string | null;
  dllFilesInVfs: string[];
  hasDetailManager: boolean;
  hasBveEx: boolean;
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

function stripMapComments(text: string): string {
  // Remove # and // comments while respecting single-quoted string literals
  const lines = text.split(/\r?\n/);
  const cleaned: string[] = [];

  for (const line of lines) {
    let inQuote = false;
    let end = line.length;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === "'") {
        inQuote = !inQuote;
      } else if (!inQuote) {
        if (ch === '#') {
          end = i;
          break;
        }
        if (ch === '/' && line[i + 1] === '/') {
          end = i;
          break;
        }
      }
    }
    cleaned.push(line.slice(0, end));
  }

  return cleaned.join('\n');
}

function increment(map: Record<string, number>, key: string, delta = 1): void {
  map[key] = (map[key] ?? 0) + delta;
}

export async function auditVfs(vfs: VirtualFileSystem, targetScenarioPath?: string): Promise<AuditReport> {
  const warnings: AuditWarning[] = [];
  const missingSet = new Set<string>();
  const discovered = await discoverScenarios(vfs);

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
      message: 'BveTs Scenario 2.00 ヘッダーを持つシナリオファイルが見つかりませんでした。',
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
    const body = stripMapComments(lines.slice(1).join('\n'));
    const statements = body.split(';');

    for (const rawStmt of statements) {
      const stmt = rawStmt.trim();
      if (!stmt) continue;

      // include 'path'
      const incMatch = /^include\s+['"]([^'"]+)['"]$/i.exec(stmt);
      if (incMatch?.[1]) {
        mapSummary.includeCount += 1;
        increment(mapSummary.statementCounts, 'include');
        const resolved = resolveRelativePath(mapPath, incMatch[1]);
        await scanMapFile(resolved);
        continue;
      }

      // Variable assignment: $foo = ...
      if (/^\$[a-zA-Z0-9_]+\s*=/.test(stmt)) {
        mapSummary.variableDeclarations += 1;
        continue;
      }

      // Map element statement: Element[key].Method(...) or Element.Sub.Method(...)
      const elemMatch = /^([a-zA-Z][a-zA-Z0-9]*)(?:\[[^\]]*\])?(?:\.([a-zA-Z][a-zA-Z0-9]*))?(?:\.([a-zA-Z][a-zA-Z0-9]*))?\s*\(/.exec(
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

        // Check Load('...') references
        if (sub1?.toLowerCase() === 'load') {
          const argMatch = /\(\s*['"]([^'"]+)['"]\s*\)/.exec(stmt);
          if (argMatch?.[1]) {
            const listPath = resolveRelativePath(mapPath, argMatch[1]);
            if (!vfs.has(listPath)) {
              missingSet.add(listPath);
            }
          }
        }
      }
    }
  }

  if (selected) {
    // Scan first route candidate (and verify all route candidates exist)
    for (let i = 0; i < selected.parsed.routes.length; i++) {
      const routeRel = selected.parsed.routes[i]!.path;
      const routePath = resolveRelativePath(selected.path, routeRel);
      if (i === 0) {
        await scanMapFile(routePath);
      } else if (!vfs.has(routePath)) {
        missingSet.add(routePath);
      }
    }

    // Parse first vehicle candidate
    if (selected.parsed.vehicles.length > 0) {
      const vehRel = selected.parsed.vehicles[0]!.path;
      const vehPath = resolveRelativePath(selected.path, vehRel);
      if (!vfs.has(vehPath)) {
        missingSet.add(vehPath);
      } else {
        const decoded = await vfs.readText(vehPath);
        vehicleConfig = parseVehicleConfigText(decoded.text);
        const vehicleRefs = [
          vehicleConfig.performanceCurve,
          vehicleConfig.parameters,
          vehicleConfig.panel,
          vehicleConfig.sound,
          vehicleConfig.motorNoise,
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

  // Scan all .x, texture, audio, and plugin files across the loaded VFS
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
      if (info.format === 'txt' && !directX.sampleTextModelPath) {
        directX.sampleTextModelPath = entry.path;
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
      // 16-bit WAV expands ~2x into 32-bit float PCM; compressed audio ~8x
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

  const plugins: PluginAuditSummary = {
    ats32Path: vehicleConfig?.ats32 ?? null,
    ats64Path: vehicleConfig?.ats64 ?? null,
    dllFilesInVfs: dllFilesInVfs.sort(),
    hasDetailManager,
    hasBveEx: bveExIndicators.length > 0,
    bveExIndicators: bveExIndicators.sort(),
  };

  // Generate actionable warnings & recommendations
  const recommendations: string[] = [];
  const binaryOrZipX = directX.byFormat.bin + directX.byFormat.tzip + directX.byFormat.bzip;
  if (binaryOrZipX > 0) {
    warnings.push({
      severity: 'warn',
      category: 'model',
      message: `バイナリ/圧縮形式の DirectX .x が ${binaryOrZipX} 件含まれています（bin: ${directX.byFormat.bin}, tzip: ${directX.byFormat.tzip}, bzip: ${directX.byFormat.bzip}）。`,
    });
    recommendations.push(
      'バイナリ/圧縮 .x が検出されました。MS0/MS1 の段階でカスタム .x パーサーに bin/MSZIP 展開を組み込むことを推奨します。',
    );
  }

  if (assets.texturesByExt['.dds']) {
    warnings.push({
      severity: 'warn',
      category: 'model',
      message: `DDS テクスチャが ${assets.texturesByExt['.dds'].count} 枚あります（Three.js の DDSLoader 対応が必要）。`,
    });
    recommendations.push('DDS テクスチャ対応を MS1 に前倒ししてください。');
  }

  if (assets.estimatedPcmRamBytes > 256 * 1024 * 1024) {
    const mb = Math.round(assets.estimatedPcmRamBytes / (1024 * 1024));
    warnings.push({
      severity: 'warn',
      category: 'audio',
      message: `音声を一括デコードすると推定 ${mb} MB の PCM RAM を消費します。MS3 では Sound3D の LRU 遅延デコードが必須です。`,
    });
  }

  if (mapSummary.hasPutBetween) {
    warnings.push({
      severity: 'info',
      category: 'syntax',
      message: 'Structure.PutBetween が使用されています。MS1 ではスキップ/警告とし、MS4 で頂点変形を実装します。',
    });
  }

  if (plugins.hasBveEx) {
    warnings.push({
      severity: 'warn',
      category: 'plugin',
      message: `BveEX / AtsEX 関連ファイルが ${plugins.bveExIndicators.length} 件検出されました。ブラウザ単体では動作しないため、標準走行モードでのフォールバックが必要です。`,
    });
    recommendations.push(
      'BveEX 依存機能はブラウザ単体では再現不可のため、MS1〜MS3 は標準 IPlugin（No-op / 標準 ATS）で運転可能にする割り切りを維持してください。',
    );
  } else if (plugins.ats32Path || plugins.ats64Path || plugins.dllFilesInVfs.length > 0) {
    warnings.push({
      severity: 'warn',
      category: 'plugin',
      message: `Windows ネイティブ DLL プラグインが検出されました（Ats32: ${plugins.ats32Path ?? 'なし'}, Ats64: ${plugins.ats64Path ?? 'なし'}）。`,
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
  if (plugins.hasBveEx) {
    readinessTier = 'bveex_detected';
  } else if (plugins.ats32Path || plugins.ats64Path || plugins.dllFilesInVfs.length > 0) {
    readinessTier = 'custom_ats_dll_present';
  } else if (binaryOrZipX > 0) {
    readinessTier = 'needs_binary_x_priority';
  }

  if (recommendations.length === 0) {
    recommendations.push(
      'すべての .x がテキスト形式かつネイティブ DLL 依存もないため、そのまま MS0-Step4（最小 .x ビューア）と MS1 へ進めます。',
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
