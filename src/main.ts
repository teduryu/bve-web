import './styles.css';
import {
  auditVfs,
  getTextDirectXPaths,
  type AuditReport,
  type ReadinessTier,
} from './audit/index.ts';
import { XPreviewViewport } from './render/index.ts';
import { loadBuiltInDemoVfs } from './ui/demoLoader.ts';
import { MemoryVfs, type VirtualFileSystem } from './vfs/index.ts';

const btnDirPicker = document.getElementById('btn-dir-picker') as HTMLButtonElement;
const inputWebkitDir = document.getElementById('input-webkitdir') as HTMLInputElement;
const inputZip = document.getElementById('input-zip') as HTMLInputElement;
const btnDemo = document.getElementById('btn-demo') as HTMLButtonElement;
const statusLine = document.getElementById('status-line') as HTMLParagraphElement;
const scenarioBar = document.getElementById('scenario-bar') as HTMLElement;
const scenarioSelect = document.getElementById('scenario-select') as HTMLSelectElement;
const btnExportJson = document.getElementById('btn-export-json') as HTMLButtonElement;
const reportRoot = document.getElementById('report-root') as HTMLElement;

const viewerPanel = document.getElementById('viewer-panel') as HTMLElement;
const xFilterInput = document.getElementById('x-filter-input') as HTMLInputElement;
const xModelSelect = document.getElementById('x-model-select') as HTMLSelectElement;
const xViewportEl = document.getElementById('x-viewport') as HTMLElement;
const xModelStats = document.getElementById('x-model-stats') as HTMLElement;
const chkWireframe = document.getElementById('chk-wireframe') as HTMLInputElement;
const chkDoubleSide = document.getElementById('chk-doubleside') as HTMLInputElement;
const btnResetCam = document.getElementById('btn-reset-cam') as HTMLButtonElement;

const MAX_DROPDOWN_MODELS = 500;

let currentVfs: VirtualFileSystem | null = null;
let currentReport: AuditReport | null = null;
let allTextXPaths: string[] = [];
let previewViewport: XPreviewViewport | null = null;
let isAuditing = false;

const TIER_LABELS: Record<ReadinessTier, string> = {
  ready_for_ms1: 'MS1 着手可能（テキスト .x / DLL 依存なし）',
  needs_binary_x_priority: 'バイナリ/圧縮 .x 優先対応が必要',
  custom_ats_dll_present: 'ATS DLL 検出（TS 標準 IPlugin で代替進行）',
  bveex_detected: 'BveEX / AtsEX 検出（標準走行モードへフォールバック）',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function setStatus(message: string): void {
  statusLine.textContent = message;
}

function setAuditControlsDisabled(disabled: boolean): void {
  isAuditing = disabled;
  scenarioSelect.disabled = disabled;
  btnExportJson.disabled = disabled;
  btnDirPicker.disabled = disabled;
  btnDemo.disabled = disabled;
}

function ensureViewport(): XPreviewViewport {
  if (!previewViewport) {
    previewViewport = new XPreviewViewport(xViewportEl);
    previewViewport.setWireframe(chkWireframe.checked);
    previewViewport.setDoubleSide(chkDoubleSide.checked);
  }
  return previewViewport;
}

function populateModelSelect(query: string, preferredPath?: string | null): void {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? allTextXPaths.filter((p) => p.toLowerCase().includes(q))
    : allTextXPaths;

  const shown = filtered.slice(0, MAX_DROPDOWN_MODELS);
  const optionsHtml = shown
    .map(
      (p) =>
        `<option value="${escapeHtml(p)}" ${p === preferredPath ? 'selected' : ''}>${escapeHtml(p)}</option>`,
    )
    .join('');

  if (shown.length === 0) {
    xModelSelect.innerHTML = '<option value="">一致するテキスト .x モデルがありません</option>';
  } else {
    const extraNotice =
      filtered.length > MAX_DROPDOWN_MODELS
        ? `<option value="" disabled>…他 ${(filtered.length - MAX_DROPDOWN_MODELS).toLocaleString()} 件（検索ボックスで絞り込めます）</option>`
        : '';
    xModelSelect.innerHTML = optionsHtml + extraNotice;
  }
}

async function previewSelectedModel(modelPath: string): Promise<void> {
  if (!currentVfs || !modelPath) return;
  xModelStats.textContent = `読み込み中: ${modelPath} ...`;
  try {
    const viewport = ensureViewport();
    const summary = await viewport.loadModel(currentVfs, modelPath);
    const warnSuffix =
      summary.warnings.length > 0
        ? ` | 警告 ${summary.warnings.length} 件: ${summary.warnings.slice(0, 3).join(' / ')}`
        : '';
    xModelStats.textContent =
      `${summary.modelPath} — メッシュ ${summary.meshCount} / 頂点 ${summary.vertexCount.toLocaleString()} / 三角形 ${summary.triangleCount.toLocaleString()} / マテリアル ${summary.materialCount} / テクスチャ読込 ${summary.loadedTextureCount}${warnSuffix}`;
  } catch (err) {
    xModelStats.textContent = `プレビューエラー (${modelPath}): ${(err as Error).message}`;
  }
}

function renderReport(report: AuditReport): void {
  reportRoot.classList.remove('hidden');

  const topMapRows = Object.entries(report.map.statementCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(
      ([stmt, count]) =>
        `<tr><td><code>${escapeHtml(stmt)}</code></td><td class="num">${count}</td></tr>`,
    )
    .join('');

  const xTemplateRows = Object.entries(report.directX.templateCounts)
    .sort((a, b) => b[1] - a[1])
    .map(
      ([tpl, count]) =>
        `<tr><td><code>${escapeHtml(tpl)}</code></td><td class="num">${count}</td></tr>`,
    )
    .join('');

  const texRows = Object.entries(report.assets.texturesByExt)
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .map(
      ([ext, stat]) =>
        `<tr><td><code>${escapeHtml(ext)}</code></td><td class="num">${stat.count}</td><td class="num">${formatBytes(stat.bytes)}</td></tr>`,
    )
    .join('');

  const audioRows = Object.entries(report.assets.audioByExt)
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .map(
      ([ext, stat]) =>
        `<tr><td><code>${escapeHtml(ext)}</code></td><td class="num">${stat.count}</td><td class="num">${formatBytes(stat.bytes)}</td></tr>`,
    )
    .join('');

  const recItems = report.recommendations
    .map((rec) => `<li class="warn-item info">${escapeHtml(rec)}</li>`)
    .join('');

  const warnItems =
    report.warnings.length > 0
      ? report.warnings
          .map(
            (w) =>
              `<li class="warn-item ${w.severity}"><strong>[${escapeHtml(w.category)}]</strong> ${escapeHtml(w.message)}</li>`,
          )
          .join('')
      : '<li class="warn-item info">警告・欠損ファイルは検出されませんでした。</li>';

  const hasScenarioAts = Boolean(
    report.plugins.atsPath || report.plugins.ats32Path || report.plugins.ats64Path,
  );
  const pluginHeadline = report.plugins.scenarioUsesBveEx
    ? 'BveEX あり'
    : hasScenarioAts
      ? 'ATS 指定あり'
      : report.plugins.dllFilesInVfs.length > 0
        ? `DLL ${report.plugins.dllFilesInVfs.length} 件`
        : 'DLL なし';

  const atsParts = [
    report.plugins.atsPath ? `Ats: ${report.plugins.atsPath}` : null,
    report.plugins.ats32Path ? `Ats32: ${report.plugins.ats32Path}` : null,
    report.plugins.ats64Path ? `Ats64: ${report.plugins.ats64Path}` : null,
  ].filter(Boolean);

  reportRoot.innerHTML = `
    <div class="card" style="margin-bottom: 16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
        <div>
          <h2 style="margin-bottom:4px;">${escapeHtml(report.scenario?.title || report.vfsLabel)}</h2>
          <div class="kpi-sub">
            Route: ${escapeHtml(report.scenario?.routeTitle || '-')} / Vehicle: ${escapeHtml(report.scenario?.vehicleTitle || '-')}
          </div>
        </div>
        <span class="tier-pill tier-${report.readinessTier}">${escapeHtml(TIER_LABELS[report.readinessTier])}</span>
      </div>
      <ul class="warn-list" style="margin-top:12px;">${recItems}</ul>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">VFS 総ファイル数</div>
        <div class="kpi-value">${report.totalFilesInVfs.toLocaleString()}</div>
        <div class="kpi-sub">解析 Map: ${report.map.scannedFiles.length} 件 (include: ${report.map.includeCount})</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">DirectX .x モデル</div>
        <div class="kpi-value">${report.directX.totalFiles.toLocaleString()}</div>
        <div class="kpi-sub">txt: ${report.directX.byFormat.txt} / bin: ${report.directX.byFormat.bin} / zip: ${report.directX.byFormat.tzip + report.directX.byFormat.bzip}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">音声・推定 PCM RAM</div>
        <div class="kpi-value">${formatBytes(report.assets.estimatedPcmRamBytes)}</div>
        <div class="kpi-sub">元ファイル合計: ${formatBytes(report.assets.totalAudioBytes)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">ATS / 拡張プラグイン</div>
        <div class="kpi-value">${pluginHeadline}</div>
        <div class="kpi-sub">${escapeHtml(atsParts.length > 0 ? atsParts.join(' / ') : '車両設定に ATS 指定なし')}</div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <h2>Map 構文の出現回数（上位 25）</h2>
        <table>
          <thead><tr><th>構文</th><th class="num">回数</th></tr></thead>
          <tbody>${topMapRows || '<tr><td colspan="2">Map 構文なし</td></tr>'}</tbody>
        </table>
      </div>
      <div class="card">
        <h2>DirectX .x テンプレート & アセット内訳</h2>
        <table>
          <thead><tr><th>.x テンプレート (txt)</th><th class="num">検出ファイル数</th></tr></thead>
          <tbody>${xTemplateRows || '<tr><td colspan="2">テキスト .x なし</td></tr>'}</tbody>
        </table>
        <h2 style="margin-top:16px;">テクスチャ・音声</h2>
        <table>
          <thead><tr><th>拡張子</th><th class="num">件数</th><th class="num">合計サイズ</th></tr></thead>
          <tbody>${texRows}${audioRows || '<tr><td colspan="3">アセットなし</td></tr>'}</tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>警告・欠損ファイル (${report.warnings.length})</h2>
      <ul class="warn-list">${warnItems}</ul>
    </div>
  `;
}

async function runAudit(vfs: VirtualFileSystem, scenarioPath?: string): Promise<void> {
  if (isAuditing) return;
  const isNewVfs = currentVfs !== vfs;
  currentVfs = vfs;
  setAuditControlsDisabled(true);
  setStatus(`「${vfs.label}」(${vfs.fileCount.toLocaleString()} ファイル) を解析中...`);

  try {
    const report = await auditVfs(vfs, scenarioPath);
    currentReport = report;

    if (report.discoveredScenarios.length > 0) {
      scenarioBar.classList.remove('hidden');
      scenarioSelect.innerHTML = report.discoveredScenarios
        .map(
          (s) =>
            `<option value="${escapeHtml(s.path)}" ${s.path === report.selectedScenarioPath ? 'selected' : ''}>${escapeHtml(s.title)} (${escapeHtml(s.path)})</option>`,
        )
        .join('');
    } else {
      scenarioBar.classList.add('hidden');
    }

    renderReport(report);

    if (isNewVfs) {
      allTextXPaths = await getTextDirectXPaths(vfs);
      xFilterInput.value = '';
      if (allTextXPaths.length > 0) {
        viewerPanel.classList.remove('hidden');
        populateModelSelect('', allTextXPaths[0]);
        await previewSelectedModel(allTextXPaths[0]!);
      } else {
        viewerPanel.classList.add('hidden');
        previewViewport?.clearModel();
      }
    }

    setStatus(
      `解析完了: ${report.selectedScenarioPath ?? 'シナリオ未検出'}（警告 ${report.warnings.length} 件）`,
    );
  } finally {
    setAuditControlsDisabled(false);
  }
}

btnDirPicker.addEventListener('click', async () => {
  const picker = (window as Window & { showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle> })
    .showDirectoryPicker;
  if (!picker) {
    setStatus('このブラウザは showDirectoryPicker 非対応です。「フォルダ選択 (互換)」または ZIP をご使用ください。');
    return;
  }
  try {
    const handle = await picker();
    setStatus('フォルダを走査中...');
    const vfs = await MemoryVfs.fromDirectoryHandle(handle);
    await runAudit(vfs);
  } catch (err) {
    if ((err as Error).name !== 'AbortError') {
      setStatus(`読込エラー: ${(err as Error).message}`);
    }
  }
});

inputWebkitDir.addEventListener('change', async () => {
  if (!inputWebkitDir.files || inputWebkitDir.files.length === 0) return;
  try {
    const vfs = MemoryVfs.fromFileList(inputWebkitDir.files, '選択フォルダ');
    await runAudit(vfs);
  } catch (err) {
    setStatus(`読込エラー: ${(err as Error).message}`);
  }
});

inputZip.addEventListener('change', async () => {
  const file = inputZip.files?.[0];
  if (!file) return;
  try {
    setStatus(`ZIP (${formatBytes(file.size)}) を展開中...`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const vfs = await MemoryVfs.fromZipBytes(bytes, file.name);
    await runAudit(vfs);
  } catch (err) {
    setStatus(`ZIP 展開エラー: ${(err as Error).message}`);
  }
});

btnDemo.addEventListener('click', async () => {
  try {
    setStatus('内蔵デモ路線を読み込み中...');
    const vfs = await loadBuiltInDemoVfs();
    await runAudit(vfs);
  } catch (err) {
    setStatus(`デモ読込エラー: ${(err as Error).message}`);
  }
});

scenarioSelect.addEventListener('change', async () => {
  if (!currentVfs) return;
  await runAudit(currentVfs, scenarioSelect.value);
});

btnExportJson.addEventListener('click', () => {
  if (!currentReport) return;
  const blob = new Blob([JSON.stringify(currentReport, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'bve-web-audit-report.json';
  a.click();
  URL.revokeObjectURL(url);
});

xFilterInput.addEventListener('input', () => {
  populateModelSelect(xFilterInput.value, xModelSelect.value);
});

xModelSelect.addEventListener('change', async () => {
  if (xModelSelect.value) {
    await previewSelectedModel(xModelSelect.value);
  }
});

chkWireframe.addEventListener('change', () => {
  previewViewport?.setWireframe(chkWireframe.checked);
});

chkDoubleSide.addEventListener('change', () => {
  previewViewport?.setDoubleSide(chkDoubleSide.checked);
});

btnResetCam.addEventListener('click', () => {
  previewViewport?.resetCamera();
});
