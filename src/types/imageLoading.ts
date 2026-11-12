import type { ImageFlag } from './library';
import type { Adjustments } from '../utils/adjustments';
import type { WhiteBalance } from '../utils/whiteBalance';

export const IMAGE_SOURCE_KINDS = {
  DevelopedRaw: 'developed_raw',
  EmbeddedPreview: 'embedded_preview',
  NonRaw: 'non_raw',
} as const;

export type ImageSourceKind = (typeof IMAGE_SOURCE_KINDS)[keyof typeof IMAGE_SOURCE_KINDS];
export type PersistedAdjustments = Partial<Adjustments> | null;

export interface CameraPixelCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CameraDefaults {
  crop: CameraPixelCrop | null;
  aspectRatio: number | null;
  canvasWidth: number | null;
  canvasHeight: number | null;
}

interface PersistedImageMetadata {
  version: number;
  rating: number;
  flag?: ImageFlag | null;
  adjustments: PersistedAdjustments;
  tags: string[] | null;
  exif?: Record<string, string> | null;
}

export interface LoadMetadataResult extends PersistedImageMetadata {
  cameraDefaults: CameraDefaults;
  cameraDefaultsEligible?: boolean;
}

export interface LoadImageResult {
  width: number;
  height: number;
  metadata: PersistedImageMetadata;
  exif: Record<string, string>;
  is_raw: boolean;
  has_camera_match?: boolean;
  is_embedded_preview?: boolean;
  as_shot_white_balance: WhiteBalance;
  source_kind: ImageSourceKind;
}

export interface AdjustmentLoadContext {
  persistedAdjustments: PersistedAdjustments;
  noCameraBaseline: Adjustments;
  effectiveBaseline: Adjustments;
  injectedCrop: boolean;
  injectedAspectRatio: boolean;
  /** Oriented camera canvas the injected crop is expressed in, when load_metadata reported it. */
  cameraCanvas?: { width: number; height: number } | null;
  sourceKind: ImageSourceKind | null;
  reconciled: boolean;
  dirty: boolean;
}
