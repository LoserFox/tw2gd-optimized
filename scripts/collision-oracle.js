// Bundle this entry with the pinned TurboWarp/scratch-render source using
// esbuild; only CPU touching logic is exercised. The stand-in skin supplies
// deterministic synthetic bitmap pixels, not a substitute collision algorithm.
const RenderWebGL=require('scratch-render/src/RenderWebGL');
const Drawable=require('scratch-render/src/Drawable');
const Skin=require('scratch-render/src/Skin');
global.ImageData=class{constructor(data,width,height){this.data=data;this.width=width;this.height=height;}};
class CPUBitmap extends Skin {
  constructor(id,r,w,h,bytes){
    super(id,r);this.wh=[w,h];this._rotationCenter[0]=w/2;this._rotationCenter[1]=h/2;
    this._silhouette.update(new ImageData(Uint8ClampedArray.from(bytes),w,h));
  }
  get size(){return this.wh;}
  getTexture(){return {};}
  updateSilhouette(){}
}
const r=Object.create(RenderWebGL.prototype);
Object.assign(r,{_allDrawables:[],_drawList:[],_xLeft:-240,_xRight:240,_yBottom:-180,_yTop:180,_backgroundColor3b:[255,255,255],_backgroundColor4f:[1,1,1,1],_useGpuMode:RenderWebGL.UseGpuModes.ForceCPU,allowPrivateSkinAccess:true});
const colors=[[255,0,0],[0,0,255],[0,255,0]];
const pixels=colors.map((rgb,index)=>Array.from({length:100},(_,i)=>{
  const x=i%10,y=Math.floor(i/10);
  const alpha=index===0?(Math.abs(x-4.5)+Math.abs(y-4.5)<7 && !(x>=4&&x<=5&&y>=4&&y<=5)?255:0):
    index===1?((x+y)%3!==0?255:0):200;
  return [...rgb,alpha];
}).flat());
const actors=pixels.map((bytes,id)=>{
  const d=new Drawable(id,r);d.skin=new CPUBitmap(id,r,10,10,bytes);r._allDrawables.push(d);r._drawList.push(id);return d;
});
const effectNames=['color','brightness','ghost','fisheye','whirl','pixelate','mosaic'];
let seed=9061;function rnd(n){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;}
const cases=[];
for(let i=0;i<210;i++){
  let p=[
    {x:0,y:0,dir:90,size:100,visible:true,effects:{}},
    {x:(rnd(25)-12)+(i%4===0?0.5:0),y:rnd(25)-12,dir:[90,45,180,0][rnd(4)],size:[50,100,150][rnd(3)],visible:i%7!==0,effects:{}},
    {x:rnd(21)-10,y:rnd(21)-10,dir:90,size:100,visible:i%3===0,effects:{}}
  ];
  if(i>=150){
    const side=(i-150)%4;
    p[0].x=side===0?-240+(rnd(11)-5):side===1?240+(rnd(11)-5):0;
    p[0].y=side===2?-180+(rnd(11)-5):side===3?180+(rnd(11)-5):0;
    p[0].dir=[90,45,180,0][rnd(4)];
    p[0].size=[50,100,150][rnd(3)];
  }
  if(i>=75){
    p[0].effects[effectNames[rnd(effectNames.length)]]=[10,20,80,-30][rnd(4)];
    p[1].effects[effectNames[rnd(effectNames.length)]]=[10,20,80,-30][rnd(4)];
    p[0].visible=i%9!==0;
  }
  p.forEach((v,j)=>{
    const d=actors[j];d.updatePosition([v.x,v.y]);d.updateDirection(v.dir);d.updateScale([v.size,v.size]);d.updateVisible(v.visible);
    effectNames.forEach(e=>d.updateEffect(e,v.effects[e]||0));
  });
  let a=actors[0];
  const expected=[r.isTouchingDrawables(a.id,[actors[1].id]),r.isTouchingColor(a.id,[0,0,255]),r.isTouchingColor(a.id,[255,255,255]),r.isTouchingColor(a.id,[0,255,0]),r.isTouchingColor(a.id,[0,0,255],[255,0,0])];
  const edge=r.getBounds(a.id);
  expected.push(edge.left< -240 || edge.right>240 || edge.bottom< -180 ||edge.top>180);
  cases.push({parts:p,expected});
}
process.stdout.write(JSON.stringify({renderer:'5b4834d069f240ae8e10ae5488f0eb00722f05e8',pixels,cases})+'\n');
