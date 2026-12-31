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
} from './types.ts';

export type WsBridgeStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

interface WsElapseResponse {
  type: 'elapse_result';
  handles: AtsHandles;
  panel?: number[];
  sound?: number[];
}

/**
 * Opt-in `ISafetyPlugin` WebSocket bridge for running native Windows `atsplugin.h` `.dll`
 * safety plugins locally (`ws://127.0.0.1:49200`) from the static browser runtime.
 *
 * Gracefully delegates to the built-in `fallback` (`StandardSafetyPlugin`) whenever
 * disconnected, connecting, or if the local bridge is unavailable.
 */
export class WsSafetyPlugin implements ISafetyPlugin {
  private readonly fallback: ISafetyPlugin;
  private ws: WebSocket | null = null;
  private url = 'ws://127.0.0.1:49200';
  private status: WsBridgeStatus = 'disconnected';
  private lastHandles: AtsHandles | null = null;
  private lastPanel: Int32Array | null = null;
  private pendingSound: Int32Array | null = null;
  private lastSpec: AtsVehicleSpec | null = null;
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
        this.setStatus('connected');
        if (this.lastSpec) {
          this.sendJson({ type: 'load', spec: this.lastSpec });
        }
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as WsElapseResponse;
          if (msg.type === 'elapse_result' && msg.handles) {
            this.lastHandles = msg.handles;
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
        this.setStatus('error');
      };
      ws.onclose = () => {
        this.ws = null;
        this.lastHandles = null;
        this.lastPanel = null;
        this.pendingSound = null;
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
    this.setStatus('disconnected');
  }

  private sendJson(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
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
    this.fallback.initialize(brake);
    this.sendJson({ type: 'initialize', brake });
  }

  setPower(notch: number): void {
    this.fallback.setPower(notch);
    this.sendJson({ type: 'setPower', notch });
  }

  setBrake(notch: number): void {
    this.fallback.setBrake(notch);
    this.sendJson({ type: 'setBrake', notch });
  }

  setReverser(pos: number): void {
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
    this.fallback.doorOpen();
    this.sendJson({ type: 'doorOpen' });
  }

  doorClose(): void {
    this.fallback.doorClose();
    this.sendJson({ type: 'doorClose' });
  }

  setSignal(signal: number): void {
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

    // Stream state asynchronously to local native DLL bridge (non-blocking 60fps loop)
    this.sendJson({ type: 'elapse', state });

    if (this.lastPanel) {
      panel.set(this.lastPanel);
    }
    if (this.pendingSound) {
      sound.set(this.pendingSound);
      this.pendingSound = null;
    } else {
      sound.fill(ATS_SOUND_CONTINUE);
    }

    if (this.lastHandles) {
      return this.lastHandles;
    }

    return {
      brake: 0,
      power: 0,
      reverser: 1,
      constantSpeed: ATS_CONSTANTSPEED_CONTINUE,
    };
  }

  getHudState(): SafetyHudSnapshot {
    const base = this.fallback.getHudState();
    if (this.status === 'connected') {
      return { ...base, statusText: 'DLL ブリッジ接続中' };
    }
    return base;
  }
}
