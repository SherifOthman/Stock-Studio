export const mode: 'performance' | 'stable';
export function browserOptions(engine: string): {headless: boolean; chromiumSandbox: boolean; args: string[]};
export function acquireRenderSlot(studio: string, engine: string, cancelled?: () => boolean, port?: number): Promise<() => void>;
export function withRenderSlot<T>(studio: string, engine: string, launch: () => Promise<T>, cancelled?: () => boolean): Promise<T>;
