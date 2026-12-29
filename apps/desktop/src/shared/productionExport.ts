import type { StudioTimeline, StudioTimelineOutput } from '@bike4mind/common';

/**
 * The bridge between main and the hidden window that renders a local export (preload/productionExport.ts). The window
 * names sources by file id only; main maps each id to a file it located itself.
 */

export interface ProductionExportSource {
  kind: 'video' | 'image' | 'audio';
  mimeType: string;
  /** Bytes. */
  size: number;
}

export interface ProductionExportJob {
  timeline: StudioTimeline;
  output: StudioTimelineOutput;
  /** Keyed by file id; every media clip on an enabled track has one. */
  sources: Record<string, ProductionExportSource>;
}

export interface ProductionExportBridge {
  job(): Promise<ProductionExportJob>;
  /** Bytes [start, end) of a source. */
  read(fileId: string, start: number, end: number): Promise<Uint8Array<ArrayBuffer>>;
  /** Writes part of the MP4 at a byte offset. */
  write(position: number, data: Uint8Array): Promise<void>;
  /** 0..1. */
  progress(fraction: number): Promise<void>;
  /** Ends the job: with no message the MP4 is complete, else why it failed, worded for the user. */
  finish(failure?: string): Promise<void>;
}

/** The most one `read` or `write` may carry, so neither side holds a whole video. */
export const PRODUCTION_EXPORT_MAX_TRANSFER_BYTES = 16 * 1024 * 1024;
