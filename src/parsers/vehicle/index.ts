export { loadVehicleFromVfs } from './loader.ts';
export { parsePanelText } from './panel.ts';
export { createDefaultVehicleParameters, parseVehicleParametersText } from './parameters.ts';
export {
  createDefaultPerformanceTable,
  parseCurrentTableCsv,
  parseForceTableCsv,
  parsePerformanceIndexText,
  parsePerformanceParamsCsv,
  sampleForceCurve,
  samplePerformanceParam,
  type ParsedCurrentTableResult,
  type ParsedPerformanceIndex,
} from './performance.ts';
export {
  parseMotorNoiseIndexText,
  parseMotorNoiseTableCsv,
  parseVehicleSoundText,
  sampleMotorNoiseChannel,
  type ParsedMotorNoiseIndex,
} from './sound.ts';
export type {
  AirSupplementParameters,
  BcServoParameters,
  BrakeControlType,
  CurrentCircuitCurves,
  ForceCurveRow,
  LoadedVehicleSpec,
  MotorNoiseChannelPoint,
  MotorNoiseConfig,
  MotorNoiseTable,
  PanelBaseConfig,
  PanelConfig,
  PanelDigitalGauge,
  PanelDigitalNumber,
  PanelElement,
  PanelNeedle,
  PanelPilotLamp,
  PanelTimetable,
  PerformanceParamsRow,
  PerformanceParamsTable,
  PerformanceTable,
  PneumaticPipeParameters,
  VehicleControlParameters,
  VehicleDynamicsParameters,
  VehicleParameters,
  VehicleSoundConfig,
} from './types.ts';
