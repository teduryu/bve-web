import * as THREE from 'three';
import { TrainAudioEngine, type HornKind } from '../audio/index.ts';
import { parseDirectXText } from '../parsers/directx/index.ts';
import {
  lightDirectionToThreePosition,
  RouteEnvironmentSampler,
  type ParsedRouteMap,
  type StructurePlacement,
} from '../parsers/map/index.ts';
import type { LoadedVehicleSpec } from '../parsers/vehicle/index.ts';
import {
  expandRoutePlacements,
  lowerBoundPlacement,
  RouteAlignment,
  type ExpandedRoutePlacements,
  type TrackPose,
} from '../route/index.ts';
import {
  AiTrainManager,
  AtsKey,
  SignalManager,
  detectSafetyPanelMapper,
  StandardSafetyPlugin,
  StationController,
  CabVibrationModel,
  TrainPhysicsEngine,
  type CabVibrationOffset,
  WsSafetyPlugin,
  type SafetyHudSnapshot,
  type SafetyMode,
  type StationHudSnapshot,
  type TrainTelemetrySnapshot,
  type WsBridgeStatus,
} from '../sim/index.ts';
import type { VirtualFileSystem } from '../vfs/index.ts';
import { CabPanelRenderer } from './cabPanelRenderer.ts';
import {
  aiCarToThreeMatrix,
  computeTrackRelativeXY,
  deformPutBetweenGeometry,
  placementToThreeMatrix,
  resolveSignalAspectStructureKey,
  trackPoseToThreeMatrix,
  worldOffsetToTrackLocalX,
} from './routeTransform.ts';
import { VfsTextureLoader } from './textureLoader.ts';
import { buildThreeGroupFromDirectX, type BuiltXModel } from './xMeshBuilder.ts';

export type RouteControlMode = 'drive' | 'flythrough';

export interface RouteHudState {
  mode: RouteControlMode;
  distance: number;
  minDistance: number;
  maxDistance: number;
  speedKmh: number;
  playing: boolean;
  curveRadius: number;
  gradientPermille: number;
  cantMm: number;
  visibleInstances: number;
  cachedModels: number;
  failedModels: number;
  totalPlacements: number;
  telemetry: TrainTelemetrySnapshot;
  nextStationName: string | null;
  nextStationDistanceM: number | null;
  safety: SafetyHudSnapshot;
  station: StationHudSnapshot;
  activeAiTrains: number;
  wsBridgeStatus: WsBridgeStatus;
}

export interface RouteLoadStats {
  initialDistance: number;
  minDistance: number;
  maxDistance: number;
  structureDefinitions: number;
  totalPlacements: number;
  explicitPlacements: number;
  repeaterInstances: number;
  unresolvedKeyCount: number;
  putBetweenCount: number;
  aiTrainCount: number;
  signalPlacementCount: number;
  skippedPutBetweenCount: number;
  stationStops: Array<{ distance: number; name: string }>;
  warnings: string[];
}

interface ActiveInstance {
  placementIndex: number;
  object: THREE.Object3D;
  ownedGeometries: THREE.BufferGeometry[];
}

/**
 * Interactive Three.js 3D Route Viewer (MS1) + Train Driving & 2D Cab Panel Engine (MS2).
 */
export class RouteViewer3D {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly resizeObserver: ResizeObserver;
  private readonly ambientLight: THREE.AmbientLight;
  private readonly dirLight: THREE.DirectionalLight;
  private readonly headlight: THREE.SpotLight;
  private readonly headlightTarget = new THREE.Object3D();
  private headlightEnabled = false;
  private readonly backgroundGroup = new THREE.Group();
  private readonly worldGroup = new THREE.Group();
  private readonly trackLinesGroup = new THREE.Group();
  private readonly structuresGroup = new THREE.Group();
  private readonly instancedGroup = new THREE.Group();
  private readonly aiTrainsGroup = new THREE.Group();
  private readonly signalsGroup = new THREE.Group();
  private readonly cabPanel: CabPanelRenderer | null;
  private readonly audio = new TrainAudioEngine();

  private vfs: VirtualFileSystem | null = null;
  private routeGeneration = 0;
  private vehicleGeneration = 0;
  private readonly pointerAbort = new AbortController();
  private textureLoader: VfsTextureLoader | null = null;
  private routeMap: ParsedRouteMap | null = null;
  private envSampler: RouteEnvironmentSampler | null = null;
  private activeBackgroundKey: string | null = null;
  private desiredBackgroundKey: string | null = null;
  private activeBackgroundObject: THREE.Object3D | null = null;
  private activeBackgroundMaterials: THREE.Material[] = [];
  private activeBackgroundMaxRadius = 0;
  private alignment: RouteAlignment | null = null;
  private expanded: ExpandedRoutePlacements | null = null;

  private physics = new TrainPhysicsEngine();
  private signalManager: SignalManager | null = null;
  private readonly standardSafety = new StandardSafetyPlugin();
  private readonly safetyPlugin: WsSafetyPlugin = new WsSafetyPlugin(this.standardSafety, () => {
    this.emitHud(true);
  });
  private stationController = new StationController([]);
  private aiTrainManager = new AiTrainManager([]);
  private readonly atsPanel = new Int32Array(256);
  private readonly atsSound = new Int32Array(256);
  private mode: RouteControlMode = 'drive';
  private cabViewOffset = { x: -0.75, y: 2.4, z: 0.8 };
  private readonly cabVibration = new CabVibrationModel();
  private lastCabVib: CabVibrationOffset = { offsetX: 0, offsetY: 0, pitchRad: 0, rollRad: 0 };
  private lastValidDoorSide: -1 | 0 | 1 = -1;

  private readonly modelCache = new Map<string, BuiltXModel | null>();
  private readonly pendingLoads = new Set<string>();
  private readonly activeInstances = new Map<number, ActiveInstance>();
  private readonly activeInstancedMatrices = new Map<number, { structureKey: string; matrix: THREE.Matrix4 }>();
  private readonly instancedMeshesByKey = new Map<string, THREE.InstancedMesh>();
  private readonly dirtyInstancedKeys = new Set<string>();
  private readonly activeAiCars = new Map<string, { structureKey: string; object: THREE.Object3D }>();
  private readonly activeSignalMeshes = new Map<number, { structureKey: string; object: THREE.Object3D }>();

  private currentDistance = 0;
  private drawDistanceForward = 550;
  private drawDistanceBehind = 120;
  private playing = false;
  private flythroughSpeedKmh = 60;
  private lookYawOffset = 0;
  private lookPitchOffset = -0.02;
  private dragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;

  private onHudUpdate: ((hud: RouteHudState) => void) | null = null;
  private lastFrameTime = performance.now();
  private lastHudEmit = 0;
  private rafId = 0;
  private disposed = false;

  constructor(
    container: HTMLElement,
    cabCanvas: HTMLCanvasElement | null,
    onHudUpdate?: (hud: RouteHudState) => void,
  ) {
    this.container = container;
    this.onHudUpdate = onHudUpdate ?? null;
    this.cabPanel = cabCanvas ? new CabPanelRenderer(cabCanvas) : null;

    const width = Math.max(container.clientWidth, 320);
    const height = Math.max(container.clientHeight, 440);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(0x9fc2e6, 1);

    container.innerHTML = '';
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x9fc2e6, 0.0008);

    this.camera = new THREE.PerspectiveCamera(50, width / height, 0.35, 1600);

    this.ambientLight = new THREE.AmbientLight(0xd8e2f0, 0.9);
    this.scene.add(this.ambientLight);

    const hemi = new THREE.HemisphereLight(0xdcebff, 0x4b5563, 0.55);
    this.scene.add(hemi);

    this.dirLight = new THREE.DirectionalLight(0xfffdf5, 1.15);
    this.dirLight.position.set(40, 80, 30);
    this.scene.add(this.dirLight);

    // R2-L13: Optional train headlight SpotLight for dark/tunnel routes (off by default)
    this.headlight = new THREE.SpotLight(0xfff6e0, 2.8, 140, Math.PI / 5.5, 0.45, 1.3);
    this.headlight.visible = false;
    this.headlight.target = this.headlightTarget;
    this.scene.add(this.headlight);
    this.scene.add(this.headlightTarget);

    this.worldGroup.add(this.trackLinesGroup);
    this.worldGroup.add(this.structuresGroup);
    this.worldGroup.add(this.instancedGroup);
    this.worldGroup.add(this.aiTrainsGroup);
    this.worldGroup.add(this.signalsGroup);
    this.backgroundGroup.renderOrder = -1000;
    this.scene.add(this.backgroundGroup);
    this.scene.add(this.worldGroup);

    this.bindPointerLook();
    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);

    this.animate();
  }

  get trainPhysics(): TrainPhysicsEngine {
    return this.physics;
  }

  get audioEngine(): TrainAudioEngine {
    return this.audio;
  }

  private bindPointerLook(): void {
    const dom = this.renderer.domElement;
    const { signal } = this.pointerAbort;
    dom.style.cursor = 'grab';
    dom.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      dom.style.cursor = 'grabbing';
      dom.setPointerCapture(e.pointerId);
    }, { signal });
    dom.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.lookYawOffset = Math.max(-Math.PI * 0.75, Math.min(Math.PI * 0.75, this.lookYawOffset - dx * 0.004));
      this.lookPitchOffset = Math.max(-0.7, Math.min(0.6, this.lookPitchOffset - dy * 0.003));
    }, { signal });
    const endDrag = () => {
      this.dragging = false;
      dom.style.cursor = 'grab';
    };
    dom.addEventListener('pointerup', endDrag, { signal });
    dom.addEventListener('pointercancel', endDrag, { signal });
    dom.addEventListener('dblclick', () => this.resetViewOffset(), { signal });
  }

  resetViewOffset(): void {
    this.lookYawOffset = 0;
    this.lookPitchOffset = -0.02;
  }

  private handleResize(): void {
    if (this.disposed) return;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w <= 0 || h <= 0) return;
    this.camera.aspect = w / h;
    this.syncCameraWithPanelLayout(w, h);
    this.renderer.setSize(w, h);
  }

  async loadVehicle(vfs: VirtualFileSystem, spec: LoadedVehicleSpec | null): Promise<void> {
    const vehGen = ++this.vehicleGeneration;
    this.cabVibration.reset();
    this.lastCabVib = { offsetX: 0, offsetY: 0, pitchRad: 0, rollRad: 0 };
    this.physics = new TrainPhysicsEngine(spec ?? undefined);
    this.physics.reset(this.currentDistance, true);
    this.standardSafety.setPanelMapper(detectSafetyPanelMapper(spec?.panel));
    this.syncSafetyVehicleSpec();

    this.audio.setVehicle(vfs, spec);

    const vp = this.physics.params.viewPoint;
    this.cabViewOffset = {
      x: vp.x,
      y: vp.y,
      z: -vp.z,
    };
    await this.cabPanel?.loadPanel(vfs, spec?.panel ?? null);
    if (this.disposed || this.vehicleGeneration !== vehGen) return;
    this.syncCameraWithPanelLayout();

    if (this.alignment) {
      this.updateCameraFromPose(this.alignment.sampleOwnPose(this.currentDistance));
    }
    this.emitHud(true);
  }

  private syncSafetyVehicleSpec(): void {
    const p = this.physics.params;
    this.safetyPlugin.load({
      brakeNotches: p.brakeNotchCount,
      powerNotches: p.powerNotchCount,
      atsNotch: 1,
      b67Notch: Math.min(5, p.brakeNotchCount),
      cars: Math.max(1, p.motorcarCount + p.trailerCount),
    });
    this.safetyPlugin.initialize(this.physics.getTelemetry().brakeNotch);
  }

  connectWsBridge(url?: string): void {
    this.safetyPlugin.connect(url);
  }

  disconnectWsBridge(): void {
    this.safetyPlugin.disconnect();
  }

  getWsBridgeStatus(): WsBridgeStatus {
    return this.safetyPlugin.getStatus();
  }

  setSafetyMode(mode: SafetyMode): void {
    this.standardSafety.setMode(mode);
    this.emitHud(true);
  }

  getSafetyMode(): SafetyMode {
    return this.standardSafety.getMode();
  }

  pressAtsKey(key: AtsKey): void {
    this.safetyPlugin.keyDown(key);
    this.emitHud(true);
  }

  releaseAtsKey(key: AtsKey): void {
    this.safetyPlugin.keyUp(key);
  }

  /** Starts a held horn loop and notifies the active safety plugin (`A-08`). */
  startHorn(kind: HornKind = 'primary'): void {
    this.audio.startHorn(kind);
    const hornType = kind === 'primary' ? 0 : kind === 'secondary' ? 1 : 2;
    this.safetyPlugin.hornBlow(hornType);
  }

  /** Stops a held horn loop and plays its release clip (`A-08`). */
  stopHorn(kind?: HornKind): void {
    this.audio.stopHorn(kind);
  }

  /** Triggers a single horn blast (UI click) and notifies the active safety plugin (`A-08`). */
  blowHornOnce(kind: HornKind = 'primary'): void {
    this.audio.playHorn(kind);
    const hornType = kind === 'primary' ? 0 : kind === 'secondary' ? 1 : 2;
    this.safetyPlugin.hornBlow(hornType);
  }

  setHeadlightEnabled(enabled: boolean): void {
    this.headlightEnabled = enabled;
    this.headlight.visible = enabled;
  }

  isHeadlightEnabled(): boolean {
    return this.headlightEnabled;
  }

  setCabPanelVisible(visible: boolean): void {
    this.cabPanel?.setVisible(visible);
    this.syncCameraWithPanelLayout();
  }

  private syncCameraWithPanelLayout(width?: number, height?: number): void {
    const w = width ?? this.container.clientWidth;
    const h = height ?? this.container.clientHeight;
    if (w <= 0 || h <= 0) return;
    const layout = this.cabPanel?.getViewportLayout(w, h) ?? null;
    if (layout) {
      this.camera.fov = layout.cameraFovDeg;
      this.camera.setViewOffset(w, h, layout.cameraViewOffsetX, layout.cameraViewOffsetY, w, h);
    } else {
      this.camera.fov = 50;
      this.camera.clearViewOffset();
    }
    this.camera.updateProjectionMatrix();
  }

  setControlMode(mode: RouteControlMode): void {
    this.mode = mode;
    if (mode === 'drive') {
      this.playing = false;
      this.physics.reset(this.currentDistance, true);
    }
    this.emitHud(true);
  }

  loadRoute(vfs: VirtualFileSystem, map: ParsedRouteMap): RouteLoadStats {
    this.clearRoute();

    this.vfs = vfs;
    this.textureLoader = new VfsTextureLoader(vfs);
    this.routeMap = map;
    this.alignment = new RouteAlignment(map, 2.0);
    this.audio.setRoute(vfs, map);
    this.expanded = expandRoutePlacements(map);

    this.envSampler = new RouteEnvironmentSampler(map);

    if (map.structures.size === 0) {
      this.buildTrackCenterlines();
    }

    const firstStop = map.stationStops[0]?.distance;
    const firstPlacement = this.expanded.items[0]?.distance;
    this.currentDistance = firstStop ?? firstPlacement ?? Math.max(this.alignment.minDistance, 0);
    this.physics.reset(this.currentDistance, true);
    this.signalManager = new SignalManager(map);
    this.signalManager.reset(this.currentDistance);
    this.standardSafety.setRouteSignalSpeedLimits(map.signalSpeedLimits);
    this.standardSafety.setMode(this.signalManager.isAtcRoute() ? 'ATC' : 'ATS-P');
    this.syncSafetyVehicleSpec();
    this.stationController = new StationController(map.stationStops);
    this.stationController.resetToDistance(this.currentDistance);
    this.aiTrainManager = new AiTrainManager(map.aiTrains);
    this.aiTrainManager.reset(this.currentDistance);
    this.playing = false;
    this.resetViewOffset();
    this.updateEnvironment(this.currentDistance);
    this.updateStreamingWindow();
    this.updateCameraFromPose(this.alignment.sampleOwnPose(this.currentDistance));
    this.emitHud(true);

    return {
      initialDistance: this.currentDistance,
      minDistance: this.alignment.minDistance,
      maxDistance: this.alignment.maxDistance,
      structureDefinitions: map.structures.size,
      totalPlacements: this.expanded.items.length,
      explicitPlacements: this.expanded.explicitCount,
      repeaterInstances: this.expanded.repeaterInstanceCount,
      unresolvedKeyCount: this.expanded.unresolvedKeyCount,
      putBetweenCount: map.putBetweenCount,
      aiTrainCount: map.aiTrains.length,
      signalPlacementCount: map.signalPlacements.length,
      skippedPutBetweenCount: map.skippedPutBetweenCount,
      stationStops: map.stationStops.map((s) => ({ distance: s.distance, name: s.name })),
      warnings: [...map.warnings, ...this.expanded.warnings],
    };
  }

  private buildTrackCenterlines(): void {
    if (!this.alignment) return;
    const samples = this.alignment.getOwnSamples();
    if (samples.length < 2) return;

    const halfGauge = this.alignment.gauge * 0.5;
    const leftPts: THREE.Vector3[] = [];
    const rightPts: THREE.Vector3[] = [];

    for (const p of samples) {
      const rx = Math.cos(p.yaw) * halfGauge;
      const rz = -Math.sin(p.yaw) * halfGauge;
      leftPts.push(new THREE.Vector3(p.x - rx, p.y + 0.04, -(p.z - rz)));
      rightPts.push(new THREE.Vector3(p.x + rx, p.y + 0.04, -(p.z + rz)));
    }

    const railMat = new THREE.LineBasicMaterial({ color: 0xcbd5e1 });
    this.trackLinesGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(leftPts), railMat));
    this.trackLinesGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(rightPts), railMat));
  }

  setDistance(distance: number): void {
    if (!this.alignment) return;
    this.currentDistance = Math.max(
      this.alignment.minDistance,
      Math.min(this.alignment.maxDistance, distance),
    );
    this.cabVibration.reset();
    this.lastCabVib = { offsetX: 0, offsetY: 0, pitchRad: 0, rollRad: 0 };
    this.physics.reset(this.currentDistance, this.mode === 'drive');
    this.signalManager?.reset(this.currentDistance);
    this.stationController.resetToDistance(this.currentDistance);
    this.aiTrainManager.reset(this.currentDistance);
    this.safetyPlugin.initialize(this.physics.getTelemetry().brakeNotch);
    this.updateEnvironment(this.currentDistance);
    this.updateStreamingWindow();
    this.updateCameraFromPose(this.alignment.sampleOwnPose(this.currentDistance));
    this.emitHud(true);
  }

  setPlaying(playing: boolean): void {
    this.playing = playing;
    this.lastFrameTime = performance.now();
    this.emitHud(true);
  }

  setSpeedKmh(speedKmh: number): void {
    this.flythroughSpeedKmh = Math.max(5, Math.min(200, speedKmh));
    this.emitHud(true);
  }

  setDrawDistance(forwardMeters: number): void {
    this.drawDistanceForward = Math.max(150, Math.min(1500, forwardMeters));
    this.camera.far = Math.max(1200, Math.min(2400, this.drawDistanceForward * 2.0));
    this.camera.updateProjectionMatrix();
    this.updateBackgroundScale();
    this.updateStreamingWindow();
    this.emitHud(true);
  }

  notifyPhysicsChanged(): void {
    this.emitHud(true);
  }

  private async ensureModelLoaded(structureKey: string): Promise<void> {
    if (this.modelCache.has(structureKey) || this.pendingLoads.has(structureKey)) return;
    if (!this.vfs || !this.routeMap || !this.textureLoader) return;

    const entry = this.routeMap.structures.get(structureKey);
    if (!entry || !this.vfs.has(entry.filePath)) {
      this.modelCache.set(structureKey, null);
      if (this.desiredBackgroundKey === structureKey) {
        this.clearBackgroundMesh();
      }
      return;
    }

    this.pendingLoads.add(structureKey);
    const activeVfs = this.vfs;
    const activeLoader = this.textureLoader;
    const gen = this.routeGeneration;

    try {
      const bytes = await activeVfs.readBytes(entry.filePath);
      if (this.disposed || this.routeGeneration !== gen || this.vfs !== activeVfs) return;
      const ir = parseDirectXText(bytes);
      const built = await buildThreeGroupFromDirectX(ir, {
        modelPath: entry.filePath,
        textureLoader: activeLoader,
      });
      if (this.disposed || this.routeGeneration !== gen || this.vfs !== activeVfs) {
        built.dispose();
        return;
      }
      this.modelCache.set(structureKey, built);
      if (this.desiredBackgroundKey === structureKey) {
        this.applyBackgroundFromCache(structureKey);
      }
      this.updateStreamingWindow();
    } catch (err) {
      console.warn(
        `[RouteViewer3D] Failed to load .x structure "${structureKey}" (${entry.filePath}):`,
        err,
      );
      if (!this.disposed && this.routeGeneration === gen && this.vfs === activeVfs) {
        this.modelCache.set(structureKey, null);
        if (this.desiredBackgroundKey === structureKey) {
          this.clearBackgroundMesh();
        }
      }
    } finally {
      if (this.routeGeneration === gen) {
        this.pendingLoads.delete(structureKey);
      }
    }
  }

  private updateStreamingWindow(): void {
    if (!this.alignment || !this.expanded) return;

    const items = this.expanded.items;
    const minD = this.currentDistance - this.drawDistanceBehind;
    const maxD = this.currentDistance + this.drawDistanceForward;

    const startIdx = lowerBoundPlacement(items, minD);
    const endIdx = lowerBoundPlacement(items, maxD);

    for (const [idx, inst] of this.activeInstances) {
      if (idx < startIdx || idx >= endIdx) {
        this.structuresGroup.remove(inst.object);
        for (const geom of inst.ownedGeometries) {
          geom.dispose();
        }
        this.activeInstances.delete(idx);
      }
    }
    for (const [idx, entry] of this.activeInstancedMatrices) {
      if (idx < startIdx || idx >= endIdx) {
        this.dirtyInstancedKeys.add(entry.structureKey);
        this.activeInstancedMatrices.delete(idx);
      }
    }

    let triggeredLoads = 0;
    const MAX_CONCURRENT_NEW_LOADS = 12;

    for (let i = startIdx; i < endIdx; i++) {
      if (this.activeInstances.has(i) || this.activeInstancedMatrices.has(i)) continue;
      const p: StructurePlacement = items[i]!;
      const cached = this.modelCache.get(p.structureKey);

      if (cached === undefined) {
        if (triggeredLoads < MAX_CONCURRENT_NEW_LOADS && !this.pendingLoads.has(p.structureKey)) {
          triggeredLoads += 1;
          void this.ensureModelLoaded(p.structureKey);
        }
        continue;
      }

      if (cached === null) continue;

      const pose = this.alignment.sampleTrackChordPose(p.trackKey, p.distance, p.span);
      const singleMesh =
        p.putBetweenTrackKey2 === undefined &&
        cached.group.children.length === 1 &&
        cached.group.children[0] instanceof THREE.Mesh &&
        !Array.isArray((cached.group.children[0] as THREE.Mesh).material)
          ? (cached.group.children[0] as THREE.Mesh)
          : null;

      if (singleMesh && singleMesh.matrixAutoUpdate) {
        const worldMat = placementToThreeMatrix(pose, p);
        this.activeInstancedMatrices.set(i, {
          structureKey: p.structureKey,
          matrix: worldMat,
        });
        this.dirtyInstancedKeys.add(p.structureKey);
        continue;
      }

      const clone = cached.group.clone(true);
      const ownedGeometries: THREE.BufferGeometry[] = [];
      if (p.putBetweenTrackKey2 !== undefined) {
        let span = p.span > 0 ? p.span : 0;
        if (span <= 0) {
          const meshBox = new THREE.Box3().setFromObject(clone);
          if (!meshBox.isEmpty()) {
            const bveForwardSpan = -meshBox.min.z;
            const totalZSpan = meshBox.max.z - meshBox.min.z;
            span = bveForwardSpan > 0.1 ? bveForwardSpan : totalZSpan > 0.1 ? totalZSpan : 25;
          } else {
            span = 25;
          }
        }
        span = Math.max(0.5, span);
        const p1Start = this.alignment.sampleTrackPose(p.trackKey, p.distance);
        const p2Start = this.alignment.sampleTrackPose(p.putBetweenTrackKey2, p.distance);
        const p1End = this.alignment.sampleTrackPose(p.trackKey, p.distance + span);
        const p2End = this.alignment.sampleTrackPose(p.putBetweenTrackKey2, p.distance + span);

        const startRel = computeTrackRelativeXY(p1Start, p2Start, p.tilt);
        const endRel = computeTrackRelativeXY(p1End, p2End, p.tilt);
        const startRelX = startRel.relX;
        const startRelY = startRel.relY;
        const endRelX = endRel.relX;
        const endRelY = endRel.relY;
        const flag = p.putBetweenFlag ?? 0;

        const needsDeform =
          Math.abs(startRelX) > 0.05 &&
          (Math.abs(endRelX - startRelX) > 0.01 ||
            (flag === 0 && (Math.abs(startRelY) > 0.01 || Math.abs(endRelY) > 0.01)));

        if (needsDeform) {
          const pbParams = { span, startRelX, startRelY, endRelX, endRelY, flag };
          clone.traverse((child) => {
            if (child instanceof THREE.Mesh && child.geometry) {
              const geom = child.geometry.clone();
              deformPutBetweenGeometry(geom, pbParams);
              child.geometry = geom;
              ownedGeometries.push(geom);
            }
          });
        }
      }
      const worldMat = placementToThreeMatrix(pose, p);
      clone.matrixAutoUpdate = false;
      clone.matrix.copy(worldMat);
      clone.matrixWorldNeedsUpdate = true;

      this.structuresGroup.add(clone);
      this.activeInstances.set(i, { placementIndex: i, object: clone, ownedGeometries });
    }

    if (this.dirtyInstancedKeys.size > 0) {
      this.rebuildDirtyInstancedMeshes();
    }
  }

  private clearInstancedMeshes(): void {
    for (const im of this.instancedMeshesByKey.values()) {
      this.instancedGroup.remove(im);
      im.dispose();
    }
    this.instancedMeshesByKey.clear();
    this.dirtyInstancedKeys.clear();
  }

  private rebuildDirtyInstancedMeshes(): void {
    const dirty = Array.from(this.dirtyInstancedKeys);
    this.dirtyInstancedKeys.clear();
    const dirtySet = new Set(dirty);

    const buckets = new Map<string, THREE.Matrix4[]>();
    for (const entry of this.activeInstancedMatrices.values()) {
      if (!dirtySet.has(entry.structureKey)) continue;
      let list = buckets.get(entry.structureKey);
      if (!list) {
        list = [];
        buckets.set(entry.structureKey, list);
      }
      list.push(entry.matrix);
    }

    for (const structKey of dirty) {
      const prev = this.instancedMeshesByKey.get(structKey);
      if (prev) {
        this.instancedGroup.remove(prev);
        prev.dispose();
        this.instancedMeshesByKey.delete(structKey);
      }
      const matrices = buckets.get(structKey);
      if (!matrices || matrices.length === 0) continue;

      const cached = this.modelCache.get(structKey);
      if (!cached || cached.group.children.length !== 1) continue;
      const mesh = cached.group.children[0];
      if (!(mesh instanceof THREE.Mesh) || Array.isArray(mesh.material)) continue;

      const im = new THREE.InstancedMesh(mesh.geometry, mesh.material, matrices.length);
      im.name = `Instanced_${structKey}`;
      im.renderOrder = mesh.renderOrder;
      for (let idx = 0; idx < matrices.length; idx++) {
        im.setMatrixAt(idx, matrices[idx]!);
      }
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      this.instancedGroup.add(im);
      this.instancedMeshesByKey.set(structKey, im);
    }
  }

  private updateAiTrains(dt: number, simTimeSec: number): void {
    if (!this.alignment || !this.routeMap) return;
    const cars = this.aiTrainManager.step(
      dt,
      this.currentDistance,
      simTimeSec,
      this.drawDistanceBehind + 100,
      this.drawDistanceForward + 200,
    );
    const keepKeys = new Set<string>();

    for (const car of cars) {
      keepKeys.add(car.instanceKey);
      const cached = this.modelCache.get(car.structureKey);
      if (cached === undefined) {
        if (!this.pendingLoads.has(car.structureKey)) {
          void this.ensureModelLoaded(car.structureKey);
        }
        continue;
      }
      if (cached === null) continue;

      let entry = this.activeAiCars.get(car.instanceKey);
      if (!entry || entry.structureKey !== car.structureKey) {
        if (entry) this.aiTrainsGroup.remove(entry.object);
        const clone = cached.group.clone(true);
        clone.matrixAutoUpdate = false;
        this.aiTrainsGroup.add(clone);
        entry = { structureKey: car.structureKey, object: clone };
        this.activeAiCars.set(car.instanceKey, entry);
      }

      const p0 = this.alignment.sampleTrackPose(car.trackKey, car.distanceM);
      const p1 = this.alignment.sampleTrackPose(
        car.trackKey,
        car.distanceM + car.span * car.direction,
      );
      const worldMat = aiCarToThreeMatrix(p0, p1, car.direction, car.zOffsetM);
      entry.object.matrix.copy(worldMat);
      entry.object.matrixWorldNeedsUpdate = true;
    }

    for (const [k, entry] of this.activeAiCars) {
      if (!keepKeys.has(k)) {
        this.aiTrainsGroup.remove(entry.object);
        this.activeAiCars.delete(k);
      }
    }
  }

  private updateSignalObjects(simTimeSec: number): void {
    if (!this.alignment || !this.routeMap || this.routeMap.signalPlacements.length === 0) return;
    const minD = this.currentDistance - this.drawDistanceBehind;
    const maxD = this.currentDistance + this.drawDistanceForward;
    const preTrainDist = this.signalManager?.samplePreTrainDistance(simTimeSec) ?? null;
    const preSecIdx =
      preTrainDist !== null && this.signalManager
        ? this.signalManager.findSectionIndex(preTrainDist)
        : null;

    const keepIdx = new Set<number>();
    const list = this.routeMap.signalPlacements;
    for (let i = 0; i < list.length; i++) {
      const sp = list[i]!;
      if (sp.distance < minD || sp.distance > maxD) continue;

      const def = this.routeMap.signalDefinitions.get(sp.signalKey);
      if (!def || def.aspectStructureKeys.size === 0) continue;

      const secIdx = this.signalManager
        ? this.signalManager.findSectionIndex(sp.distance) + sp.sectionOffset
        : 0;
      const aspect = this.signalManager
        ? this.signalManager.computeSectionAspect(secIdx, preSecIdx)
        : 4;
      const structKey = resolveSignalAspectStructureKey(def.aspectStructureKeys, aspect);
      if (!structKey) continue;

      keepIdx.add(i);
      const cached = this.modelCache.get(structKey);
      if (cached === undefined) {
        if (!this.pendingLoads.has(structKey)) {
          void this.ensureModelLoaded(structKey);
        }
        continue;
      }
      if (cached === null) continue;

      let entry = this.activeSignalMeshes.get(i);
      if (!entry || entry.structureKey !== structKey) {
        if (entry) this.signalsGroup.remove(entry.object);
        const clone = cached.group.clone(true);
        const pose = this.alignment.sampleTrackChordPose(sp.trackKey, sp.distance, sp.span);
        clone.matrixAutoUpdate = false;
        clone.matrix.copy(
          placementToThreeMatrix(pose, {
            distance: sp.distance,
            structureKey: structKey,
            trackKey: sp.trackKey,
            x: sp.x,
            y: sp.y,
            z: sp.z,
            rx: sp.rx,
            ry: sp.ry,
            rz: sp.rz,
            tilt: sp.tilt,
            span: sp.span,
          }),
        );
        clone.matrixWorldNeedsUpdate = true;
        this.signalsGroup.add(clone);
        entry = { structureKey: structKey, object: clone };
        this.activeSignalMeshes.set(i, entry);
      }
    }

    for (const [idx, entry] of this.activeSignalMeshes) {
      if (!keepIdx.has(idx)) {
        this.signalsGroup.remove(entry.object);
        this.activeSignalMeshes.delete(idx);
      }
    }
  }

  private clearBackgroundMesh(): void {
    if (this.activeBackgroundObject) {
      this.backgroundGroup.remove(this.activeBackgroundObject);
      this.activeBackgroundObject = null;
    }
    for (const mat of this.activeBackgroundMaterials) {
      mat.dispose();
    }
    this.activeBackgroundMaterials = [];
    this.activeBackgroundKey = null;
    this.activeBackgroundMaxRadius = 0;
  }

  private updateBackgroundScale(): void {
    if (!this.activeBackgroundObject || this.activeBackgroundMaxRadius <= 0) return;
    const maxAllowed = this.camera.far * 0.85;
    const scale =
      this.activeBackgroundMaxRadius > maxAllowed
        ? maxAllowed / this.activeBackgroundMaxRadius
        : 1;
    this.activeBackgroundObject.scale.setScalar(scale);
  }

  private applyBackgroundFromCache(structureKey: string): void {
    if (this.activeBackgroundKey === structureKey) return;
    const built = this.modelCache.get(structureKey);
    if (!built) {
      this.clearBackgroundMesh();
      return;
    }

    this.clearBackgroundMesh();
    const clone = built.group.clone(true);
    const createdMats: THREE.Material[] = [];

    clone.traverse((child) => {
      child.frustumCulled = false;
      child.renderOrder = -1000;
      if (child instanceof THREE.Mesh) {
        const convertMat = (srcMat: THREE.Material): THREE.Material => {
          const phong = srcMat as THREE.MeshPhongMaterial;
          const basic = new THREE.MeshBasicMaterial({
            color: phong.color ? phong.color.clone() : new THREE.Color(0xffffff),
            map: phong.map ?? null,
            transparent: phong.transparent ?? false,
            opacity: phong.opacity ?? 1,
            alphaTest: phong.alphaTest ?? 0,
            side: THREE.DoubleSide,
            fog: false,
            depthTest: false,
            depthWrite: false,
          });
          createdMats.push(basic);
          return basic;
        };
        if (Array.isArray(child.material)) {
          child.material = child.material.map(convertMat);
        } else if (child.material) {
          child.material = convertMat(child.material);
        }
      }
    });

    const bgBox = new THREE.Box3().setFromObject(clone);
    const bgSphere = new THREE.Sphere();
    if (!bgBox.isEmpty()) {
      bgBox.getBoundingSphere(bgSphere);
      this.activeBackgroundMaxRadius = bgSphere.center.length() + bgSphere.radius;
    } else {
      this.activeBackgroundMaxRadius = 0;
    }

    this.backgroundGroup.add(clone);
    this.activeBackgroundObject = clone;
    this.activeBackgroundMaterials = createdMats;
    this.activeBackgroundKey = structureKey;
    this.updateBackgroundScale();
  }

  private updateEnvironment(distance: number): void {
    if (!this.envSampler) return;

    // 1. Dynamic Light (Ambient, Diffuse, Direction) — BVE RGB values are sRGB
    const light = this.envSampler.sampleLight(distance);
    this.ambientLight.color.setRGB(light.ambient[0], light.ambient[1], light.ambient[2], THREE.SRGBColorSpace);
    this.dirLight.color.setRGB(light.diffuse[0], light.diffuse[1], light.diffuse[2], THREE.SRGBColorSpace);
    const [lx, ly, lz] = lightDirectionToThreePosition(light.direction[0], light.direction[1], 100);
    this.dirLight.position.set(lx, ly, lz);

    // 2. Dynamic Fog (Fog.Interpolate exponential + Legacy.Fog linear)
    const fog = this.envSampler.sampleFog(distance);
    const fogColor = new THREE.Color().setRGB(fog.r, fog.g, fog.b, THREE.SRGBColorSpace);
    this.renderer.setClearColor(fogColor, 1);
    if (fog.kind === 'linear') {
      if (fog.end > fog.start) {
        if (this.scene.fog instanceof THREE.Fog) {
          this.scene.fog.color.copy(fogColor);
          this.scene.fog.near = fog.start;
          this.scene.fog.far = fog.end;
        } else {
          this.scene.fog = new THREE.Fog(fogColor.getHex(), fog.start, fog.end);
        }
      } else {
        this.scene.fog = null;
      }
    } else if (fog.density > 1e-7) {
      if (this.scene.fog instanceof THREE.FogExp2) {
        this.scene.fog.color.copy(fogColor);
        this.scene.fog.density = fog.density;
      } else {
        this.scene.fog = new THREE.FogExp2(fogColor.getHex(), fog.density);
      }
    } else {
      this.scene.fog = null;
    }

    // 3. Dynamic Background.Change skybox/dome
    const bgKey = this.envSampler.sampleBackground(distance);
    if (bgKey !== this.desiredBackgroundKey) {
      this.desiredBackgroundKey = bgKey;
      if (!bgKey) {
        this.clearBackgroundMesh();
      } else if (this.modelCache.has(bgKey)) {
        this.applyBackgroundFromCache(bgKey);
      } else {
        void this.ensureModelLoaded(bgKey);
      }
    }
  }

  private updateCameraFromPose(pose: TrackPose): void {
    const baseMat = trackPoseToThreeMatrix(pose, 3);
    const eyeLocal = new THREE.Vector3(
      this.cabViewOffset.x + this.lastCabVib.offsetX,
      this.cabViewOffset.y + this.lastCabVib.offsetY,
      this.cabViewOffset.z,
    ).applyMatrix4(baseMat);
    this.camera.position.copy(eyeLocal);
    this.backgroundGroup.position.copy(eyeLocal);
    if (this.headlightEnabled) {
      const lampPos = new THREE.Vector3(0, 1.6, -0.5).applyMatrix4(baseMat);
      const lampTarget = new THREE.Vector3(0, 0.8, -50).applyMatrix4(baseMat);
      this.headlight.position.copy(lampPos);
      this.headlightTarget.position.copy(lampTarget);
      this.headlightTarget.updateMatrixWorld();
    }

    const lookQuat = new THREE.Quaternion().setFromRotationMatrix(baseMat);
    const offsetQuat = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        this.lookPitchOffset + this.lastCabVib.pitchRad,
        this.lookYawOffset,
        this.lastCabVib.rollRad,
        'YXZ',
      ),
    );
    lookQuat.multiply(offsetQuat);
    this.camera.quaternion.copy(lookQuat);
  }

  private findNextStation(): { name: string; dist: number } | null {
    if (!this.routeMap) return null;
    for (const st of this.routeMap.stationStops) {
      if (st.distance >= this.currentDistance - 15) {
        return { name: st.name, dist: st.distance - this.currentDistance };
      }
    }
    return null;
  }

  private emitHud(force = false): void {
    if (!this.onHudUpdate || !this.alignment || !this.expanded) return;
    const now = performance.now();
    if (!force && now - this.lastHudEmit < 100) return;
    this.lastHudEmit = now;

    const pose = this.alignment.sampleOwnPose(this.currentDistance);
    const telemetry = this.physics.getTelemetry();
    const nextSt = this.findNextStation();

    let cachedModels = 0;
    let failedModels = 0;
    for (const val of this.modelCache.values()) {
      if (val) cachedModels += 1;
      else failedModels += 1;
    }

    this.onHudUpdate({
      mode: this.mode,
      distance: this.currentDistance,
      minDistance: this.alignment.minDistance,
      maxDistance: this.alignment.maxDistance,
      speedKmh: this.mode === 'drive' ? telemetry.speedKmh : this.flythroughSpeedKmh,
      playing: this.playing,
      curveRadius: Math.abs(pose.curvature) > 1e-6 ? Math.round(1 / pose.curvature) : 0,
      gradientPermille: pose.gradientPermille,
      cantMm: Math.round(pose.cant * 1000),
      visibleInstances: this.activeInstances.size + this.activeInstancedMatrices.size,
      cachedModels,
      failedModels,
      totalPlacements: this.expanded.items.length,
      telemetry,
      nextStationName: nextSt?.name ?? null,
      nextStationDistanceM: nextSt?.dist ?? null,
      safety: this.safetyPlugin.getHudState(),
      station: this.stationController.getHudSnapshot(this.currentDistance),
      activeAiTrains: this.aiTrainManager.getActiveTrainCount(),
      wsBridgeStatus: this.safetyPlugin.getStatus(),
    });
  }

  private animate = (): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.animate);

    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0, (now - this.lastFrameTime) / 1000));
    this.lastFrameTime = now;

    if (this.alignment) {
      let telemetry = this.physics.getTelemetry();
      if (this.mode === 'drive') {
        const pose = this.alignment.sampleOwnPose(this.currentDistance);
        const preTel = this.physics.getTelemetry();
        const simTimeSec = this.stationController.getSimTimeSec();

        // 1. Evaluate block signals, PreTrain, beacons, and route speed limits
        const sigRes = this.signalManager?.step(this.currentDistance, simTimeSec) ?? null;
        const stHudPre = this.stationController.getHudSnapshot(this.currentDistance);
        // Update external context (including current locationM) before dispatching beacons
        this.standardSafety.setExternalContext({
          routeSpeedLimitKmh: sigRes?.routeSpeedLimitKmh ?? null,
          distanceToStopSignalM: sigRes?.distanceToStopSignalM ?? null,
          stationInRange: stHudPre.inStopMargin,
          locationM: this.currentDistance,
        });
        if (sigRes) {
          this.safetyPlugin.setSignal(sigRes.currentAspect);
          for (const beacon of sigRes.triggeredBeacons) {
            this.safetyPlugin.setBeaconData(beacon);
          }
        }

        // 2. Sync driver controls into safety plugin & run elapse()
        this.safetyPlugin.setPower(preTel.powerNotch);
        this.safetyPlugin.setBrake(preTel.brakeNotch);
        this.safetyPlugin.setReverser(preTel.reverser);
        if (preTel.doorsClosed) this.safetyPlugin.doorClose();
        else this.safetyPlugin.doorOpen();

        const handles = this.safetyPlugin.elapse(
          {
            location: this.currentDistance,
            speed: preTel.speedKmh,
            timeMs: Math.round(simTimeSec * 1000),
            bcPressure: preTel.bcKpa,
            mrPressure: preTel.mrKpa,
            erPressure: preTel.erKpa,
            bpPressure: preTel.bpKpa,
            sapPressure: preTel.sapKpa,
            current: preTel.currentA,
          },
          this.atsPanel,
          this.atsSound,
        );

        // 3. Step train physics with plugin overrides & atsPanel values
        telemetry = this.physics.step(dt, pose.gradientPermille, pose.curvature, {
          powerNotch: handles.power,
          brakeNotch: handles.brake,
          atsPanel: this.atsPanel,
          adhesion: this.envSampler?.sampleAdhesion(this.currentDistance) ?? null,
        });

        // 4. Step station timetable controller (stop accuracy, dwell, melodies)
        const stActions = this.stationController.step(
          dt,
          telemetry.distanceM,
          telemetry.speedKmh,
          telemetry.doorsClosed,
          sigRes?.currentAspect ?? null,
        );
        if (stActions.requestDoorsOpen) {
          this.physics.setDoorsOpen(true);
        } else if (stActions.requestDoorsClose) {
          this.physics.setDoorsOpen(false);
        }
        if (stActions.playRouteSoundKey) {
          this.audio.playRouteSound(stActions.playRouteSoundKey);
        }
        if (stActions.doorEvent) {
          this.emitHud(true);
        }

        // 5. Execute plugin ATS/ATC audio commands
        this.audio.updatePluginSounds(this.atsSound);

        const clampedDist = Math.max(
          this.alignment.minDistance,
          Math.min(this.alignment.maxDistance, telemetry.distanceM),
        );
        if (Math.abs(clampedDist - this.currentDistance) > 1e-4) {
          this.currentDistance = clampedDist;
          this.updateEnvironment(this.currentDistance);
          this.updateStreamingWindow();
        }
      } else if (this.playing) {
        this.stationController.advanceClock(dt);
        const speedMs = this.flythroughSpeedKmh / 3.6;
        this.currentDistance += speedMs * dt;
        if (this.currentDistance >= this.alignment.maxDistance) {
          this.currentDistance = this.alignment.maxDistance;
          this.playing = false;
        }
        this.updateEnvironment(this.currentDistance);
        this.updateStreamingWindow();
      }

      const simTimeForWorld = this.stationController.getSimTimeSec();
      this.updateAiTrains(dt, simTimeForWorld);
      this.updateSignalObjects(simTimeForWorld);
      const activePose = this.alignment.sampleOwnPose(this.currentDistance);
      this.lastCabVib =
        this.mode === 'drive'
          ? this.cabVibration.step(
              dt,
              this.currentDistance,
              telemetry.speedMs,
              telemetry.accelMs2,
              activePose.curvature,
              this.envSampler?.sampleIrregularity(this.currentDistance) ?? null,
            )
          : { offsetX: 0, offsetY: 0, pitchRad: 0, rollRad: 0 };
      this.updateCameraFromPose(activePose);
      const panelDt = this.mode === 'drive' || this.playing ? dt : 0;
      this.cabPanel?.render(telemetry, panelDt, {
        cabIlluminance: this.envSampler?.sampleCabIlluminance(this.currentDistance) ?? 1.0,
        simTimeSec: simTimeForWorld,
        timetableStops: this.routeMap?.stationStops,
        currentDistanceM: this.currentDistance,
      });
      const rawDoorSide =
        this.stationController.getHudSnapshot(this.currentDistance).nextStop?.doorSide ?? 0;
      const nextStopDoorSide: -1 | 0 | 1 = rawDoorSide < 0 ? -1 : rawDoorSide > 0 ? 1 : 0;
      if (nextStopDoorSide !== 0) {
        this.lastValidDoorSide = nextStopDoorSide;
      }
      const activeDoorSide = nextStopDoorSide !== 0 ? nextStopDoorSide : this.lastValidDoorSide;
      this.audio.update(telemetry, activePose, activeDoorSide);
      const aiSounds = this.aiTrainManager.getActiveSounds3D();
      if (aiSounds.length > 0 && this.alignment) {
        const emitters = aiSounds.map((s) => {
          const pAi = this.alignment!.sampleTrackPose(s.trackKey, s.distanceM);
          const pOwn = this.alignment!.sampleOwnPose(s.distanceM);
          return {
            id: s.instanceKey,
            soundKey: s.soundKey,
            distanceM: s.distanceM,
            relX: worldOffsetToTrackLocalX(pAi.x - pOwn.x, pAi.z - pOwn.z, pOwn.yaw, s.x),
            relY: pAi.y - pOwn.y + s.y,
            velocityTrackMs: s.velocityTrackMs,
          };
        });
        this.audio.updateAiSounds3D(emitters, telemetry.distanceM, telemetry.speedMs);
      } else {
        this.audio.updateAiSounds3D([], telemetry.distanceM, telemetry.speedMs);
      }
      this.emitHud(false);
    }

    this.renderer.render(this.scene, this.camera);
  };

  clearRoute(): void {
    this.routeGeneration += 1;
    this.playing = false;
    this.cabVibration.reset();
    this.lastCabVib = { offsetX: 0, offsetY: 0, pitchRad: 0, rollRad: 0 };
    this.lastValidDoorSide = -1;
    for (const inst of this.activeInstances.values()) {
      this.structuresGroup.remove(inst.object);
      for (const geom of inst.ownedGeometries) {
        geom.dispose();
      }
    }
    this.activeInstances.clear();
    this.activeInstancedMatrices.clear();
    this.clearInstancedMeshes();
    for (const entry of this.activeAiCars.values()) {
      this.aiTrainsGroup.remove(entry.object);
    }
    this.activeAiCars.clear();
    for (const entry of this.activeSignalMeshes.values()) {
      this.signalsGroup.remove(entry.object);
    }
    this.activeSignalMeshes.clear();

    for (const model of this.modelCache.values()) {
      model?.dispose();
    }
    this.modelCache.clear();
    this.pendingLoads.clear();

    while (this.trackLinesGroup.children.length > 0) {
      const child = this.trackLinesGroup.children.pop()!;
      if (child instanceof THREE.Line) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }

    this.textureLoader?.dispose();
    this.textureLoader = null;
    this.vfs = null;
    this.clearBackgroundMesh();
    this.desiredBackgroundKey = null;
    this.envSampler = null;
    this.routeMap = null;
    this.alignment = null;
    this.expanded = null;
    this.renderer.setClearColor(0x9fc2e6, 1);
    this.scene.fog = new THREE.FogExp2(0x9fc2e6, 0.0008);
    this.ambientLight.color.setHex(0xd8e2f0);
    this.dirLight.color.setHex(0xfffdf5);
    this.dirLight.position.set(40, 80, 30);
  }

  dispose(): void {
    this.disposed = true;
    this.vehicleGeneration += 1;
    this.pointerAbort.abort();
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.safetyPlugin.disconnect();
    this.audio.dispose();
    this.clearRoute();
    this.renderer.dispose();
  }
}
