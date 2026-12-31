import {
  createDefaultPerformanceTable,
  createDefaultVehicleParameters,
  sampleForceCurve,
  type LoadedVehicleSpec,
  type PerformanceTable,
  type VehicleParameters,
} from '../parsers/vehicle/index.ts';

export type ReverserPosition = -1 | 0 | 1;

export interface TrainTelemetrySnapshot {
  /** Current position along route (m) */
  distanceM: number;
  /** Signed speed (m/s); positive = forward */
  speedMs: number;
  /** Signed speed (km/h) */
  speedKmh: number;
  /** Instantaneous acceleration (m/s^2) */
  accelMs2: number;
  reverser: ReverserPosition;
  powerNotch: number;
  /** Driver brake handle notch: 0 = release, 1..brakeNotchCount = service brake, brakeNotchCount + 1 = EB */
  brakeNotch: number;
  /** Effective brake notch after safety plugin (ATS/ATC) intervention */
  effectiveBrakeNotch: number;
  isEmergencyBrake: boolean;
  /** Optional ATS/ATC plugin panel values (ats0..ats255) */
  atsPanel?: Int32Array;
  doorsClosed: boolean;
  doorsClosing: boolean;
  /** Brake cylinder pressure (kPa) */
  bcKpa: number;
  /** Main reservoir pressure (kPa) */
  mrKpa: number;
  /** Signed motor current (A): positive = powering, negative = regenerative braking */
  currentA: number;
  /** Human-readable notch label (e.g. "P4", "N", "B3", "EB") */
  notchLabel: string;
  reverserLabel: string;
}

const GRAVITY = 9.80665;
const ROTARY_INERTIA_FACTOR = 1.07;
const SERVICE_BRAKE_MAX_DECEL = 1.08; // ~3.9 km/h/s at B7 (rate=1.0)

/**
 * Pure TypeScript BVE 5/6 train longitudinal physics engine (fixed-step friendly, zero DOM deps).
 */
export class TrainPhysicsEngine {
  readonly params: VehicleParameters;
  readonly performance: PerformanceTable;

  private distanceM = 0;
  private speedMs = 0;
  private accelMs2 = 0;
  private reverser: ReverserPosition = 1;
  private powerNotch = 0;
  private brakeNotch = 4; // Start with B4 applied at station (authentic BVE default)
  private doorsClosed = true;
  private doorCloseRemainingSec = 0;
  private powerDelayRemainingSec = 0;
  private brakeDelayRemainingSec = 0;
  private bcPressurePa = 0;
  private mrPressurePa = 780000;
  private compressorRunning = false;
  private currentA = 0;
  private effectiveBrakeNotch = 4;
  private atsPanel: Int32Array | undefined = undefined;

  constructor(spec?: Pick<LoadedVehicleSpec, 'parameters' | 'performance'>) {
    this.params = spec?.parameters ?? createDefaultVehicleParameters();
    this.performance = spec?.performance ?? createDefaultPerformanceTable();
    this.brakeNotch = Math.min(4, this.params.brakeNotchCount);
    this.effectiveBrakeNotch = this.brakeNotch;
    this.mrPressurePa = this.params.compressorUpperPa;
    this.bcPressurePa = this.getTargetBcPressurePa();
  }

  get emergencyBrakeNotch(): number {
    return this.params.brakeNotchCount + 1;
  }

  get totalMassKg(): number {
    return (
      this.params.motorcarWeightKg * this.params.motorcarCount +
      this.params.trailerWeightKg * this.params.trailerCount
    );
  }

  reset(distanceM: number, applyHoldingBrake = true): void {
    this.distanceM = distanceM;
    this.speedMs = 0;
    this.accelMs2 = 0;
    this.powerNotch = 0;
    this.brakeNotch = applyHoldingBrake ? Math.min(4, this.params.brakeNotchCount) : 0;
    this.effectiveBrakeNotch = this.brakeNotch;
    this.doorsClosed = true;
    this.doorCloseRemainingSec = 0;
    this.powerDelayRemainingSec = 0;
    this.brakeDelayRemainingSec = 0;
    this.bcPressurePa = this.getTargetBcPressurePa();
    this.currentA = 0;
  }

  setReverser(pos: ReverserPosition): void {
    // Only allow reverser change at low speed
    if (Math.abs(this.speedMs) > 0.3 && pos !== this.reverser) return;
    this.reverser = pos;
  }

  setPowerNotch(notch: number): void {
    const clamped = Math.max(0, Math.min(this.params.powerNotchCount, Math.trunc(notch)));
    if (this.powerNotch === 0 && clamped > 0) {
      this.powerDelayRemainingSec = this.params.powerLeverDelaySec;
    }
    this.powerNotch = clamped;
    if (clamped > 0) {
      if (this.brakeNotch > 0) this.brakeDelayRemainingSec = this.params.brakeLeverDelaySec;
      this.brakeNotch = 0;
      this.effectiveBrakeNotch = 0;
    }
  }

  setBrakeNotch(notch: number): void {
    const clamped = Math.max(0, Math.min(this.emergencyBrakeNotch, Math.trunc(notch)));
    if (clamped !== this.brakeNotch) {
      this.brakeDelayRemainingSec = clamped >= this.emergencyBrakeNotch ? 0 : this.params.brakeLeverDelaySec;
    }
    this.brakeNotch = clamped;
    this.effectiveBrakeNotch = clamped;
    if (clamped > 0) {
      this.powerNotch = 0;
    }
  }

  /** One-lever style step: +1 moves toward higher power (releasing brake first); -1 moves toward stronger brake. */
  stepMasterController(delta: 1 | -1): void {
    if (delta > 0) {
      if (this.brakeNotch > 0) {
        this.setBrakeNotch(this.brakeNotch - 1);
      } else if (this.powerNotch < this.params.powerNotchCount) {
        this.setPowerNotch(this.powerNotch + 1);
      }
    } else {
      if (this.powerNotch > 0) {
        this.setPowerNotch(this.powerNotch - 1);
      } else if (this.brakeNotch < this.emergencyBrakeNotch) {
        this.setBrakeNotch(this.brakeNotch + 1);
      }
    }
  }

  applyEmergencyBrake(): void {
    this.powerNotch = 0;
    this.brakeNotch = this.emergencyBrakeNotch;
    this.effectiveBrakeNotch = this.emergencyBrakeNotch;
  }

  toggleDoors(): void {
    if (Math.abs(this.speedMs) > 0.2 && this.doorsClosed) return;
    if (this.doorsClosed) {
      this.doorsClosed = false;
      this.doorCloseRemainingSec = 0;
    } else if (this.doorCloseRemainingSec > 0) {
      // Cancel closing and reopen
      this.doorCloseRemainingSec = 0;
    } else if (this.params.doorCloseTimeSec > 0.05) {
      this.doorCloseRemainingSec = this.params.doorCloseTimeSec;
    } else {
      this.doorsClosed = true;
    }
  }

  setDoorsOpen(open: boolean): void {
    if (open) {
      if (Math.abs(this.speedMs) > 0.35) return;
      this.doorsClosed = false;
      this.doorCloseRemainingSec = 0;
    } else if (!this.doorsClosed && this.doorCloseRemainingSec === 0) {
      if (this.params.doorCloseTimeSec > 0.05) {
        this.doorCloseRemainingSec = this.params.doorCloseTimeSec;
      } else {
        this.doorsClosed = true;
      }
    }
  }

  private getTargetBcPressurePa(brakeNotch = this.effectiveBrakeNotch): number {
    const idx = Math.max(0, Math.min(this.params.bcPressureRates.length - 1, brakeNotch));
    const rate = this.params.bcPressureRates[idx] ?? 0;
    return this.params.maxBcPressurePa * rate;
  }

  /**
   * Advances longitudinal train dynamics by `dt` seconds given current track gradient (‰) and curvature (1/m).
   */
  step(
    dt: number,
    gradientPermille: number,
    curvature: number,
    override?: { powerNotch?: number; brakeNotch?: number; atsPanel?: Int32Array },
  ): TrainTelemetrySnapshot {
    const safeDt = Math.min(0.05, Math.max(0, dt));
    if (safeDt <= 0) return this.getTelemetry();

    // 0. Update door close timer and lever delays
    if (this.doorCloseRemainingSec > 0) {
      this.doorCloseRemainingSec = Math.max(0, this.doorCloseRemainingSec - safeDt);
      if (this.doorCloseRemainingSec === 0) {
        this.doorsClosed = true;
      }
    }
    if (this.powerDelayRemainingSec > 0) {
      this.powerDelayRemainingSec = Math.max(0, this.powerDelayRemainingSec - safeDt);
    }
    if (this.brakeDelayRemainingSec > 0) {
      this.brakeDelayRemainingSec = Math.max(0, this.brakeDelayRemainingSec - safeDt);
    }

    const effPower = override?.powerNotch !== undefined
      ? Math.max(0, Math.min(this.params.powerNotchCount, Math.trunc(override.powerNotch)))
      : this.powerNotch;
    const effBrake = override?.brakeNotch !== undefined
      ? Math.max(this.brakeNotch, Math.min(this.emergencyBrakeNotch, Math.trunc(override.brakeNotch)))
      : this.brakeNotch;
    this.effectiveBrakeNotch = effBrake;
    if (override?.atsPanel) {
      this.atsPanel = override.atsPanel;
    }

    // 1. Update pneumatic BC & MR pressure (after ECB lever delay; safety plugin overrides bypass lever delay)
    const pluginIntervening = effBrake > this.brakeNotch;
    const targetBc = this.getTargetBcPressurePa(effBrake);
    const prevBc = this.bcPressurePa;
    if (this.brakeDelayRemainingSec <= 0 || pluginIntervening) {
      const bcDiff = targetBc - this.bcPressurePa;
      const bcTau = bcDiff >= 0 ? 0.12 : 0.16; // Pneumatic cylinder response time constant (s)
      if (Math.abs(bcDiff) <= 250) {
        this.bcPressurePa = targetBc;
      } else {
        this.bcPressurePa += bcDiff * (1 - Math.exp(-safeDt / bcTau));
      }
    }

    // Air consumption when BC increases
    if (this.bcPressurePa > prevBc) {
      this.mrPressurePa = Math.max(
        this.params.compressorLowerPa * 0.7,
        this.mrPressurePa - (this.bcPressurePa - prevBc) * 0.14,
      );
    }
    if (this.mrPressurePa <= this.params.compressorLowerPa) {
      this.compressorRunning = true;
    } else if (this.mrPressurePa >= this.params.compressorUpperPa) {
      this.compressorRunning = false;
    }
    if (this.compressorRunning) {
      this.mrPressurePa = Math.min(this.params.compressorUpperPa, this.mrPressurePa + 18000 * safeDt);
    }

    // 2. Compute longitudinal forces
    const massKg = Math.max(10000, this.totalMassKg);
    const effMassKg = massKg * ROTARY_INERTIA_FACTOR;
    const speedKmhAbs = Math.abs(this.speedMs) * 3.6;

    // Traction force & signed motor current (+A powering, -A regenerative braking)
    let tractionN = 0;
    let targetCurrentA = 0;
    const powerAllowed =
      this.reverser !== 0 &&
      this.doorsClosed &&
      effPower > 0 &&
      this.powerDelayRemainingSec <= 0 &&
      !(this.params.brakePriority && effBrake > 0);

    if (powerAllowed) {
      const perMotorN = sampleForceCurve(this.performance.powerForce, speedKmhAbs, effPower);
      tractionN = perMotorN * this.params.motorcarCount * this.reverser;
      if (this.performance.powerCurrent.length > 0) {
        targetCurrentA = sampleForceCurve(this.performance.powerCurrent, speedKmhAbs, effPower);
      } else {
        targetCurrentA = Math.min(400, Math.abs(tractionN) / 480);
      }
    } else if (
      effBrake > 0 &&
      effBrake < this.emergencyBrakeNotch &&
      (this.brakeDelayRemainingSec <= 0 || pluginIntervening) &&
      speedKmhAbs > 0.15
    ) {
      const brakeFrac = Math.min(1, effBrake / Math.max(1, this.params.brakeNotchCount));
      if (this.performance.brakeCurrent.length > 0) {
        // BVE 5/6 Brake/Current.csv already defines the low-speed taper down to 0 km/h
        // so low-speed BrakeVol.csv channels (e.g. Ch 1 / Ch 0 at 6->0 km/h) sing smoothly to a stop.
        const baseRegenA = sampleForceCurve(this.performance.brakeCurrent, speedKmhAbs, 1);
        targetCurrentA = -baseRegenA * brakeFrac;
      } else if (speedKmhAbs > this.params.regenerationLimitKmh) {
        targetCurrentA = -220 * brakeFrac;
      }
    }

    const currTau = 0.16;
    this.currentA += (targetCurrentA - this.currentA) * (1 - Math.exp(-safeDt / currTau));
    if (Math.abs(this.currentA) < 0.5 && targetCurrentA === 0) this.currentA = 0;

    // Gravity force along track gradient (positive gradient = uphill = resists forward motion)
    const sinTheta = gradientPermille / Math.sqrt(1e6 + gradientPermille * gradientPermille);
    const gravityN = -massKg * GRAVITY * sinTheta;

    // Davis running resistance + curve resistance (always opposes velocity)
    const totalCars = Math.max(1, this.params.motorcarCount + this.params.trailerCount);
    const massTons = massKg / 1000;
    const rollingN = massTons * (13.0 + 0.22 * speedKmhAbs);
    const aeroN = (0.028 + 0.004 * totalCars) * speedKmhAbs * speedKmhAbs;
    const curveResN = massKg * GRAVITY * Math.min(0.015, 0.6 * Math.abs(curvature));
    const passiveResN = rollingN + aeroN + curveResN;

    // Brake force magnitude from BC pressure
    const bcRatio = this.params.maxBcPressurePa > 0 ? this.bcPressurePa / this.params.maxBcPressurePa : 0;
    const brakeMagN = effMassKg * SERVICE_BRAKE_MAX_DECEL * Math.max(0, bcRatio);

    const drivingN = tractionN + gravityN;

    if (Math.abs(this.speedMs) < 1e-4) {
      // Static friction / holding brake check
      if (Math.abs(drivingN) <= brakeMagN + passiveResN) {
        this.speedMs = 0;
        this.accelMs2 = 0;
      } else {
        const netN = drivingN - Math.sign(drivingN) * (brakeMagN + passiveResN);
        this.accelMs2 = netN / effMassKg;
        this.speedMs += this.accelMs2 * safeDt;
      }
    } else {
      const dir = Math.sign(this.speedMs);
      const resistN = dir * (brakeMagN + passiveResN);
      const netN = drivingN - resistN;
      this.accelMs2 = netN / effMassKg;
      const nextSpeed = this.speedMs + this.accelMs2 * safeDt;

      // Prevent brake/resistance from reversing velocity across zero
      if (Math.sign(nextSpeed) !== dir && brakeMagN + passiveResN >= Math.abs(drivingN)) {
        this.speedMs = 0;
        this.accelMs2 = 0;
      } else {
        this.speedMs = nextSpeed;
      }
    }

    this.distanceM += this.speedMs * safeDt;
    return this.getTelemetry();
  }

  getTelemetry(): TrainTelemetrySnapshot {
    const isEmergencyBrake = this.effectiveBrakeNotch >= this.emergencyBrakeNotch;
    let notchLabel = this.params.powerLabels[0] ?? '切';
    if (this.powerNotch > 0) {
      notchLabel = this.params.powerLabels[this.powerNotch] ?? `P${this.powerNotch}`;
    } else if (this.brakeNotch > 0) {
      notchLabel =
        this.params.brakeLabels[this.brakeNotch] ??
        (isEmergencyBrake ? 'EB' : `B${this.brakeNotch}`);
    }

    const revIdx = this.reverser + 1;
    const reverserLabel = this.params.reverserLabels[revIdx] ?? (this.reverser > 0 ? '前' : this.reverser < 0 ? '後' : '切');

    return {
      distanceM: this.distanceM,
      speedMs: this.speedMs,
      speedKmh: this.speedMs * 3.6,
      accelMs2: this.accelMs2,
      reverser: this.reverser,
      powerNotch: this.powerNotch,
      brakeNotch: this.brakeNotch,
      effectiveBrakeNotch: this.effectiveBrakeNotch,
      isEmergencyBrake,
      atsPanel: this.atsPanel,
      doorsClosed: this.doorsClosed,
      doorsClosing: this.doorCloseRemainingSec > 0,
      bcKpa: this.bcPressurePa / 1000,
      mrKpa: this.mrPressurePa / 1000,
      currentA: this.currentA,
      notchLabel,
      reverserLabel,
    };
  }
}
