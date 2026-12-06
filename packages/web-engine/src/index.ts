export * from './constants.js';
export type * from './types.js';
export {
  SafeViewCore,
  loadSafeViewCore,
  defaultWasmUrl,
  decodeMetrics,
  safeMetrics,
  presetToAbi,
  presetFromAbi,
  hazardKindNames,
  hazardLevelName,
  type AnalyzeResult,
  type LoadSafeViewCoreOptions,
  type SafeViewCoreExports,
} from './wasm.js';
export { LookaheadQueue, type Closable, type LookaheadQueueOptions, type ReadyFrame } from './lookahead.js';
export {
  SmartDampCpu,
  SRGB_TO_LINEAR,
  encodeSrgb,
  linearToSrgbUnit,
  srgbUnitToLinear,
} from './smartDamp.js';
export {
  SafeViewRenderer,
  drawHeatmapOverlay,
  heatColor,
  sourceDimensions,
  softDimGain,
  blackoutGain,
  SOFT_DIM_FLOOR,
  type RenderParams,
  type RenderSource,
  type SafeViewRendererOptions,
  type HeatmapOverlayOptions,
} from './renderer.js';
export {
  AudioDelaySync,
  hasAudioGraph,
  isCorsRestrictedMedia,
  MAX_AUDIO_DELAY_SEC,
  AUDIO_DELAY_TIME_CONSTANT,
  type AudioDelaySyncOptions,
} from './audioSync.js';
export { GridSampler, isSecurityError, type GridSample } from './gridSampler.js';
export {
  VideoGuard,
  type CapturedFrame,
  type VideoGuardOptions,
  type CreateVideoGuardOptions,
} from './videoGuard.js';
export {
  AuditAccumulator,
  AUDIT_ENGINE,
  auditVideoFrames,
  auditVideoFramesSync,
  auditVideoElement,
  formatAuditReportHtml,
  formatTimecode,
  type AuditFrame,
  type AuditOptions,
  type AuditProgress,
  type AuditVideoElementOptions,
} from './fileAuditor.js';
export {
  SYNTHETIC_SCENARIOS,
  SYNTHETIC_SCENARIO_IDS,
  activeBurst,
  scenarioTime,
  syntheticScene,
  renderSyntheticRgba,
  drawSyntheticFrame,
  generateSyntheticFrames,
  syntheticMarkerTimes,
  synthesizeMarkerPcm,
  createSyntheticMarkerBuffer,
  type SyntheticScenario,
  type SyntheticScene,
  type SyntheticFrame,
  type GenerateOptions,
  type RasterOptions,
  type MarkerOptions,
} from './synthetic.js';
