import {
  createDefaultPerformanceTable,
  createDefaultVehicleParameters,
  sampleForceCurve,
  samplePerformanceParam,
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
  /** First-car brake cylinder pressure (kPa) */
  bcKpa: number;
  /** Main reservoir pressure (kPa) */
  mrKpa: number;
  /** Equalizing reservoir pressure (kPa) */
  erKpa: number;
  /** Brake pipe pressure (kPa) */
  bpKpa: number;
  /** Straight air pipe pressure (kPa) */
  sapKpa: number;
  /** Signed motor current (A): positive = powering, negative = regenerative braking */
  currentA: number;
  /** Human-readable notch label (e.g. "P4", "N", "B3", "EB", "P2+B3") */
  notchLabel: string;
  reverserLabel: string;
}

export interface BrakeForceBreakdown {
  requestedTotalN: number;
  electricBrakeN: number;
  pneumaticBrakeN: number;
  motorBcKpa: number;
  trailerBcKpa: number;
  airSupplementActive: boolean;
}

const GRAVITY = 9.80665;
const SERVICE_BRAKE_MAX_DECEL = 1.08; // ~3.9 km/h/s at B7 (rate=1.0)

function stepRateLimited(
  current: number,
  target: number,
  rateUp: number,
  rateDown: number,
  dt: number,
): number {
  const diff = target - current;
  if (Math.abs(diff) <= 1) return target;
  const maxStep = (diff > 0 ? rateUp : rateDown) * dt;
  if (Math.abs(diff) <= maxStep) return target;
  return current + Math.sign(diff) * maxStep;
}

/**
 * Pure TypeScript BVE 5/6 train longitudinal physics engine (fixed-step friendly, zero DOM deps).
 * Implements ER/BP/SAP pneumatic pipes, [BcServo]/[AirSupplement] electro-pneumatic blending,
 * FirstCar/LoadCompensating, brakePriority=false independent levers, RegenerationLimit,
 * multi-column Current.csv & extended PerformanceCurve, and rotary inertia / Davis resistance.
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
  private airSupplementDelayRemainingSec = 0;
  private passengerLoadKg = 0;

  private motorBcPressurePa = 0;
  private trailerBcPressurePa = 0;
  private bcPressurePa = 0;
  private mrPressurePa = 780000;
  private erPressurePa = 490000;
  private bpPressurePa = 490000;
  private sapPressurePa = 0;
  private compressorRunning = false;
  private currentA = 0;
  private effectiveBrakeNotch = 4;
  private atsPanel: Int32Array | undefined = undefined;

  private lastBreakdown: BrakeForceBreakdown = {
    requestedTotalN: 0,
    electricBrakeN: 0,
    pneumaticBrakeN: 0,
    motorBcKpa: 0,
    trailerBcKpa: 0,
    airSupplementActive: false,
  };

  constructor(spec?: Pick<LoadedVehicleSpec, 'parameters' | 'performance'>) {
    this.params = spec?.parameters ?? createDefaultVehicleParameters();
    this.performance = spec?.performance ?? createDefaultPerformanceTable();
    this.brakeNotch = Math.min(4, this.params.brakeNotchCount);
    this.effectiveBrakeNotch = this.brakeNotch;
    this.mrPressurePa = this.params.compressorUpperPa;
    this.erPressurePa = this.params.pneumatic.erNormalPa;
    this.bpPressurePa = this.params.pneumatic.bpNormalPa;
    this.initializePneumaticState();
  }

  get emergencyBrakeNotch(): number {
    return this.params.brakeNotchCount + 1;
  }

  get tareMassKg(): number {
    return (
      this.params.motorcarWeightKg * this.params.motorcarCount +
      this.params.trailerWeightKg * this.params.trailerCount
    );
  }

  get totalMassKg(): number {
    return this.tareMassKg + this.passengerLoadKg;
  }

  /** Effective mass including motorcar/trailer rotary inertia (passengers add translational mass only). */
  get effectiveMassKg(): number {
    const motorEff =
      this.params.motorcarWeightKg *
      this.params.motorcarCount *
      this.params.dynamics.motorcarInertia;
    const trailerEff =
      this.params.trailerWeightKg *
      this.params.trailerCount *
      this.params.dynamics.trailerInertia;
    return Math.max(10000, motorEff + trailerEff + this.passengerLoadKg);
  }

  /** Sets passenger load mass in kg (for V-17 LoadCompensating behavior). */
  setPassengerLoadKg(kg: number): void {
    this.passengerLoadKg = Math.max(0, Number.isFinite(kg) ? kg : 0);
  }

  getPassengerLoadKg(): number {
    return this.passengerLoadKg;
  }

  getBrakeBreakdown(): BrakeForceBreakdown {
    return { ...this.lastBreakdown };
  }

  private getLoadCompensationScale(): number {
    if (!this.params.loadCompensating) return 1.0;
    const tare = this.tareMassKg;
    return tare > 0 ? this.totalMassKg / tare : 1.0;
  }

  private getTareEffectiveMassKg(): number {
    const motorEff =
      this.params.motorcarWeightKg *
      this.params.motorcarCount *
      this.params.dynamics.motorcarInertia;
    const trailerEff =
      this.params.trailerWeightKg *
      this.params.trailerCount *
      this.params.dynamics.trailerInertia;
    return Math.max(10000, motorEff + trailerEff);
  }

  private getBrakeRate(brakeNotch = this.effectiveBrakeNotch): number {
    const idx = Math.max(0, Math.min(this.params.bcPressureRates.length - 1, brakeNotch));
    return this.params.bcPressureRates[idx] ?? 0;
  }

  private getTargetBcPressurePa(brakeNotch = this.effectiveBrakeNotch): number {
    const rate = this.getBrakeRate(brakeNotch);
    const loadScale = this.getLoadCompensationScale();
    return Math.min(this.mrPressurePa * 0.95, this.params.maxBcPressurePa * rate * loadScale);
  }

  private initializePneumaticState(): void {
    const rate = this.getBrakeRate(this.effectiveBrakeNotch);
    const isEb = this.effectiveBrakeNotch >= this.emergencyBrakeNotch;
    const initBc = this.getTargetBcPressurePa(this.effectiveBrakeNotch);
    this.motorBcPressurePa = initBc;
    this.trailerBcPressurePa = initBc;
    this.bcPressurePa = initBc;
    if (this.params.brakeControlType === 'cl' || this.params.brakeControlType === 'smee') {
      const targetEr = isEb
        ? 0
        : Math.max(0, this.params.pneumatic.erNormalPa - 140000 * Math.min(1, rate));
      this.erPressurePa = targetEr;
      this.bpPressurePa = targetEr;
    } else {
      this.erPressurePa = isEb ? 0 : this.params.pneumatic.erNormalPa;
      this.bpPressurePa = this.erPressurePa;
    }
    this.sapPressurePa =
      this.params.brakeControlType === 'cl' || isEb ? 0 : initBc;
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
    this.airSupplementDelayRemainingSec = 0;
    this.mrPressurePa = this.params.compressorUpperPa;
    this.compressorRunning = false;
    this.currentA = 0;
    this.initializePneumaticState();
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
    // V-10: Only auto-release brake when one-lever cab or brakePriority=true
    const coupleHandles = this.params.isOneLeverCab || this.params.brakePriority;
    if (clamped > 0 && coupleHandles) {
      if (this.brakeNotch > 0) this.brakeDelayRemainingSec = this.params.brakeLeverDelaySec;
      this.brakeNotch = 0;
      this.effectiveBrakeNotch = 0;
    }
  }

  setBrakeNotch(notch: number): void {
    const clamped = Math.max(0, Math.min(this.emergencyBrakeNotch, Math.trunc(notch)));
    if (clamped !== this.brakeNotch) {
      this.brakeDelayRemainingSec =
        clamped >= this.emergencyBrakeNotch
          ? 0
          : this.params.brakeLeverDelaySec + this.params.bcServo.delaySec;
    }
    this.brakeNotch = clamped;
    this.effectiveBrakeNotch = clamped;
    // V-10: Preserve powerNotch on two-handle cab when brakePriority=false (unless EB)
    const coupleHandles = this.params.isOneLeverCab || this.params.brakePriority;
    if (clamped >= this.emergencyBrakeNotch || (clamped > 0 && coupleHandles)) {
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
    this.brakeDelayRemainingSec = 0;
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
    if (this.airSupplementDelayRemainingSec > 0) {
      this.airSupplementDelayRemainingSec = Math.max(0, this.airSupplementDelayRemainingSec - safeDt);
    }

    const effPower =
      override?.powerNotch !== undefined
        ? Math.max(0, Math.min(this.params.powerNotchCount, Math.trunc(override.powerNotch)))
        : this.powerNotch;
    const effBrake =
      override?.brakeNotch !== undefined
        ? Math.max(this.brakeNotch, Math.min(this.emergencyBrakeNotch, Math.trunc(override.brakeNotch)))
        : this.brakeNotch;
    this.effectiveBrakeNotch = effBrake;
    if (override?.atsPanel) {
      this.atsPanel = override.atsPanel;
    }

    const pluginIntervening = effBrake > this.brakeNotch;
    const isEb = effBrake >= this.emergencyBrakeNotch;
    const speedKmhAbs = Math.abs(this.speedMs) * 3.6;

    // 1. Mass, inertia (V-20), and load compensation (V-17)
    const massKg = Math.max(10000, this.totalMassKg);
    const effMassKg = this.effectiveMassKg;
    const loadScale = this.getLoadCompensationScale();
    const maxServiceBrakeForceN =
      this.getTareEffectiveMassKg() * SERVICE_BRAKE_MAX_DECEL * loadScale;

    const requestedRate = this.getBrakeRate(effBrake);
    const requestedBrakeForceN = maxServiceBrakeForceN * Math.max(0, requestedRate);
    const brakeActive = effBrake > 0 && (this.brakeDelayRemainingSec <= 0 || pluginIntervening);

    // 2. Compute electric (regenerative) braking force (V-04 & V-11)
    const hasBrakeForceTable =
      this.performance.brakeForce.length > 0 ||
      (this.performance.brakeForceMax?.length ?? 0) > 0;
    const brakeFrac = Math.min(1, effBrake / Math.max(1, this.params.brakeNotchCount));
    const regenSpeedAllowed =
      speedKmhAbs > 0.05 &&
      (this.params.regenerationLimitKmh <= 0 || speedKmhAbs >= this.params.regenerationLimitKmh);

    let electricBrakeN = 0;
    if (brakeActive && !isEb && regenSpeedAllowed && hasBrakeForceTable) {
      let perMotorBrakeN = 0;
      if (this.performance.brakeForce.length > 0) {
        const cols = this.performance.brakeForce[0]!.forcesN.length;
        if (cols > 1) {
          perMotorBrakeN = sampleForceCurve(this.performance.brakeForce, speedKmhAbs, effBrake);
        } else {
          perMotorBrakeN = sampleForceCurve(this.performance.brakeForce, speedKmhAbs, 1) * brakeFrac;
        }
      } else if (this.performance.brakeForceMax && this.performance.brakeForceMax.length > 0) {
        perMotorBrakeN = sampleForceCurve(this.performance.brakeForceMax, speedKmhAbs, 1) * brakeFrac;
      }

      if (this.performance.brakeForceMax && this.performance.brakeForceMax.length > 0) {
        const capN = sampleForceCurve(this.performance.brakeForceMax, speedKmhAbs, 1);
        perMotorBrakeN = Math.min(perMotorBrakeN, capN);
      }
      const paramForceMax = samplePerformanceParam(this.performance.params, 'forcemax', speedKmhAbs);
      if (paramForceMax !== null) {
        perMotorBrakeN = Math.min(perMotorBrakeN, Math.max(0, paramForceMax));
      }

      const electricCapN = Math.max(0, perMotorBrakeN) * this.params.motorcarCount;
      electricBrakeN = Math.min(requestedBrakeForceN, electricCapN);
    }

    // 3. Update pneumatic pipes ER / BP / SAP and [BcServo] + [AirSupplement] (V-03 & V-17)
    const pneu = this.params.pneumatic;
    const prevMotorBc = this.motorBcPressurePa;
    const prevTrailerBc = this.trailerBcPressurePa;
    const prevEr = this.erPressurePa;
    const prevBp = this.bpPressurePa;
    const prevSap = this.sapPressurePa;

    // 3a. ER & BP dynamics
    let targetErPa = pneu.erNormalPa;
    if (isEb) {
      targetErPa = 0;
    } else if (this.params.brakeControlType === 'cl' || this.params.brakeControlType === 'smee') {
      targetErPa = Math.max(0, pneu.erNormalPa - 140000 * Math.min(1, requestedRate));
    }
    if (this.brakeDelayRemainingSec <= 0 || pluginIntervening || isEb) {
      this.erPressurePa = stepRateLimited(
        this.erPressurePa,
        Math.min(this.mrPressurePa, targetErPa),
        pneu.erRateUpPaPerSec,
        pneu.erRateDownPaPerSec,
        safeDt,
      );
      this.bpPressurePa = stepRateLimited(
        this.bpPressurePa,
        this.erPressurePa,
        pneu.bpRateUpPaPerSec,
        pneu.bpRateDownPaPerSec,
        safeDt,
      );
    }

    // 3b. SAP (Straight Air Pipe) dynamics
    const maxAllowedBcPa = this.mrPressurePa * 0.95;
    const fullTargetBcPa = Math.min(
      maxAllowedBcPa,
      this.params.maxBcPressurePa * Math.max(0, requestedRate) * loadScale,
    );
    const targetSapPa = this.params.brakeControlType === 'cl' || isEb ? 0 : fullTargetBcPa;
    if (this.brakeDelayRemainingSec <= 0 || pluginIntervening || isEb) {
      this.sapPressurePa = stepRateLimited(
        this.sapPressurePa,
        targetSapPa,
        pneu.sapRateUpPaPerSec,
        pneu.sapRateDownPaPerSec,
        safeDt,
      );
    }

    // 3c. Target Motor-car & Trailer-car BC pressures (FirstCar + Electro-Pneumatic Blending)
    let targetMotorBcPa = fullTargetBcPa;
    let targetTrailerBcPa = fullTargetBcPa;
    let airSupplementActive = false;

    if (this.params.brakeControlType === 'cl') {
      const clBc = Math.min(
        maxAllowedBcPa,
        Math.max(0, (pneu.bpNormalPa - this.bpPressurePa) * pneu.brakeCylinderRatio) * loadScale,
      );
      targetMotorBcPa = clBc;
      targetTrailerBcPa = clBc;
    } else if (hasBrakeForceTable && brakeActive && !isEb) {
      const pneumaticRequiredN = Math.max(0, requestedBrakeForceN - electricBrakeN);
      const totalCars = Math.max(1, this.params.motorcarCount + this.params.trailerCount);
      const trailerFrac = this.params.trailerCount / totalCars;
      const motorFrac = this.params.motorcarCount / totalCars;
      const trailerMaxAtFullServiceN = maxServiceBrakeForceN * trailerFrac;
      const motorMaxAtFullServiceN = maxServiceBrakeForceN * motorFrac;

      // Delayed blending (遅れ込め制御): trailer cars take pneumatic share first;
      // motor cars receive air supplement only for any remainder beyond trailer capacity.
      const trailerShareN = requestedBrakeForceN * trailerFrac;
      const trailerPneumaticN = Math.min(trailerShareN, pneumaticRequiredN);
      const motorPneumaticN = Math.max(0, pneumaticRequiredN - trailerPneumaticN);

      targetTrailerBcPa =
        trailerMaxAtFullServiceN > 0
          ? Math.min(
              maxAllowedBcPa,
              (trailerPneumaticN / trailerMaxAtFullServiceN) * this.params.maxBcPressurePa * loadScale,
            )
          : 0;
      targetMotorBcPa =
        motorMaxAtFullServiceN > 0
          ? Math.min(
              maxAllowedBcPa,
              (motorPneumaticN / motorMaxAtFullServiceN) * this.params.maxBcPressurePa * loadScale,
            )
          : 0;
      airSupplementActive = electricBrakeN > 0 || (effBrake > 0 && !regenSpeedAllowed);
    }

    // 3d. Drive Motor/Trailer BC cylinders via [BcServo] / [AirSupplement] rate limits
    if (this.brakeDelayRemainingSec <= 0 || pluginIntervening || isEb) {
      const servo = this.params.bcServo;
      const supp = this.params.airSupplement;
      const rateUp = airSupplementActive
        ? Math.min(servo.rateUpPaPerSec, supp.rateUpPaPerSec)
        : servo.rateUpPaPerSec;
      const rateDown = airSupplementActive
        ? Math.min(servo.rateDownPaPerSec, supp.rateDownPaPerSec)
        : servo.rateDownPaPerSec;

      this.motorBcPressurePa = stepRateLimited(
        this.motorBcPressurePa,
        targetMotorBcPa,
        rateUp,
        rateDown,
        safeDt,
      );
      this.trailerBcPressurePa = stepRateLimited(
        this.trailerBcPressurePa,
        targetTrailerBcPa,
        rateUp,
        rateDown,
        safeDt,
      );
    }

    // V-17: Cab gauge BC pressure reflects FirstCar ('M' vs 'T')
    this.bcPressurePa =
      this.params.firstCar === 'T' && this.params.trailerCount > 0
        ? this.trailerBcPressurePa
        : this.motorBcPressurePa;

    // 3e. MR air consumption & compressor hysteresis
    const totalCars = Math.max(1, this.params.motorcarCount + this.params.trailerCount);
    const avgBcDelta =
      ((Math.max(0, this.motorBcPressurePa - prevMotorBc) * this.params.motorcarCount +
        Math.max(0, this.trailerBcPressurePa - prevTrailerBc) * this.params.trailerCount) /
        totalCars);
    const pipeRechargeDelta =
      Math.max(0, this.erPressurePa - prevEr) * 0.05 +
      Math.max(0, this.bpPressurePa - prevBp) * 0.08 +
      Math.max(0, this.sapPressurePa - prevSap) * 0.04;
    const airConsumedPa = avgBcDelta * 0.14 + pipeRechargeDelta;

    if (airConsumedPa > 0) {
      this.mrPressurePa = Math.max(
        this.params.compressorLowerPa * 0.7,
        this.mrPressurePa - airConsumedPa,
      );
    }
    if (this.mrPressurePa <= this.params.compressorLowerPa) {
      this.compressorRunning = true;
    } else if (this.mrPressurePa >= this.params.compressorUpperPa) {
      this.compressorRunning = false;
    }
    if (this.compressorRunning) {
      this.mrPressurePa = Math.min(
        this.params.compressorUpperPa,
        this.mrPressurePa + pneu.compressorRatePaPerSec * safeDt,
      );
    }

    // 4. Compute longitudinal forces & signed motor current (V-04, V-10, V-11, V-13)
    let tractionN = 0;
    let targetCurrentA = 0;
    const powerAllowed =
      this.reverser !== 0 &&
      this.doorsClosed &&
      effPower > 0 &&
      !isEb &&
      this.powerDelayRemainingSec <= 0 &&
      !(this.params.brakePriority && effBrake > 0);

    if (powerAllowed) {
      let perMotorN = sampleForceCurve(this.performance.powerForce, speedKmhAbs, effPower);
      if (this.performance.powerForceMax && this.performance.powerForceMax.length > 0) {
        perMotorN = Math.min(perMotorN, sampleForceCurve(this.performance.powerForceMax, speedKmhAbs, 1));
      }
      const paramForceMax = samplePerformanceParam(this.performance.params, 'forcemax', speedKmhAbs);
      if (paramForceMax !== null) {
        perMotorN = Math.min(perMotorN, Math.max(0, paramForceMax));
      }
      tractionN = Math.max(0, perMotorN) * this.params.motorcarCount * this.reverser;

      if (this.performance.powerCurrent.length > 0) {
        targetCurrentA = sampleForceCurve(this.performance.powerCurrent, speedKmhAbs, effPower);
      } else {
        targetCurrentA = Math.min(400, Math.abs(tractionN) / 480);
      }
      if (this.performance.powerCurrentMax && this.performance.powerCurrentMax.length > 0) {
        targetCurrentA = Math.min(
          targetCurrentA,
          sampleForceCurve(this.performance.powerCurrentMax, speedKmhAbs, 1),
        );
      }
      const paramCurrMax = samplePerformanceParam(this.performance.params, 'currentmax', speedKmhAbs);
      if (paramCurrMax !== null) {
        targetCurrentA = Math.min(targetCurrentA, Math.max(0, paramCurrMax));
      }
      if (this.performance.powerCurrent0 && this.performance.powerCurrent0.length > 0) {
        targetCurrentA = Math.max(
          targetCurrentA,
          sampleForceCurve(this.performance.powerCurrent0, speedKmhAbs, 1),
        );
      }
    } else if (brakeActive && !isEb && regenSpeedAllowed) {
      // V-11: RegenerationLimit applies even when Brake/Current.csv is present!
      // V-13: Multi-column Brake/Current.csv indexes directly by brake notch; single-column scales by brakeFrac.
      if (this.performance.brakeCurrent.length > 0) {
        const cols = this.performance.brakeCurrent[0]!.forcesN.length;
        let rawRegenA =
          cols > 1
            ? sampleForceCurve(this.performance.brakeCurrent, speedKmhAbs, effBrake)
            : sampleForceCurve(this.performance.brakeCurrent, speedKmhAbs, 1) * brakeFrac;
        if (this.performance.brakeCurrentMax && this.performance.brakeCurrentMax.length > 0) {
          rawRegenA = Math.min(
            rawRegenA,
            sampleForceCurve(this.performance.brakeCurrentMax, speedKmhAbs, 1),
          );
        }
        targetCurrentA = -Math.abs(rawRegenA);
      } else {
        targetCurrentA = -220 * brakeFrac;
      }
    } else if (this.performance.powerCurrent0 && this.performance.powerCurrent0.length > 0 && speedKmhAbs > 0.1) {
      targetCurrentA = sampleForceCurve(this.performance.powerCurrent0, speedKmhAbs, 1);
    }

    const currTau = 0.16;
    this.currentA += (targetCurrentA - this.currentA) * (1 - Math.exp(-safeDt / currTau));
    if (Math.abs(this.currentA) < 0.5 && targetCurrentA === 0) this.currentA = 0;

    // Gravity force along track gradient (positive gradient = uphill = resists forward motion)
    const sinTheta = gradientPermille / Math.sqrt(1e6 + gradientPermille * gradientPermille);
    const gravityN = -massKg * GRAVITY * sinTheta;

    // V-20: Davis running resistance + curve resistance from vehicle dynamics parameters
    const dyn = this.params.dynamics;
    const massTons = massKg / 1000;
    const rollingN = massTons * (dyn.resistanceA + dyn.resistanceB * speedKmhAbs);
    const aeroCoeff = dyn.resistanceC !== null ? dyn.resistanceC : 0.028 + 0.004 * totalCars;
    const aeroN = aeroCoeff * speedKmhAbs * speedKmhAbs;
    const curveResN =
      massKg * GRAVITY * Math.min(0.015, dyn.curveResistanceFactor * Math.abs(curvature));
    const passiveResN = rollingN + aeroN + curveResN;

    // Combined pneumatic + electric brake force
    const avgBcPa =
      (this.motorBcPressurePa * this.params.motorcarCount +
        this.trailerBcPressurePa * this.params.trailerCount) /
      totalCars;
    const bcRatio = this.params.maxBcPressurePa > 0 ? avgBcPa / this.params.maxBcPressurePa : 0;
    const baseServiceBrakeForceN = this.getTareEffectiveMassKg() * SERVICE_BRAKE_MAX_DECEL;
    const pneumaticBrakeN = baseServiceBrakeForceN * Math.max(0, bcRatio);
    const brakeMagN = pneumaticBrakeN + electricBrakeN;

    this.lastBreakdown = {
      requestedTotalN: requestedBrakeForceN,
      electricBrakeN,
      pneumaticBrakeN,
      motorBcKpa: this.motorBcPressurePa / 1000,
      trailerBcKpa: this.trailerBcPressurePa / 1000,
      airSupplementActive,
    };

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
    if (this.powerNotch > 0 && this.brakeNotch > 0) {
      const pLbl = this.params.powerLabels[this.powerNotch] ?? `P${this.powerNotch}`;
      const bLbl =
        this.params.brakeLabels[this.brakeNotch] ??
        (isEmergencyBrake ? 'EB' : `B${this.brakeNotch}`);
      notchLabel = `${pLbl}+${bLbl}`;
    } else if (this.powerNotch > 0) {
      notchLabel = this.params.powerLabels[this.powerNotch] ?? `P${this.powerNotch}`;
    } else if (this.brakeNotch > 0) {
      notchLabel =
        this.params.brakeLabels[this.brakeNotch] ??
        (isEmergencyBrake ? 'EB' : `B${this.brakeNotch}`);
    }

    const revIdx = this.reverser + 1;
    const reverserLabel =
      this.params.reverserLabels[revIdx] ?? (this.reverser > 0 ? '前' : this.reverser < 0 ? '後' : '切');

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
      erKpa: this.erPressurePa / 1000,
      bpKpa: this.bpPressurePa / 1000,
      sapKpa: this.sapPressurePa / 1000,
      currentA: this.currentA,
      notchLabel,
      reverserLabel,
    };
  }
}
