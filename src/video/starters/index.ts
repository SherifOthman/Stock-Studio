import type { VideoStarterMeta } from '../sdk/types';
import {
  VIDEO_STARTER_SCENES as RAW_STARTERS,
  getVideoStarterById as rawGetVideoStarterById,
} from './startersData.mjs';

export const VIDEO_STARTER_SCENES: VideoStarterMeta[] = RAW_STARTERS as VideoStarterMeta[];

export function getVideoStarterById(id: string): VideoStarterMeta | undefined {
  return rawGetVideoStarterById(id) as VideoStarterMeta | undefined;
}
