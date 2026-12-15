import type { ImageTabSummary } from '../image/types';
import type { VideoTabSummary } from '../video/types';

type MediaTab = ImageTabSummary | VideoTabSummary;

export function eligibleForBatch(tab: MediaTab) {
  return tab.hasScene && tab.status === 'ready' && tab.auditStatus === 'pass';
}

export function invalidateReview<T extends MediaTab>(tab: T): T {
  return {
    ...tab,
    auditStatus: 'unrun',
    status: tab.status === 'ready' ? 'in_progress' : tab.status,
  };
}

export function settingsChanged<T extends object>(before: T, after: T) {
  return (Object.keys(after) as (keyof T)[]).some(key => before[key] !== after[key]);
}
