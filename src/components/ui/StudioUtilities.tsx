import { useId, type ReactNode } from 'react';
import { FolderCog, ShieldCheck } from 'lucide-react';

export function StudioUtilities({children}:{children:ReactNode}) {
  const id=useId();
  return <>
    <button type="button" popoverTarget={id} className="vm-control" title="Folders, backup and alerts" aria-label="Folders, backup and alerts"><FolderCog size={18}/></button>
    <div id={id} popover="auto" className="vm-utilities">{children}</div>
  </>;
}

export function ExportCheck({width,height,frames=1,status,connected}:{
  width:number;height:number;frames?:number;status:string;connected:boolean;
}) {
  const size=(width*height*4/1048576).toFixed(1);
  const label=!connected?'Local renderer unavailable or project out of sync':status==='pass'?'Technical checks passed':
    status==='fail'?'Failed checks · fix before delivery':status==='warn'?'Review audit warnings':'Run the audit before delivery';
  return <div className="rounded-lg border border-slate-700 bg-slate-950/40 px-3 py-2 text-xs">
    <div className={'flex items-center gap-2 '+(connected&&status==='pass'?'text-teal-300':'text-amber-300')}>
      <ShieldCheck size={15}/>{label}
    </div>
    <p className="mt-1 text-slate-400">{frames>1?frames+' frames · ':''}{size} MiB per raw frame · Additional memory required for effects</p>
  </div>
}
