export { evaluateMapExpr, splitMapArgs, type ExprEnv, type ExprValue } from './expression.ts';
export { parseStationListText, parseStructureListText } from './lists.ts';
export { parseRouteMapFromVfs } from './parser.ts';
export type {
  CurveEvent,
  FogEvent,
  GradientEvent,
  LightState,
  ParsedRouteMap,
  RepeaterDefinition,
  RouteSound3DPlacement,
  RouteSoundTrigger,
  StationListEntry,
  StationStop,
  StructureListEntry,
  StructurePlacement,
  TrackOffsetEvent,
} from './types.ts';
