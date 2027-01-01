import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { parseDirectXText } from '../parsers/directx/index.ts';
import type { VirtualFileSystem } from '../vfs/index.ts';
import { VfsTextureLoader } from './textureLoader.ts';
import { buildThreeGroupFromDirectX, type BuiltXModel } from './xMeshBuilder.ts';

export interface PreviewLoadSummary {
  modelPath: string;
  meshCount: number;
  vertexCount: number;
  triangleCount: number;
  materialCount: number;
  loadedTextureCount: number;
  warnings: string[];
}

/**
 * Interactive Three.js 3D viewport for inspecting individual DirectX `.x` models inside MS0.
 */
export class XPreviewViewport {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly gridHelper: THREE.GridHelper;
  private readonly axesHelper: THREE.AxesHelper;
  private readonly resizeObserver: ResizeObserver;

  private activeModel: BuiltXModel | null = null;
  private activeTextureLoader: VfsTextureLoader | null = null;
  private activeVfs: VirtualFileSystem | null = null;
  private wireframe = false;
  private doubleSide = true;
  private rafId = 0;
  private loadGeneration = 0;
  private disposed = false;

  constructor(container: HTMLElement) {
    this.container = container;

    const width = Math.max(container.clientWidth, 320);
    const height = Math.max(container.clientHeight, 360);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(0x111622, 1);

    container.innerHTML = '';
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();

    this.camera = new THREE.PerspectiveCamera(45, width / height, 0.05, 5000);
    this.camera.position.set(6, 4, 8);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;

    const hemi = new THREE.HemisphereLight(0xdce8ff, 0x3b4252, 1.15);
    hemi.position.set(0, 50, 0);
    this.scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xffffff, 1.1);
    dir.position.set(12, 20, 14);
    this.scene.add(dir);

    const backDir = new THREE.DirectionalLight(0xb8d0ff, 0.45);
    backDir.position.set(-10, 8, -12);
    this.scene.add(backDir);

    this.gridHelper = new THREE.GridHelper(20, 20, 0x4c8dff, 0x2a3242);
    this.scene.add(this.gridHelper);

    this.axesHelper = new THREE.AxesHelper(2.5);
    this.scene.add(this.axesHelper);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);

    this.animate();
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

  private animate = (): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  async loadModel(vfs: VirtualFileSystem, modelPath: string): Promise<PreviewLoadSummary> {
    const gen = ++this.loadGeneration;
    if (this.activeVfs !== vfs) {
      this.disposeActiveModel();
      this.activeTextureLoader?.dispose();
      this.activeTextureLoader = new VfsTextureLoader(vfs);
      this.activeVfs = vfs;
    }
    const loader = this.activeTextureLoader!;

    const bytes = await vfs.readBytes(modelPath);
    if (this.disposed || this.loadGeneration !== gen) {
      return {
        modelPath,
        meshCount: 0,
        vertexCount: 0,
        triangleCount: 0,
        materialCount: 0,
        loadedTextureCount: 0,
        warnings: [],
      };
    }
    const ir = parseDirectXText(bytes);
    const built = await buildThreeGroupFromDirectX(ir, {
      modelPath,
      textureLoader: loader,
      doubleSide: this.doubleSide,
    });
    if (this.disposed || this.loadGeneration !== gen) {
      built.dispose();
      return {
        modelPath,
        ...built.stats,
        warnings: built.warnings,
      };
    }

    this.disposeActiveModel();
    this.activeModel = built;
    this.applyMaterialFlags();
    this.scene.add(built.group);
    this.resetCamera();

    return {
      modelPath,
      ...built.stats,
      warnings: built.warnings,
    };
  }

  private disposeActiveModel(): void {
    if (this.activeModel) {
      this.scene.remove(this.activeModel.group);
      this.activeModel.dispose();
      this.activeModel = null;
    }
  }

  clearModel(): void {
    this.loadGeneration += 1;
    this.disposeActiveModel();
  }

  setWireframe(enabled: boolean): void {
    this.wireframe = enabled;
    this.applyMaterialFlags();
  }

  setDoubleSide(enabled: boolean): void {
    this.doubleSide = enabled;
    this.applyMaterialFlags();
  }

  private applyMaterialFlags(): void {
    if (!this.activeModel) return;
    this.activeModel.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m instanceof THREE.MeshPhongMaterial) {
            m.wireframe = this.wireframe;
            // Preserve DoubleSide on cutout/transparent materials even when doubleSide toggle is off
            const nextSide =
              this.doubleSide || m.transparent || m.alphaTest > 0 ? THREE.DoubleSide : THREE.FrontSide;
            if (m.side !== nextSide) {
              m.side = nextSide;
              m.needsUpdate = true;
            }
          }
        }
      }
    });
  }

  resetCamera(): void {
    if (!this.activeModel) {
      this.camera.position.set(6, 4, 8);
      this.controls.target.set(0, 0, 0);
      this.controls.update();
      return;
    }

    this.activeModel.group.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.activeModel.group);
    if (box.isEmpty()) {
      this.camera.position.set(6, 4, 8);
      this.controls.target.set(0, 0, 0);
      this.controls.update();
      return;
    }

    const sphere = new THREE.Sphere();
    box.getBoundingSphere(sphere);
    const radius = Math.max(sphere.radius, 0.5);
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const dist = (radius / Math.sin(fovRad / 2)) * 1.15;

    this.controls.target.copy(sphere.center);
    this.camera.position.set(
      sphere.center.x + dist * 0.65,
      sphere.center.y + dist * 0.45,
      sphere.center.z + dist * 0.75,
    );
    this.camera.near = Math.max(0.01, radius / 200);
    this.camera.far = Math.max(1000, radius * 40);
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  dispose(): void {
    this.disposed = true;
    this.loadGeneration += 1;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.clearModel();
    this.activeTextureLoader?.dispose();
    this.gridHelper.dispose();
    this.axesHelper.dispose();
    this.controls.dispose();
    this.renderer.dispose();
  }
}
