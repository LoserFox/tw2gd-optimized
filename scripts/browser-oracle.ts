// Exercise the real pinned TurboWarp VM and renderer on a locally supplied
// native/Pen SB3. For game input, provide explicit logical-frame events.
// This test never uploads its project or observation data.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Zip from '@turbowarp/jszip';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {chromium}=require(path.join(process.env.TW2GD_ORACLE_DEPS||'','playwright'));
async function main(){
  const [file,output,framesText='60',inputFile,seedText='123456789']=process.argv.slice(2);
  const data=JSON.parse(await (await Zip.loadAsync(await fs.readFile(file))).file('project.json').async('string'));
  if((data.extensions||[]).some(x=>x!=='pen'))throw Error('Only native/Pen projects may run in this oracle');
  const input=inputFile?JSON.parse(await fs.readFile(inputFile,'utf8')):[];
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tw2gd-render-run-'));
  await fs.copyFile(process.env.TW2GD_ORACLE_BUNDLE,path.join(dir,'oracle.js'));
  await fs.writeFile(path.join(dir,'index.html'),'<!doctype html><canvas id="stage" width="480" height="360"></canvas><input type=file id="source"><script src="oracle.js"></script>');
  const browser=await chromium.launch({executablePath:process.env.TW2GD_CHROMIUM,args:['--no-sandbox','--disable-dev-shm-usage','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--autoplay-policy=no-user-gesture-required',...(process.env.TW2GD_ORACLE_IN_PROCESS_GPU==='1'?['--in-process-gpu']:[])]});
  await fs.writeFile(output,'');
  try{
    const page=await browser.newPage();
    page.on('console',msg=>{if(msg.text().startsWith('TW2GD_ORACLE_PROGRESS '))console.error(msg.text())});
    page.on('pageerror',err=>console.error('TW2GD_ORACLE_PAGE_ERROR',err.message));
    await page.route('**/*',route=>/^(file:|blob:|data:)/.test(route.request().url())?route.continue():route.abort());
    await page.goto('file://'+path.join(dir,'index.html'));
    await page.locator('#source').setInputFiles(path.resolve(file));
    await page.exposeBinding('__saveFrames',async(_,rows)=>fs.appendFile(output,rows.map(row=>JSON.stringify(row)).join('\n')+'\n'));
    const outcome=await page.evaluate(async({frames,input,initialSeed,forceCPU,epochMs,batchSize,syncGl,progress,hideCanvas})=>{
      const win = globalThis as any, doc = (globalThis as any).document;
      const {VM,Render,Storage,AudioEngine,BitmapAdapter}=win.TW2GDOracle;
      let seed=initialSeed>>>0,frame=0,number=0,pending=[],clockFps=30;
      globalThis.__tw2gdNow=()=>epochMs==null?Date.now():epochMs+Math.round(frame*1000/clockFps);
      globalThis.__tw2gdRandom=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;let value=seed/4294967296;pending.push([frame,number++,value]);return value;};
      const vm=new VM(),renderer=new Render(doc.getElementById('stage'));
      if(forceCPU)renderer.setUseGpuMode(Render.UseGpuModes.ForceCPU);
      vm.attachRenderer(renderer);vm.attachStorage(new Storage());vm.attachV2BitmapAdapter(new BitmapAdapter());
      vm.attachAudioEngine(new AudioEngine());
      if(progress)console.log('TW2GD_ORACLE_PROGRESS load start');
      await vm.loadProject(await doc.getElementById('source').files[0].arrayBuffer());
      if(progress)console.log('TW2GD_ORACLE_PROGRESS load done');
      // The pinned VM already skips presenting the canvas when the page
      // is hidden. Keep the real renderer for Pen, stamp and sensing,
      // while testing logic without the display presentation pass.
      if(hideCanvas)Object.defineProperty(doc,'hidden',{configurable:true,get:()=>true});
      const rt=vm.runtime; const fps=rt.frameLoop.framerate;clockFps=fps;
      rt.updateCurrentMSecs=()=>{rt.currentMSecs=Math.round(frame*1000/fps)};
      rt.updateCurrentMSecs();seed=initialSeed>>>0;number=0;pending=[];vm.greenFlag();
      const batch=[];
      for(frame=0;frame<frames;frame++){
        const started=performance.now();
        if(progress&&(frame%100===0))console.log('TW2GD_ORACLE_PROGRESS begin',frame);
        for(const e of input.filter(e=>e[0]===frame)){
          if(e[1]==='key')vm.postIOData('keyboard',{key:({'left arrow':'ArrowLeft','right arrow':'ArrowRight','up arrow':'ArrowUp','down arrow':'ArrowDown',space:' '})[e[2]]||e[2],isDown:e[3]});
          if(e[1]==='mouse')vm.postIOData('mouse',{x:e[2]+rt.stageWidth/2,y:rt.stageHeight/2-e[3],canvasWidth:rt.stageWidth,canvasHeight:rt.stageHeight,isDown:e[4]});
        }
        rt._step();
        // Optional explicit GPU completion prevents a software-WebGL queue
        // from growing across fast logical steps. No project state changes.
        if(syncGl)renderer.gl.finish();
        await new Promise(resolve=>setTimeout(resolve,0));
        const state=rt.targets.map(t=>({name:t.getName(),state:{x:t.x,y:t.y,variables:Object.fromEntries((Object.entries(t.variables) as [string, any][]).filter(([,v])=>v.type===''||v.type==='list').map(([k,v])=>[k,structuredClone(v.value)]))},direction:t.direction,size:t.size,visible:t.visible,costume:t.currentCostume,effects:{...t.effects}}));
        batch.push({frame,state,rng:pending});pending=[];
        if(batch.length>=batchSize||frame===frames-1){await win.__saveFrames(batch.splice(0));}
        if(progress&&(frame%100===0||performance.now()-started>1000))console.log('TW2GD_ORACLE_PROGRESS end',frame,Math.round(performance.now()-started));
      }
      return {fps,width:rt.stageWidth,height:rt.stageHeight,hq:renderer.useHighQualityRender,runtimeOptions:rt.runtimeOptions,frames,randomDraws:number,epochMs};
    },{frames:Number(framesText),input,initialSeed:Number(seedText),forceCPU:process.env.TW2GD_ORACLE_FORCE_CPU==='1',epochMs:process.env.TW2GD_CLOCK_EPOCH_MS?Number(process.env.TW2GD_CLOCK_EPOCH_MS):null,batchSize:Math.max(1,Math.min(64,Number(process.env.TW2GD_ORACLE_BATCH)||1)),syncGl:process.env.TW2GD_ORACLE_SYNC_GL==='1',progress:process.env.TW2GD_ORACLE_PROGRESS==='1',hideCanvas:process.env.TW2GD_ORACLE_HIDE_CANVAS==='1'});
    console.log(JSON.stringify(outcome));
  }finally{await browser.close();await fs.rm(dir,{recursive:true,force:true});}
}
main().catch(err=>{console.error(err);process.exitCode=1});
