import {
  ATS_CONSTANTSPEED_CONTINUE,
  ATS_SOUND_CONTINUE,
  AtsKey,
  type AtsBeaconData,
  type AtsHandles,
  type AtsVehicleSpec,
  type AtsVehicleState,
  type ISafetyPlugin,
  type SafetyHudSnapshot,
  type SafetyIntervention,
} from './types.ts';

export type WsBridgeStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

interface WsElapseResponse {
  type: 'elapse_result';
  handles: AtsHandles;
  panel?: number[];
  sound?: number[];
  hud?: Partial<SafetyHudSnapshot>;
}

const IN_FLIGHT_RETRY_MS = 120;
const STALE_BRIDGE_FALLBACK_MS = 1500;

/**
 * Opt-in `ISafetyPlugin` WebSocket bridge for running native Windows `atsplugin.h` `.dll`
 * safety plugins locally (`ws://127.0.0.1:49200`) from the static browser runtime.
 *
 * A-04 fixes:
 * - Never releases brakes (`brake: 0`) on initial connect before the first `elapse_result`.
 * - Replays full vehicle/handle/signal/door state on reconnect (`onopen`).
 * - Syncs HUD intervention/status from bridge `handles` / optional `hud` payload.
 * - Prevents WebSocket send-queue lag via in-flight throttling and stale-bridge fallback.
 */
export class WsSafetyPlugin implements ISafetyPlugin {
  private readonly fallback: ISafetyPlugin;
  private ws: WebSocket | null = null;
  private url = 'ws://127.0.0.1:49200';
  private status: WsBridgeStatus = 'disconnected';

  private lastHandles: AtsHandles | null = null;
  private lastPanel: Int32Array | null = null;
  private pendingSound: Int32Array | null = null;
  private readonly discardPanel = new Int32Array(256);
  private readonly discardSound = new Int32Array(256);
  private lastRemoteHud: Partial<SafetyHudSnapshot> | null = null;

  // Mirrored driver/route state for safe initial hold & reconnect replay
  private lastSpec: AtsVehicleSpec | null = null;
  private lastInitBrake = 4;
  private lastDriverPower = 0;
  private lastDriverBrake = 4;
  private lastDriverReverser = 1;
  private lastSignal: number | null = null;
  private lastDoorsOpen = false;

  // Backpressure & lag tracking
  private inFlightElapse = false;
  private lastElapseSentAtMs = 0;
  private lastResponseAtMs = 0;
  private staleFallbackActive = false;

  private onStatusChange: ((status: WsBridgeStatus) => void) | null = null;

  constructor(fallback: ISafetyPlugin, onStatusChange?: (status: WsBridgeStatus) => void) {
    this.fallback = fallback;
    this.onStatusChange = onStatusChange ?? null;
  }

  getStatus(): WsBridgeStatus {
    return this.status;
  }

  getUrl(): string {
    return this.url;
  }

  private setStatus(next: WsBridgeStatus): void {
    this.status = next;
    this.onStatusChange?.(next);
  }

  private replayStateToBridge(): void {
    if (this.lastSpec) {
      this.sendJson({ type: 'load', spec: this.lastSpec });
      this.sendJson({ type: 'setVehicleSpec', spec: this.lastSpec });
    }
    this.sendJson({ type: 'initialize', brake: this.lastInitBrake });
    if (this.lastSignal !== null) {
      this.sendJson({ type: 'setSignal', signal: this.lastSignal });
    }
    this.sendJson({ type: 'setReverser', pos: this.lastDriverReverser });
    this.sendJson({ type: 'setBrake', notch: this.lastDriverBrake });
    this.sendJson({ type: 'setPower', notch: this.lastDriverPower });
    this.sendJson({ type: this.lastDoorsOpen ? 'doorOpen' : 'doorClose' });
  }

  connect(url = this.url): void {
    this.disconnect();
    this.url = url;
    if (typeof WebSocket === 'undefined') {
      this.setStatus('error');
      return;
    }
    this.setStatus('connecting');
    try {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.inFlightElapse = false;
        this.lastElapseSentAtMs = 0;
        this.lastResponseAtMs = Date.now();
        this.staleFallbackActive = false;
        this.setStatus('connected');
        this.replayStateToBridge();
      };
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        try {
          const msg = JSON.parse(String(ev.data)) as WsElapseResponse;
          if (msg.type === 'elapse_result' && msg.handles) {
            this.inFlightElapse = false;
            this.lastResponseAtMs = Date.now();
            this.staleFallbackActive = false;
            const brake = Number(msg.handles.brake);
            const power = Number(msg.handles.power);
            const reverser = Number(msg.handles.reverser);
            const rawCs = Number(msg.handles.constantSpeed);
            if (Number.isFinite(brake) && Number.isFinite(power) && Number.isFinite(reverser)) {
              this.lastHandles = {
                brake,
                power,
                reverser,
                constantSpeed: Number.isFinite(rawCs) ? rawCs : ATS_CONSTANTSPEED_CONTINUE,
              };
            }
            if (msg.hud) {
              this.lastRemoteHud = msg.hud;
            }
            if (Array.isArray(msg.panel)) {
              const p = new Int32Array(256);
              for (let i = 0; i < Math.min(256, msg.panel.length); i++) {
                p[i] = msg.panel[i] ?? 0;
              }
              this.lastPanel = p;
            }
            if (Array.isArray(msg.sound)) {
              const s = new Int32Array(256);
              s.fill(ATS_SOUND_CONTINUE);
              for (let i = 0; i < Math.min(256, msg.sound.length); i++) {
                s[i] = msg.sound[i] ?? ATS_SOUND_CONTINUE;
              }
              this.pendingSound = s;
            }
          }
        } catch {
          // Ignore malformed bridge frames
        }
      };
      ws.onerror = () => {
        if (this.ws !== ws) return;
        this.inFlightElapse = false;
        this.setStatus('error');
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.lastHandles = null;
        this.lastPanel = null;
        this.pendingSound = null;
        this.lastRemoteHud = null;
        this.inFlightElapse = false;
        if (this.status !== 'error') {
          this.setStatus('disconnected');
        }
      };
    } catch {
      this.setStatus('error');
    }
  }

  disconnect(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.lastHandles = null;
    this.lastPanel = null;
    this.pendingSound = null;
    this.lastRemoteHud = null;
    this.inFlightElapse = false;
    this.staleFallbackActive = false;
    if (this.status !== 'disconnected') {
      this.setStatus('disconnected');
    }
  }

  private sendJson(payload: unknown, droppable = false): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (droppable && (this.ws.bufferedAmount ?? 0) >= 65536) return;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch {
        // Ignore transient send errors; socket close/error handlers manage reconnect state
      }
    }
  }

  load(spec: AtsVehicleSpec): void {
    this.lastSpec = { ...spec };
    this.fallback.load(spec);
    this.sendJson({ type: 'load', spec });
  }

  setVehicleSpec(spec: AtsVehicleSpec): void {
    this.lastSpec = { ...spec };
    this.fallback.setVehicleSpec(spec);
    this.sendJson({ type: 'setVehicleSpec', spec });
  }

  initialize(brake: number): void {
    this.lastInitBrake = brake;
    this.lastDriverBrake = brake;
    this.lastDriverPower = 0;
    this.fallback.initialize(brake);
    this.sendJson({ type: 'initialize', brake });
  }

  setPower(notch: number): void {
    this.lastDriverPower = notch;
    this.fallback.setPower(notch);
    this.sendJson({ type: 'setPower', notch });
  }

  setBrake(notch: number): void {
    this.lastDriverBrake = notch;
    this.fallback.setBrake(notch);
    this.sendJson({ type: 'setBrake', notch });
  }

  setReverser(pos: number): void {
    this.lastDriverReverser = pos;
    this.fallback.setReverser(pos);
    this.sendJson({ type: 'setReverser', pos });
  }

  keyDown(key: AtsKey): void {
    this.fallback.keyDown(key);
    this.sendJson({ type: 'keyDown', key });
  }

  keyUp(key: AtsKey): void {
    this.fallback.keyUp(key);
    this.sendJson({ type: 'keyUp', key });
  }

  hornBlow(hornType: number): void {
    this.fallback.hornBlow(hornType);
    this.sendJson({ type: 'hornBlow', hornType });
  }

  doorOpen(): void {
    this.lastDoorsOpen = true;
    this.fallback.doorOpen();
    this.sendJson({ type: 'doorOpen' });
  }

  doorClose(): void {
    this.lastDoorsOpen = false;
    this.fallback.doorClose();
    this.sendJson({ type: 'doorClose' });
  }

  setSignal(signal: number): void {
    this.lastSignal = signal;
    this.fallback.setSignal(signal);
    this.sendJson({ type: 'setSignal', signal });
  }

  setBeaconData(beacon: AtsBeaconData): void {
    this.fallback.setBeaconData(beacon);
    this.sendJson({ type: 'setBeaconData', beacon });
  }

  elapse(state: AtsVehicleState, panel: Int32Array, sound: Int32Array): AtsHandles {
    if (this.status !== 'connected' || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return this.fallback.elapse(state, panel, sound);
    }

    const now = Date.now();
    // Backpressure: send next elapse only when previous returned or retry window elapsed
    if (!this.inFlightElapse || now - this.lastElapseSentAtMs >= IN_FLIGHT_RETRY_MS) {
      this.inFlightElapse = true;
      this.lastElapseSentAtMs = now;
      this.sendJson({ type: 'elapse', state }, true);
    }

    // If bridge has not responded for > 1.5s, safely delegate to fallback without releasing brakes
    if (this.lastResponseAtMs > 0 && now - this.lastResponseAtMs > STALE_BRIDGE_FALLBACK_MS) {
      this.staleFallbackActive = true;
      return this.fallback.elapse(state, panel, sound);
    }
    this.staleFallbackActive = false;
    // Keep fallback internal state synchronized while connected for seamless handover on disconnect/timeout
    this.fallback.elapse(state, this.discardPanel, this.discardSound);

    if (this.lastPanel) {
      const len = Math.min(panel.length, this.lastPanel.length);
      panel.set(this.lastPanel.subarray(0, len));
    }
    if (this.pendingSound) {
      const len = Math.min(sound.length, this.pendingSound.length);
      sound.set(this.pendingSound.subarray(0, len));
      this.pendingSound = null;
    } else {
      sound.fill(ATS_SOUND_CONTINUE);
    }

    if (this.lastHandles) {
      return this.lastHandles;
    }

    // A-04: Before first bridge elapse_result arrives, preserve current driver brake/reverser
    // instead of returning brake: 0 (which erroneously released holding brakes on connect).
    return {
      brake: this.lastDriverBrake,
      power: 0,
      reverser: this.lastDriverReverser,
      constantSpeed: ATS_CONSTANTSPEED_CONTINUE,
    };
  }

  getHudState(): SafetyHudSnapshot {
    const base = this.fallback.getHudState();
    if (this.status !== 'connected' || this.staleFallbackActive) {
      return base;
    }

    let intervention: SafetyIntervention = this.lastRemoteHud?.intervention ?? base.intervention;
    if (!this.lastRemoteHud?.intervention && this.lastHandles) {
      const ebNotch = (this.lastSpec?.brakeNotches ?? 7) + 1;
      if (this.lastHandles.brake >= ebNotch && this.lastDriverBrake < ebNotch) {
        intervention = 'emergency';
      } else if (this.lastHandles.brake > this.lastDriverBrake) {
        intervention = 'service';
      } else {
        intervention = 'none';
      }
    }

    return {
      ...base,
      ...this.lastRemoteHud,
      intervention,
      statusText:
        this.lastRemoteHud?.statusText ??
        (intervention === 'emergency'
          ? 'DLL ブリッジ非常動作'
          : intervention === 'service'
            ? 'DLL ブリッジ常用動作'
            : 'DLL ブリッジ接続中'),
    };
  }
}
