import type { ParsedRouteMap } from '../parsers/map/index.ts';
import {
  sampleMotorNoiseChannel,
  type LoadedVehicleSpec,
  type MotorNoiseConfig,
  type VehicleSoundConfig,
} from '../parsers/vehicle/index.ts';
import type { TrackPose } from '../route/index.ts';
import {
  ATS_SOUND_CONTINUE,
  ATS_SOUND_PLAY,
  ATS_SOUND_PLAYLOOPING,
  ATS_SOUND_STOP,
  type TrainTelemetrySnapshot,
} from '../sim/index.ts';
import type { VirtualFileSystem } from '../vfs/index.ts';
import { AudioBufferLruCache, type AudioCacheStats } from './audioBufferCache.ts';

export type HornKind = 'primary' | 'secondary' | 'music';

interface LoopingVoice {
  source: AudioBufferSourceNode;
  gain: GainNode;
  path: string;
  lastTargetVol?: number;
}

interface ActiveSound3DVoice {
  key: string | number;
  source: AudioBufferSourceNode;
  panner: PannerNode;
  gain: GainNode;
}

export interface SpatialSound3DEmitter {
  id: string;
  soundKey: string;
  distanceM: number;
  relX: number;
  relY: number;
  /** Signed track velocity in m/s (`+` = forward, `-` = oncoming) */
  velocityTrackMs: number;
}

/**
 * Computes classical acoustic Doppler pitch multiplier (`f' / f`) along the line of sight (`A-06`):
 * - `dzTrackM = sourceDistanceM - playerDistanceM`
 * - `sourceVelocityTrackMs` / `listenerVelocityTrackMs`: signed velocities along `+distance` (m/s)
 * - Clamped to `[0.5, 2.0]` for clean Web Audio `playbackRate` stability.
 */
export function computeDopplerPitchRatio(
  dzTrackM: number,
  relX: number,
  relY: number,
  sourceVelocityTrackMs: number,
  listenerVelocityTrackMs: number,
  speedOfSoundMs = 340.29,
): number {
  if (
    !Number.isFinite(dzTrackM) ||
    !Number.isFinite(relX) ||
    !Number.isFinite(relY) ||
    !Number.isFinite(sourceVelocityTrackMs) ||
    !Number.isFinite(listenerVelocityTrackMs) ||
    !Number.isFinite(speedOfSoundMs) ||
    speedOfSoundMs <= 0
  ) {
    return 1.0;
  }
  const r = Math.hypot(relX, relY, dzTrackM);
  if (!Number.isFinite(r) || r < 0.25) return 1.0;
  const cosTheta = dzTrackM / r;
  const vListenerToward = listenerVelocityTrackMs * cosTheta;
  const vSourceToward = -sourceVelocityTrackMs * cosTheta;
  const denom = Math.max(20, speedOfSoundMs - vSourceToward);
  const ratio = (speedOfSoundMs + vListenerToward) / denom;
  return Number.isFinite(ratio) ? Math.max(0.5, Math.min(2.0, ratio)) : 1.0;
}

/**
 * Converts a BVE `atsplugin.h` sound command into linear gain (`A-01`):
 * - `ATS_SOUND_STOP` (`-10000`) -> `0`
 * - `-9999..-1` -> DirectSound attenuation in hundredths of a dB: `10^(cmd / 2000) * baseGain`
 * - `ATS_SOUND_PLAYLOOPING` (`0`) / `ATS_SOUND_PLAY` (`1`) -> `baseGain`
 * - `ATS_SOUND_CONTINUE` (`2`) -> `null` (keep current gain/state)
 */
export function atsSoundCommandToLinearGain(cmd: number, baseGain = 0.65): number | null {
  if (cmd === ATS_SOUND_CONTINUE) return null;
  if (cmd <= ATS_SOUND_STOP) return 0;
  if (cmd < 0) {
    // DirectSound attenuation: -10000..-1 in 1/100 dB -> 10^(dB/20) = 10^(cmd/2000)
    return baseGain * Math.pow(10, cmd / 2000);
  }
  return baseGain;
}

/**
 * Computes continuous `MotorNoise` target gain and `playbackRate` (`A-05`):
 * - Smooth continuous gain from `0 A` upward (no lower step jump)
 * - Independent `[Brake]` volume/frequency tables (does not fall back to `[Power]` when omitted)
 * - Relaxed `playbackRate` upper bound (`32x`) for high-speed VVVF harmonics
 */
export function computeMotorNoiseGainAndPitch(
  currentA: number,
  speedKmh: number,
  chIdx: number,
  motorNoise: MotorNoiseConfig,
  maxGain = 0.38,
): { targetVol: number; pitch: number } {
  const isPowering = currentA > 0.1;
  const isRegenBraking = currentA < -0.1;

  const volTable = isPowering
    ? motorNoise.powerVolume
    : isRegenBraking
      ? motorNoise.brakeVolume
      : null;
  const freqTable = isPowering
    ? motorNoise.powerFrequency
    : isRegenBraking
      ? motorNoise.brakeFrequency
      : null;

  const intensity = isPowering
    ? Math.min(1, Math.abs(currentA) / 120)
    : isRegenBraking
      ? Math.min(1, Math.abs(currentA) / 70)
      : 0;

  const targetVol =
    volTable && intensity > 0.001
      ? Math.max(0, sampleMotorNoiseChannel(volTable.channels.get(chIdx), speedKmh, 'volume')) *
        intensity *
        maxGain
      : 0;

  const rawPitch = freqTable
    ? sampleMotorNoiseChannel(freqTable.channels.get(chIdx), speedKmh, 'frequency')
    : 1;
  const pitch = Math.max(0.05, Math.min(32, rawPitch > 0.02 ? rawPitch : 0.05));

  return { targetVol, pitch };
}

/**
 * Selects the BVE `[Brake]` air release clip based on actual BC pressure (`A-07`).
 */
export function selectBrakeReleaseClip(
  brakeSound: VehicleSoundConfig['brake'],
  brakeNotch: number,
  prevBcKpa: number,
  maxBcKpa = 300,
): string | undefined {
  if (brakeNotch === 0) {
    return brakeSound.bcReleaseFull ?? brakeSound.bcRelease;
  }
  const highThresholdKpa = Math.max(180, maxBcKpa * 0.6);
  if (prevBcKpa >= highThresholdKpa) {
    return brakeSound.bcReleaseHigh ?? brakeSound.bcRelease;
  }
  return brakeSound.bcRelease;
}

/**
 * Resolves the door open/close WAV clip and stereo pan (`-1` left .. `+1` right) from `doorSide` (`A-14`).
 */
export function resolveDoorSoundAndPan(
  doorSound: VehicleSoundConfig['door'],
  doorsClosed: boolean,
  doorSide: number,
): { clip: string | undefined; pan: number } {
  if (doorSide > 0) {
    return {
      clip: doorsClosed
        ? doorSound.closeRight ?? doorSound.closeLeft
        : doorSound.openRight ?? doorSound.openLeft,
      pan: 0.75,
    };
  }
  if (doorSide < 0) {
    return {
      clip: doorsClosed
        ? doorSound.closeLeft ?? doorSound.closeRight
        : doorSound.openLeft ?? doorSound.openRight,
      pan: -0.75,
    };
  }
  return {
    clip: doorsClosed
      ? doorSound.closeLeft ?? doorSound.closeRight
      : doorSound.openLeft ?? doorSound.openRight,
    pan: 0,
  };
}

/**
 * Collects distance-keyed route events crossed between `prevDist` and `currDist`
 * during either forward OR low-speed reverse movement (`A-02`, `A-18`),
 * ignoring stationary frames or large scrubber teleports (`|delta| > maxStepM`).
 */
export function collectCrossedDistanceEvents<T extends { distance: number }>(
  events: readonly T[],
  prevDist: number,
  currDist: number,
  maxStepM = 25,
  includeStart = false,
): T[] {
  const delta = currDist - prevDist;
  if (delta === 0 || Math.abs(delta) > maxStepM) return [];

  const hit: T[] = [];
  if (delta > 0) {
    for (const ev of events) {
      const geStart = includeStart ? ev.distance >= prevDist : ev.distance > prevDist;
      if (geStart && ev.distance <= currDist) {
        hit.push(ev);
      }
    }
  } else {
    for (const ev of events) {
      const leStart = includeStart ? ev.distance <= prevDist : ev.distance < prevDist;
      if (leStart && ev.distance >= currDist) {
        hit.push(ev);
      }
    }
  }
  return hit;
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
 * Web Audio BVE 5/6 Sound Engine (MS3 / MS9):
 * - Continuous `MotorNoise` (continuous power/independent brake VVVF pitch + volume interpolation)
 * - Clickless crossfaded `RollingNoise` & curve `FlangeNoise`
 * - `JointNoise` (`[Switch]`) & bidirectional `Sound.Play()` triggers
 * - Cab & pneumatic one-shots (notch clicks, BC-pressure brake release, reverser, stereo-panned doors,
 *   chained compressor attack->loop->release, breaker, hold-loop & release horn)
 * - `atsplugin.h` `[Ats]` dB-attenuated & generation-guarded plugin sounds
 * - `Sound3D[key].Put(x, y)` spatial PannerNode streaming
 */
export class TrainAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private readonly cache = new AudioBufferLruCache();

  private routeVfs: VirtualFileSystem | null = null;
  private vehicleVfs: VirtualFileSystem | null = null;
  private routeMap: ParsedRouteMap | null = null;
  private vehicleSound: VehicleSoundConfig | null = null;
  private motorNoise: MotorNoiseConfig | null = null;
  private maxBcKpa = 300;

  private muted = false;
  private masterVolume = 0.75;

  // Continuous voices & async generation guards
  private readonly motorVoices = new Map<number, LoopingVoice>();
  private readonly loadingMotorChannels = new Set<number>();
  private runVoice: LoopingVoice | null = null;
  private activeRunIndex = -1;
  private runVoiceGen = 0;
  private flangeVoice: LoopingVoice | null = null;
  private activeFlangeIndex = -1;
  private flangeVoiceGen = 0;
  private compressorAttackVoice: LoopingVoice | null = null;
  private compressorVoice: LoopingVoice | null = null;
  private compressorWasRunning = false;
  private compressorGen = 0;

  // [Others] ambient cab noise & brake-shoe rub loops + [AirSpring] cooldown
  private othersNoiseVoice: LoopingVoice | null = null;
  private othersNoiseGen = 0;
  private othersNoiseLoading = false;
  private shoeVoice: LoopingVoice | null = null;
  private shoeVoiceGen = 0;
  private shoeVoiceLoading = false;
  private lastAirSpringTimeSec = -10;

  // Hold-loop horn voices & fade-out timers
  private readonly activeHorns = new Map<HornKind, LoopingVoice>();
  private readonly activeHornAttacks = new Map<HornKind, LoopingVoice>();
  private readonly loadingHorns = new Set<HornKind>();
  private readonly hornGens = new Map<HornKind, number>();
  private readonly fadeOutTimers = new Set<ReturnType<typeof setTimeout>>();

  // ATS plugin sound voices with generation guards & target gain tracking
  private readonly atsVoices = new Map<number, LoopingVoice>();
  private readonly atsVoiceGen = new Map<number, number>();
  private readonly atsTargetGain = new Map<number, number>();
  private readonly loadingAtsSounds = new Map<number, number>();

  // Route 3D voices (keyed by placement index) and AI train [sound3d] voices
  private readonly active3D = new Map<number, ActiveSound3DVoice>();
  private readonly loading3D = new Set<number>();
  private readonly activeAi3D = new Map<string, ActiveSound3DVoice>();
  private readonly loadingAi3D = new Set<string>();
  private readonly activeAiKeepIds = new Set<string>();
  private routeGen = 0;
  private vehicleGen = 0;
  private lastPlayerDistanceM = 0;

  // State tracking for one-shot transitions
  private prevPowerNotch: number | null = null;
  private prevBrakeNotch: number | null = null;
  private prevReverser: number | null = null;
  private prevDoorsClosed: boolean | null = null;
  private prevDistanceM: number | null = null;
  private triggeredStartDistance = false;
  private prevBcKpa: number | null = null;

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
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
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
    this.routeGen += 1;
    this.stopAll3D();
    this.routeVfs = vfs;
    if (!this.routeVfs && !this.vehicleVfs) {
      this.cache.clear();
    }
    this.routeMap = map;
    this.prevDistanceM = null;
    this.triggeredStartDistance = false;
  }

  setVehicle(vfs: VirtualFileSystem | null, spec: LoadedVehicleSpec | null): void {
    this.vehicleGen += 1;
    this.stopAllVehicleLoops();
    this.vehicleVfs = vfs;
    if (!this.routeVfs && !this.vehicleVfs) {
      this.cache.clear();
    }
    this.vehicleSound = spec?.sound ?? null;
    this.motorNoise = spec?.motorNoise ?? null;
    this.maxBcKpa = spec ? spec.parameters.maxBcPressurePa / 1000 : 300;
    this.prevPowerNotch = null;
    this.prevBrakeNotch = null;
    this.prevReverser = null;
    this.prevDoorsClosed = null;
    this.prevBcKpa = null;
    this.compressorWasRunning = false;
    this.lastAirSpringTimeSec = -10;
    if (this.ctx && this.ctx.state === 'running') {
      this.preloadMotorVoices();
    }
  }

  private preloadMotorVoices(): void {
    if (!this.vehicleSound || !this.ctx || !this.masterGain || !this.vehicleVfs) return;
    for (const [chIdx, wavPath] of this.vehicleSound.motor) {
      if (!this.motorVoices.has(chIdx) && !this.loadingMotorChannels.has(chIdx)) {
        void this.ensureMotorVoice(chIdx, wavPath);
      }
    }
  }

  /** Plays a one-shot horn blast (e.g. from UI click button). */
  playHorn(kind: HornKind = 'primary'): void {
    this.unlock();
    const { attack } = this.resolveHornPaths(kind);
    if (attack) {
      void this.playOneShot(attack, 0.9);
    }
  }

  /**
   * Starts a held horn (`A-08`): loops while key/button is held down,
   * using dedicated `*Loop` WAV when defined or looping the primary/secondary WAV.
   */
  startHorn(kind: HornKind = 'primary'): void {
    this.unlock();
    if (!this.ctx || this.ctx.state !== 'running' || !this.masterGain || !this.vehicleVfs) return;
    if (this.activeHorns.has(kind) || this.activeHornAttacks.has(kind) || this.loadingHorns.has(kind)) {
      return;
    }
    const { attack, loop } = this.resolveHornPaths(kind);
    const clipPath = loop ?? attack;
    if (!clipPath) return;

    const gen = (this.hornGens.get(kind) ?? 0) + 1;
    this.hornGens.set(kind, gen);
    this.loadingHorns.add(kind);
    const separateAttack = attack && loop && attack !== loop ? attack : undefined;
    void this.startHornLoop(kind, clipPath, gen, kind !== 'music', separateAttack);
  }

  /** Stops a held horn (`A-08`) and plays its optional release clip. */
  stopHorn(
    kind?: HornKind,
    options?: { immediate?: boolean; playRelease?: boolean },
  ): void {
    const immediate = options?.immediate ?? false;
    const playRelease = options?.playRelease ?? true;
    const kinds: HornKind[] = kind ? [kind] : ['primary', 'secondary', 'music'];
    for (const k of kinds) {
      const nextGen = (this.hornGens.get(k) ?? 0) + 1;
      this.hornGens.set(k, nextGen);
      this.loadingHorns.delete(k);
      const atkVoice = this.activeHornAttacks.get(k);
      if (atkVoice) {
        if (immediate) {
          this.stopVoice(atkVoice);
        } else {
          this.fadeOutAndStopVoice(atkVoice, 0.03);
        }
        this.activeHornAttacks.delete(k);
      }
      const voice = this.activeHorns.get(k);
      if (voice) {
        if (immediate) {
          this.stopVoice(voice);
        } else {
          this.fadeOutAndStopVoice(voice, 0.04);
        }
        this.activeHorns.delete(k);
        if (playRelease) {
          const { release } = this.resolveHornPaths(k);
          if (release) {
            void this.playOneShot(release, 0.85);
          }
        }
      } else if (atkVoice && playRelease) {
        const { release } = this.resolveHornPaths(k);
        if (release) {
          void this.playOneShot(release, 0.85);
        }
      }
    }
  }

  private resolveHornPaths(kind: HornKind): {
    attack?: string;
    loop?: string;
    release?: string;
  } {
    const h = this.vehicleSound?.horn;
    if (!h) return {};
    if (kind === 'secondary') {
      return {
        attack: h.secondary ?? h.primary,
        loop: h.secondaryLoop ?? h.secondary ?? h.primaryLoop ?? h.primary,
        release: h.secondaryRelease ?? h.primaryRelease,
      };
    }
    if (kind === 'music') {
      return { attack: h.music ?? h.primary };
    }
    return {
      attack: h.primary ?? h.secondary,
      loop: h.primaryLoop ?? h.primary ?? h.secondaryLoop ?? h.secondary,
      release: h.primaryRelease ?? h.secondaryRelease,
    };
  }

  private async startHornLoop(
    kind: HornKind,
    wavPath: string,
    gen: number,
    loop: boolean,
    attackPath?: string,
  ): Promise<void> {
    const vfs = this.vehicleVfs;
    if (!this.ctx || this.ctx.state !== 'running' || !this.masterGain || !vfs) {
      if (this.hornGens.get(kind) === gen) this.loadingHorns.delete(kind);
      return;
    }
    try {
      const [atkBuf, buf] = await Promise.all([
        attackPath ? this.cache.getOrLoad(this.ctx, vfs, attackPath) : Promise.resolve(null),
        this.cache.getOrLoad(this.ctx, vfs, wavPath),
      ]);
      if (
        !buf ||
        !this.ctx ||
        this.ctx.state !== 'running' ||
        !this.masterGain ||
        this.hornGens.get(kind) !== gen
      ) {
        return;
      }

    const t0 = this.ctx.currentTime;
    let loopStartAt = t0;
    if (atkBuf && attackPath) {
      const prevAtk = this.activeHornAttacks.get(kind);
      if (prevAtk) this.stopVoice(prevAtk);
      const atkSrc = this.ctx.createBufferSource();
      atkSrc.buffer = atkBuf;
      const atkGain = this.ctx.createGain();
      atkGain.gain.value = 0.88;
      atkSrc.connect(atkGain);
      atkGain.connect(this.masterGain);
      atkSrc.start(t0);
      const atkVoice: LoopingVoice = { source: atkSrc, gain: atkGain, path: attackPath };
      this.activeHornAttacks.set(kind, atkVoice);
      atkSrc.onended = () => {
        if (this.activeHornAttacks.get(kind) === atkVoice) {
          this.activeHornAttacks.delete(kind);
        }
        atkSrc.disconnect();
        atkGain.disconnect();
      };
      loopStartAt = t0 + Math.max(0, atkBuf.duration - 0.015);
    }

    const prev = this.activeHorns.get(kind);
    if (prev) this.stopVoice(prev);

    const source = this.ctx.createBufferSource();
    source.buffer = buf;
    source.loop = loop;
    const gain = this.ctx.createGain();
    gain.gain.value = 0.88;
    source.connect(gain);
    gain.connect(this.masterGain);
    source.start(loopStartAt);
    const voice: LoopingVoice = { source, gain, path: wavPath };
    this.activeHorns.set(kind, voice);
    if (!loop) {
      source.onended = () => {
        if (this.activeHorns.get(kind) === voice) {
          this.activeHorns.delete(kind);
        }
        source.disconnect();
        gain.disconnect();
      };
    }
    } finally {
      if (this.hornGens.get(kind) === gen) {
        this.loadingHorns.delete(kind);
      }
    }
  }

  /**
   * Advances continuous audio synthesis (motor, rolling, flange, compressor) and triggers
   * cab/route/3D sound events based on the latest train telemetry, track pose, and platform door side.
   */
  update(telemetry: TrainTelemetrySnapshot, pose: TrackPose, doorSide = -1): void {
    if (
      !this.ctx ||
      this.ctx.state !== 'running' ||
      !this.masterGain ||
      (!this.routeVfs && !this.vehicleVfs)
    ) {
      // Keep tracking state transitions even while locked so unlocking doesn't fire stale bursts
      this.syncPrevState(telemetry);
      return;
    }

    const now = this.ctx.currentTime;
    const speedKmh = Math.abs(telemetry.speedKmh);

    // 1. One-shot cab & pneumatic transitions
    this.handleCabTransitions(telemetry, doorSide);

    // 2. MotorNoise (VVVF / traction & regen)
    this.updateMotorNoise(telemetry, speedKmh, now);

    // 3. RollingNoise, FlangeNoise, [Others] (Noise/Shoe) & [AirSpring]
    this.updateRollingAndFlange(telemetry, pose, speedKmh, now);
    this.updateOthersAndAirSpring(telemetry, speedKmh, now);

    // 4. Route distance triggers (Sound[key].Play(), JointNoise.Play()) & Sound3D spatial streaming
    this.updateRouteTriggers(telemetry, speedKmh);
    this.updateSound3D(telemetry.distanceM, telemetry.speedMs, now);

    this.syncPrevState(telemetry);
  }

  private syncPrevState(t: TrainTelemetrySnapshot): void {
    this.prevPowerNotch = t.powerNotch;
    this.prevBrakeNotch = t.brakeNotch;
    this.prevReverser = t.reverser;
    this.prevDoorsClosed = t.doorsClosed;
    this.prevDistanceM = t.distanceM;
    this.prevBcKpa = t.bcKpa;
  }

  private handleCabTransitions(t: TrainTelemetrySnapshot, doorSide: number): void {
    const snd = this.vehicleSound;
    if (!snd) return;

    // Power notch click & [Breaker] on/off
    if (this.prevPowerNotch !== null && t.powerNotch !== this.prevPowerNotch) {
      let clip: string | undefined;
      if (t.powerNotch === 0) clip = snd.masterController.min ?? snd.masterController.down;
      else if (t.powerNotch > this.prevPowerNotch) {
        clip = snd.masterController.up ?? snd.masterController.max;
      } else {
        clip = snd.masterController.down ?? snd.masterController.min;
      }
      if (clip) void this.playOneShot(clip, 0.55);

      if (this.prevPowerNotch === 0 && t.powerNotch > 0 && snd.breaker.on) {
        void this.playOneShot(snd.breaker.on, 0.5);
      } else if (this.prevPowerNotch > 0 && t.powerNotch === 0 && snd.breaker.off) {
        void this.playOneShot(snd.breaker.off, 0.5);
      }
    }

    // Brake handle click & BC-pressure pneumatic release air (`A-07`)
    if (this.prevBrakeNotch !== null && t.brakeNotch !== this.prevBrakeNotch) {
      let handleClip: string | undefined;
      if (t.brakeNotch === 0) handleClip = snd.brakeHandle.min ?? snd.brakeHandle.release;
      else if (t.isEmergencyBrake) handleClip = snd.brakeHandle.max ?? snd.brakeHandle.apply;
      else if (t.brakeNotch > this.prevBrakeNotch) handleClip = snd.brakeHandle.apply;
      else handleClip = snd.brakeHandle.release;
      if (handleClip) void this.playOneShot(handleClip, 0.55);

      if (t.isEmergencyBrake && snd.brake.emergency) {
        void this.playOneShot(snd.brake.emergency, 0.72);
      } else if (t.brakeNotch < this.prevBrakeNotch) {
        const airClip = selectBrakeReleaseClip(
          snd.brake,
          t.brakeNotch,
          this.prevBcKpa ?? t.bcKpa,
          this.maxBcKpa,
        );
        if (airClip) void this.playOneShot(airClip, 0.65);
      }
    }

    // Reverser
    if (this.prevReverser !== null && t.reverser !== this.prevReverser) {
      const clip = t.reverser === 0 ? snd.reverser.off : snd.reverser.on;
      if (clip) void this.playOneShot(clip, 0.6);
    }

    // Doors with stereo panning tied to platform `doorSide` (`A-14`)
    if (this.prevDoorsClosed !== null && t.doorsClosed !== this.prevDoorsClosed) {
      const { clip, pan } = resolveDoorSoundAndPan(snd.door, t.doorsClosed, doorSide);
      if (clip) void this.playOneShot(clip, 0.7, pan);
    }

    // Air compressor chained playback: Attack -> Loop -> Release (`A-07`, `R2-M40`)
    const compRunning = t.compressorRunning;
    if (compRunning && !this.compressorWasRunning) {
      this.compressorWasRunning = true;
      const gen = ++this.compressorGen;
      void this.startCompressorSequence(snd.compressor.attack, snd.compressor.loop, gen);
    } else if (!compRunning && this.compressorWasRunning) {
      this.compressorWasRunning = false;
      this.compressorGen += 1;
      this.fadeOutAndStopVoice(this.compressorAttackVoice, 0.03);
      this.compressorAttackVoice = null;
      this.fadeOutAndStopVoice(this.compressorVoice, 0.04);
      this.compressorVoice = null;
      if (snd.compressor.release) void this.playOneShot(snd.compressor.release, 0.45);
    }
  }

  private async startCompressorSequence(
    attackPath: string | undefined,
    loopPath: string | undefined,
    gen: number,
  ): Promise<void> {
    const vfs = this.vehicleVfs;
    if (!this.ctx || !this.masterGain || !vfs || !this.compressorWasRunning) return;

    // Preload attack & loop buffers concurrently so scheduling has zero decode-latency gap
    const [atkBuf, loopBuf] = await Promise.all([
      attackPath ? this.cache.getOrLoad(this.ctx, vfs, attackPath) : Promise.resolve(null),
      loopPath ? this.cache.getOrLoad(this.ctx, vfs, loopPath) : Promise.resolve(null),
    ]);
    if (!this.ctx || !this.masterGain || !this.compressorWasRunning || this.compressorGen !== gen) {
      return;
    }

    this.stopVoice(this.compressorAttackVoice);
    this.compressorAttackVoice = null;
    this.stopVoice(this.compressorVoice);
    this.compressorVoice = null;

    const t0 = this.ctx.currentTime;
    let loopDelaySec = 0;

    if (atkBuf && attackPath) {
      const atkSrc = this.ctx.createBufferSource();
      atkSrc.buffer = atkBuf;
      const atkGain = this.ctx.createGain();
      atkGain.gain.value = 0.42;
      atkSrc.connect(atkGain);
      atkGain.connect(this.masterGain);
      const atkVoice: LoopingVoice = { source: atkSrc, gain: atkGain, path: attackPath };
      this.compressorAttackVoice = atkVoice;
      atkSrc.onended = () => {
        if (this.compressorAttackVoice === atkVoice) {
          this.compressorAttackVoice = null;
        }
        atkSrc.disconnect();
        atkGain.disconnect();
      };
      atkSrc.start(t0);
      loopDelaySec = Math.max(0, atkBuf.duration - 0.02);
    }

    if (!loopBuf || !loopPath) return;

    const source = this.ctx.createBufferSource();
    source.buffer = loopBuf;
    source.loop = true;
    const gain = this.ctx.createGain();
    gain.gain.value = 0.35;
    source.connect(gain);
    gain.connect(this.masterGain);
    source.start(t0 + loopDelaySec);
    this.compressorVoice = { source, gain, path: loopPath };
  }

  /**
   * Drives `[Others]` (`Noise` ambient cab equipment loop, `Shoe` pneumatic brake-shoe rub)
   * and `[AirSpring]` (`AirHigh` / `AirLow` pneumatic suspension leveling one-shots).
   */
  private updateOthersAndAirSpring(
    t: TrainTelemetrySnapshot,
    speedKmh: number,
    now: number,
  ): void {
    const snd = this.vehicleSound;
    if (!snd) return;

    // 1. [Others] Noise — continuous low-level cab ambient hum
    if (snd.others.noise) {
      if (!this.othersNoiseVoice && !this.othersNoiseLoading) {
        const gen = ++this.othersNoiseGen;
        void this.startOthersNoiseLoop(snd.others.noise, gen);
      }
    }

    // 2. [Others] Shoe — cast-iron/composition brake shoe rub under pneumatic braking while moving
    if (snd.others.shoe) {
      const bcNorm = Math.max(0, Math.min(1, t.bcKpa / Math.max(1, this.maxBcKpa)));
      const speedFactor =
        speedKmh > 0.3 ? Math.min(1, speedKmh / 15) * Math.max(0.25, 1 - speedKmh / 110) : 0;
      const targetVol = bcNorm > 0.04 && speedKmh > 0.3 ? Math.min(0.45, bcNorm * speedFactor * 0.45) : 0;

      if (targetVol > 0.005) {
        if (this.shoeVoice) {
          this.shoeVoice.gain.gain.setTargetAtTime(targetVol, now, 0.05);
          this.shoeVoice.source.playbackRate.setTargetAtTime(
            Math.max(0.55, Math.min(1.35, 0.6 + speedKmh / 65)),
            now,
            0.05,
          );
        } else if (!this.shoeVoiceLoading) {
          const gen = ++this.shoeVoiceGen;
          void this.startShoeLoop(snd.others.shoe, gen, targetVol);
        }
      } else if (this.shoeVoice) {
        this.shoeVoice.gain.gain.setTargetAtTime(0, now, 0.05);
      }
    }

    // 3. [AirSpring] AirHigh / AirLow — pneumatic suspension leveling on door cycle or heavy braking stop
    if (now - this.lastAirSpringTimeSec >= 2.0) {
      if (this.prevDoorsClosed !== null && t.doorsClosed !== this.prevDoorsClosed) {
        const clip = t.doorsClosed ? snd.airSpring.airHigh : snd.airSpring.airLow;
        if (clip) {
          this.lastAirSpringTimeSec = now;
          void this.playOneShot(clip, 0.4);
        }
      } else if (
        this.prevBcKpa !== null &&
        Math.abs(t.bcKpa - this.prevBcKpa) > 80 &&
        speedKmh < 5
      ) {
        const clip = t.bcKpa > this.prevBcKpa ? snd.airSpring.airHigh : snd.airSpring.airLow;
        if (clip) {
          this.lastAirSpringTimeSec = now;
          void this.playOneShot(clip, 0.35);
        }
      }
    }
  }

  private async startOthersNoiseLoop(wavPath: string, gen: number): Promise<void> {
    const vfs = this.vehicleVfs;
    if (!this.ctx || !this.masterGain || !vfs) return;
    this.othersNoiseLoading = true;
    try {
      const buf = await this.cache.getOrLoad(this.ctx, vfs, wavPath);
      if (!buf || !this.ctx || !this.masterGain || this.othersNoiseGen !== gen) return;
      this.stopVoice(this.othersNoiseVoice);
      const source = this.ctx.createBufferSource();
      source.buffer = buf;
      source.loop = true;
      const gain = this.ctx.createGain();
      gain.gain.value = 0.22;
      source.connect(gain);
      gain.connect(this.masterGain);
      source.start();
      this.othersNoiseVoice = { source, gain, path: wavPath };
    } finally {
      if (this.othersNoiseGen === gen) {
        this.othersNoiseLoading = false;
      }
    }
  }

  private async startShoeLoop(wavPath: string, gen: number, initialVol: number): Promise<void> {
    const vfs = this.vehicleVfs;
    if (!this.ctx || !this.masterGain || !vfs) return;
    this.shoeVoiceLoading = true;
    try {
      const buf = await this.cache.getOrLoad(this.ctx, vfs, wavPath);
      if (!buf || !this.ctx || !this.masterGain || this.shoeVoiceGen !== gen) return;
      this.stopVoice(this.shoeVoice);
      const source = this.ctx.createBufferSource();
      source.buffer = buf;
      source.loop = true;
      const gain = this.ctx.createGain();
      gain.gain.value = initialVol;
      source.connect(gain);
      gain.connect(this.masterGain);
      source.start();
      this.shoeVoice = { source, gain, path: wavPath };
    } finally {
      if (this.shoeVoiceGen === gen) {
        this.shoeVoiceLoading = false;
      }
    }
  }

  private updateMotorNoise(t: TrainTelemetrySnapshot, speedKmh: number, now: number): void {
    const snd = this.vehicleSound;
    const mn = this.motorNoise;
    if (!snd || !mn || snd.motor.size === 0) return;

    for (const [chIdx, wavPath] of snd.motor) {
      const { targetVol, pitch } = computeMotorNoiseGainAndPitch(
        t.currentA,
        speedKmh,
        chIdx,
        mn,
      );

      const voice = this.motorVoices.get(chIdx);
      if (!voice) {
        if (targetVol > 0.002 && !this.loadingMotorChannels.has(chIdx)) {
          void this.ensureMotorVoice(chIdx, wavPath);
        }
        continue;
      }

      // Snap playbackRate immediately when fading in from silence to avoid pitch-glide chirps
      const wasSilent = (voice.lastTargetVol ?? 0) < 0.001;
      if (wasSilent && targetVol >= 0.001) {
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
    const vfs = this.vehicleVfs;
    if (!this.ctx || !this.masterGain || !vfs) return;
    this.loadingMotorChannels.add(chIdx);
    const activeSound = this.vehicleSound;
    const gen = this.vehicleGen;
    try {
      const buf = await this.cache.getOrLoad(this.ctx, vfs, wavPath);
      if (!buf || !this.ctx || !this.masterGain || this.vehicleSound !== activeSound || this.vehicleGen !== gen) return;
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
      if (this.vehicleGen === gen) {
        this.loadingMotorChannels.delete(chIdx);
      }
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

    // RollingNoise with clickless crossfade (`A-16`)
    if (snd.run.size > 0) {
      const desiredIdx = this.routeMap
        ? findActiveIndex(this.routeMap.rollingNoiseChanges, t.distanceM)
        : 0;
      const resolvedPath = snd.run.get(desiredIdx) ?? snd.run.values().next().value;
      if (resolvedPath && this.activeRunIndex !== desiredIdx) {
        this.activeRunIndex = desiredIdx;
        const gen = ++this.runVoiceGen;
        void this.switchRunVoice(resolvedPath, gen);
      }
      if (this.runVoice) {
        const gainVal = speedKmh > 0.5 ? Math.min(0.55, (speedKmh / 50) * 0.45) : 0;
        const rateVal = Math.max(0.4, Math.min(2.2, 0.55 + speedKmh / 85));
        this.runVoice.gain.gain.setTargetAtTime(gainVal, now, 0.05);
        this.runVoice.source.playbackRate.setTargetAtTime(rateVal, now, 0.05);
      }
    }

    // FlangeNoise on tight curves with clickless crossfade (`A-16`)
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
        const gen = ++this.flangeVoiceGen;
        void this.switchFlangeVoice(flangePath, gen);
      }
      if (this.flangeVoice) {
        this.flangeVoice.gain.gain.setTargetAtTime(flangeTarget, now, 0.08);
      }
    }
  }

  private async switchRunVoice(path: string, gen: number): Promise<void> {
    const vfs = this.vehicleVfs;
    if (!this.ctx || !this.masterGain || !vfs) return;
    const activeSound = this.vehicleSound;
    const buf = await this.cache.getOrLoad(this.ctx, vfs, path);
    if (
      !buf ||
      !this.ctx ||
      !this.masterGain ||
      this.vehicleSound !== activeSound ||
      this.runVoiceGen !== gen
    ) {
      return;
    }
    const oldVoice = this.runVoice;
    const source = this.ctx.createBufferSource();
    source.buffer = buf;
    source.loop = true;
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain);
    gain.connect(this.masterGain);
    source.start();
    this.runVoice = { source, gain, path };
    this.fadeOutAndStopVoice(oldVoice, 0.08);
  }

  private async switchFlangeVoice(path: string, gen: number): Promise<void> {
    const vfs = this.vehicleVfs;
    if (!this.ctx || !this.masterGain || !vfs) return;
    const activeSound = this.vehicleSound;
    const buf = await this.cache.getOrLoad(this.ctx, vfs, path);
    if (
      !buf ||
      !this.ctx ||
      !this.masterGain ||
      this.vehicleSound !== activeSound ||
      this.flangeVoiceGen !== gen
    ) {
      return;
    }
    const oldVoice = this.flangeVoice;
    const source = this.ctx.createBufferSource();
    source.buffer = buf;
    source.loop = true;
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain);
    gain.connect(this.masterGain);
    source.start();
    this.flangeVoice = { source, gain, path };
    this.fadeOutAndStopVoice(oldVoice, 0.08);
  }

  private updateRouteTriggers(t: TrainTelemetrySnapshot, speedKmh: number): void {
    if (!this.routeMap || this.prevDistanceM === null) return;
    const includeStart = !this.triggeredStartDistance && t.distanceM !== this.prevDistanceM;

    // Route `Sound[key].Play()` triggers (forward + low-speed reverse, `A-18`)
    const crossedSounds = collectCrossedDistanceEvents(
      this.routeMap.soundTriggers,
      this.prevDistanceM,
      t.distanceM,
      25,
      includeStart,
    );
    for (const trig of crossedSounds) {
      const path = this.routeMap.sounds.get(trig.soundKey);
      if (path) void this.playOneShot(path, 0.7, 0, 'route');
    }

    // `JointNoise.Play(idx)` -> vehicle `[Switch]` sound triggers (`A-02`)
    if (this.vehicleSound && this.vehicleSound.switch.size > 0 && this.routeMap.jointNoises.length > 0) {
      const crossedJoints = collectCrossedDistanceEvents(
        this.routeMap.jointNoises,
        this.prevDistanceM,
        t.distanceM,
        25,
        includeStart,
      );
      const jointVol = 0.35 + 0.45 * Math.min(1, speedKmh / 60);
      for (const jn of crossedJoints) {
        const wavPath =
          this.vehicleSound.switch.get(jn.index) ?? this.vehicleSound.switch.get(0);
        if (wavPath) void this.playOneShot(wavPath, jointVol);
      }
    }

    if (includeStart) {
      this.triggeredStartDistance = true;
    }
  }

  private updateSound3D(distanceM: number, playerSpeedMs: number, now: number): void {
    if (!this.routeMap || !this.ctx || !this.masterGain || !this.routeVfs) return;
    this.lastPlayerDistanceM = distanceM;
    const RANGE_M = 160;
    const placements = this.routeMap.sound3DPlacements;

    // Remove out-of-range voices
    for (const [idx, voice] of this.active3D) {
      const p = placements[idx];
      if (!p || Math.abs(p.distance - distanceM) > RANGE_M + 20) {
        this.disposeSound3DVoice(voice);
        this.active3D.delete(idx);
      }
    }

    // Stream in-range voices & update relative spatial positions + Doppler pitch (`A-06`)
    for (let i = 0; i < placements.length; i++) {
      const p = placements[i]!;
      const dzTrack = p.distance - distanceM;
      const relZ = -dzTrack; // Three.js / WebAudio listener faces -Z
      if (Math.abs(relZ) > RANGE_M) continue;

      const doppler = computeDopplerPitchRatio(dzTrack, p.x, p.y, 0, playerSpeedMs);
      const existing = this.active3D.get(i);
      if (existing) {
        existing.panner.positionX.setTargetAtTime(p.x, now, 0.04);
        existing.panner.positionY.setTargetAtTime(p.y, now, 0.04);
        existing.panner.positionZ.setTargetAtTime(relZ, now, 0.04);
        existing.source.playbackRate.setTargetAtTime(doppler, now, 0.04);
      } else if (!this.loading3D.has(i)) {
        const wavPath = this.routeMap.sounds3D.get(p.soundKey);
        if (wavPath) {
          const refDist = this.routeMap.sounds3DRefDistances.get(p.soundKey) ?? 8;
          void this.startSound3DVoice(i, wavPath, p.x, p.y, relZ, refDist, doppler);
        }
      }
    }
  }

  /**
   * Streams spatial `[sound3d]` emitters attached to moving AI trains with 3rd-column `refDistance`
   * and relative-velocity Doppler pitch shifting (`A-06`).
   */
  updateAiSounds3D(
    emitters: readonly SpatialSound3DEmitter[],
    playerDistanceM: number,
    playerSpeedMs: number,
  ): void {
    if (!this.routeMap || !this.ctx || this.ctx.state !== 'running' || !this.masterGain || !this.routeVfs) {
      return;
    }
    this.lastPlayerDistanceM = playerDistanceM;
    const SPAWN_RANGE_M = 160;
    const KEEP_RANGE_M = 185;
    const now = this.ctx.currentTime;
    const keepIds = this.activeAiKeepIds;
    keepIds.clear();

    for (const em of emitters) {
      const dzTrack = em.distanceM - playerDistanceM;
      const absDz = Math.abs(dzTrack);
      const isAlreadyActive = this.activeAi3D.has(em.id) || this.loadingAi3D.has(em.id);
      if (absDz > (isAlreadyActive ? KEEP_RANGE_M : SPAWN_RANGE_M)) continue;
      keepIds.add(em.id);

      const relZ = -dzTrack;
      const doppler = computeDopplerPitchRatio(
        dzTrack,
        em.relX,
        em.relY,
        em.velocityTrackMs,
        playerSpeedMs,
      );
      const existing = this.activeAi3D.get(em.id);
      if (existing) {
        existing.panner.positionX.setTargetAtTime(em.relX, now, 0.04);
        existing.panner.positionY.setTargetAtTime(em.relY, now, 0.04);
        existing.panner.positionZ.setTargetAtTime(relZ, now, 0.04);
        existing.source.playbackRate.setTargetAtTime(doppler, now, 0.04);
      } else if (!this.loadingAi3D.has(em.id)) {
        const wavPath = this.routeMap.sounds3D.get(em.soundKey);
        if (wavPath) {
          const refDist = this.routeMap.sounds3DRefDistances.get(em.soundKey) ?? 8;
          void this.startAiSound3DVoice(em.id, wavPath, em.relX, em.relY, relZ, refDist, doppler);
        }
      }
    }

    for (const [id, voice] of this.activeAi3D) {
      if (!keepIds.has(id)) {
        this.disposeSound3DVoice(voice);
        this.activeAi3D.delete(id);
      }
    }
  }

  private async startSound3DVoice(
    index: number,
    wavPath: string,
    x: number,
    y: number,
    relZ: number,
    refDistance: number,
    dopplerRate: number,
  ): Promise<void> {
    const vfs = this.routeVfs;
    if (!this.ctx || !this.masterGain || !vfs) return;
    this.loading3D.add(index);
    const activeMap = this.routeMap;
    const gen = this.routeGen;
    try {
      const buf = await this.cache.getOrLoad(this.ctx, vfs, wavPath);
      if (!buf || !this.ctx || !this.masterGain || this.routeMap !== activeMap || this.routeGen !== gen) return;
      if (this.active3D.has(index)) return;
      const placement = activeMap?.sound3DPlacements[index];
      if (!placement || Math.abs(placement.distance - this.lastPlayerDistanceM) > 180) return;

      const voice = this.createSound3DVoice(index, buf, x, y, relZ, refDistance, dopplerRate);
      this.active3D.set(index, voice);
    } finally {
      if (this.routeGen === gen) {
        this.loading3D.delete(index);
      }
    }
  }

  private async startAiSound3DVoice(
    id: string,
    wavPath: string,
    x: number,
    y: number,
    relZ: number,
    refDistance: number,
    dopplerRate: number,
  ): Promise<void> {
    const vfs = this.routeVfs;
    if (!this.ctx || !this.masterGain || !vfs) return;
    this.loadingAi3D.add(id);
    const activeMap = this.routeMap;
    const gen = this.routeGen;
    try {
      const buf = await this.cache.getOrLoad(this.ctx, vfs, wavPath);
      if (!buf || !this.ctx || !this.masterGain || this.routeMap !== activeMap || this.routeGen !== gen) return;
      if (this.activeAi3D.has(id) || !this.activeAiKeepIds.has(id)) return;

      const voice = this.createSound3DVoice(id, buf, x, y, relZ, refDistance, dopplerRate);
      this.activeAi3D.set(id, voice);
    } finally {
      if (this.routeGen === gen) {
        this.loadingAi3D.delete(id);
      }
    }
  }

  private createSound3DVoice(
    key: string | number,
    buf: AudioBuffer,
    x: number,
    y: number,
    relZ: number,
    refDistance: number,
    dopplerRate: number,
  ): ActiveSound3DVoice {
    const source = this.ctx!.createBufferSource();
    source.buffer = buf;
    source.loop = true;
    source.playbackRate.value = dopplerRate;

    const panner = this.ctx!.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = Math.max(0.5, refDistance);
    panner.maxDistance = Math.max(180, refDistance * 30);
    panner.rolloffFactor = 1.0;
    panner.positionX.value = x;
    panner.positionY.value = y;
    panner.positionZ.value = relZ;

    const gain = this.ctx!.createGain();
    gain.gain.value = 0.65;

    source.connect(panner);
    panner.connect(gain);
    gain.connect(this.masterGain!);
    source.start();

    return { key, source, panner, gain };
  }

  private disposeSound3DVoice(voice: ActiveSound3DVoice): void {
    try {
      voice.source.stop();
    } catch {
      // ignore
    }
    voice.source.disconnect();
    voice.panner.disconnect();
    voice.gain.disconnect();
  }

  /**
   * Executes `atsplugin.h` sound commands against the vehicle's `[Ats]` WAV map (`A-01`):
   * - `ATS_SOUND_STOP` (`-10000`) stops & invalidates in-flight async loads via generation counter
   * - `-9999..-1` loops with DirectSound dB attenuation (`10^(cmd / 2000)`)
   * - `ATS_SOUND_PLAYLOOPING` (`0`) loops at nominal gain
   * - `ATS_SOUND_PLAY` (`1`) triggers one-shot
   */
  updatePluginSounds(soundCommands: Int32Array): void {
    if (!this.ctx || this.ctx.state !== 'running' || !this.masterGain || !this.vehicleVfs || !this.vehicleSound) {
      return;
    }
    const atsMap = this.vehicleSound.ats;
    if (atsMap.size === 0) return;

    const now = this.ctx.currentTime;
    const len = Math.min(256, soundCommands.length);
    for (let idx = 0; idx < len; idx++) {
      const cmd = soundCommands[idx]!;
      if (cmd === ATS_SOUND_CONTINUE) continue;

      if (cmd <= ATS_SOUND_STOP) {
        this.atsVoiceGen.set(idx, (this.atsVoiceGen.get(idx) ?? 0) + 1);
        this.atsTargetGain.delete(idx);
        this.loadingAtsSounds.delete(idx);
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
      } else if (cmd === ATS_SOUND_PLAYLOOPING || (cmd >= -9999 && cmd <= -1)) {
        const targetGain = atsSoundCommandToLinearGain(cmd, 0.65) ?? 0.65;
        this.atsTargetGain.set(idx, targetGain);
        const existing = this.atsVoices.get(idx);
        if (existing) {
          existing.gain.gain.setTargetAtTime(targetGain, now, 0.02);
        } else {
          const wavPath = atsMap.get(idx);
          if (wavPath && !this.loadingAtsSounds.has(idx)) {
            const gen = (this.atsVoiceGen.get(idx) ?? 0) + 1;
            this.atsVoiceGen.set(idx, gen);
            this.loadingAtsSounds.set(idx, gen);
            void this.startAtsLoop(idx, wavPath, gen);
          }
        }
      }
    }
  }

  private async startAtsLoop(idx: number, wavPath: string, gen: number): Promise<void> {
    const vfs = this.vehicleVfs;
    if (!this.ctx || !this.masterGain || !vfs) {
      if (this.loadingAtsSounds.get(idx) === gen) this.loadingAtsSounds.delete(idx);
      return;
    }
    try {
      const buf = await this.cache.getOrLoad(this.ctx, vfs, wavPath);
      if (
        !buf ||
        !this.ctx ||
        !this.masterGain ||
        this.atsVoiceGen.get(idx) !== gen ||
        this.atsVoices.has(idx)
      ) {
        return;
      }
      const source = this.ctx.createBufferSource();
      source.buffer = buf;
      source.loop = true;
      const gain = this.ctx.createGain();
      gain.gain.value = this.atsTargetGain.get(idx) ?? 0.65;
      source.connect(gain);
      gain.connect(this.masterGain);
      source.start();
      this.atsVoices.set(idx, { source, gain, path: wavPath });
    } finally {
      if (this.loadingAtsSounds.get(idx) === gen) {
        this.loadingAtsSounds.delete(idx);
      }
    }
  }

  /**
   * Plays a named route sound from `Sound.Load` (e.g. station arrival chime or departure melody).
   */
  playRouteSound(soundKey: string): void {
    if (!this.routeMap) return;
    const wavPath = this.routeMap.sounds.get(soundKey.toLowerCase());
    if (wavPath) {
      void this.playOneShot(wavPath, 0.72, 0, 'route');
    }
  }

  private async playOneShot(
    vfsPath: string,
    volume: number,
    pan = 0,
    sourceKind: 'vehicle' | 'route' = 'vehicle',
  ): Promise<void> {
    const vfs = sourceKind === 'route' ? this.routeVfs : this.vehicleVfs;
    if (!this.ctx || this.ctx.state !== 'running' || !this.masterGain || !vfs) return;
    const gen = sourceKind === 'route' ? this.routeGen : this.vehicleGen;
    const buf = await this.cache.getOrLoad(this.ctx, vfs, vfsPath);
    const currentGen = sourceKind === 'route' ? this.routeGen : this.vehicleGen;
    if (
      !buf ||
      !this.ctx ||
      this.ctx.state !== 'running' ||
      !this.masterGain ||
      currentGen !== gen
    ) {
      return;
    }
    const source = this.ctx.createBufferSource();
    source.buffer = buf;
    const gain = this.ctx.createGain();
    gain.gain.value = volume;
    source.connect(gain);
    let panner: StereoPannerNode | null = null;
    if (pan !== 0 && typeof this.ctx.createStereoPanner === 'function') {
      panner = this.ctx.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pan));
      gain.connect(panner);
      panner.connect(this.masterGain);
    } else {
      gain.connect(this.masterGain);
    }
    source.onended = () => {
      try {
        source.disconnect();
        gain.disconnect();
        panner?.disconnect();
      } catch {
        // ignore
      }
    };
    source.start();
  }

  private fadeOutAndStopVoice(voice: LoopingVoice | null, fadeSec: number): void {
    if (!voice) return;
    if (!this.ctx || fadeSec <= 0) {
      this.stopVoice(voice);
      return;
    }
    const now = this.ctx.currentTime;
    try {
      voice.gain.gain.setTargetAtTime(0, now, Math.max(0.005, fadeSec / 4));
      voice.source.stop(now + fadeSec);
    } catch {
      this.stopVoice(voice);
      return;
    }
    const timer = setTimeout(() => {
      this.fadeOutTimers.delete(timer);
      try {
        voice.source.disconnect();
        voice.gain.disconnect();
      } catch {
        // ignore
      }
    }, Math.ceil((fadeSec + 0.03) * 1000));
    this.fadeOutTimers.add(timer);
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
    this.runVoiceGen += 1;
    this.stopVoice(this.runVoice);
    this.runVoice = null;
    this.activeRunIndex = -1;
    this.flangeVoiceGen += 1;
    this.stopVoice(this.flangeVoice);
    this.flangeVoice = null;
    this.activeFlangeIndex = -1;
    this.compressorGen += 1;
    this.stopVoice(this.compressorAttackVoice);
    this.compressorAttackVoice = null;
    this.stopVoice(this.compressorVoice);
    this.compressorVoice = null;
    this.othersNoiseGen += 1;
    this.othersNoiseLoading = false;
    this.stopVoice(this.othersNoiseVoice);
    this.othersNoiseVoice = null;
    this.shoeVoiceGen += 1;
    this.shoeVoiceLoading = false;
    this.stopVoice(this.shoeVoice);
    this.shoeVoice = null;
    this.stopHorn(undefined, { immediate: true, playRelease: false });
    for (const idx of this.atsVoiceGen.keys()) {
      this.atsVoiceGen.set(idx, (this.atsVoiceGen.get(idx) ?? 0) + 1);
    }
    for (const v of this.atsVoices.values()) {
      this.stopVoice(v);
    }
    this.atsVoices.clear();
    this.atsTargetGain.clear();
    this.loadingAtsSounds.clear();
  }

  private stopAll3D(): void {
    for (const v of this.active3D.values()) {
      this.disposeSound3DVoice(v);
    }
    this.active3D.clear();
    this.loading3D.clear();
    for (const v of this.activeAi3D.values()) {
      this.disposeSound3DVoice(v);
    }
    this.activeAi3D.clear();
    this.loadingAi3D.clear();
  }

  dispose(): void {
    this.stopAllVehicleLoops();
    this.stopAll3D();
    for (const t of this.fadeOutTimers) clearTimeout(t);
    this.fadeOutTimers.clear();
    this.cache.clear();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
      this.masterGain = null;
    }
  }
}
