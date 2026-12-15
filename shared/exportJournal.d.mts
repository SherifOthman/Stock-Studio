export function exportJournal<T>(directory: string, studio: 'video' | 'image'): {
  read(): T[];
  save(queue: T[]): void;
};
