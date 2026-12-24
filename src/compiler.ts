import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {operatorSettings,review,reviewMarkdown} from './operators.ts';
import path from 'node:path';
import { planHotspots, managedSource, csproj } from './hotspots.ts';
import { needsScheduler } from './scheduling.ts';
import { normalizeWav, soundContainer, decodeAudioContainer } from './audio.ts';
import { resolveProfile } from './profiles.ts';
import { load, lower } from './frontend.ts';
import {assetResource} from './assets.ts';
import {sparseTexture} from './sparse-textures.ts';
import { broadcastCatalog, signalBus, inputCatalog, inputSettings } from './events.ts';
import { resolveNames } from './names.ts';
import { stateTypes } from './analysis.ts';
import { resolveReadability } from './readability.ts';
import { actor, assetSource, bindings, symbols } from './backend.ts';
import { analyzeObservability } from './lift-bones.ts';
import { specializeProcedures } from './specialize.ts';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function prepare(buffer) {
  const source = await load(buffer);
  let ir;
  try {
    ir = lower(source);
  } finally {
    source.vm.quit();
  }
  return { ir, zip: source.zip, sourceHash:createHash("sha256").update(buffer).digest("hex") };
}

async function compile(buffer, options: Record<string, any> = {}) {
  return emit(await prepare(buffer), options);
}

// Every candidate starts from the same TW trees. Diagnostics are local to one emission.
async function emit(source, options: Record<string, any> = {}) {
  const profile = resolveProfile(options);
  const liftMode = options.lift || 'off';
  if (!['off', 'bones'].includes(liftMode)) throw Error('Invalid lift mode: ' + liftMode);
  const collisionMode = options.collision || 'off';
  if (!['off', 'analytic'].includes(collisionMode)) throw Error('Invalid collision mode: ' + collisionMode);
  const operators=operatorSettings(options,source.sourceHash);
  const readability = resolveReadability(options.readability);
  const sourceMap = {format:"tw2gd/source-map-1",readability,actors:[]};
  const ir = { ...source.ir, errors: [...source.ir.errors] };
  const files = new Map();
  const sortedTargets = ir.targets.slice().sort((a, b) => Number(b.stage) - Number(a.stage));
  const targets = (!options.probe && !operators.enabled && readability.collapseCasts)
    ? specializeProcedures(sortedTargets) : sortedTargets;
  const externallyObserved = liftMode === 'bones' ? analyzeObservability(targets) : new Set<string>();
  const types = stateTypes(targets, Boolean(readability.numericArguments && !options.probe));
  const reserved = new Set([...((await fs.readFile(path.join(__dirname,'../runtime/actor.gd'),'utf8')).matchAll(/^(?:static )?(?:func|var|const) (\w+)/gm))].map(m=>m[1]));
  const aliases=resolveNames(targets,options.names,reserved);
  const globals = bindings(targets[0],aliases.get(targets[0].name));
  const scheduled = needsScheduler(ir);
  const broadcasts=scheduled&&readability.signalBroadcasts?broadcastCatalog(targets):null;
  const inputs=readability.nativeInputMap?inputCatalog(targets):null;
  function colorSensing(node) {
    if (!node || typeof node !== 'object') return false;
    if (['sensing.touchingColor','sensing.colorTouchingColor'].includes(node.opcode)) return true;
    return Object.values(node).some(colorSensing);
  }
  const collisionPen = colorSensing(ir.targets);
  const hot = options.csharpHotspots ? planHotspots(targets) : null;
  const names = symbols();
  const resources = [
    '[gd_scene format=3]',
    '',
    '[ext_resource type="Script" path="res://compat/' + (scheduled?'scheduler.gd':'main.gd') + '" id="1"]',
  ];
  const nodes = ['[node name="Project" type="Node"]', 'script = ExtResource("1")'];
  function usesOpcode(node: any, pred: (op: string) => boolean): boolean {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.opcode === 'string' && pred(node.opcode)) return true;
    return Object.values(node).some(v => usesOpcode(v, pred));
  }
  const hasActorFiles = ['costume_view.gd', 'pen_emitter.gd', 'audio_emitter.gd', 'speech_bubble.gd', 'collision_sensor.gd'];
  // Trim rides on the page table: only the alpha bounding box is packed and the
  // texture keeps its logical size for collision and bounds. Hoisted out of the
  // actor loop because it only depends on the compiler options.
  const packAlpha = options.trimTextures > 1 ? options.trimTextures : options.sparseTextures ? 1 : 0;
  for (const [i, t] of targets.entries()) {
    const stem = names('actor_', t.name);
    const actorDir = `actors/${stem}`;
    // Stamps consume raw texture RIDs. They must retain ordinary textures.
    const canPack = packAlpha > 0 && readability.nativeAssetResources &&
      !t.stage && !usesOpcode(t, op => op.startsWith('pen.'));
    const costumes = [];
    for (const [j, c] of t.costumes.entries()) {
      const ext = c.dataFormat.toLowerCase();
      const entry = source.zip.file(c.md5ext || c.assetId + '.' + ext);
      if (!entry || !['svg', 'png', 'jpg', 'jpeg'].includes(ext)) {
        ir.errors.push({
          target: t.name,
          opcode: 'costume',
          reason: 'Missing or unsupported asset: ' + c.name,
        });
        continue;
      }
      const file = `${actorDir}/assets/${j}.${ext}`;
      const bytes=await entry.async('nodebuffer');
      files.set(file, bytes);
      const sparse = canPack && ext === 'png' ? sparseTexture(bytes, packAlpha) : null;
      costumes.push({ ...c, file, sparse });
    }
    if (!Number.isInteger(t.currentCostume) || !t.costumes[t.currentCostume])
      ir.errors.push({ target: t.name, opcode: 'costume', reason: 'Invalid initial costume' });
    const sounds = [];
    for (const [j, sound] of (t.sounds || []).entries()) {
      const ext = sound.dataFormat.toLowerCase();
      const entry = source.zip.file(sound.md5ext || sound.assetId + '.' + ext);
      if (!entry || !['wav', 'mp3', 'ogg'].includes(ext)) {
        ir.errors.push({
          target: t.name,
          opcode: 'sound',
          reason: 'Missing or unsupported sound: ' + sound.name,
        });
        continue;
      }
      let file;
      try {
        const bytes = await entry.async('nodebuffer');
        const actualExt=soundContainer(bytes,ext);
        file = `${actorDir}/assets/audio/${j}.${actualExt==='mp4'?'wav':actualExt}`;
        files.set(file,actualExt==='mp4'?decodeAudioContainer(bytes,actualExt):actualExt==='wav'?normalizeWav(bytes):bytes);
      } catch (err) {
        ir.errors.push({
          target: t.name,
          opcode: 'sound',
          reason: sound.name + ': ' + err.message,
        });
        continue;
      }
      sounds.push({ ...sound, file });
    }
    const actorScriptPath = `${actorDir}/${stem}.gd`;
    const actorScenePath = `${actorDir}/${stem}.tscn`;
    const metadata = {target:t.name, file:actorScriptPath, scene:actorScenePath, assets:`${actorDir}/${stem}` + (readability.nativeAssetResources?'_assets.tres':'_assets.gd')};
    if(readability.nativeAssetResources) {
      files.set(metadata.assets,assetResource({...t,costumes,sounds}));
    }else if(readability.splitAssets) files.set(metadata.assets,assetSource({...t,costumes,sounds}));
    else delete metadata.assets;
    const script = actor(
      { ...t, costumes, sounds },
      t.stage ? globals : bindings(t,aliases.get(t.name)),
      globals,
      ir.errors,
      profile,
      options.probe,
      hot?.perTarget.get(t),
      scheduled,
      readability,
      metadata,
      types,
      aliases.get(t.name),
      operators,
      broadcasts,
      inputs,
      { mode: liftMode, externallyObserved: externallyObserved.has(t.name) },
    );
    if(readability.sourceMap||operators.enabled)sourceMap.actors.push(metadata);
    files.set(actorScriptPath, script);

    const needsPen = usesOpcode(t, op => op.startsWith('pen.'));
    const needsAudio = sounds.length > 0 || usesOpcode(t, op => op.startsWith('sound_'));
    const needsSpeech = usesOpcode(t, op => op === 'looks.say' || op === 'looks.think' || op === 'sensing_askandwait');
    const needsCollision = usesOpcode(t, op => op === 'sensing.touching' || op === 'sensing.touchingColor' || op === 'sensing.colorTouchingColor');
    const zIndex = t.stage ? -2 : Math.min(4096, Math.max(0, Math.trunc(t.layerOrder ?? i)));

    const sceneRes = [
      '[gd_scene format=3]',
      '',
      `[ext_resource type="Script" path="res://${actorScriptPath}" id="1"]`,
      '[ext_resource type="Script" path="res://compat/components/costume_view.gd" id="sprite_script"]',
    ];
    if (readability.nativeAssetResources)
      sceneRes.push(`[ext_resource type="Resource" path="res://${metadata.assets}" id="assets"]`);
    if (needsPen) sceneRes.push('[ext_resource type="Script" path="res://compat/components/pen_emitter.gd" id="pen_script"]');
    if (needsAudio) sceneRes.push('[ext_resource type="Script" path="res://compat/components/audio_emitter.gd" id="audio_script"]');
    if (needsSpeech) sceneRes.push('[ext_resource type="Script" path="res://compat/components/speech_bubble.gd" id="speech_script"]');
    if (needsCollision) sceneRes.push('[ext_resource type="Script" path="res://compat/components/collision_sensor.gd" id="collision_script"]');

    const sceneNodes = [
      `[node name="${stem}" type="Node2D"]`,
      'script = ExtResource("1")',
      'z_index = ' + zIndex,
      ...(readability.nativeAssetResources ? ['scratch_assets = ExtResource("assets")'] : []),
      '',
      '[node name="Sprite" type="Sprite2D" parent="."]',
      'script = ExtResource("sprite_script")',
    ];
    if (needsPen) sceneNodes.push('', '[node name="Pen" type="Node" parent="."]', 'script = ExtResource("pen_script")');
    if (needsAudio) sceneNodes.push('', '[node name="Audio" type="Node" parent="."]', 'script = ExtResource("audio_script")');
    if (needsSpeech) sceneNodes.push('', '[node name="Speech" type="Node2D" parent="."]', 'script = ExtResource("speech_script")');
    if (needsCollision) sceneNodes.push('', '[node name="Collision" type="Node" parent="."]', 'script = ExtResource("collision_script")');
    files.set(actorScenePath, [...sceneRes, '', ...sceneNodes, ''].join('\n'));

    resources.push(`[ext_resource type="PackedScene" path="res://${actorScenePath}" id="scene_${i}"]`);
    nodes.push(
      '',
      `[node name="${stem}" parent="." instance=ExtResource("scene_${i}")]`,
    );
  }
  if (ir.errors.length) return { ir, files: new Map() };
  if(operators.enabled){
    const sites=sourceMap.actors.flatMap(a=>a.operatorSites||[]);
    files.set('operator-sites.json',JSON.stringify({format:'tw2gd/operator-sites-1',source:source.sourceHash,mode:operators.mode==='probe'||operators.functionMode==='probe'?'probe':operators.mode,operatorMode:operators.mode,functionMode:operators.functionMode,sites},null,2)+'\n');
    if(Object.keys(operators.observations).length){
      const report={format:'tw2gd/operator-review-1',source:source.sourceHash,review:review(sites,operators)};
      files.set('operator-review.json',JSON.stringify(report,null,2)+'\n');
      files.set('operator-review.md',reviewMarkdown(report));
    }
  }
  if(readability.sourceMap)files.set('source-map.json',JSON.stringify(sourceMap,null,2)+'\n');
  files.set('main.tscn', [...resources, '', ...nodes, ''].join('\n'));
  files.set('project.godot', await fs.readFile(path.join(__dirname, '../runtime/project.godot')));
  for (const file of ['actor.gd', 'main.gd', 'effects.gdshader', 'brightness.gdshader', 'pen_batch.gdshader', 'pen_canvas.gd', 'collision.gd', 's_math.gd', 'costume_library.gd'])
    files.set(`compat/${file}`, await fs.readFile(path.join(__dirname, '../runtime', file)));
  for (const comp of hasActorFiles)
    files.set(`compat/components/${comp}`, await fs.readFile(path.join(__dirname, '../runtime/components', comp)));
  if (scheduled) {
    let scheduler=await fs.readFile(path.join(__dirname,'../runtime/scheduler.gd'),'utf8');
    if(broadcasts){files.set('compat/events.gd',signalBus(broadcasts));scheduler=scheduler.replace('var events = null','var events = preload("res://compat/events.gd").new()');}
    files.set('compat/scheduler.gd',scheduler);
  }
  const cfg=ir.config || {width:480,height:360,framerate:30,hq:false,fencing:true,miscLimits:true};
  files.set('project.godot', files.get('project.godot').toString()
    .replace('[display]',options.vsync === false ? '[display]\nwindow/vsync/vsync_mode=0' : '[display]')
    .replace('window/size/viewport_width=480','window/size/viewport_width='+cfg.width)
    .replace('window/size/viewport_height=360','window/size/viewport_height='+cfg.height)
    .replace('common/physics_ticks_per_second=30','common/physics_ticks_per_second='+cfg.framerate));
  files.set('compat/main.gd',files.get('compat/main.gd').toString()
    .replace('var stage_width := 480','var stage_width := '+cfg.width)
    .replace('var stage_height := 360','var stage_height := '+cfg.height)
    .replace('var high_quality := false','var high_quality := '+cfg.hq)
    .replace('var renderer_fencing := true','var renderer_fencing := '+cfg.fencing)
    .replace('var misc_limits := true','var misc_limits := '+cfg.miscLimits));

  if(inputs?.size){
    files.set('project.godot',files.get('project.godot').toString()+inputSettings(inputs));
    files.set('compat/main.gd',files.get('compat/main.gd').toString().replace('const INPUT_ACTIONS := {}','const INPUT_ACTIONS := '+JSON.stringify(Object.fromEntries([...inputs].map(([key,row])=>[key,row.action])))));
  }
  if (collisionPen) files.set('compat/main.gd',files.get('compat/main.gd').toString().replace('var collision_pen_pixels := false','var collision_pen_pixels := true'));
  if (collisionMode === 'analytic') files.set('compat/main.gd',files.get('compat/main.gd').toString().replace('var analytic_collision := false','var analytic_collision := true'));
  if (collisionPen && usesOpcode(ir.targets, op => op.startsWith('pen.'))) {
    files.set('project.godot', files.get('project.godot') + '\n[tw2gd]\nlimit_catch_up=true\n');
  }
  files.set('compat/main.gd', files.get('compat/main.gd').toString().replace('const MONITOR_DEFS := "[]"', 'const MONITOR_DEFS := ' + JSON.stringify(JSON.stringify(ir.monitors || []))));
  if (options.probe) {
    const observer = await fs.readFile(path.join(__dirname, '../src/lab/observer.gd'), 'utf8');
    const main = files
      .get('compat/main.gd')
      .toString()
      .replace(
        /\tfor actor in actors:\r?\n\t\tactor\.green_flag\(\)/,
        '\tif "--closure-replay" in OS.get_cmdline_user_args():\n\t\treplay_closures()\n\t\treturn\n\tfor actor in actors:\n\t\tactor.green_flag()',
      );
    if (!main.includes('replay_closures()')) throw Error('Failed to inject closure replay hook into compat/main.gd');
    files.set('compat/main.gd', main + '\n' + observer);
  }
  if (hot) {
    files.set(
      'hotspots.json',
      JSON.stringify(
        {
          format: 'tw2gd/hotspots-1',
          kernels: hot.kernels.map(({ body, ...metadata }) => metadata),
          rejected: hot.rejected,
        },
        null,
        2,
      ) + '\n',
    );
    if (hot.kernels.length) {
      files.set('HotKernels.cs', managedSource(hot.kernels));
      files.set('Tw2gd.csproj', csproj);
      files.set(
        'project.godot',
        files
          .get('project.godot')
          .toString()
          .replace('"GL Compatibility")', '"GL Compatibility", "C#")') +
          '\n[dotnet]\nproject/assembly_name="Tw2gd"\n',
      );
      files.set(
        'compat/main.gd',
        files
          .get('compat/main.gd')
          .toString()
          .replace(
            'var frame := 0',
            'var frame := 0\nvar hot_kernels = preload("res://HotKernels.cs").new()\nvar hot_hits := 0\nvar hot_fallbacks := 0',
          )
          .replace(
            'func _observe() -> void:',
            'func _observe() -> void:\n\tif "--trace-hotspots" in OS.get_cmdline_user_args():\n\t\tprint("TW2GD_HOT ", JSON.stringify([hot_hits,hot_fallbacks]))',
          ),
      );
    }
  }
  return { ir, files };
}

async function writeProject(out, result) {
  // Reserve a fresh directory. Never merge into an edited Godot project.
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.mkdir(out);
  for (const [file, content] of result.files) {
    const dest = path.join(out, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, content, { flag: 'wx' });
  }
}
export { prepare, emit, compile, writeProject };
