export function exportJournal<T extends {item:{jobId:string}}>(directory: string, studio: 'video' | 'image'): {
  read(): T[];
  save(queue: T[]): void;
  worker: {command(id:string, command:'pause'|'resume'|'cancel'):void};
  monitor<R>(item:T['item'], update:(progress:Partial<T['item']>)=>void): Promise<R>;
};
