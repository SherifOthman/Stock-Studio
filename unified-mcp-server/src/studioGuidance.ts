import type { StudioDomain } from './hubClient.js';

export const workflow = {
  svg: ['list_document_tabs','create_document_tab','batch_upsert_layers','run_stock_audit','audit_seams','request_visual_inspection','export_clean_svg'],
  image: ['list_image_tabs','get_image_sdk_docs','create_image_tab','create_or_update_image_scene','audit_image_scene','request_image_inspection','render_final_image'],
  video: ['list_video_tabs','get_video_sdk_docs','create_video_tab','create_or_update_scene','audit_video_scene','request_video_inspection','render_final_video'],
} satisfies Record<StudioDomain,string[]>;

export const examples = {
  '2d-canvas': `export function createScene(ctx, vmVideo, tracker) {
    const {width:w,height:h}=ctx;
    return {engine:'2d-canvas',renderFrame(c,frame){
      c.clearRect(0,0,w,h);
      c.fillStyle='#38bdf8';
      c.beginPath();
      c.arc(w*(0.5+0.2*Math.cos(frame.phase)), h*(0.5+0.2*Math.sin(frame.phase)), Math.min(w,h)*0.12,0,2*Math.PI);
      c.fill();
    }};
  }`,
  '3d-webgl': `export function createScene(ctx, vmVideo, tracker) {
    const T=vmVideo.THREE;
    const scene=new T.Scene(), camera=new T.PerspectiveCamera(35,ctx.width/ctx.height,0.1,50);
    camera.position.z=6;
    const geometry=tracker.track(new T.TorusGeometry(1,0.24,32,96));
    const material=tracker.track(new T.MeshStandardMaterial({color:0x5599cc,metalness:0.35,roughness:0.28}));
    const ring=new T.Mesh(geometry,material);
    const key=new T.DirectionalLight(0xffedd5,3);
    key.position.set(3,4,5);
    scene.add(ring,key,new T.HemisphereLight(0xe0f2fe,0x293548,1.2));
    return {engine:'3d-webgl',scene,camera,update(frame){ring.rotation.y=0.65*Math.sin(frame.phase);}};
  }`
};

export async function renderHealth() {
  try {
    const res = await fetch('http://127.0.0.1:4141/health',{signal:AbortSignal.timeout(1000)});
    const value = await res.json() as {service?:string};
    if (value.service !== 'vectormotion-render') return {state:'unknown', fastLaneAvailable: true};
    return {...value, state:'busy', fastLaneAvailable: true};
  } catch (e) {
    const code = (e as {cause?:{code?:string}}).cause?.code;
    return {state:code === 'ECONNREFUSED' ? 'idle' : 'unknown', fastLaneAvailable: true};
  }
}

