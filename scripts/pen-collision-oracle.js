// Generate the reference from actual scratch-render drawing into a WebGL pen
// texture and actual isTouchingColor CPU readback; run with a local test
// Chromium executable, optionally SwiftShader. No Internet assets used.
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {chromium}=require(process.env.TW2GD_ORACLE_DEPS?require('node:path').join(process.env.TW2GD_ORACLE_DEPS,'playwright'):'playwright');
async function main(){
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-pen-oracle-'));
  await fs.copyFile(process.env.TW2GD_RENDER_BUNDLE,path.join(tmp,'render.js'));
  const html='<!doctype html><canvas id="stage" width="480" height="360"></canvas><script src="render.js"></script>';
  await fs.writeFile(path.join(tmp,'index.html'),html);
  const browser=await chromium.launch({executablePath:process.env.TW2GD_CHROMIUM,args:['--no-sandbox','--disable-dev-shm-usage','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  try{
    const page=await browser.newPage();await page.goto('file://'+path.join(tmp,'index.html'));
    const result=await page.evaluate(()=>{
      const r=new ScratchRender(document.getElementById('stage'));
      r.setLayerGroupOrdering(['background','pen','sprite']);
      r.setUseGpuMode(ScratchRender.UseGpuModes.ForceCPU);
      const pen=r.createPenSkin();let drawable=r.createDrawable('pen');r.updateDrawableSkinId(drawable,pen);
      const make=(w,h,color)=>{
        let data=new Uint8ClampedArray(w*h*4);for(let i=0;i<w*h;i++)data.set(color,i*4);
        let skin=r.createBitmapSkin(new ImageData(data,w,h),1,[w/2,h/2]);let id=r.createDrawable('sprite');r.updateDrawableSkinId(id,skin);r.updateDrawableDirectionScale(id,90,[100,100]);return id;
      };
      const tester=make(2,2,[0,0,255,255]),stamp=make(10,10,[0,255,0,255]);r.updateDrawableVisible(stamp,false);
      let cases=[];
      const colors=[[255,0,0],[255,255,255],[255,128,128],[0,255,0]];
      for(let i=0;i<8;i++){
        const stroke=i===7?null:{a:[-20, i%2?-10:0],b:[20,i%2?10:0],size:[1,3,5,10][i%4],color:[1,0,0,i<4?1:0.5]};
        r.penClear(pen);
        if(stroke) r.penLine(pen,{diameter:stroke.size,color4f:stroke.color},...stroke.a,...stroke.b);
        else {r.updateDrawablePosition(stamp,[0,0]);r.updateDrawableVisible(stamp,true);r.penStamp(pen,stamp);r.updateDrawableVisible(stamp,false);}
        for(let j=0;j<28;j++){
          const x=[-21,-20,-10,0,10,20,21][j%7],y=[-6,-1,1,6][Math.floor(j/7)];
          r.updateDrawablePosition(tester,[x,y]);
          cases.push({stroke,stamp:!stroke,x,y,expected:colors.map(c=>r.isTouchingColor(tester,c))});
        }
        r.penClear(pen);r.updateDrawablePosition(tester,[0,0]);cases.push({clear:true,x:0,y:0,expected:colors.map(c=>r.isTouchingColor(tester,c))});
      }
      // Independent strip orientation, length, translation and fractional
      // coordinates exercise the rasterizer's subpixel and triangle ties.
      for (const stroke of [
        {a:[-21,0],b:[19,0],size:1,color:[1,0,0,0.5]},
        {a:[20,0],b:[-20,0],size:1,color:[1,0,0,0.5]},
        {a:[-10,10],b:[10,10],size:1,color:[1,0,0,0.5]},
        {a:[0,-20],b:[0,20],size:1,color:[1,0,0,0.5]},
        {a:[0,20],b:[0,-20],size:1,color:[1,0,0,0.5]},
        {a:[-20.25,0],b:[20.25,0],size:1,color:[1,0,0,0.5]},
        {a:[0,-20.25],b:[0,20.25],size:1,color:[1,0,0,0.5]},
        {a:[0,-20],b:[0,20],size:5,color:[1,0,0,1]},
        {a:[-20,-3],b:[20,-3],size:7,color:[1,0,0,1]},
      ]) {
        r.penClear(pen);
        r.penLine(pen,{diameter:stroke.size,color4f:stroke.color},...stroke.a,...stroke.b);
        const vertical=stroke.a[0]===stroke.b[0];
        const across=vertical?stroke.a[0]:stroke.a[1];
        for(const distance of [-21,-20,-10,0,10,20,21])for(const offset of [-3,-1,1,3]){
          const x=vertical?across+offset:distance,y=vertical?distance:across+offset;
          r.updateDrawablePosition(tester,[x,y]);
          cases.push({stroke,stamp:false,x,y,expected:colors.map(c=>r.isTouchingColor(tester,c))});
        }
      }
      return {renderer:'5b4834d069f240ae8e10ae5488f0eb00722f05e8',colors,cases};
    });
    process.stdout.write(JSON.stringify(result)+'\n');
  }finally{await browser.close();await fs.rm(tmp,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1});
