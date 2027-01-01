export {
  ATS_CONSTANTSPEED_CONTINUE,
  ATS_CONSTANTSPEED_DISABLE,
  ATS_CONSTANTSPEED_ENABLE,
  ATS_SOUND_CONTINUE,
  ATS_SOUND_PLAY,
  ATS_SOUND_PLAYLOOPING,
  ATS_SOUND_STOP,
  AtsKey,
  formatSignalAspectLabel,
  resolveAspectSpeedLimit,
  SignalManager,
  StandardSafetyPlugin,
  WsSafetyPlugin,
  type AtsBeaconData,
  type AtsHandles,
  type AtsVehicleSpec,
  type AtsVehicleState,
  type ISafetyPlugin,
  type SafetyHudSnapshot,
  type SafetyIntervention,
  type SafetyMode,
  type SignalStepResult,
  type WsBridgeStatus,
} from './safety/index.ts';
export {
  AiTrainManager,
  type ActiveAiCarInstance,
  type AiTrainPhase,
} from './aiTrainManager.ts';
export {
  StationController,
  type StationHudSnapshot,
  type StationPhase,
  type StationStepActions,
  type StationStopRecord,
} from './stationController.ts';
export {
  TrainPhysicsEngine,
  type ReverserPosition,
  type BrakeForceBreakdown,
  type TrainTelemetrySnapshot,
} from './trainPhysics.ts';

export {
  CabVibrationModel,
  computeAdhesionCoefficient,
  type CabVibrationOffset,
} from './cabVibration.ts';
