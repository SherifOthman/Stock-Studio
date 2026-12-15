export interface RenderSlotOptions {
  priority?: 'normal' | 'fast-lane';
}

export interface YieldableRenderSlot {
  release: () => void;
  hasFastLanePending: () => boolean;
  yieldIfFastLanePending: () => Promise<void>;
  onFastLanePending: (listener: () => void) => () => void;
}

export const mode: 'performance' | 'stable';
export function browserOptions(engine: string): {headless: boolean; chromiumSandbox: boolean; args: string[]};
export function acquireYieldableRenderSlot(studio: string, engine: string, cancelled?: () => boolean, port?: number): Promise<YieldableRenderSlot>;
export function acquireRenderSlot(studio: string, engine: string, cancelled?: () => boolean, port?: number, options?: RenderSlotOptions): Promise<() => void>;
export function withRenderSlot<T>(studio: string, engine: string, launch: () => Promise<T>, cancelled?: () => boolean, options?: RenderSlotOptions): Promise<T>;
