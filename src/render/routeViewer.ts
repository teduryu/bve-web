import * as THREE from 'three';
import { parseDirectXText } from '../parsers/directx/index.ts';
import type { ParsedRouteMap, StructurePlacement } from '../parsers/map/index.ts';
import {
  expandRoutePlacements,
  lowerBoundPlacement,
  RouteAlignment,
  type ExpandedRoutePlacements,
  type TrackPose,
} from '../route/index.ts';
import type { VirtualFileSystem } from '../vfs/index.ts';
import { bvePositionToThree, placementToThreeMatrix, trackPoseToThreeMatrix } from './routeTransform.ts';
import { VfsTextureLoader } from './textureLoader.ts';
import { buildThreeGroupFromDirectX, type BuiltXModel } from './xMeshBuilder.ts';

export interface RouteHudState {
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
}

export interface RouteLoadStats {
  minDistance: number;
  maxDistance: number;
  structureDefinitions: number;
  totalPlacements: number;
  explicitPlacements: number;
  repeaterInstances: number;
  unresolvedKeyCount: number;
  skippedPutBetweenCount: number;
  stationStops: Array<{ distance: number; name: string }>;
  warnings: string[];
}

interface ActiveInstance {
  placementIndex: number;
  object: THREE.Object3D;
}

/**
 * Interactive Three.js 3D Route Viewer (MS1) with sliding-window streaming,
 * lazy `.x` prototype caching, procedural track centerlines, and cab-view flythrough.
 */
export class RouteViewer3D {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly resizeObserver: ResizeObserver;
  private readonly ambientLight: THREE.AmbientLight;
  private readonly dirLight: THREE.DirectionalLight;
  private readonly worldGroup = new THREE.Group();
  private readonly trackLinesGroup = new THREE.Group();
  private readonly structuresGroup = new THREE.Group();

  private vfs: VirtualFileSystem | null = null;
  private textureLoader: VfsTextureLoader | null = null;
  private routeMap: ParsedRouteMap | null = null;
  private alignment: RouteAlignment | null = null;
  private expanded: ExpandedRoutePlacements | null = null;

  private readonly modelCache = new Map<string, BuiltXModel | null>();
  private readonly pendingLoads = new Set<string>();
  private readonly activeInstances = new Map<number, ActiveInstance>();

  private currentDistance = 0;
  private drawDistanceForward = 550;
  private drawDistanceBehind = 120;
  private playing = false;
  private speedKmh = 60;
  private lookYawOffset = 0;
  private lookPitchOffset = -0.03;
  private dragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;

  private onHudUpdate: ((hud: RouteHudState) => void) | null = null;
  private lastFrameTime = performance.now();
  private lastHudEmit = 0;
  private rafId = 0;
  private disposed = false;

  constructor(container: HTMLElement, onHudUpdate?: (hud: RouteHudState) => void) {
    this.container = container;
    this.onHudUpdate = onHudUpdate ?? null;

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

    this.camera = new THREE.PerspectiveCamera(52, width / height, 0.2, 1600);

    this.ambientLight = new THREE.AmbientLight(0xd8e2f0, 0.9);
    this.scene.add(this.ambientLight);

    const hemi = new THREE.HemisphereLight(0xdcebff, 0x4b5563, 0.55);
    this.scene.add(hemi);

    this.dirLight = new THREE.DirectionalLight(0xfffdf5, 1.15);
    this.dirLight.position.set(40, 80, 30);
    this.scene.add(this.dirLight);

    this.worldGroup.add(this.trackLinesGroup);
    this.worldGroup.add(this.structuresGroup);
    this.scene.add(this.worldGroup);

    this.bindPointerLook();
    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);

    this.animate();
  }

  private bindPointerLook(): void {
    const dom = this.renderer.domElement;
    dom.style.cursor = 'grab';
    dom.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      dom.style.cursor = 'grabbing';
      dom.setPointerCapture(e.pointerId);
    });
    dom.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.lookYawOffset = Math.max(-Math.PI * 0.75, Math.min(Math.PI * 0.75, this.lookYawOffset - dx * 0.004));
      this.lookPitchOffset = Math.max(-0.7, Math.min(0.6, this.lookPitchOffset - dy * 0.003));
    });
    const endDrag = () => {
      this.dragging = false;
      dom.style.cursor = 'grab';
    };
    dom.addEventListener('pointerup', endDrag);
    dom.addEventListener('pointercancel', endDrag);
    dom.addEventListener('dblclick', () => this.resetViewOffset());
  }

  resetViewOffset(): void {
    this.lookYawOffset = 0;
    this.lookPitchOffset = -0.03;
  }

  private handleResize(): void {
    if (this.disposed) return;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w <= 0 || h <= 0) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  loadRoute(vfs: VirtualFileSystem, map: ParsedRouteMap): RouteLoadStats {
    this.clearRoute();

    this.vfs = vfs;
    this.textureLoader = new VfsTextureLoader(vfs);
    this.routeMap = map;
    this.alignment = new RouteAlignment(map, 2.0);
    this.expanded = expandRoutePlacements(map);

    // Apply initial lighting & fog from map
    const [ar, ag, ab] = map.light.ambient;
    const [dr, dg, db] = map.light.diffuse;
    this.ambientLight.color.setRGB(ar, ag, ab);
    this.dirLight.color.setRGB(dr, dg, db);

    const fog = map.fogs[0];
    if (fog) {
      const fogColor = new THREE.Color(fog.r, fog.g, fog.b);
      this.renderer.setClearColor(fogColor, 1);
      this.scene.fog = new THREE.FogExp2(fogColor.getHex(), Math.min(0.005, Math.max(0.0001, fog.density)));
    } else {
      this.renderer.setClearColor(0x9fc2e6, 1);
      this.scene.fog = new THREE.FogExp2(0x9fc2e6, 0.0007);
    }

    this.buildTrackCenterlines();

    this.currentDistance = Math.max(this.alignment.minDistance, 0);
    this.playing = false;
    this.resetViewOffset();
    this.updateStreamingWindow();
    this.updateCameraFromPose(this.alignment.sampleOwnPose(this.currentDistance));
    this.emitHud(true);

    return {
      minDistance: this.alignment.minDistance,
      maxDistance: this.alignment.maxDistance,
      structureDefinitions: map.structures.size,
      totalPlacements: this.expanded.items.length,
      explicitPlacements: this.expanded.explicitCount,
      repeaterInstances: this.expanded.repeaterInstanceCount,
      unresolvedKeyCount: this.expanded.unresolvedKeyCount,
      skippedPutBetweenCount: map.skippedPutBetweenCount,
      stationStops: map.stationStops.map((s) => ({ distance: s.distance, name: s.name })),
      warnings: [...map.warnings],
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

    // Draw secondary track centerlines subtly
    const secMat = new THREE.LineBasicMaterial({ color: 0x64748b });
    for (const tk of this.alignment.secondaryTrackKeys.slice(0, 16)) {
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i < samples.length; i += 2) {
        const pose = this.alignment.sampleTrackPose(tk, samples[i]!.s);
        pts.push(bvePositionToThree({ x: pose.x, y: pose.y + 0.03, z: pose.z }));
      }
      if (pts.length >= 2) {
        this.trackLinesGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), secMat));
      }
    }
  }

  setDistance(distance: number): void {
    if (!this.alignment) return;
    this.currentDistance = Math.max(
      this.alignment.minDistance,
      Math.min(this.alignment.maxDistance, distance),
    );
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
    this.speedKmh = Math.max(5, Math.min(200, speedKmh));
    this.emitHud(true);
  }

  setDrawDistance(forwardMeters: number): void {
    this.drawDistanceForward = Math.max(150, Math.min(1500, forwardMeters));
    this.camera.far = Math.max(1200, this.drawDistanceForward * 2.4);
    this.camera.updateProjectionMatrix();
    this.updateStreamingWindow();
    this.emitHud(true);
  }

  private async ensureModelLoaded(structureKey: string): Promise<void> {
    if (this.modelCache.has(structureKey) || this.pendingLoads.has(structureKey)) return;
    if (!this.vfs || !this.routeMap || !this.textureLoader) return;

    const entry = this.routeMap.structures.get(structureKey);
    if (!entry || !this.vfs.has(entry.filePath)) {
      this.modelCache.set(structureKey, null);
      return;
    }

    this.pendingLoads.add(structureKey);
    const activeVfs = this.vfs;
    const activeLoader = this.textureLoader;

    try {
      const bytes = await activeVfs.readBytes(entry.filePath);
      if (this.disposed || this.vfs !== activeVfs) return;
      const ir = parseDirectXText(bytes);
      const built = await buildThreeGroupFromDirectX(ir, {
        modelPath: entry.filePath,
        textureLoader: activeLoader,
        doubleSide: true,
      });
      if (this.disposed || this.vfs !== activeVfs) {
        built.dispose();
        return;
      }
      this.modelCache.set(structureKey, built);
      this.updateStreamingWindow();
    } catch {
      // Binary .x or malformed file — mark as null so we don't retry every frame
      if (this.vfs === activeVfs) {
        this.modelCache.set(structureKey, null);
      }
    } finally {
      this.pendingLoads.delete(structureKey);
    }
  }

  private updateStreamingWindow(): void {
    if (!this.alignment || !this.expanded) return;

    const items = this.expanded.items;
    const minD = this.currentDistance - this.drawDistanceBehind;
    const maxD = this.currentDistance + this.drawDistanceForward;

    const startIdx = lowerBoundPlacement(items, minD);
    const endIdx = lowerBoundPlacement(items, maxD);

    // 1. Remove instances outside [startIdx, endIdx)
    for (const [idx, inst] of this.activeInstances) {
      if (idx < startIdx || idx >= endIdx) {
        this.structuresGroup.remove(inst.object);
        this.activeInstances.delete(idx);
      }
    }

    // 2. Mount instances inside [startIdx, endIdx)
    let triggeredLoads = 0;
    const MAX_CONCURRENT_NEW_LOADS = 12;

    for (let i = startIdx; i < endIdx; i++) {
      if (this.activeInstances.has(i)) continue;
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

      const clone = cached.group.clone(true);
      const pose = this.alignment.sampleTrackPose(p.trackKey, p.distance);
      const worldMat = placementToThreeMatrix(pose, p);
      clone.matrixAutoUpdate = false;
      clone.matrix.copy(worldMat);
      clone.matrixWorldNeedsUpdate = true;

      this.structuresGroup.add(clone);
      this.activeInstances.set(i, { placementIndex: i, object: clone });
    }
  }

  private updateCameraFromPose(pose: TrackPose): void {
    // Cab eye height: 2.2m above railhead
    const baseMat = trackPoseToThreeMatrix(pose, 3);
    const eyeLocal = new THREE.Vector3(0, 2.2, 0).applyMatrix4(baseMat);
    this.camera.position.copy(eyeLocal);

    const lookQuat = new THREE.Quaternion().setFromRotationMatrix(baseMat);
    const offsetQuat = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(this.lookPitchOffset, this.lookYawOffset, 0, 'YXZ'),
    );
    lookQuat.multiply(offsetQuat);
    this.camera.quaternion.copy(lookQuat);
  }

  private emitHud(force = false): void {
    if (!this.onHudUpdate || !this.alignment || !this.expanded) return;
    const now = performance.now();
    if (!force && now - this.lastHudEmit < 120) return;
    this.lastHudEmit = now;

    const pose = this.alignment.sampleOwnPose(this.currentDistance);
    let cachedModels = 0;
    let failedModels = 0;
    for (const val of this.modelCache.values()) {
      if (val) cachedModels += 1;
      else failedModels += 1;
    }

    this.onHudUpdate({
      distance: this.currentDistance,
      minDistance: this.alignment.minDistance,
      maxDistance: this.alignment.maxDistance,
      speedKmh: this.speedKmh,
      playing: this.playing,
      curveRadius: Math.abs(pose.curvature) > 1e-6 ? Math.round(1 / pose.curvature) : 0,
      gradientPermille: pose.gradientPermille,
      cantMm: Math.round(pose.cant * 1000),
      visibleInstances: this.activeInstances.size,
      cachedModels,
      failedModels,
      totalPlacements: this.expanded.items.length,
    });
  }

  private animate = (): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.animate);

    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0, (now - this.lastFrameTime) / 1000));
    this.lastFrameTime = now;

    if (this.alignment) {
      if (this.playing) {
        const speedMs = this.speedKmh / 3.6;
        this.currentDistance += speedMs * dt;
        if (this.currentDistance >= this.alignment.maxDistance) {
          this.currentDistance = this.alignment.maxDistance;
          this.playing = false;
        }
        this.updateStreamingWindow();
      }
      this.updateCameraFromPose(this.alignment.sampleOwnPose(this.currentDistance));
      this.emitHud(false);
    }

    this.renderer.render(this.scene, this.camera);
  };

  clearRoute(): void {
    this.playing = false;
    for (const inst of this.activeInstances.values()) {
      this.structuresGroup.remove(inst.object);
    }
    this.activeInstances.clear();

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
    this.routeMap = null;
    this.alignment = null;
    this.expanded = null;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.clearRoute();
    this.renderer.dispose();
  }
}
