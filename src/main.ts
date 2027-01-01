import './styles.css';
import {
  auditVfs,
  getTextDirectXPaths,
  selectWeightedPath,
  type AuditReport,
  type ReadinessTier,
} from './audit/index.ts';
import { formatSecToBveTime, parseRouteMapFromVfs } from './parsers/map/index.ts';
import { loadVehicleFromVfs } from './parsers/vehicle/index.ts';
import {
  RouteViewer3D,
  XPreviewViewport,
  type RouteControlMode,
  type RouteHudState,
} from './render/index.ts';
import { AtsKey, mapGamepadToNotches, mapKeyboardEventToBveAction, type SafetyMode } from './sim/index.ts';
import { loadBuiltInDemoVfs } from './ui/demoLoader.ts';
import { MemoryVfs, resolveRelativePath, type VirtualFileSystem } from './vfs/index.ts';

const btnDirPicker = document.getElementById('btn-dir-picker') as HTMLButtonElement;
const inputWebkitDir = document.getElementById('input-webkitdir') as HTMLInputElement;
const inputZip = document.getElementById('input-zip') as HTMLInputElement;
const btnDemo = document.getElementById('btn-demo') as HTMLButtonElement;
const statusLine = document.getElementById('status-line') as HTMLParagraphElement;
const scenarioBar = document.getElementById('scenario-bar') as HTMLElement;
const scenarioSelect = document.getElementById('scenario-select') as HTMLSelectElement;
const btnExportJson = document.getElementById('btn-export-json') as HTMLButtonElement;

const modeTabs = document.getElementById('mode-tabs') as HTMLElement;
const tabRoute = document.getElementById('tab-route') as HTMLButtonElement;
const tabAudit = document.getElementById('tab-audit') as HTMLButtonElement;
const routePanel = document.getElementById('route-panel') as HTMLElement;
const auditTabPane = document.getElementById('audit-tab-pane') as HTMLElement;

const btnModeDrive = document.getElementById('btn-mode-drive') as HTMLButtonElement;
const btnModeFly = document.getElementById('btn-mode-fly') as HTMLButtonElement;
const chkCabPanel = document.getElementById('chk-cab-panel') as HTMLInputElement;
const chkTimetable = document.getElementById('chk-timetable') as HTMLInputElement;
const timetableHudEl = document.getElementById('timetable-hud') as HTMLElement;
const flythroughControls = document.getElementById('flythrough-controls') as HTMLElement;
const cabControlsBar = document.getElementById('cab-controls-bar') as HTMLElement;

const btnRoutePlay = document.getElementById('btn-route-play') as HTMLButtonElement;
const routeSpeedSlider = document.getElementById('route-speed-slider') as HTMLInputElement;
const routeSpeedLabel = document.getElementById('route-speed-label') as HTMLElement;
const routeDrawDist = document.getElementById('route-draw-dist') as HTMLSelectElement;
const btnRouteResetView = document.getElementById('btn-route-reset-view') as HTMLButtonElement;
const routeDistSlider = document.getElementById('route-dist-slider') as HTMLInputElement;
const routeStationSelect = document.getElementById('route-station-select') as HTMLSelectElement;
const routeViewportEl = document.getElementById('route-viewport') as HTMLElement;
const cabPanelCanvas = document.getElementById('cab-panel-canvas') as HTMLCanvasElement;
const routeHudEl = document.getElementById('route-hud') as HTMLElement;
const routeSummaryEl = document.getElementById('route-summary') as HTMLElement;

const btnRevBack = document.getElementById('btn-rev-back') as HTMLButtonElement;
const btnRevOff = document.getElementById('btn-rev-off') as HTMLButtonElement;
const btnRevFwd = document.getElementById('btn-rev-fwd') as HTMLButtonElement;
const btnNotchEb = document.getElementById('btn-notch-eb') as HTMLButtonElement;
const btnNotchDown = document.getElementById('btn-notch-down') as HTMLButtonElement;
const btnNotchNeutral = document.getElementById('btn-notch-neutral') as HTMLButtonElement;
const btnNotchUp = document.getElementById('btn-notch-up') as HTMLButtonElement;
const btnDoors = document.getElementById('btn-doors') as HTMLButtonElement;
const btnHorn = document.getElementById('btn-horn') as HTMLButtonElement;
const btnAudioMute = document.getElementById('btn-audio-mute') as HTMLButtonElement;
const audioVolSlider = document.getElementById('audio-vol-slider') as HTMLInputElement;
const safetyModeSelect = document.getElementById('safety-mode-select') as HTMLSelectElement;
const safetyBadge = document.getElementById('safety-badge') as HTMLElement;
const btnAtsConfirm = document.getElementById('btn-ats-confirm') as HTMLButtonElement;
const btnAtsReset = document.getElementById('btn-ats-reset') as HTMLButtonElement;
const btnWsBridge = document.getElementById('btn-ws-bridge') as HTMLButtonElement;
const cabNotchReadout = document.getElementById('cab-notch-readout') as HTMLElement;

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
let routeViewer: RouteViewer3D | null = null;
let activeTab: 'route' | 'audit' = 'route';
let controlMode: RouteControlMode = 'drive';
let isAuditing = false;
let isScrubbing = false;
let isRoutePlaying = false;
let hasTimetableStops = false;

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
  inputWebkitDir.disabled = disabled;
  inputZip.disabled = disabled;
}

function setActiveTab(tab: 'route' | 'audit'): void {
  if (tab !== 'route') {
    releaseAllHeldInputs();
  }
  activeTab = tab;
  tabRoute.classList.toggle('active', tab === 'route');
  tabRoute.setAttribute('aria-selected', String(tab === 'route'));
  tabAudit.classList.toggle('active', tab === 'audit');
  tabAudit.setAttribute('aria-selected', String(tab === 'audit'));

  routePanel.classList.toggle('hidden', tab !== 'route');
  auditTabPane.classList.toggle('hidden', tab !== 'audit');

  if (tab === 'audit' && allTextXPaths.length > 0 && !previewViewport && xModelSelect.value) {
    void previewSelectedModel(xModelSelect.value);
  }
}

function setControlModeUI(mode: RouteControlMode): void {
  if (mode !== 'drive') {
    releaseAllHeldInputs();
  }
  controlMode = mode;
  btnModeDrive.classList.toggle('primary', mode === 'drive');
  btnModeFly.classList.toggle('primary', mode === 'flythrough');
  flythroughControls.classList.toggle('hidden', mode !== 'flythrough');
  cabControlsBar.classList.toggle('hidden', mode !== 'drive');
  routeViewer?.setControlMode(mode);
}

function updateRouteHud(hud: RouteHudState): void {
  const curveStr = hud.curveRadius === 0 ? '直線' : `R=${hud.curveRadius > 0 ? '+' : ''}${hud.curveRadius}m`;
  const gradStr = `${hud.gradientPermille >= 0 ? '+' : ''}${hud.gradientPermille.toFixed(1)}‰`;
  const nextStStr =
    hud.nextStationName && hud.nextStationDistanceM !== null
      ? ` | 次駅: ${escapeHtml(hud.nextStationName)} (${hud.nextStationDistanceM.toFixed(0)}m)`
      : '';

  routeHudEl.innerHTML =
    `距離程: <strong>${hud.distance.toFixed(1)} m</strong> / ${hud.maxDistance.toFixed(0)} m${nextStStr}<br>` +
    `線形: ${curveStr} | 勾配: ${gradStr} | カント: ${hud.cantMm} mm<br>` +
    `表示中ストラクチャ: ${hud.visibleInstances.toLocaleString()} (読込済: ${hud.cachedModels}, スキップ: ${hud.failedModels})${hud.activeAiTrains > 0 ? ` | 走行中AI列車: ${hud.activeAiTrains}` : ''}`;

  if (!isScrubbing) {
    routeDistSlider.value = String(Math.round(hud.distance));
  }
  isRoutePlaying = hud.playing;
  btnRoutePlay.textContent = hud.playing ? '⏸ 一時停止' : '▶ 走行再生';

  // Update MS2 cab readout & button highlight states
  const t = hud.telemetry;
  cabNotchReadout.innerHTML =
    `<div class="notch-speed">${Math.abs(t.speedKmh).toFixed(1)} <span>km/h</span></div>` +
    `<div class="notch-state">${escapeHtml(t.notchLabel)} / ${escapeHtml(t.reverserLabel)} / BC ${t.bcKpa.toFixed(0)} kPa / MR ${t.mrKpa.toFixed(0)} kPa</div>`;

  btnRevBack.classList.toggle('primary', t.reverser === -1);
  btnRevOff.classList.toggle('primary', t.reverser === 0);
  btnRevFwd.classList.toggle('primary', t.reverser === 1);
  btnNotchEb.classList.toggle('active-eb', t.isEmergencyBrake);
  btnDoors.textContent = t.doorsClosed ? 'ドア: 閉' : t.doorsClosing ? 'ドア: 閉扉中…' : 'ドア: 開';

  // MS4 Safety HUD badge & mode selector sync
  const sf = hud.safety;
  const wsLabels = { disconnected: 'DLL(WS): OFF', connecting: 'DLL(WS): 接続中…', connected: 'DLL(WS): ON', error: 'DLL(WS): 未検出' };
  btnWsBridge.textContent = wsLabels[hud.wsBridgeStatus];
  btnWsBridge.classList.toggle('primary', hud.wsBridgeStatus === 'connected');
  if (safetyModeSelect.value !== sf.mode) {
    safetyModeSelect.value = sf.mode;
  }
  const limStr = sf.speedLimitKmh !== null ? ` (${Math.round(sf.speedLimitKmh)} km/h)` : '';
  safetyBadge.textContent = `${sf.signalLabel}${sf.mode !== 'ATC' ? limStr : ''}${sf.intervention !== 'none' ? ` · ${sf.statusText}` : ''}`;
  safetyBadge.classList.remove('safety-ok', 'safety-warn', 'safety-danger');
  if (sf.intervention === 'emergency' || sf.intervention === 'alarm' || sf.signalAspect === 0) {
    safetyBadge.classList.add('safety-danger');
  } else if (sf.intervention === 'service' || (sf.speedLimitKmh !== null && Math.abs(t.speedKmh) > sf.speedLimitKmh - 5)) {
    safetyBadge.classList.add('safety-warn');
  } else {
    safetyBadge.classList.add('safety-ok');
  }

  // MS4 Timetable & Stop Accuracy HUD
  const st = hud.station;
  hasTimetableStops = st.timetable.length > 0;
  if (chkTimetable.checked && hasTimetableStops) {
    timetableHudEl.classList.remove('hidden');
    const clockStr = formatSecToBveTime(st.simTimeSec);
    const startIdx = Math.max(0, st.currentStopIndex);
    const slice = st.timetable.slice(startIdx, startIdx + 4);
    const rowsHtml = slice
      .map((s, idx) => {
        const isNext = idx === 0;
        const timeStr = s.isPass
          ? '通過'
          : s.departureTimeSec !== null
            ? formatSecToBveTime(s.departureTimeSec)
            : s.arrivalTimeSec !== null
              ? formatSecToBveTime(s.arrivalTimeSec)
              : '停車';
        const cls = `tt-row${isNext ? ' tt-next' : ''}${s.isPass ? ' tt-pass' : ''}`;
        return `<div class="${cls}"><span>${escapeHtml(s.name)}</span><span>${timeStr}</span></div>`;
      })
      .join('');

    let bannerHtml = '';
    if (st.phase === 'boarding') {
      const offStr = st.lastStopRecord
        ? `${st.lastStopRecord.offsetM >= 0 ? '+' : ''}${st.lastStopRecord.offsetM.toFixed(1)}m`
        : '';
      const incidentTag =
        st.activeDoorEvent === 'door_reopen'
          ? ' ・ドア再開閉'
          : st.activeDoorEvent === 'stuck_in_door'
            ? ' ・駆け込み/挟まり'
            : '';
      if (st.holdingForSignal) {
        bannerHtml = `<div class="tt-stop-banner tt-warn">停車中 (${offStr}) 信号待ち${incidentTag}</div>`;
      } else {
        bannerHtml = `<div class="tt-stop-banner">停車中 (${offStr}) 発車まで ${Math.ceil(st.dwellRemainingSec)}s${incidentTag}</div>`;
      }
    } else if (st.phase === 'ready_to_depart') {
      bannerHtml = `<div class="tt-stop-banner">戸閉・出発進行</div>`;
    } else if (st.phase === 'overrun') {
      const offStr = st.lastStopRecord ? `+${st.lastStopRecord.offsetM.toFixed(1)}m` : '';
      bannerHtml = `<div class="tt-stop-banner tt-warn">オーバーラン (${offStr})</div>`;
    } else if (st.phase === 'approaching' && st.remainingM !== null && st.nextStop) {
      const doorStr = st.nextStop.doorSide < 0 ? '左扉' : st.nextStop.doorSide > 0 ? '右扉' : '';
      bannerHtml = `<div class="tt-stop-banner">停目まで ${st.remainingM.toFixed(1)} m ${doorStr}</div>`;
    }

    timetableHudEl.innerHTML =
      `<div class="tt-header"><span>時刻表 (${sf.mode})</span><span class="tt-clock">${clockStr}</span></div>` +
      rowsHtml +
      bannerHtml;
  } else {
    timetableHudEl.classList.add('hidden');
  }
}

function ensureRouteViewer(): RouteViewer3D {
  if (!routeViewer) {
    routeViewer = new RouteViewer3D(routeViewportEl, cabPanelCanvas, updateRouteHud);
    routeViewer.setSpeedKmh(Number(routeSpeedSlider.value));
    routeViewer.setDrawDistance(Number(routeDrawDist.value));
    routeViewer.setCabPanelVisible(chkCabPanel.checked);
    routeViewer.setControlMode(controlMode);
  }
  return routeViewer;
}

function ensureViewport(): XPreviewViewport {
  if (!previewViewport) {
    previewViewport = new XPreviewViewport(xViewportEl);
    previewViewport.setWireframe(chkWireframe.checked);
    previewViewport.setDoubleSide(chkDoubleSide.checked);
  }
  return previewViewport;
}

function resetRouteControlsOnError(message: string): void {
  routeViewer?.clearRoute();
  isRoutePlaying = false;
  hasTimetableStops = false;
  btnRoutePlay.textContent = '▶ 走行再生';
  timetableHudEl.classList.add('hidden');
  routeDistSlider.min = '0';
  routeDistSlider.max = '0';
  routeDistSlider.value = '0';
  routeStationSelect.innerHTML = '<option value="">駅データなし</option>';
  routeStationSelect.disabled = true;
  routeSummaryEl.textContent = '';
  routeHudEl.textContent = message;
}

async function loadSelectedRouteInto3D(vfs: VirtualFileSystem, report: AuditReport): Promise<void> {
  const scenarioPath = report.selectedScenarioPath;
  const firstRoute = selectWeightedPath(report.scenario?.routes ?? [])?.path;
  if (!scenarioPath || !firstRoute) {
    resetRouteControlsOnError('このシナリオには有効な Route 指定がありません。');
    return;
  }

  const mapPath = resolveRelativePath(scenarioPath, firstRoute);
  routeHudEl.textContent = `Map & 車両を読み込み中: ${mapPath} ...`;
  try {
    const parsedMap = await parseRouteMapFromVfs(vfs, mapPath);
    const viewer = ensureRouteViewer();
    const stats = viewer.loadRoute(vfs, parsedMap);

    // Load vehicle spec (Parameters, PerformanceCurve, Instrument Panel 2.00/2.01)
    const firstVehicle = selectWeightedPath(report.scenario?.vehicles ?? [])?.path;
    let vehicleNote = '車両: デフォルト物理';
    if (firstVehicle) {
      const vehPath = resolveRelativePath(scenarioPath, firstVehicle);
      const spec = await loadVehicleFromVfs(vfs, vehPath);
      await viewer.loadVehicle(vfs, spec);
      const massTons = (viewer.trainPhysics.totalMassKg / 1000).toFixed(1);
      const panelInfo = spec.panel ? `Panel ${spec.panel.elements.length} 要素` : 'Panel なし';
      const soundInfo = spec.sound ? ` / Sound M${spec.sound.motor.size} R${spec.sound.run.size}` : '';
      vehicleNote = `車両: ${spec.parameters.motorcarCount}M${spec.parameters.trailerCount}T (${massTons}t / P${spec.parameters.powerNotchCount} B${spec.parameters.brakeNotchCount} / ${panelInfo}${soundInfo})`;
    } else {
      await viewer.loadVehicle(vfs, null);
    }

    routeDistSlider.min = String(Math.floor(stats.minDistance));
    routeDistSlider.max = String(Math.ceil(stats.maxDistance));
    routeDistSlider.value = String(Math.round(stats.initialDistance));

    if (stats.stationStops.length > 0) {
      routeStationSelect.innerHTML =
        '<option value="">駅ジャンプ…</option>' +
        stats.stationStops
          .map(
            (st) =>
              `<option value="${st.distance}">${escapeHtml(st.name)} (${st.distance.toFixed(0)}m)</option>`,
          )
          .join('');
      routeStationSelect.disabled = false;
    } else {
      routeStationSelect.innerHTML = '<option value="">駅データなし</option>';
      routeStationSelect.disabled = true;
    }

    const putBetweenNote =
      stats.putBetweenCount > 0 ? ` (内 PutBetween ${stats.putBetweenCount})` : '';
    const aiNote = stats.aiTrainCount > 0 ? ` | AI列車 ${stats.aiTrainCount} 本` : '';
    routeSummaryEl.textContent =
      `${vehicleNote} | 距離程 ${stats.minDistance.toFixed(0)}m〜${stats.maxDistance.toFixed(0)}m | 登録ストラクチャ ${stats.structureDefinitions.toLocaleString()} 種 | 配置 ${stats.totalPlacements.toLocaleString()}${putBetweenNote}${aiNote}`;
  } catch (err) {
    resetRouteControlsOnError(`路線読み込みエラー: ${(err as Error).message}`);
  }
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
  setAuditControlsDisabled(true);
  setStatus(`「${vfs.label}」(${vfs.fileCount.toLocaleString()} ファイル) を解析中...`);

  try {
    const report = await auditVfs(vfs, scenarioPath);
    currentVfs = vfs;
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

    modeTabs.classList.remove('hidden');
    setActiveTab(activeTab);
    renderReport(report);

    if (isNewVfs) {
      allTextXPaths = await getTextDirectXPaths(vfs);
      xFilterInput.value = '';
      if (allTextXPaths.length > 0) {
        viewerPanel.classList.remove('hidden');
        populateModelSelect('', allTextXPaths[0]);
        if (activeTab === 'audit') {
          await previewSelectedModel(allTextXPaths[0]!);
        }
      } else {
        viewerPanel.classList.add('hidden');
        previewViewport?.clearModel();
      }
    }

    await loadSelectedRouteInto3D(vfs, report);

    setStatus(
      `読み込み完了: ${report.selectedScenarioPath ?? 'シナリオ未検出'}（警告 ${report.warnings.length} 件）`,
    );
  } finally {
    setAuditControlsDisabled(false);
  }
}

tabRoute.addEventListener('click', () => setActiveTab('route'));
tabAudit.addEventListener('click', () => setActiveTab('audit'));

btnModeDrive.addEventListener('click', () => setControlModeUI('drive'));
btnModeFly.addEventListener('click', () => setControlModeUI('flythrough'));

chkCabPanel.addEventListener('change', () => {
  routeViewer?.setCabPanelVisible(chkCabPanel.checked);
});

chkTimetable.addEventListener('change', () => {
  timetableHudEl.classList.toggle('hidden', !chkTimetable.checked || !hasTimetableStops);
});

safetyModeSelect.addEventListener('change', () => {
  routeViewer?.setSafetyMode(safetyModeSelect.value as SafetyMode);
});

btnAtsConfirm.addEventListener('click', () => {
  routeViewer?.audioEngine.unlock();
  routeViewer?.pressAtsKey(AtsKey.S);
});

btnAtsReset.addEventListener('click', () => {
  routeViewer?.audioEngine.unlock();
  routeViewer?.pressAtsKey(AtsKey.B1);
});

btnWsBridge.addEventListener('click', () => {
  if (!routeViewer) return;
  const cur = routeViewer.getWsBridgeStatus();
  if (cur === 'connected' || cur === 'connecting') {
    routeViewer.disconnectWsBridge();
  } else {
    routeViewer.connectWsBridge('ws://127.0.0.1:49200');
  }
});

btnRoutePlay.addEventListener('click', () => {
  if (!routeViewer) return;
  routeViewer.setPlaying(!isRoutePlaying);
});

routeSpeedSlider.addEventListener('input', () => {
  const spd = Number(routeSpeedSlider.value);
  routeSpeedLabel.textContent = `${spd} km/h`;
  routeViewer?.setSpeedKmh(spd);
});

routeDrawDist.addEventListener('change', () => {
  routeViewer?.setDrawDistance(Number(routeDrawDist.value));
});

btnRouteResetView.addEventListener('click', () => {
  routeViewer?.resetViewOffset();
});

routeDistSlider.addEventListener('pointerdown', () => {
  isScrubbing = true;
});
const endScrubbing = (): void => {
  isScrubbing = false;
};
window.addEventListener('pointerup', endScrubbing);
window.addEventListener('pointercancel', endScrubbing);
routeDistSlider.addEventListener('input', () => {
  routeViewer?.setDistance(Number(routeDistSlider.value));
});

routeStationSelect.addEventListener('change', () => {
  if (routeStationSelect.value !== '') {
    routeViewer?.setDistance(Number(routeStationSelect.value));
    routeStationSelect.value = '';
  }
});

// MS2 Master Controller button listeners
btnRevBack.addEventListener('click', () => {
  routeViewer?.trainPhysics.setReverser(-1);
  routeViewer?.notifyPhysicsChanged();
});
btnRevOff.addEventListener('click', () => {
  routeViewer?.trainPhysics.setReverser(0);
  routeViewer?.notifyPhysicsChanged();
});
btnRevFwd.addEventListener('click', () => {
  routeViewer?.trainPhysics.setReverser(1);
  routeViewer?.notifyPhysicsChanged();
});
btnNotchEb.addEventListener('click', () => {
  routeViewer?.trainPhysics.applyEmergencyBrake();
  routeViewer?.notifyPhysicsChanged();
});
btnNotchDown.addEventListener('click', () => {
  routeViewer?.trainPhysics.stepMasterController(-1);
  routeViewer?.notifyPhysicsChanged();
});
btnNotchNeutral.addEventListener('click', () => {
  routeViewer?.trainPhysics.setPowerNotch(0);
  routeViewer?.trainPhysics.setBrakeNotch(0);
  routeViewer?.notifyPhysicsChanged();
});
btnNotchUp.addEventListener('click', () => {
  routeViewer?.trainPhysics.stepMasterController(1);
  routeViewer?.notifyPhysicsChanged();
});
btnDoors.addEventListener('click', () => {
  routeViewer?.audioEngine.unlock();
  routeViewer?.trainPhysics.toggleDoors();
  routeViewer?.notifyPhysicsChanged();
});

btnHorn.addEventListener('click', () => {
  routeViewer?.blowHornOnce('primary');
});

btnAudioMute.addEventListener('click', () => {
  if (!routeViewer) return;
  routeViewer.audioEngine.unlock();
  const nextMuted = !routeViewer.audioEngine.isMuted;
  routeViewer.audioEngine.setMuted(nextMuted);
  btnAudioMute.textContent = nextMuted ? '🔇 OFF' : '🔊 ON';
  btnAudioMute.classList.toggle('primary', !nextMuted);
});

audioVolSlider.addEventListener('input', () => {
  if (!routeViewer) return;
  routeViewer.audioEngine.unlock();
  routeViewer.audioEngine.setMasterVolume(Number(audioVolSlider.value) / 100);
});

window.addEventListener('pointerdown', () => {
  routeViewer?.audioEngine.unlock();
}, { passive: true });

// A-10: BVE5-compliant keyboard controls (Space=AtsKey.S, 2-0=D..L, F1-F4, keyUp forwarding) & Gamepad
const heldAtsKeys = new Set<AtsKey>();
const heldHorns = new Set<'primary' | 'secondary' | 'music'>();

function releaseAllHeldInputs(): void {
  if (routeViewer) {
    for (const key of heldAtsKeys) {
      routeViewer.releaseAtsKey(key);
    }
    for (const horn of heldHorns) {
      routeViewer.stopHorn(horn);
    }
  }
  heldAtsKeys.clear();
  heldHorns.clear();
  releaseGamepadInputs();
}

window.addEventListener('blur', releaseAllHeldInputs);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) releaseAllHeldInputs();
});

window.addEventListener('keydown', (e) => {
  if (!routeViewer || activeTab !== 'route' || controlMode !== 'drive') return;
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

  const action = mapKeyboardEventToBveAction(e);
  if (!action) return;
  e.preventDefault();

  switch (action.kind) {
    case 'master_step':
      routeViewer.audioEngine.unlock();
      routeViewer.trainPhysics.stepMasterController(action.delta);
      routeViewer.notifyPhysicsChanged();
      break;
    case 'neutral':
      routeViewer.trainPhysics.setPowerNotch(0);
      routeViewer.trainPhysics.setBrakeNotch(0);
      routeViewer.notifyPhysicsChanged();
      break;
    case 'brake_step': {
      routeViewer.audioEngine.unlock();
      const curB = routeViewer.trainPhysics.getTelemetry().brakeNotch;
      routeViewer.trainPhysics.setBrakeNotch(Math.max(0, curB + action.delta));
      routeViewer.notifyPhysicsChanged();
      break;
    }
    case 'emergency_brake':
      routeViewer.audioEngine.unlock();
      routeViewer.trainPhysics.applyEmergencyBrake();
      routeViewer.notifyPhysicsChanged();
      break;
    case 'reverser_step': {
      const cur = routeViewer.trainPhysics.getTelemetry().reverser;
      const next = Math.max(-1, Math.min(1, cur + action.delta)) as -1 | 0 | 1;
      routeViewer.trainPhysics.setReverser(next);
      routeViewer.notifyPhysicsChanged();
      break;
    }
    case 'toggle_doors':
      if (e.repeat) break;
      routeViewer.audioEngine.unlock();
      routeViewer.trainPhysics.toggleDoors();
      routeViewer.notifyPhysicsChanged();
      break;
    case 'horn':
      routeViewer.audioEngine.unlock();
      if (!e.repeat) {
        heldHorns.add(action.hornType);
        routeViewer.startHorn(action.hornType);
      }
      break;
    case 'ats_key':
      routeViewer.audioEngine.unlock();
      if (!e.repeat) {
        heldAtsKeys.add(action.key);
        routeViewer.pressAtsKey(action.key);
      }
      break;
    case 'toggle_timetable':
      if (e.repeat) break;
      chkTimetable.checked = !chkTimetable.checked;
      chkTimetable.dispatchEvent(new Event('change'));
      break;
    case 'toggle_cab_panel':
      if (e.repeat) break;
      chkCabPanel.checked = !chkCabPanel.checked;
      chkCabPanel.dispatchEvent(new Event('change'));
      break;
    case 'toggle_const_speed':
      if (e.repeat) break;
      routeViewer.trainPhysics.toggleConstantSpeed();
      routeViewer.notifyPhysicsChanged();
      break;
    case 'toggle_holding_brake':
      if (e.repeat) break;
      routeViewer.trainPhysics.toggleHoldingBrake();
      routeViewer.notifyPhysicsChanged();
      break;
  }
});

window.addEventListener('keyup', (e) => {
  if (!routeViewer) return;
  // Pass ignoreModifiers=false so releasing a held ATS/horn key while Ctrl/Alt/Meta is pressed still fires release
  const action = mapKeyboardEventToBveAction(e, false);
  if (action?.kind === 'ats_key' && heldAtsKeys.has(action.key)) {
    heldAtsKeys.delete(action.key);
    routeViewer.releaseAtsKey(action.key);
  } else if (action?.kind === 'horn' && heldHorns.has(action.hornType)) {
    heldHorns.delete(action.hornType);
    routeViewer.stopHorn(action.hornType);
  }
});

// Gamepad / USB master controller polling loop (runs only while a gamepad is connected)
let prevGpPower = -1;
let prevGpBrake = -1;
let prevGpConfirm = false;
let prevGpReset = false;
let prevGpHorn = false;
let prevGpDoor = false;
let gamepadRafId: number | null = null;

function releaseGamepadInputs(): void {
  if (prevGpConfirm) {
    routeViewer?.releaseAtsKey(AtsKey.S);
    prevGpConfirm = false;
  }
  if (prevGpReset) {
    routeViewer?.releaseAtsKey(AtsKey.B1);
    prevGpReset = false;
  }
  if (prevGpHorn) {
    routeViewer?.stopHorn('primary');
    prevGpHorn = false;
  }
  prevGpDoor = false;
  prevGpPower = -1;
  prevGpBrake = -1;
}

function hasConnectedGamepad(): boolean {
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return false;
  const pads = navigator.getGamepads();
  return Boolean(pads && Array.from(pads).some((p) => p && p.connected));
}

function pollGamepad(): void {
  gamepadRafId = null;
  if (typeof navigator === 'undefined' || !navigator.getGamepads) {
    releaseGamepadInputs();
    return;
  }
  const pads = navigator.getGamepads();
  const gp = pads ? Array.from(pads).find((p) => p && p.connected) : null;
  if (!gp) {
    releaseGamepadInputs();
    return;
  }
  if (routeViewer && activeTab === 'route' && controlMode === 'drive') {
    const params = routeViewer.trainPhysics.params;
    const mapped = mapGamepadToNotches(gp.axes, gp.buttons, {
      powerNotches: params.powerNotchCount,
      brakeNotches: params.brakeNotchCount,
    });
    if (mapped.powerNotch !== prevGpPower || mapped.brakeNotch !== prevGpBrake) {
      if (mapped.brakeNotch > 0) {
        routeViewer.trainPhysics.setBrakeNotch(mapped.brakeNotch);
      } else {
        routeViewer.trainPhysics.setBrakeNotch(0);
        routeViewer.trainPhysics.setPowerNotch(mapped.powerNotch);
      }
      routeViewer.notifyPhysicsChanged();
      prevGpPower = mapped.powerNotch;
      prevGpBrake = mapped.brakeNotch;
    }
    if (mapped.atsConfirmPressed !== prevGpConfirm) {
      if (mapped.atsConfirmPressed) routeViewer.pressAtsKey(AtsKey.S);
      else routeViewer.releaseAtsKey(AtsKey.S);
      prevGpConfirm = mapped.atsConfirmPressed;
    }
    if (mapped.atsResetPressed !== prevGpReset) {
      if (mapped.atsResetPressed) routeViewer.pressAtsKey(AtsKey.B1);
      else routeViewer.releaseAtsKey(AtsKey.B1);
      prevGpReset = mapped.atsResetPressed;
    }
    if (mapped.hornPressed !== prevGpHorn) {
      if (mapped.hornPressed) routeViewer.startHorn('primary');
      else routeViewer.stopHorn('primary');
      prevGpHorn = mapped.hornPressed;
    }
    if (mapped.doorTogglePressed && !prevGpDoor) {
      routeViewer.trainPhysics.toggleDoors();
      routeViewer.notifyPhysicsChanged();
    }
    prevGpDoor = mapped.doorTogglePressed;
  } else {
    releaseGamepadInputs();
  }
  gamepadRafId = requestAnimationFrame(pollGamepad);
}

function startGamepadPolling(): void {
  if (typeof requestAnimationFrame === 'function' && gamepadRafId === null && hasConnectedGamepad()) {
    gamepadRafId = requestAnimationFrame(pollGamepad);
  }
}

window.addEventListener('gamepadconnected', () => {
  startGamepadPolling();
});
window.addEventListener('gamepaddisconnected', () => {
  if (!hasConnectedGamepad()) {
    if (gamepadRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(gamepadRafId);
      gamepadRafId = null;
    }
    releaseGamepadInputs();
  }
});
startGamepadPolling();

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
  } finally {
    inputWebkitDir.value = '';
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
  } finally {
    inputZip.value = '';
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
  try {
    await runAudit(currentVfs, scenarioSelect.value);
  } catch (err) {
    setStatus(`シナリオ切替エラー: ${(err as Error).message}`);
  }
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
