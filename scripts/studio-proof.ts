// Local, opt-in verification. Never load or modify the artist's catalog.
import path from 'node:path';
import fs from 'node:fs';
import { VideoSessionStore } from '../video-mcp-server/src/sessionState';
import { VideoStudioWebSocketBridge } from '../video-mcp-server/src/bridge';
import { VideoRenderPipeline } from '../video-mcp-server/src/renderPipeline';
import { ImageSessionStore } from '../image-mcp-server/src/sessionState';
import { ImageStudioWebSocketBridge } from '../image-mcp-server/src/bridge';
import { ImageRenderPipeline } from '../image-mcp-server/src/renderPipeline';

const scenes = {
  tides: `export function createScene({width:w,height:h}, vmVideo, tracker) {
    const sky = ['#07152d','#144569','#228fa1','#8fddd4','#ffe4ba'];
    return { engine:'2d-canvas', renderFrame(c, f) {
      const p=f.phase;
      const g=c.createLinearGradient(0,0,w,h);
      sky.forEach((color,i)=>g.addColorStop(i/4,color));
      c.fillStyle=g;c.fillRect(0,0,w,h);
      for(let i=0;i<46;i++){
        const t=i/45;
        c.beginPath();c.moveTo(0,h);
        for(let x=0;x<=180;x++){
          const u=x/180;
          const y=0.52+0.51*t-0.13*u+0.13*Math.sin(5*u+2.7*t+0.6*Math.sin(p))+
            0.095*Math.sin(8*u-3*t+p)+0.036*Math.cos(6*t+4*u-p);
          c.lineTo(w*u,h*y);
        }
        c.lineTo(w,h);c.closePath();
        c.fillStyle='rgba(3,22,51,0.073)';c.fill();
        c.lineWidth=h/1300;c.strokeStyle=i%6===0?'rgba(255,223,174,0.76)':'rgba(177,251,245,0.42)';c.stroke();
      }
    }};
  }`,
  glass: `export function createScene({width:w,height:h},vmVideo,tracker){
    return {engine:'2d-canvas',renderFrame(c,f){
      const g=c.createLinearGradient(0,h,w,0);
      ['#130d30','#372779','#a26bbc','#ffab87','#ffd99e'].forEach((v,i)=>g.addColorStop(i/4,v));
      c.fillStyle=g;c.fillRect(0,0,w,h);
      c.save();c.translate(w*0.8,h*0.58);c.rotate(-0.48);
      for(let i=0;i<32;i++){
        const r=h*(0.24+0.036*i),x=h*i*0.01;
        const glass=c.createLinearGradient(-r,0,r,0);
        ['#160c3899','#e4c2ff24','#fffbeebe','#ffd99e03','#45228280'].forEach((v,j)=>glass.addColorStop(j/4,v));
        c.beginPath();c.ellipse(x,0,r*0.74,r,0,0,Math.PI*2);c.strokeStyle=glass;
        c.lineWidth=h*0.034;c.stroke();
        c.lineWidth=h*0.001;c.strokeStyle='rgba(255,249,230,0.5)';c.stroke();
      }
      c.restore();
    }};
  }`,
  light: `export function createScene({width:w,height:h},vmVideo,tracker) {
    return {engine:'2d-canvas',renderFrame(c,f){
      c.clearRect(0,0,w,h);c.save();c.translate(w*0.5,h*0.5);c.globalCompositeOperation='lighter';
      for(const [a,x,y,k] of [[0,.44,.005,1],[0,.35,.03,.3],[.82,.12,.002,.6],[-.82,.12,.002,.6],[0,.12,.12,.65],[0,.035,.035,1]]){
        c.save();c.rotate(a);c.scale(x*w,y*h);
        const g=c.createRadialGradient(0,0,0,0,0,1);
        g.addColorStop(0,'rgba(255,255,247,'+k+')');g.addColorStop(.23,'rgba(110,209,255,'+k*.66+')');g.addColorStop(1,'rgba(20,88,255,0)');
        c.fillStyle=g;c.fillRect(-1,-1,2,2);c.restore();
      }c.restore();
    }};
  }`,
  plinth: `export function createScene(ctx,vmVideo,tracker){
    const T=vmVideo.THREE,scene=new T.Scene(),camera=new T.PerspectiveCamera(32,ctx.width/ctx.height,.1,60);
    camera.position.set(0,2.45,8);camera.lookAt(0,.88,0);scene.background=new T.Color(0xead4b9);
    function add(g,color,x,y,z,m=0){
      const mesh=new T.Mesh(tracker.track(g),tracker.track(new T.MeshStandardMaterial({color,roughness:.54,metalness:m})));
      mesh.position.set(x,y,z);scene.add(mesh);return mesh;
    }
    add(new T.BoxGeometry(40,.05,32),0xd5b598,0,-.025,0);
    add(new T.BoxGeometry(40,20,.2),0xb97556,0,6,-4);
    for(let i=0;i<4;i++)add(new T.TorusGeometry(3+i*.22,.095,12,96),0xefc8a2,1.9,.2,-3.7);
    for(let i=0;i<3;i++)add(new T.CylinderGeometry(1.75-i*.22,1.75-i*.22,.22,96),i===1?0xc49450:0xffedda,0,.11+i*.22,0,i===1?.6:0);
    const key=new T.PointLight(0xffdbaf,62);scene.add(key,new T.HemisphereLight(0xfff5eb,0x865649,1.35));
    return {engine:'3d-webgl',scene,camera,update(f){key.position.set(3*Math.cos(f.phase),4,1.5+Math.sin(f.phase));}};
  }`
};

async function proof() {
  const [name='tides',size='1080p',fps='30',source] = process.argv.slice(2);
  if (!Object.hasOwn(scenes,name)) throw Error('Choose tides, glass, light or plinth');
  const key=name as keyof typeof scenes;
  const root=fs.mkdtempSync(path.resolve('.tmp','proof-'+key+'-'));
  const started=Date.now();
  const scene={title:'VM2 '+key,engine:key==='plinth'?'3d-webgl' as const:'2d-canvas' as const,
    code:source ? fs.readFileSync(source,'utf8') : scenes[key]};
  fs.writeFileSync(path.join(root,'source.js'),scene.code);
  console.log('Proof',root,new Date().toISOString());
  let result;
  if (key==='glass'||key==='light') {
    const store=new ImageSessionStore({outputRoot:root,persist:false});
    const pipeline=new ImageRenderPipeline(store,new ImageStudioWebSocketBridge(store,4130));
    store.setScene({...scene,settings:{preset:'custom',width:6000,height:4000,backgroundMode:key==='light'?'transparent':'studio',format:key==='light'?'png':'jpg'}});
    result=await pipeline.enqueueFinalExport({outputDir:root}).promise;
  } else {
    const store=new VideoSessionStore({overrideRoot:root,persist:false});
    const pipeline=new VideoRenderPipeline(store,new VideoStudioWebSocketBridge(store,4120));
    store.setScene({...scene,saveToCatalogDraft:false});
    store.updateSettings({resolution:size==='4k'?'4k':'1080p',fps:fps==='60'?60:30,durationSec:5,backgroundMode:'studio',loopMode:'seamless'});
    result=await pipeline.renderFinal({outputDirOverride:root});
  }
  fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({result,elapsedMs:Date.now()-started},null,2));
  console.log(result.ok, result.error ?? '', Date.now()-started);
  if(!result.ok)process.exitCode=1;
}
proof().catch(e=>{console.error(e);process.exitCode=1});

