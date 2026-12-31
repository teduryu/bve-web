export { loadVehicleFromVfs } from './loader.ts';
export { parsePanelText } from './panel.ts';
export { createDefaultVehicleParameters, parseVehicleParametersText } from './parameters.ts';
export {
  createDefaultPerformanceTable,
  parseForceTableCsv,
  parsePerformanceIndexText,
  sampleForceCurve,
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
  PerformanceTable,
  VehicleParameters,
  VehicleSoundConfig,
} from './types.ts';
