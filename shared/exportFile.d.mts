export function stageExport(destination: string): {
  path: string;
  publish(): void;
  discard(): Promise<void>;
};
