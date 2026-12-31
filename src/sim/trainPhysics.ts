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
  /** 0 = release, 1..brakeNotchCount = service brake, brakeNotchCount + 1 = EB */
  brakeNotch: number;
  isEmergencyBrake: boolean;
  doorsClosed: boolean;
  /** Brake cylinder pressure (kPa) */
  bcKpa: number;
  /** Main reservoir pressure (kPa) */
  mrKpa: number;
  /** Estimated motor current (A) */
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
  private bcPressurePa = 0;
  private mrPressurePa = 780000;
  private compressorRunning = false;
  private currentA = 0;

  constructor(spec?: Pick<LoadedVehicleSpec, 'parameters' | 'performance'>) {
    this.params = spec?.parameters ?? createDefaultVehicleParameters();
    this.performance = spec?.performance ?? createDefaultPerformanceTable();
    this.brakeNotch = Math.min(4, this.params.brakeNotchCount);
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
    this.powerNotch = clamped;
    if (clamped > 0) {
      this.brakeNotch = 0;
    }
  }

  setBrakeNotch(notch: number): void {
    const clamped = Math.max(0, Math.min(this.emergencyBrakeNotch, Math.trunc(notch)));
    this.brakeNotch = clamped;
    if (clamped > 0) {
      this.powerNotch = 0;
    }
  }

  /** One-lever style step: +1 moves toward higher power (releasing brake first); -1 moves toward stronger brake. */
  stepMasterController(delta: 1 | -1): void {
    if (delta > 0) {
      if (this.brakeNotch > 0) {
        this.brakeNotch -= 1;
      } else if (this.powerNotch < this.params.powerNotchCount) {
        this.powerNotch += 1;
      }
    } else {
      if (this.powerNotch > 0) {
        this.powerNotch -= 1;
      } else if (this.brakeNotch < this.emergencyBrakeNotch) {
        this.brakeNotch += 1;
      }
    }
  }

  applyEmergencyBrake(): void {
    this.powerNotch = 0;
    this.brakeNotch = this.emergencyBrakeNotch;
  }

  toggleDoors(): void {
    if (Math.abs(this.speedMs) > 0.2 && this.doorsClosed) return;
    this.doorsClosed = !this.doorsClosed;
  }

  private getTargetBcPressurePa(): number {
    const idx = Math.max(0, Math.min(this.params.bcPressureRates.length - 1, this.brakeNotch));
    const rate = this.params.bcPressureRates[idx] ?? 0;
    return this.params.maxBcPressurePa * rate;
  }

  /**
   * Advances longitudinal train dynamics by `dt` seconds given current track gradient (‰) and curvature (1/m).
   */
  step(dt: number, gradientPermille: number, curvature: number): TrainTelemetrySnapshot {
    const safeDt = Math.min(0.05, Math.max(0, dt));
    if (safeDt <= 0) return this.getTelemetry();

    // 1. Update pneumatic BC & MR pressure
    const targetBc = this.getTargetBcPressurePa();
    const prevBc = this.bcPressurePa;
    const bcDiff = targetBc - this.bcPressurePa;
    const bcTau = bcDiff >= 0 ? 0.12 : 0.16; // Pneumatic cylinder response time constant (s)
    if (Math.abs(bcDiff) <= 250) {
      this.bcPressurePa = targetBc;
    } else {
      this.bcPressurePa += bcDiff * (1 - Math.exp(-safeDt / bcTau));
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

    // Traction force
    let tractionN = 0;
    const powerAllowed =
      this.reverser !== 0 &&
      this.doorsClosed &&
      this.powerNotch > 0 &&
      !(this.params.brakePriority && this.brakeNotch > 0);

    if (powerAllowed) {
      const perMotorN = sampleForceCurve(this.performance.powerForce, speedKmhAbs, this.powerNotch);
      tractionN = perMotorN * this.params.motorcarCount * this.reverser;
    }
    this.currentA = Math.abs(tractionN) > 0 ? Math.min(600, Math.abs(tractionN) / 380) : 0;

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
    const isEmergencyBrake = this.brakeNotch >= this.emergencyBrakeNotch;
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
      isEmergencyBrake,
      doorsClosed: this.doorsClosed,
      bcKpa: this.bcPressurePa / 1000,
      mrKpa: this.mrPressurePa / 1000,
      currentA: this.currentA,
      notchLabel,
      reverserLabel,
    };
  }
}
