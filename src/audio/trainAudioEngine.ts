import type { ParsedRouteMap } from '../parsers/map/index.ts';
import {
  sampleMotorNoiseChannel,
  type LoadedVehicleSpec,
  type MotorNoiseConfig,
  type VehicleSoundConfig,
} from '../parsers/vehicle/index.ts';
import type { TrackPose } from '../route/index.ts';
import { ATS_SOUND_PLAY, ATS_SOUND_PLAYLOOPING, ATS_SOUND_STOP, type TrainTelemetrySnapshot } from '../sim/index.ts';
import type { VirtualFileSystem } from '../vfs/index.ts';
import { AudioBufferLruCache, type AudioCacheStats } from './audioBufferCache.ts';

interface LoopingVoice {
  source: AudioBufferSourceNode;
  gain: GainNode;
  path: string;
  lastTargetVol?: number;
}

interface ActiveSound3DVoice {
  index: number;
  source: AudioBufferSourceNode;
  panner: PannerNode;
  gain: GainNode;
}

function findActiveIndex(
  changes: ReadonlyArray<{ distance: number; index: number }>,
  distance: number,
): number {
  if (changes.length === 0) return 0;
  let result = changes[0]!.index;
  for (let i = 0; i < changes.length; i++) {
    if (changes[i]!.distance <= distance) {
      result = changes[i]!.index;
    } else {
      break;
    }
  }
  return result;
}

/**
 * Web Audio BVE 5/6 Sound Engine (MS3):
 * - Continuous `MotorNoise` (power/regen VVVF pitch + volume interpolation across channels)
 * - Continuous `RollingNoise` & curve `FlangeNoise`
 * - Cab & pneumatic one-shots (notch clicks, brake release air, reverser, door, compressor, horn)
 * - Route `Sound[key].Play()` distance triggers & `Sound3D[key].Put(x, y)` spatial PannerNode streaming
 */
export class TrainAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private readonly cache = new AudioBufferLruCache();

  private vfs: VirtualFileSystem | null = null;
  private routeMap: ParsedRouteMap | null = null;
  private vehicleSound: VehicleSoundConfig | null = null;
  private motorNoise: MotorNoiseConfig | null = null;

  private muted = false;
  private masterVolume = 0.75;

  // Continuous voices
  private readonly motorVoices = new Map<number, LoopingVoice>();
  private readonly loadingMotorChannels = new Set<number>();
  private runVoice: LoopingVoice | null = null;
  private activeRunIndex = -1;
  private flangeVoice: LoopingVoice | null = null;
  private activeFlangeIndex = -1;
  private compressorVoice: LoopingVoice | null = null;
  private compressorWasRunning = false;
  private readonly atsVoices = new Map<number, LoopingVoice>();
  private readonly loadingAtsSounds = new Set<number>();

  // Route 3D voices (keyed by placement index)
  private readonly active3D = new Map<number, ActiveSound3DVoice>();
  private readonly loading3D = new Set<number>();

  // State tracking for one-shot transitions
  private prevPowerNotch: number | null = null;
  private prevBrakeNotch: number | null = null;
  private prevReverser: number | null = null;
  private prevDoorsClosed: boolean | null = null;
  private prevDistanceM: number | null = null;
  private prevMrKpa: number | null = null;

  get isMuted(): boolean {
    return this.muted;
  }

  get isUnlocked(): boolean {
    return this.ctx !== null && this.ctx.state === 'running';
  }

  getCacheStats(): AudioCacheStats {
    return this.cache.getStats();
  }

  /** Must be called from a user gesture (click/keydown) to satisfy browser autoplay policy. */
  unlock(): void {
    if (typeof window === 'undefined') return;
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    if (!this.ctx) {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;
      this.masterGain.connect(this.ctx.destination);
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().then(() => this.preloadMotorVoices());
    } else {
      this.preloadMotorVoices();
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(
        this.muted ? 0 : this.masterVolume,
        this.ctx.currentTime,
        0.02,
      );
    }
  }

  setMasterVolume(volume: number): void {
    this.masterVolume = Math.max(0, Math.min(1, volume));
    if (this.masterGain && this.ctx && !this.muted) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.02);
    }
  }

  setRoute(vfs: VirtualFileSystem | null, map: ParsedRouteMap | null): void {
    this.stopAll3D();
    this.vfs = vfs;
    this.routeMap = map;
    this.prevDistanceM = null;
  }

  setVehicle(vfs: VirtualFileSystem | null, spec: LoadedVehicleSpec | null): void {
    this.stopAllVehicleLoops();
    if (vfs) this.vfs = vfs;
    this.vehicleSound = spec?.sound ?? null;
    this.motorNoise = spec?.motorNoise ?? null;
    this.prevPowerNotch = null;
    this.prevBrakeNotch = null;
    this.prevReverser = null;
    this.prevDoorsClosed = null;
    this.prevMrKpa = null;
    this.compressorWasRunning = false;
    if (this.ctx && this.ctx.state === 'running') {
      this.preloadMotorVoices();
    }
  }

  private preloadMotorVoices(): void {
    if (!this.vehicleSound || !this.ctx || !this.masterGain || !this.vfs) return;
    for (const [chIdx, wavPath] of this.vehicleSound.motor) {
      if (!this.motorVoices.has(chIdx) && !this.loadingMotorChannels.has(chIdx)) {
        void this.ensureMotorVoice(chIdx, wavPath);
      }
    }
  }

  playHorn(kind: 'primary' | 'secondary' = 'primary'): void {
    this.unlock();
    const path =
      kind === 'secondary'
        ? this.vehicleSound?.horn.secondary ?? this.vehicleSound?.horn.primary
        : this.vehicleSound?.horn.primary ?? this.vehicleSound?.horn.secondary;
    if (path) {
      void this.playOneShot(path, 0.9);
    }
  }

  /**
   * Advances continuous audio synthesis (motor, rolling, flange, compressor) and triggers
   * cab/route/3D sound events based on the latest train telemetry and track pose.
   */
  update(telemetry: TrainTelemetrySnapshot, pose: TrackPose): void {
    if (!this.ctx || this.ctx.state !== 'running' || !this.masterGain || !this.vfs) {
      // Keep tracking state transitions even while locked so unlocking doesn't fire stale bursts
      this.syncPrevState(telemetry);
      return;
    }

    const now = this.ctx.currentTime;
    const speedKmh = Math.abs(telemetry.speedKmh);

    // 1. One-shot cab & pneumatic transitions
    this.handleCabTransitions(telemetry);

    // 2. MotorNoise (VVVF / traction & regen)
    this.updateMotorNoise(telemetry, speedKmh, now);

    // 3. RollingNoise & FlangeNoise
    this.updateRollingAndFlange(telemetry, pose, speedKmh, now);

    // 4. Route distance triggers (Sound[key].Play()) & Sound3D spatial streaming
    this.updateRouteTriggers(telemetry);
    this.updateSound3D(telemetry.distanceM, now);

    this.syncPrevState(telemetry);
  }

  private syncPrevState(t: TrainTelemetrySnapshot): void {
    this.prevPowerNotch = t.powerNotch;
    this.prevBrakeNotch = t.brakeNotch;
    this.prevReverser = t.reverser;
    this.prevDoorsClosed = t.doorsClosed;
    this.prevDistanceM = t.distanceM;
    this.prevMrKpa = t.mrKpa;
  }

  private handleCabTransitions(t: TrainTelemetrySnapshot): void {
    const snd = this.vehicleSound;
    if (!snd) return;

    // Power notch click
    if (this.prevPowerNotch !== null && t.powerNotch !== this.prevPowerNotch) {
      let clip: string | undefined;
      if (t.powerNotch === 0) clip = snd.masterController.min ?? snd.masterController.down;
      else if (t.powerNotch > this.prevPowerNotch) {
        clip = snd.masterController.up ?? snd.masterController.max;
      } else {
        clip = snd.masterController.down ?? snd.masterController.min;
      }
      if (clip) void this.playOneShot(clip, 0.55);
    }

    // Brake handle click & pneumatic release air
    if (this.prevBrakeNotch !== null && t.brakeNotch !== this.prevBrakeNotch) {
      let handleClip: string | undefined;
      if (t.brakeNotch === 0) handleClip = snd.brakeHandle.min ?? snd.brakeHandle.release;
      else if (t.isEmergencyBrake) handleClip = snd.brakeHandle.max ?? snd.brakeHandle.apply;
      else if (t.brakeNotch > this.prevBrakeNotch) handleClip = snd.brakeHandle.apply;
      else handleClip = snd.brakeHandle.release;
      if (handleClip) void this.playOneShot(handleClip, 0.55);

      if (t.brakeNotch < this.prevBrakeNotch) {
        let airClip: string | undefined;
        if (t.brakeNotch === 0) {
          airClip = snd.brake.bcReleaseFull ?? snd.brake.bcRelease;
        } else if (this.prevBrakeNotch >= 5) {
          airClip = snd.brake.bcReleaseHigh ?? snd.brake.bcRelease;
        } else {
          airClip = snd.brake.bcRelease;
        }
        if (airClip) void this.playOneShot(airClip, 0.65);
      }
    }

    // Reverser
    if (this.prevReverser !== null && t.reverser !== this.prevReverser) {
      const clip = t.reverser === 0 ? snd.reverser.off : snd.reverser.on;
      if (clip) void this.playOneShot(clip, 0.6);
    }

    // Doors
    if (this.prevDoorsClosed !== null && t.doorsClosed !== this.prevDoorsClosed) {
      const clip = t.doorsClosed
        ? snd.door.closeLeft ?? snd.door.closeRight
        : snd.door.openLeft ?? snd.door.openRight;
      if (clip) void this.playOneShot(clip, 0.7);
    }

    // Air compressor (detect MR rising)
    const mrRising = this.prevMrKpa !== null && t.mrKpa > this.prevMrKpa + 0.05;
    if (mrRising && !this.compressorWasRunning) {
      this.compressorWasRunning = true;
      if (snd.compressor.attack) void this.playOneShot(snd.compressor.attack, 0.45);
      if (snd.compressor.loop) void this.startCompressorLoop(snd.compressor.loop);
    } else if (!mrRising && this.compressorWasRunning) {
      this.compressorWasRunning = false;
      this.stopVoice(this.compressorVoice);
      this.compressorVoice = null;
      if (snd.compressor.release) void this.playOneShot(snd.compressor.release, 0.45);
    }
  }

  private async startCompressorLoop(path: string): Promise<void> {
    if (!this.ctx || !this.masterGain || !this.vfs || !this.compressorWasRunning) return;
    const buf = await this.cache.getOrLoad(this.ctx, this.vfs, path);
    if (!buf || !this.ctx || !this.masterGain || !this.compressorWasRunning) return;
    this.stopVoice(this.compressorVoice);
    const source = this.ctx.createBufferSource();
    source.buffer = buf;
    source.loop = true;
    const gain = this.ctx.createGain();
    gain.gain.value = 0.35;
    source.connect(gain);
    gain.connect(this.masterGain);
    source.start();
    this.compressorVoice = { source, gain, path };
  }

  private updateMotorNoise(t: TrainTelemetrySnapshot, speedKmh: number, now: number): void {
    const snd = this.vehicleSound;
    const mn = this.motorNoise;
    if (!snd || !mn || snd.motor.size === 0) return;

    const isPowering = t.currentA > 2.0;
    const isRegenBraking = t.currentA < -2.0;

    const volTable = isPowering
      ? mn.powerVolume
      : isRegenBraking
        ? mn.brakeVolume ?? mn.powerVolume
        : null;
    const freqTable = isPowering
      ? mn.powerFrequency
      : isRegenBraking
        ? mn.brakeFrequency ?? mn.powerFrequency
        : null;

    const intensity = isPowering
      ? Math.min(1, 0.3 + 0.7 * Math.min(1, Math.abs(t.currentA) / 120))
      : isRegenBraking
        ? Math.min(0.95, 0.35 + 0.65 * Math.min(1, Math.abs(t.currentA) / 70))
        : 0;

    for (const [chIdx, wavPath] of snd.motor) {
      const targetVol =
        volTable && intensity > 0.01
          ? Math.max(0, sampleMotorNoiseChannel(volTable.channels.get(chIdx), speedKmh, 'volume')) *
            intensity *
            0.38
          : 0;

      const voice = this.motorVoices.get(chIdx);
      if (!voice) {
        if (targetVol > 0.005 && !this.loadingMotorChannels.has(chIdx)) {
          void this.ensureMotorVoice(chIdx, wavPath);
        }
        continue;
      }

      const rawPitch = freqTable
        ? sampleMotorNoiseChannel(freqTable.channels.get(chIdx), speedKmh, 'frequency')
        : 1;
      const pitch = Math.max(0.05, Math.min(8, rawPitch > 0.02 ? rawPitch : 0.05));

      // Snap playbackRate immediately when fading in from silence to avoid pitch-glide chirps
      const wasSilent = (voice.lastTargetVol ?? 0) < 0.002;
      if (wasSilent && targetVol >= 0.002) {
        voice.source.playbackRate.cancelScheduledValues(now);
        voice.source.playbackRate.setValueAtTime(pitch, now);
      } else {
        voice.source.playbackRate.setTargetAtTime(pitch, now, 0.02);
      }
      voice.gain.gain.setTargetAtTime(targetVol, now, 0.025);
      voice.lastTargetVol = targetVol;
    }
  }

  private async ensureMotorVoice(chIdx: number, wavPath: string): Promise<void> {
    if (!this.ctx || !this.masterGain || !this.vfs) return;
    this.loadingMotorChannels.add(chIdx);
    const activeSound = this.vehicleSound;
    try {
      const buf = await this.cache.getOrLoad(this.ctx, this.vfs, wavPath);
      if (!buf || !this.ctx || !this.masterGain || this.vehicleSound !== activeSound) return;
      if (this.motorVoices.has(chIdx)) return;

      const source = this.ctx.createBufferSource();
      source.buffer = buf;
      source.loop = true;
      const gain = this.ctx.createGain();
      gain.gain.value = 0;
      source.connect(gain);
      gain.connect(this.masterGain);
      source.start();
      this.motorVoices.set(chIdx, { source, gain, path: wavPath });
    } finally {
      this.loadingMotorChannels.delete(chIdx);
    }
  }

  private updateRollingAndFlange(
    t: TrainTelemetrySnapshot,
    pose: TrackPose,
    speedKmh: number,
    now: number,
  ): void {
    const snd = this.vehicleSound;
    if (!snd) return;

    // RollingNoise
    if (snd.run.size > 0) {
      const desiredIdx = this.routeMap
        ? findActiveIndex(this.routeMap.rollingNoiseChanges, t.distanceM)
        : 0;
      const resolvedPath = snd.run.get(desiredIdx) ?? snd.run.values().next().value;
      if (resolvedPath && this.activeRunIndex !== desiredIdx) {
        this.activeRunIndex = desiredIdx;
        void this.switchRunVoice(resolvedPath);
      }
      if (this.runVoice) {
        const gainVal = speedKmh > 0.5 ? Math.min(0.55, (speedKmh / 50) * 0.45) : 0;
        const rateVal = Math.max(0.4, Math.min(2.2, 0.55 + speedKmh / 85));
        this.runVoice.gain.gain.setTargetAtTime(gainVal, now, 0.05);
        this.runVoice.source.playbackRate.setTargetAtTime(rateVal, now, 0.05);
      }
    }

    // FlangeNoise on tight curves (|R| < ~830m)
    if (snd.flange.size > 0) {
      const desiredFlangeIdx = this.routeMap
        ? findActiveIndex(this.routeMap.flangeNoiseChanges, t.distanceM)
        : 0;
      const flangePath = snd.flange.get(desiredFlangeIdx) ?? snd.flange.values().next().value;
      const curveMag = Math.abs(pose.curvature);
      const flangeTarget =
        curveMag > 0.0012 && speedKmh > 5
          ? Math.min(0.4, ((curveMag - 0.0012) / 0.003) * Math.min(1, speedKmh / 40) * 0.35)
          : 0;

      if (flangePath && this.activeFlangeIndex !== desiredFlangeIdx) {
        this.activeFlangeIndex = desiredFlangeIdx;
        void this.switchFlangeVoice(flangePath);
      }
      if (this.flangeVoice) {
        this.flangeVoice.gain.gain.setTargetAtTime(flangeTarget, now, 0.08);
      }
    }
  }

  private async switchRunVoice(path: string): Promise<void> {
    if (!this.ctx || !this.masterGain || !this.vfs) return;
    const activeSound = this.vehicleSound;
    const buf = await this.cache.getOrLoad(this.ctx, this.vfs, path);
    if (!buf || !this.ctx || !this.masterGain || this.vehicleSound !== activeSound) return;
    this.stopVoice(this.runVoice);
    const source = this.ctx.createBufferSource();
    source.buffer = buf;
    source.loop = true;
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain);
    gain.connect(this.masterGain);
    source.start();
    this.runVoice = { source, gain, path };
  }

  private async switchFlangeVoice(path: string): Promise<void> {
    if (!this.ctx || !this.masterGain || !this.vfs) return;
    const activeSound = this.vehicleSound;
    const buf = await this.cache.getOrLoad(this.ctx, this.vfs, path);
    if (!buf || !this.ctx || !this.masterGain || this.vehicleSound !== activeSound) return;
    this.stopVoice(this.flangeVoice);
    const source = this.ctx.createBufferSource();
    source.buffer = buf;
    source.loop = true;
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain);
    gain.connect(this.masterGain);
    source.start();
    this.flangeVoice = { source, gain, path };
  }

  private updateRouteTriggers(t: TrainTelemetrySnapshot): void {
    if (!this.routeMap || this.prevDistanceM === null) return;
    const delta = t.distanceM - this.prevDistanceM;
    // Ignore stationary frames or large distance scrubber teleports
    if (delta <= 0 || delta > 25) return;

    for (const trig of this.routeMap.soundTriggers) {
      if (trig.distance > this.prevDistanceM && trig.distance <= t.distanceM) {
        const path = this.routeMap.sounds.get(trig.soundKey);
        if (path) void this.playOneShot(path, 0.7);
      }
    }
  }

  private updateSound3D(distanceM: number, now: number): void {
    if (!this.routeMap || !this.ctx || !this.masterGain || !this.vfs) return;
    const RANGE_M = 160;
    const placements = this.routeMap.sound3DPlacements;

    // Remove out-of-range voices
    for (const [idx, voice] of this.active3D) {
      const p = placements[idx];
      if (!p || Math.abs(p.distance - distanceM) > RANGE_M + 20) {
        try {
          voice.source.stop();
        } catch {
          // ignore
        }
        voice.source.disconnect();
        voice.panner.disconnect();
        voice.gain.disconnect();
        this.active3D.delete(idx);
      }
    }

    // Stream in-range voices & update relative spatial positions
    for (let i = 0; i < placements.length; i++) {
      const p = placements[i]!;
      const relZ = -(p.distance - distanceM); // Three.js / WebAudio listener faces -Z
      if (Math.abs(relZ) > RANGE_M) continue;

      const existing = this.active3D.get(i);
      if (existing) {
        existing.panner.positionX.setTargetAtTime(p.x, now, 0.04);
        existing.panner.positionY.setTargetAtTime(p.y, now, 0.04);
        existing.panner.positionZ.setTargetAtTime(relZ, now, 0.04);
      } else if (!this.loading3D.has(i)) {
        const wavPath = this.routeMap.sounds3D.get(p.soundKey);
        if (wavPath) {
          void this.startSound3DVoice(i, wavPath, p.x, p.y, relZ);
        }
      }
    }
  }

  private async startSound3DVoice(
    index: number,
    wavPath: string,
    x: number,
    y: number,
    relZ: number,
  ): Promise<void> {
    if (!this.ctx || !this.masterGain || !this.vfs) return;
    this.loading3D.add(index);
    const activeMap = this.routeMap;
    try {
      const buf = await this.cache.getOrLoad(this.ctx, this.vfs, wavPath);
      if (!buf || !this.ctx || !this.masterGain || this.routeMap !== activeMap) return;
      if (this.active3D.has(index)) return;

      const source = this.ctx.createBufferSource();
      source.buffer = buf;
      source.loop = true;

      const panner = this.ctx.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = 8;
      panner.maxDistance = 180;
      panner.rolloffFactor = 1.3;
      panner.positionX.value = x;
      panner.positionY.value = y;
      panner.positionZ.value = relZ;

      const gain = this.ctx.createGain();
      gain.gain.value = 0.65;

      source.connect(panner);
      panner.connect(gain);
      gain.connect(this.masterGain);
      source.start();

      this.active3D.set(index, { index, source, panner, gain });
    } finally {
      this.loading3D.delete(index);
    }
  }

  /**
   * Executes `atsplugin.h` sound commands (`ATS_SOUND_PLAY`, `ATS_SOUND_PLAYLOOPING`, `ATS_SOUND_STOP`)
   * against the vehicle's `[Ats]` WAV map.
   */
  updatePluginSounds(soundCommands: Int32Array): void {
    if (!this.ctx || this.ctx.state !== 'running' || !this.masterGain || !this.vfs || !this.vehicleSound) {
      return;
    }
    const atsMap = this.vehicleSound.ats;
    if (atsMap.size === 0) return;

    const len = Math.min(256, soundCommands.length);
    for (let idx = 0; idx < len; idx++) {
      const cmd = soundCommands[idx]!;
      if (cmd === ATS_SOUND_STOP) {
        const existing = this.atsVoices.get(idx);
        if (existing) {
          this.stopVoice(existing);
          this.atsVoices.delete(idx);
        }
      } else if (cmd === ATS_SOUND_PLAY) {
        const wavPath = atsMap.get(idx);
        if (wavPath) {
          void this.playOneShot(wavPath, 0.72);
        }
      } else if (cmd === ATS_SOUND_PLAYLOOPING) {
        const wavPath = atsMap.get(idx);
        if (wavPath && !this.atsVoices.has(idx) && !this.loadingAtsSounds.has(idx)) {
          void this.startAtsLoop(idx, wavPath);
        }
      }
    }
  }

  private async startAtsLoop(idx: number, wavPath: string): Promise<void> {
    if (!this.ctx || !this.masterGain || !this.vfs) return;
    this.loadingAtsSounds.add(idx);
    try {
      const buf = await this.cache.getOrLoad(this.ctx, this.vfs, wavPath);
      if (!buf || !this.ctx || !this.masterGain || this.atsVoices.has(idx)) return;
      const source = this.ctx.createBufferSource();
      source.buffer = buf;
      source.loop = true;
      const gain = this.ctx.createGain();
      gain.gain.value = 0.65;
      source.connect(gain);
      gain.connect(this.masterGain);
      source.start();
      this.atsVoices.set(idx, { source, gain, path: wavPath });
    } finally {
      this.loadingAtsSounds.delete(idx);
    }
  }

  /**
   * Plays a named route sound from `Sound.Load` (e.g. station arrival chime or departure melody).
   */
  playRouteSound(soundKey: string): void {
    if (!this.routeMap) return;
    const wavPath = this.routeMap.sounds.get(soundKey.toLowerCase());
    if (wavPath) {
      void this.playOneShot(wavPath, 0.72);
    }
  }

  private async playOneShot(vfsPath: string, volume: number): Promise<void> {
    if (!this.ctx || this.ctx.state !== 'running' || !this.masterGain || !this.vfs) return;
    const buf = await this.cache.getOrLoad(this.ctx, this.vfs, vfsPath);
    if (!buf || !this.ctx || !this.masterGain) return;
    const source = this.ctx.createBufferSource();
    source.buffer = buf;
    const gain = this.ctx.createGain();
    gain.gain.value = volume;
    source.connect(gain);
    gain.connect(this.masterGain);
    source.start();
  }

  private stopVoice(voice: LoopingVoice | null): void {
    if (!voice) return;
    try {
      voice.source.stop();
    } catch {
      // ignore
    }
    voice.source.disconnect();
    voice.gain.disconnect();
  }

  private stopAllVehicleLoops(): void {
    for (const v of this.motorVoices.values()) {
      this.stopVoice(v);
    }
    this.motorVoices.clear();
    this.loadingMotorChannels.clear();
    this.stopVoice(this.runVoice);
    this.runVoice = null;
    this.activeRunIndex = -1;
    this.stopVoice(this.flangeVoice);
    this.flangeVoice = null;
    this.activeFlangeIndex = -1;
    this.stopVoice(this.compressorVoice);
    this.compressorVoice = null;
    for (const v of this.atsVoices.values()) {
      this.stopVoice(v);
    }
    this.atsVoices.clear();
    this.loadingAtsSounds.clear();
  }

  private stopAll3D(): void {
    for (const v of this.active3D.values()) {
      try {
        v.source.stop();
      } catch {
        // ignore
      }
      v.source.disconnect();
      v.panner.disconnect();
      v.gain.disconnect();
    }
    this.active3D.clear();
    this.loading3D.clear();
  }

  dispose(): void {
    this.stopAllVehicleLoops();
    this.stopAll3D();
    this.cache.clear();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
      this.masterGain = null;
    }
  }
}
