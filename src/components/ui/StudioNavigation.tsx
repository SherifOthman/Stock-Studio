import { useEffect, useState, useMemo } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Aperture, AudioLines, Box, Expand, FolderOpen, Image, Minimize, PenTool, Search, Star, X } from 'lucide-react';
import { useWorkspaceStore } from '../../video/useWorkspaceStore';
import { useStudioStore } from '../../store/useStudioStore';
import { useImageStudioStore } from '../../image/useImageStudioStore';
import { useVideoStudioStore } from '../../video/useVideoStudioStore';
import { defaultBridgeAdapter } from '../../adapters/bridgeAdapter';
import { defaultVideoBridgeAdapter } from '../../video/videoBridgeAdapter';
import { defaultImageBridgeAdapter } from '../../image/imageBridgeAdapter';

type Domain = 'svg'|'image'|'video';
type Project = {domain:Domain; id:string; name:string; time:number; thumbnail?:string};
const icons = {svg:PenTool, image:Image, video:AudioLines};
const starKey = 'vm.studio.favorites.v1';
const loadFavorites = ():string[] => {
  try {
    const value = JSON.parse(localStorage.getItem(starKey) || '[]');
    return Array.isArray(value) ? value.filter(v=>typeof v==='string') : [];
  } catch { return []; }
};

function Library() {
  const studio = useWorkspaceStore(s => s.activeWorkspace);
  function manage() {
    if (studio === 'svg') useStudioStore.getState().setGalleryOpen(true);
    else if (studio === 'image') useImageStudioStore.getState().setCatalogOpen(true);
    else useVideoStudioStore.getState().setCatalogOpen(true);
  }
  const svg = useStudioStore(s=>s.galleryProjects);
  const images = useImageStudioStore(s=>s.catalogEntries);
  const videos = useVideoStudioStore(s=>s.catalogEntries);
  const [query,setQuery] = useState('');
  const [stars,setStars] = useState(loadFavorites);
  const [scope,setScope] = useState<'recent'|'favorites'|Domain>('recent');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  useEffect(()=>{
    void Promise.allSettled([useVideoStudioStore.getState().fetchCatalog(),useImageStudioStore.getState().fetchCatalog()]);
  },[]);
  const list = useMemo(()=>{
    const rows:Project[] = svg.map(p=>({id:p.id,domain:'svg',name:p.name,time:p.updatedAt}));
    for(const domain of ['image','video'] as const) {
      for(const p of domain==='image'?images:videos) rows.push({id:p.id,domain,name:p.title,
        time:Date.parse(p.updatedAt||p.createdAt)||0,thumbnail:p.thumbnailUrl});
    }
    return rows.sort((a,b)=>b.time-a.time).filter(p=>
      (scope==='recent'||(scope==='favorites'?stars.includes(p.domain+'/'+p.id):p.domain===scope))&&
      p.name.toLowerCase().includes(query.trim().toLowerCase()));
  },[svg,images,videos,query,scope,stars]);
  async function open(p:Project) {
    setBusy(true);setError('');
    try {
      if(p.domain==='svg'){
        if(!await useStudioStore.getState().openProjectInTab(p.id,{activateInUi:true}))throw Error('Project unavailable');
      } else if(p.domain==='image') {
        await useImageStudioStore.getState().loadCatalogScene(p.id,{newTab:true});
        if(useImageStudioStore.getState().scene?.sceneId!==p.id)throw Error('Image could not be opened. Check the image connection.');
      } else {
        await useVideoStudioStore.getState().loadCatalogScene(p.id,true);
        if(useVideoStudioStore.getState().scene?.sceneId!==p.id)throw Error('Video could not be opened. Check the video connection.');
      }
      useWorkspaceStore.getState().setActiveWorkspace(p.domain);
      document.dispatchEvent(new Event('vm-library-close'));
    } catch(e){setError(String(e))} finally {setBusy(false)}
  }
  return <>
    <label className="vm-search"><Search size={16}/><input placeholder="Search all projects" aria-label="Search all projects" value={query} onChange={e=>setQuery(e.target.value)}/></label>
    <div className="vm-scopes">{(['recent','favorites','svg','image','video'] as const).map(v=>
      <button key={v} aria-pressed={scope===v} onClick={()=>setScope(v)}>{v==='svg'?'SVG':v}</button>)}</div>
    {error&&<p role="alert" className="text-amber-300">{error}</p>}
    <Dialog.Close className="vm-action" onClick={manage}>
      Manage {studio === 'svg' ? 'vector' : studio} projects
    </Dialog.Close>
    <div className="vm-projects">
      {!list.length&&<p className="p-4 text-slate-400">No matching projects</p>}
      {list.map(p=>{
        const key=p.domain+'/'+p.id, starred=stars.includes(key), Icon=icons[p.domain];
        return <div className="vm-row" key={key}>
          <button disabled={busy} onClick={()=>void open(p)} className="flex gap-3 items-center min-w-0 flex-1 text-left">
            <span className="vm-thumb">{p.thumbnail?<img src={p.thumbnail} loading="lazy" alt=""/>:<Icon size={18}/>}</span>
            <span className="min-w-0"><strong className="block truncate" title={p.name}>{p.name}</strong>
              <small>{p.domain.toUpperCase()} · {new Date(p.time).toLocaleDateString()}</small></span>
          </button>
          <button className="p-2" aria-label={'Favorite '+p.name} aria-pressed={starred} onClick={()=>{
            const next=starred?stars.filter(x=>x!==key):[...stars,key];setStars(next);
            try{localStorage.setItem(starKey,JSON.stringify(next))}catch{setError('Favorites are available for this session only.')}
          }}><Star size={16} fill={starred?'#fbbf24':'none'} color={starred?'#fbbf24':'#8494ac'}/></button>
        </div>
      })}
    </div>
  </>;
}

function Connections(){
  const svg=useStudioStore(s=>s.bridgeHealth);
  const video=useVideoStudioStore(s=>s.bridgeHealth);
  const image=useImageStudioStore(s=>s.bridgeHealth);
  const videoConnected=useVideoStudioStore(s=>s.bridgeStatus==='connected');
  const imageConnected=useImageStudioStore(s=>s.bridgeStatus==='connected');
  const svgConnected=useStudioStore(s=>s.bridgeStatus==='connected');
  const [hub,setHub]=useState('Checking');
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    let disposed=false;
    async function check(){
      try{
        const res=await fetch('http://127.0.0.1:4100/health',{signal:AbortSignal.timeout(3000)});
        const data=await res.json();
        if(!disposed)setHub(res.ok&&data.ok?'Connected':'Unavailable');
      }catch{if(!disposed)setHub('Unreachable')}
    }
    void check();const timer=setInterval(check,7000);
    return ()=>{disposed=true;clearInterval(timer)};
  },[refresh]);
  return <div className="space-y-3 text-sm">
    <div className="vm-row justify-between"><strong>Unified MCP · 4100</strong><span>{hub}</span></div>
    {([['SVG',4110,{...svg,wsConnected:svgConnected}],['Image',4130,{...image,wsConnected:imageConnected}],['Video',4120,{...video,wsConnected:videoConnected}]] as const).map(([label,port,h])=>
      <div className="vm-row justify-between" key={label}>
        <div><strong>{label} · {port}</strong><small className="block">Last call · {h.lastMcpRequestAt?new Date(h.lastMcpRequestAt).toLocaleTimeString():'None'}</small></div>
        <span className={h.wsConnected?'text-teal-300':'text-amber-300'}>{h.wsConnected?'Connected':'Offline'}</span>
      </div>)}
    <p className="text-slate-400">The model is selected in your chat client. MCP does not confirm its identity. Open the studio activity log for individual calls.</p>
    <button className="vm-action" onClick={()=>{
      if(!svgConnected)defaultBridgeAdapter.ensureConnectedNow();
      if(!videoConnected)defaultVideoBridgeAdapter.startAutoConnect();
      if(!imageConnected)void defaultImageBridgeAdapter.connect({retry:true}).catch(()=>{});
      setRefresh(x=>x+1);
    }}>Reconnect offline studios</button>
  </div>
}

export function StudioNavigation(){
  const [panel,setPanel]=useState<'projects'|'connections'|null>(null);
  const [focus,setFocus]=useState(false);
  useEffect(()=>{
    const close=()=>setPanel(null);
    const key=(e:KeyboardEvent)=>{
      if(e.key==='Escape'&&!document.querySelector('[role="dialog"]'))setFocus(false);
    };
    document.addEventListener('keydown',key);
    document.addEventListener('vm-library-close',close);
    return ()=>{document.removeEventListener('keydown',key);document.removeEventListener('vm-library-close',close)};
  },[]);
  useEffect(()=>{
    document.body.classList.toggle('vm-focus',focus);
    return ()=>document.body.classList.remove('vm-focus');
  },[focus]);
  return <>
    <span className="vm-wordmark">VectorMotion</span>
    <button className="vm-control" title="Project library" aria-label="Project library" onClick={()=>setPanel('projects')}><FolderOpen size={16}/><span>Projects</span></button>
    <button className="vm-control" aria-label="AI connections" title="AI connections" onClick={()=>setPanel('connections')}><Aperture size={16}/><span>AI</span></button>
    <button className="vm-control vm-focus-btn" aria-label={focus?'Exit focus':'Focus canvas'} title={focus?'Exit focus (Esc)':'Focus canvas'} onClick={()=>setFocus(!focus)}>{focus?<Minimize size={16}/>:<Expand size={16}/>}</button>
    <Dialog.Root open={panel!==null} onOpenChange={open=>{if(!open)setPanel(null)}}>
      <Dialog.Portal><Dialog.Overlay className="fixed inset-0 bg-black/50 z-[145]"/>
        <Dialog.Content className="vm-panel">
          <div className="flex items-center gap-3"><Box size={20} className="text-sky-300"/>
            <Dialog.Title className="text-lg font-semibold grow">{panel==='projects'?'Projects':'AI connections'}</Dialog.Title>
            <Dialog.Close aria-label="Close panel" className="vm-control"><X size={17}/></Dialog.Close>
          </div>
          <Dialog.Description className="text-xs text-slate-400">{panel==='projects'?'Open saved work from any studio. Stars are saved in this browser.':'Local server and editor connections'}</Dialog.Description>
          {panel==='projects'?<Library/>:<Connections/>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>
}
