import { RefObject } from 'react';
import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'react-toastify';
import i18n from 'i18next';
import { Invokes } from '../types/invokes';
import {
  Adjustments,
  INITIAL_ADJUSTMENTS,
  MaskContainer,
  CROP_GEOMETRY_KEYS,
  CropGeometry,
  pickCropGeometry,
} from '../utils/adjustments';
import {
  SelectedImage,
  WaveformData,
  BrushSettings,
  ChannelConfig,
  OverlayMode,
  type HistoryRecord,
  type HistoryStep,
  type PersistedHistoryStep,
  type SpeedEditTarget,
  type ImageDefaults,
} from '../types/editor';
import { CompareView } from '../types/settings';
import { ImageDimensions } from '../hooks/useImageRenderSize';
import { ToolType } from '../types/masks';
import { describeHistoryChange, describeHistoryKeys, isSameValue } from '../utils/editHistory';
import { adjustmentsFromMetadata } from '../utils/developDefaults';
import { HslMixerProperty } from '../utils/hslMixer';
import { getCroppedDimensions } from '../utils/cropUtils';
import { getDevicePixelRatio } from '../utils/displayScale';
import type { SubjectBox } from '../utils/maskUtils';
import type { AdjustmentLoadContext } from '../types/imageLoading';
import {
  cancelPendingHistory,
  flushPendingSave,
  flushPendingHistory,
  restorePendingHistory,
  scheduleHistory,
  scheduleSave,
  suspendPendingHistory,
  type SuspendedHistoryToken,
} from '../services/editorPersistence';
import { persistenceSource, markAdjustmentLoadDirty, structurallyEqual } from '../utils/rafCameraDefaults';

export type CenterMarker = 'vignette' | 'centre';

interface InteractivePatch {
  url: string;
  normX: number;
  normY: number;
  normW: number;
  normH: number;
}

interface BaseRenderSize extends ImageDimensions {
  containerHeight: number;
  containerWidth: number;
  offsetX: number;
  offsetY: number;
}

export type WgpuPhase = 'hidden' | 'arming' | 'live';

// Adjustment state may only change through the focused actions below, never through the generic setter.
type ProtectedEditorKey =
  | 'adjustments'
  | 'history'
  | 'historySteps'
  | 'historyLabels'
  | 'historyIndex'
  | 'adjustmentLoadContext'
  | 'adjustmentReloadSnapshot'
  | 'adjustmentLoadGeneration'
  | 'adjustmentSessionGeneration';

type EditorPatch = Omit<Partial<EditorState>, ProtectedEditorKey> & {
  [Key in ProtectedEditorKey]?: never;
};

export interface AdjustmentSessionSnapshot {
  adjustmentLoadContext: AdjustmentLoadContext | null;
  adjustmentLoadGeneration: number;
  adjustmentSessionGeneration: number;
  adjustments: Adjustments;
  history: (Adjustments | null)[];
  historySteps: HistoryStep[];
  historyLabels: string[];
  historyIndex: number;
  reloadId: number;
  selectedImage: SelectedImage | null;
  suspendedHistory: SuspendedHistoryToken | null;
}

interface ExplicitAdjustmentOptions {
  /** A labelled action gets its own history step instead of merging with pending slider edits. */
  label?: string;
}

interface EditorState {
  // Core Image & Adjustments
  selectedImage: SelectedImage | null;
  adjustments: Adjustments;
  adjustmentLoadContext: AdjustmentLoadContext | null;
  adjustmentLoadGeneration: number;
  adjustmentSessionGeneration: number;
  adjustmentReloadSnapshot: AdjustmentSessionSnapshot | null;
  previewOverride: Adjustments | null;

  // History State
  history: (Adjustments | null)[];
  historyLabels: string[];
  historySteps: HistoryStep[];
  historyIndex: number;

  // Previews & Overlays
  finalPreviewUrl: string | null;
  uncroppedAdjustedPreviewUrl: string | null;
  interactivePatch: InteractivePatch | null;
  showOriginal: boolean;
  compareView: CompareView;
  splitPosition: number;
  originalPreview: { path: string; url: string | null } | null;

  // Analytics
  histogram: ChannelConfig | null;
  waveform: WaveformData | null;
  isWaveformVisible: boolean;
  scopeWhite: number;
  displayRevision: number;
  activeWaveformChannel: string;
  waveformHeight: number;

  // Interaction State
  isSliderDragging: boolean;
  speedEditTarget: RefObject<SpeedEditTarget | null> | null;
  isSpeedEditActive: boolean;
  zoom: number;
  displaySize: ImageDimensions;
  baseRenderSize: BaseRenderSize;
  originalSize: ImageDimensions;

  // Tools State
  isRotationActive: boolean;
  overlayMode: OverlayMode;
  overlayRotation: number;
  isStraightenActive: boolean;
  isAutoStraightening: boolean;
  isWbPickerActive: boolean;
  isRelightPickerActive: boolean;
  activeRelightLightId: string | null;
  activeCenterMarker: CenterMarker | null;
  mixerPickerProperty: HslMixerProperty | null;
  keyPickerMaskId: string | null;
  isGuidedPerspectiveActive: boolean;
  liveRotation: number | null;
  cropSessionSnapshot: { path: string | null; geometry: CropGeometry } | null;
  brushSettings: BrushSettings | null;

  // Masks & AI
  activeMaskContainerId: string | null;
  activeMaskId: string | null;
  activeAiPatchContainerId: string | null;
  activeAiSubMaskId: string | null;
  isMaskControlHovered: boolean;
  isMaskOverlayHidden: boolean;
  isMaskShapeDragging: boolean;
  isGeneratingAiMask: boolean;
  isGeneratingAi: boolean;
  aiDenoiseProgress: Record<string, number>;
  aiUpscaleProgress: Record<string, number>;
  aiShakeReductionProgress: Record<string, number>;
  isAIConnectorConnected: boolean;
  wgpuPhase: WgpuPhase;
  patchesSentToBackend: Map<string, unknown>;
  shownBoxes: Record<string, { from: string; box: SubjectBox }>;

  // Clipboard
  copiedSectionAdjustments: any | null;
  copiedMask: MaskContainer | null;
  copiedAdjustments: Adjustments | null;
  copiedAdjustmentsDefaults: Adjustments | null;
  imageDefaults: ImageDefaults | null;

  // Actions
  setEditor: (updater: EditorPatch | ((state: EditorState) => EditorPatch)) => void;
  pushHistory: (newAdjustments: Adjustments, label?: string) => void;
  /** Installs the provisional metadata-stage state of the current unready image. */
  beginAdjustmentLoad: (adjustments: Adjustments, context: AdjustmentLoadContext) => void;
  /** Atomically installs the reconciled state, its single-entry history, and readiness. */
  completeAdjustmentLoad: (
    adjustments: Adjustments,
    context: AdjustmentLoadContext,
    selectedImage: SelectedImage,
    dimensions: { originalSize: ImageDimensions },
  ) => boolean;
  /** Applies a user edit: marks a reconciled load dirty, schedules the save, and records history. */
  applyExplicitAdjustments: (value: Adjustments, options?: ExplicitAdjustmentOptions) => void;
  /** Applies an asynchronous backend result for the current image without recording a history step. */
  applyAsyncAdjustments: (path: string, update: (current: Adjustments) => Adjustments) => void;
  /** Makes the current image unready so the loader reloads backend-persisted adjustments. */
  beginAdjustmentReload: (path: string, suspendedHistory?: SuspendedHistoryToken | null) => AdjustmentSessionSnapshot;
  /** Installs a new unready image; only display data and provisional adjustments may be supplied. */
  beginImageSelection: (selectedImage: SelectedImage, provisionalAdjustments?: Adjustments) => void;
  restoreAdjustmentSession: (snapshot: AdjustmentSessionSnapshot) => void;
  clearEditorSession: () => void;
  undo: () => void;
  redo: () => void;
  showVideoFrame: (frame: EditorPatch, initialState: Adjustments, path: string | null) => void;
  stashHistory: () => void;
  goToHistoryIndex: (index: number) => void;
}

export const croppedImageSize = (
  image: { width: number; height: number } | null | undefined,
  orientationSteps: number | undefined,
  crop: Adjustments['crop'],
): ImageDimensions | null =>
  image?.width && image?.height ? getCroppedDimensions(image.width, image.height, orientationSteps || 0, crop) : null;

export const getZoomContentSize = (
  state: Pick<EditorState, 'originalSize' | 'adjustments'>,
  canvas: ImageDimensions | null = null,
): ImageDimensions =>
  canvas ??
  getCroppedDimensions(
    state.originalSize.width,
    state.originalSize.height,
    state.adjustments.orientationSteps || 0,
    state.adjustments.crop,
  );

export const getZoomPercent = (
  state: Pick<EditorState, 'originalSize' | 'adjustments' | 'displaySize'>,
  canvas: ImageDimensions | null = null,
): number => {
  const contentWidth = getZoomContentSize(state, canvas).width;
  return contentWidth > 0 && state.displaySize.width > 0
    ? (state.displaySize.width * getDevicePixelRatio()) / contentWidth
    : 1.0;
};

type StoredHistory = Pick<EditorState, 'history' | 'historyLabels' | 'historySteps' | 'historyIndex'>;

const MAX_HISTORY = 50;
const MAX_STORED_HISTORIES = 20;
const ORIGIN_STEP = 'origin';
const storedHistories = new Map<string, StoredHistory>();
const loadingSteps = new Set<string>();
let historyPath: string | null = null;
let historyGeneration = 0;
let pendingStep: string | null = null;

const freshHistory = (initialState: Adjustments): StoredHistory => ({
  history: [initialState],
  historyLabels: [''],
  historySteps: [{}],
  historyIndex: 0,
});

const restoreStoredHistory = (path: string, initialState: Adjustments): StoredHistory | null => {
  const stored = storedHistories.get(path);
  if (!stored || !isSameValue(stored.history[stored.historyIndex], initialState)) return null;
  storedHistories.delete(path);
  const history = [...stored.history];
  history[stored.historyIndex] = initialState;
  return { ...stored, history };
};

const persistedLabel = ({ kind, label, keys }: PersistedHistoryStep) => {
  if (label) {
    if (kind === 'snapshot') return i18n.t('editor.snapshots.historyLabel', { name: label });
    return kind === 'preset' ? `${i18n.t('editor.presets.types.preset')}: ${label}` : label;
  }
  switch (kind) {
    case 'paste':
      return i18n.t('contextMenus.editor.pasteAdjustments');
    case 'reset':
      return i18n.t('contextMenus.editor.resetAdjustments');
    case 'import':
      return i18n.t('editor.history.imported');
    default:
      return describeHistoryKeys(keys);
  }
};

const persistedStep = ({ id, at }: PersistedHistoryStep): HistoryStep => ({ id, time: at });

const indexOfStep = (steps: HistoryStep[], id: string | null) => (id ? steps.findIndex((step) => step.id === id) : -1);

const startHistory = () => {
  historyGeneration += 1;
  pendingStep = null;
};

const loadHistoryEntry = (index: number) => {
  const { history, historySteps } = useEditorStore.getState();
  const id = historySteps[index]?.id;
  const path = historyPath;
  if (history[index] || !id || !path) return;
  const key = `${path}\n${id}`;
  if (loadingSteps.has(key)) return;
  loadingSteps.add(key);
  invoke<unknown>(Invokes.HistoryState, { path, id })
    .then((loaded) => {
      if (historyPath !== path) return;
      const adjustments = adjustmentsFromMetadata(loaded);
      useEditorStore.setState((state) => {
        const at = indexOfStep(state.historySteps, id);
        if (at < 0 || state.history[at]) return state;
        const history = [...state.history];
        history[at] = adjustments;
        return { history };
      });
      if (pendingStep === id) {
        pendingStep = null;
        showHistoryEntry(indexOfStep(useEditorStore.getState().historySteps, id));
      }
    })
    .catch(() => {
      if (historyPath !== path) return;
      if (pendingStep === id) pendingStep = null;
      syncPersistedHistory(path, id);
    })
    .finally(() => loadingSteps.delete(key));
};

export const prefetchHistoryEntry = (index: number) => loadHistoryEntry(index);

const syncedHistory = (state: EditorState, steps: PersistedHistoryStep[], failedId: string): StoredHistory => {
  const live = new Set(steps.map((step) => step.id));
  live.delete(failedId);
  const first = indexOfStep(state.historySteps, steps[0]?.id ?? null);
  const originMoved = first < 0 || state.historySteps[first - 1]?.id !== ORIGIN_STEP;
  const synced: StoredHistory = { history: [], historyLabels: [], historySteps: [], historyIndex: 0 };
  state.historySteps.forEach((step, i) => {
    if (i === first && originMoved) {
      synced.history.push(null);
      synced.historyLabels.push('');
      synced.historySteps.push({ id: ORIGIN_STEP });
    }
    const isCurrent = i === state.historyIndex;
    const isLive =
      !step.id || live.has(step.id) || (step.id === ORIGIN_STEP && !originMoved && failedId !== ORIGIN_STEP);
    const isCached = !!state.history[i] && !(first >= 0 && i < first);
    if (!isCurrent && !isLive && !isCached) return;
    if (isCurrent) synced.historyIndex = synced.history.length;
    synced.history.push(state.history[i]);
    synced.historyLabels.push(state.historyLabels[i]);
    synced.historySteps.push(step);
  });
  return synced;
};

const syncPersistedHistory = (path: string, failedId: string) =>
  invoke<PersistedHistoryStep[]>(Invokes.HistoryList, { path })
    .catch((): PersistedHistoryStep[] => [])
    .then((steps) => {
      if (historyPath !== path) return;
      useEditorStore.setState((state) => syncedHistory(state, steps, failedId));
      if (indexOfStep(useEditorStore.getState().historySteps, pendingStep) < 0) pendingStep = null;
    });

const showHistoryEntry = (index: number) => {
  const { history, historySteps, historyIndex } = useEditorStore.getState();
  if (index < 0 || index >= history.length) return;
  const entry = history[index];
  if (!entry) {
    pendingStep = historySteps[index].id ?? null;
    loadHistoryEntry(index);
    return;
  }
  pendingStep = null;
  const undoneAt = Date.now();
  useEditorStore.setState({
    historyIndex: index,
    adjustments: entry,
    adjustmentLoadContext: markExplicitEdit(useEditorStore.getState().adjustmentLoadContext),
    historySteps: historySteps.map((step, i) => (i > index && i <= historyIndex ? { ...step, undoneAt } : step)),
  });
  scheduleAdjustmentPersistence(useEditorStore.getState());
  loadHistoryEntry(index - 1);
  loadHistoryEntry(index + 1);
};

const historyTarget = ({ historySteps, historyIndex }: EditorState) => {
  const pending = indexOfStep(historySteps, pendingStep);
  return pending >= 0 ? pending : historyIndex;
};

export const historyTimeline = (state: EditorState) => {
  const { historySteps: steps } = state;
  const target = historyTarget(state);
  return {
    current: target > 0 ? (steps[target].time ?? 0) : null,
    next: target < state.history.length - 1 ? (steps[target + 1].undoneAt ?? 0) : null,
    newest: steps[steps.length - 1]?.time ?? 0,
  };
};

const seedPersistedHistory = (path: string, base: Adjustments) => {
  const generation = historyGeneration;
  invoke<PersistedHistoryStep[]>(Invokes.HistoryList, { path })
    .then((steps) => {
      if (generation !== historyGeneration || steps.length === 0) return;
      useEditorStore.setState((state) => {
        if (state.history[0] !== base) return state;
        const history = [...steps.map(() => null), ...state.history];
        const historyLabels = ['', ...steps.map(persistedLabel), ...state.historyLabels.slice(1)];
        const historySteps = [{ id: ORIGIN_STEP }, ...steps.map(persistedStep), ...state.historySteps.slice(1)];
        const overflow = Math.max(0, history.length - MAX_HISTORY);
        return {
          history: history.slice(overflow),
          historyLabels: historyLabels.slice(overflow),
          historySteps: historySteps.slice(overflow),
          historyIndex: state.historyIndex + steps.length - overflow,
        };
      });
    })
    .catch((err) => console.error('Failed to load edit history:', err));
};

export const debouncedSetHistory = { flush: flushPendingHistory };

const historyRecords = new WeakMap<Adjustments, HistoryRecord>();

export const markHistoryRecord = (adjustments: Adjustments, record: HistoryRecord) =>
  historyRecords.set(adjustments, record);

export const takeHistoryRecord = (adjustments: Adjustments) => {
  const record = historyRecords.get(adjustments);
  historyRecords.delete(adjustments);
  return record;
};

export const clearPersistedHistory = (path: string) => {
  flushPendingHistory();
  return flushPendingSave(path)
    .then(() => invoke(Invokes.HistoryClear, { path }))
    .then(() => {
      const { selectedImage, adjustments } = useEditorStore.getState();
      if (selectedImage?.path !== path) return;
      startHistory();
      useEditorStore.setState(freshHistory(adjustments));
    })
    .catch((err) => toast.error(i18n.t('editor.history.clearFailed', { err: String(err) })));
};

export const debouncedSave = {
  flush() {
    const path = useEditorStore.getState().selectedImage?.path;
    if (path) return flushPendingSave(path).catch((err) => toast.error(`Failed to save changes: ${err}`));
  },
};

type CanvasToolState = Pick<
  EditorState,
  'isWbPickerActive' | 'isRelightPickerActive' | 'activeCenterMarker' | 'mixerPickerProperty' | 'keyPickerMaskId'
>;

export const canvasToolState = (activeTool: Partial<CanvasToolState> = {}): CanvasToolState => ({
  isWbPickerActive: false,
  isRelightPickerActive: false,
  activeCenterMarker: null,
  mixerPickerProperty: null,
  keyPickerMaskId: null,
  ...activeTool,
});

const cloneSession = ({ suspendedHistory, ...session }: AdjustmentSessionSnapshot): AdjustmentSessionSnapshot => ({
  ...structuredClone(session),
  suspendedHistory: suspendedHistory ? { ...suspendedHistory, value: structuredClone(suspendedHistory.value) } : null,
});

const emptyAdjustments = () => structuredClone(INITIAL_ADJUSTMENTS);
const LOAD_GENERATION_KEY = '__rapidrawEditorLoadGeneration';
type GenerationContext = AdjustmentLoadContext & { [LOAD_GENERATION_KEY]?: number };
let nextReloadId = 0;

const contextGeneration = (context: AdjustmentLoadContext): number | undefined =>
  (context as GenerationContext)[LOAD_GENERATION_KEY];

// Marking dirty clones the context, so an already-dirty load keeps its object during slider drags.
const markExplicitEdit = (context: AdjustmentLoadContext | null): AdjustmentLoadContext | null =>
  context?.reconciled && !context.dirty ? markAdjustmentLoadDirty(context) : context;

// Like upstream, nothing is written while a slider drag is in progress; the settled value is saved when it ends.
const scheduleAdjustmentPersistence = (state: EditorState) => {
  if (!state.selectedImage?.isReady || state.isSliderDragging) return;
  const persisted = persistenceSource(state.adjustmentLoadContext, state.adjustments);
  if (persisted === undefined) return;
  const history = takeHistoryRecord(state.adjustments);
  if (history) scheduleSave(state.selectedImage.path, persisted, history);
  else scheduleSave(state.selectedImage.path, persisted);
};

const CROP_GEOMETRY_KEY_SET = new Set<string>(CROP_GEOMETRY_KEYS);

/**
 * Edits made while the image was still loading survive its authoritative baseline, as they did before camera
 * defaults existed. Crop geometry is never carried over: it was expressed against the provisional framing.
 */
const carryLoadingEdits = (
  provisional: Adjustments | null | undefined,
  current: Adjustments,
  reconciled: Adjustments,
): Adjustments | null => {
  if (!provisional || current === provisional) return null;
  const carried: Record<string, unknown> = {};
  for (const key of Object.keys(current)) {
    if (CROP_GEOMETRY_KEY_SET.has(key) || structurallyEqual(current[key], provisional[key])) continue;
    carried[key] = structuredClone(current[key]);
  }
  return Object.keys(carried).length > 0 ? ({ ...reconciled, ...carried } as Adjustments) : null;
};

const reseedCropSession = (state: EditorState, path: string | null, adjustments: Adjustments) =>
  state.cropSessionSnapshot ? { cropSessionSnapshot: { path, geometry: pickCropGeometry(adjustments) } } : {};

const freezeGraph = <T>(value: T): T => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach((entry) => freezeGraph(entry));
    Object.freeze(value);
  }
  return value;
};

export const useEditorStore = create<EditorState>((set, get) => ({
  selectedImage: null,
  adjustments: emptyAdjustments(),
  adjustmentLoadContext: null,
  adjustmentLoadGeneration: 0,
  adjustmentSessionGeneration: 0,
  adjustmentReloadSnapshot: null,
  previewOverride: null,
  history: [],
  historySteps: [],
  historyLabels: [],
  historyIndex: -1,

  finalPreviewUrl: null,
  uncroppedAdjustedPreviewUrl: null,
  showOriginal: false,
  compareView: 'off',
  splitPosition: 0.5,
  originalPreview: null,
  histogram: null,
  waveform: null,
  isWaveformVisible: false,
  scopeWhite: 1,
  displayRevision: 0,
  activeWaveformChannel: 'luma',
  waveformHeight: 220,

  isSliderDragging: false,
  speedEditTarget: null,
  isSpeedEditActive: false,
  interactivePatch: null,
  activeMaskContainerId: null,
  activeMaskId: null,
  activeAiPatchContainerId: null,
  activeAiSubMaskId: null,

  zoom: 1,
  displaySize: { width: 0, height: 0 },
  baseRenderSize: { width: 0, height: 0, offsetX: 0, offsetY: 0, containerWidth: 0, containerHeight: 0 },
  originalSize: { width: 0, height: 0 },

  isRotationActive: false,
  overlayMode: 'thirds',
  overlayRotation: 0,
  isStraightenActive: false,
  isAutoStraightening: false,
  isWbPickerActive: false,
  isRelightPickerActive: false,
  activeRelightLightId: null,
  activeCenterMarker: null,
  mixerPickerProperty: null,
  keyPickerMaskId: null,
  isGuidedPerspectiveActive: false,
  liveRotation: null,
  cropSessionSnapshot: null,

  copiedSectionAdjustments: null,
  copiedMask: null,
  brushSettings: { size: 100, feather: 50, tool: ToolType.Brush },
  copiedAdjustments: null,
  copiedAdjustmentsDefaults: null,
  imageDefaults: null,

  isGeneratingAiMask: false,
  isAIConnectorConnected: false,
  isGeneratingAi: false,
  aiDenoiseProgress: {},
  aiUpscaleProgress: {},
  aiShakeReductionProgress: {},
  isMaskControlHovered: false,
  isMaskOverlayHidden: false,
  isMaskShapeDragging: false,
  wgpuPhase: 'hidden',
  patchesSentToBackend: new Map<string, unknown>(),
  shownBoxes: {},

  setEditor: (updater) => {
    const wasSliderDragging = get().isSliderDragging;
    set((state) => (typeof updater === 'function' ? updater(state) : updater));
    if (wasSliderDragging && !get().isSliderDragging) scheduleAdjustmentPersistence(get());
  },

  pushHistory: (newAdj, label) => {
    pendingStep = null;
    set((state) => {
      const previous = state.history[state.historyIndex];
      const newHistory = state.history.slice(0, state.historyIndex + 1);
      const newLabels = state.historyLabels.slice(0, state.historyIndex + 1);
      const newSteps = state.historySteps.slice(0, state.historyIndex + 1);
      newLabels.push(label || (previous ? describeHistoryChange(previous, newAdj) : ''));
      newHistory.push(newAdj);
      newSteps.push({ time: Date.now() });
      if (newHistory.length > MAX_HISTORY) {
        newHistory.shift();
        newLabels.shift();
        newSteps.shift();
      }
      return {
        history: newHistory,
        historyLabels: newLabels,
        historySteps: newSteps,
        historyIndex: newHistory.length - 1,
      };
    });
  },

  beginAdjustmentLoad: (adjustments, context) => {
    const state = get();
    if (!state.selectedImage || state.selectedImage.isReady) return;
    cancelPendingHistory();
    startHistory();
    historyPath = state.selectedImage.path;
    const nextAdjustments = structuredClone(adjustments);
    const generation = state.adjustmentLoadGeneration + 1;
    const nextContext: GenerationContext = {
      ...structuredClone(context),
      dirty: false,
      reconciled: false,
      sourceKind: null,
      [LOAD_GENERATION_KEY]: generation,
    };
    set({
      adjustments: nextAdjustments,
      adjustmentLoadContext: nextContext,
      adjustmentLoadGeneration: generation,
      history: [nextAdjustments],
      historySteps: [{}],
      historyLabels: [''],
      historyIndex: 0,
    });
  },

  completeAdjustmentLoad: (adjustments, context, selectedImage, dimensions) => {
    const current = get();
    const currentImage = current.selectedImage;
    if (
      currentImage?.path !== selectedImage.path ||
      currentImage.isReady ||
      !context.reconciled ||
      context.sourceKind === null ||
      contextGeneration(context) !== current.adjustmentLoadGeneration
    ) {
      return false;
    }

    cancelPendingHistory();
    const nextAdjustments = structuredClone(adjustments);
    let completed = false;
    let carriedEdits = false;
    let seedHistory = false;
    set((state) => {
      if (
        state.selectedImage?.path !== selectedImage.path ||
        state.selectedImage.isReady ||
        contextGeneration(context) !== state.adjustmentLoadGeneration
      ) {
        return {};
      }
      completed = true;
      const carried = carryLoadingEdits(state.history[0], state.adjustments, nextAdjustments);
      carriedEdits = carried !== null;
      const nextContext = { ...structuredClone(context), dirty: carriedEdits };
      const finalAdjustments = carried ?? nextAdjustments;
      const restored = carried ? null : restoreStoredHistory(selectedImage.path, nextAdjustments);
      seedHistory = !restored;
      // Display placeholders stay visible until the first render of the reconciled state replaces them.
      return {
        adjustments: finalAdjustments,
        adjustmentLoadContext: nextContext,
        adjustmentLoadGeneration: state.adjustmentLoadGeneration + 1,
        adjustmentReloadSnapshot: null,
        history: carried ? [nextAdjustments, carried] : [nextAdjustments],
        historySteps: carried ? [{}, { time: Date.now() }] : [{}],
        historyLabels: carried ? ['', describeHistoryChange(nextAdjustments, carried)] : [''],
        historyIndex: carried ? 1 : 0,
        ...restored,
        originalSize: structuredClone(dimensions.originalSize),
        selectedImage: {
          ...state.selectedImage,
          ...structuredClone(selectedImage),
          isReady: true,
          sourceKind: nextContext.sourceKind,
        },
        ...reseedCropSession(state, selectedImage.path, finalAdjustments),
      };
    });
    if (seedHistory) seedPersistedHistory(selectedImage.path, nextAdjustments);
    if (carriedEdits) scheduleAdjustmentPersistence(get());
    return completed;
  },

  applyExplicitAdjustments: (value, options = {}) => {
    const state = get();
    if (value === state.adjustments) return;
    const { label } = options;
    if (label) flushPendingHistory();
    const sessionGeneration = state.adjustmentSessionGeneration;
    set((current) => ({
      adjustments: value,
      adjustmentLoadContext: markExplicitEdit(current.adjustmentLoadContext),
      ...(current.showOriginal ? { showOriginal: false, previewOverride: null } : {}),
    }));
    scheduleAdjustmentPersistence(get());
    scheduleHistory(value, (entry) => {
      const active = useEditorStore.getState();
      if (active.adjustmentSessionGeneration === sessionGeneration) active.pushHistory(entry, label);
    });
    if (label) flushPendingHistory();
  },

  applyAsyncAdjustments: (path, update) => {
    const state = get();
    if (state.selectedImage?.path !== path) return;
    const next = update(state.adjustments);
    if (next === state.adjustments) return;
    // A result that changes persisted content is saved like an edit; a pure refresh only re-renders.
    const changesContent = !structurallyEqual(next, state.adjustments);
    set((current) => ({
      adjustments: next,
      ...(changesContent ? { adjustmentLoadContext: markExplicitEdit(current.adjustmentLoadContext) } : {}),
    }));
    if (changesContent) scheduleAdjustmentPersistence(get());
  },

  beginAdjustmentReload: (path, providedHistory) => {
    const state = get();
    if (state.selectedImage?.path !== path || !state.selectedImage.isReady || state.adjustmentReloadSnapshot !== null) {
      if (state.adjustmentReloadSnapshot) return cloneSession(state.adjustmentReloadSnapshot);
      return {
        adjustmentLoadContext: structuredClone(state.adjustmentLoadContext),
        adjustmentLoadGeneration: state.adjustmentLoadGeneration,
        adjustmentSessionGeneration: state.adjustmentSessionGeneration,
        adjustments: structuredClone(state.adjustments),
        history: structuredClone(state.history),
        historySteps: structuredClone(state.historySteps),
        historyLabels: [...state.historyLabels],
        historyIndex: state.historyIndex,
        reloadId: 0,
        selectedImage: structuredClone(state.selectedImage),
        suspendedHistory: null,
      };
    }

    const currentHistory = suspendPendingHistory();
    const suspendedHistory =
      currentHistory && (!providedHistory || currentHistory.generation >= providedHistory.generation)
        ? currentHistory
        : (providedHistory ?? null);
    const snapshot: AdjustmentSessionSnapshot = freezeGraph({
      adjustmentLoadContext: structuredClone(state.adjustmentLoadContext),
      adjustmentLoadGeneration: state.adjustmentLoadGeneration,
      adjustmentSessionGeneration: state.adjustmentSessionGeneration,
      adjustments: structuredClone(state.adjustments),
      history: structuredClone(state.history),
      historySteps: structuredClone(state.historySteps),
      historyLabels: [...state.historyLabels],
      historyIndex: state.historyIndex,
      reloadId: ++nextReloadId,
      selectedImage: structuredClone(state.selectedImage),
      suspendedHistory,
    });

    startHistory();
    set({
      adjustmentLoadContext: null,
      adjustmentLoadGeneration: state.adjustmentLoadGeneration + 1,
      adjustmentSessionGeneration: state.adjustmentSessionGeneration + 1,
      adjustmentReloadSnapshot: snapshot,
      history: [],
      historySteps: [],
      historyLabels: [],
      historyIndex: -1,
      selectedImage: {
        ...state.selectedImage,
        isReady: false,
        sourceKind: null,
      },
    });
    return cloneSession(snapshot);
  },

  beginImageSelection: (selectedImage, provisionalAdjustments) => {
    cancelPendingHistory();
    startHistory();
    historyPath = null;
    set((state) => ({
      adjustments: provisionalAdjustments ? structuredClone(provisionalAdjustments) : emptyAdjustments(),
      adjustmentLoadContext: null,
      adjustmentLoadGeneration: state.adjustmentLoadGeneration + 1,
      adjustmentSessionGeneration: state.adjustmentSessionGeneration + 1,
      adjustmentReloadSnapshot: null,
      history: [],
      historySteps: [],
      historyLabels: [],
      historyIndex: -1,
      selectedImage: {
        ...structuredClone(selectedImage),
        isReady: false,
        sourceKind: null,
      },
    }));
  },

  restoreAdjustmentSession: (snapshot) => {
    const state = get();
    const activeSnapshot = state.adjustmentReloadSnapshot;
    if (!activeSnapshot || activeSnapshot.reloadId !== snapshot.reloadId) return;
    const restoredSessionGeneration =
      Math.max(state.adjustmentSessionGeneration, activeSnapshot.adjustmentSessionGeneration) + 1;
    const restoredAdjustments = structuredClone(activeSnapshot.adjustments);
    set({
      adjustmentLoadContext: structuredClone(activeSnapshot.adjustmentLoadContext),
      adjustmentLoadGeneration: Math.max(state.adjustmentLoadGeneration, activeSnapshot.adjustmentLoadGeneration) + 1,
      adjustmentSessionGeneration: restoredSessionGeneration,
      adjustmentReloadSnapshot: null,
      adjustments: restoredAdjustments,
      history: structuredClone(activeSnapshot.history),
      historySteps: structuredClone(activeSnapshot.historySteps),
      historyLabels: [...activeSnapshot.historyLabels],
      historyIndex: activeSnapshot.historyIndex,
      selectedImage: structuredClone(activeSnapshot.selectedImage),
      ...reseedCropSession(state, activeSnapshot.selectedImage?.path ?? null, restoredAdjustments),
    });
    restorePendingHistory(activeSnapshot.suspendedHistory, (entry) => {
      const active = useEditorStore.getState();
      if (active.adjustmentSessionGeneration === restoredSessionGeneration) active.pushHistory(entry);
    });
  },

  clearEditorSession: () => {
    cancelPendingHistory();
    startHistory();
    historyPath = null;
    set((state) => ({
      selectedImage: null,
      adjustments: emptyAdjustments(),
      adjustmentLoadContext: null,
      adjustmentLoadGeneration: state.adjustmentLoadGeneration + 1,
      adjustmentSessionGeneration: state.adjustmentSessionGeneration + 1,
      adjustmentReloadSnapshot: null,
      history: [],
      historySteps: [],
      historyLabels: [],
      historyIndex: -1,
      previewOverride: null,
      finalPreviewUrl: null,
      uncroppedAdjustedPreviewUrl: null,
      interactivePatch: null,
      histogram: null,
      waveform: null,
      activeMaskContainerId: null,
      activeMaskId: null,
      activeAiPatchContainerId: null,
      activeAiSubMaskId: null,
      ...canvasToolState(),
      activeRelightLightId: null,
      patchesSentToBackend: new Map<string, unknown>(),
    }));
  },

  // Undo, redo, and history navigation are explicit user actions: a reconciled load becomes dirty, and the
  // pending slider snapshot is committed first so it stays reachable through redo.
  undo: () => {
    debouncedSetHistory.flush();
    showHistoryEntry(historyTarget(get()) - 1);
  },

  redo: () => {
    debouncedSetHistory.flush();
    showHistoryEntry(historyTarget(get()) + 1);
  },

  showVideoFrame: (frame, initialState, path) => {
    cancelPendingHistory();
    startHistory();
    historyPath = path;
    const restored = path ? restoreStoredHistory(path, initialState) : null;
    set((state) => ({
      ...frame,
      ...(restored ?? freshHistory(initialState)),
      adjustmentLoadContext: null,
      adjustmentLoadGeneration: state.adjustmentLoadGeneration + 1,
      adjustmentSessionGeneration: state.adjustmentSessionGeneration + 1,
      adjustmentReloadSnapshot: null,
      adjustments: initialState,
      ...reseedCropSession(state, frame.selectedImage?.path ?? null, initialState),
    }));
  },

  stashHistory: () => {
    debouncedSetHistory.flush();
    startHistory();
    if (!historyPath) return;
    const { history, historyLabels, historySteps, historyIndex } = get();
    storedHistories.delete(historyPath);
    if (history.length > 1) {
      storedHistories.set(historyPath, { history, historyLabels, historySteps, historyIndex });
      if (storedHistories.size > MAX_STORED_HISTORIES) {
        storedHistories.delete(storedHistories.keys().next().value!);
      }
    }
    historyPath = null;
  },

  goToHistoryIndex: (index) => {
    debouncedSetHistory.flush();
    showHistoryEntry(index);
  },
}));

useEditorStore.subscribe((state, previous) => {
  if (state.adjustments !== previous.adjustments) pendingStep = null;
});

export const canvasToolActive = (state: EditorState) =>
  state.isWbPickerActive ||
  state.isRelightPickerActive ||
  state.activeCenterMarker !== null ||
  state.mixerPickerProperty !== null ||
  state.keyPickerMaskId !== null ||
  state.isStraightenActive;

export const cancelCanvasTool = (): boolean => {
  const state = useEditorStore.getState();
  const isActive = canvasToolActive(state);
  if (isActive) state.setEditor({ ...canvasToolState(), isStraightenActive: false });
  return isActive;
};
