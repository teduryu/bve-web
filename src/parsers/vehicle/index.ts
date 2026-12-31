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
export type {
  ForceCurveRow,
  LoadedVehicleSpec,
  PanelBaseConfig,
  PanelConfig,
  PanelDigitalGauge,
  PanelDigitalNumber,
  PanelElement,
  PanelNeedle,
  PanelPilotLamp,
  PerformanceTable,
  VehicleParameters,
} from './types.ts';
