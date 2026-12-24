// A reviewable, source-controlled naming overlay. Keys are source IDs and
// procedure variants, never line numbers or guessed semantic names.
const forbidden=new Set(`if elif else for while match break continue pass return class class_name extends is in as self super signal func static var const enum await yield assert breakpoint preload true false null INF NAN void int float bool String Array Dictionary Variant Node Sprite2D stage clock Assets scratch_assets initialize snapshot restore_snapshot invoke_procedure scalar_by_name monitor_value monitor_name green_flag click_hat key_hat clone_hat clone_from broadcast_hat backdrop_hat poll_hats position global_position rotation rotation_degrees scale texture visible offset centered flip_h flip_v name z_index show hide get_node get_parent add_child queue_free get set print number`.split(' '));
const generated=/^(?:v_|list_|proc_|on_|arg_|value_|loop_|bubble_|jobs_|_ctx$|_i\d|_hot_)/u;
function validateName(name,reserved){
  if(typeof name!=='string'||!/^[_\p{L}][_\p{L}\p{N}]*$/u.test(name)||forbidden.has(name)||reserved.has(name)||generated.test(name))throw Error('Invalid or reserved naming alias: '+name);
  return name;
}
function resolveNames(targets,raw: Record<string, any>={},reserved=new Set()) {
  const out=new Map();
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('Expected naming overlay object');
  if(Object.keys(raw).some(k=>k!=='targets') || (raw.targets!=null&&(typeof raw.targets!=='object'||Array.isArray(raw.targets))))throw Error('Naming overlay must contain targets');
  for(const [targetName,overlay] of Object.entries(raw.targets||{}) as [string, any][]){
    if(!overlay||typeof overlay!=='object'||Array.isArray(overlay)||Object.keys(overlay).some(k=>!['variables','procedures'].includes(k)))throw Error('Invalid naming target overlay: '+targetName);
    const t=targets.find(x=>x.name===targetName);
    if(!t)throw Error('Unknown naming target: '+targetName);
    const used=new Set(),variables=new Map(),procedures=new Map();
    const take=(n,set)=>{validateName(n,reserved);if(set.has(n))throw Error('Duplicate naming alias: '+n);set.add(n);return n;};
    for(const [id,name] of Object.entries(overlay.variables||{})){
      if(!t.vars.some(v=>v.id===id))throw Error('Unknown variable ID: '+id);
      variables.set(id,take(name,used));
    }
    for(const [variant,value] of Object.entries(overlay.procedures||{})){
      const p=t.procedures.find(x=>x.variant===variant);
      if(!p)throw Error('Unknown procedure variant: '+variant);
      const entry: Record<string, any>=typeof value==='string'?{name:value}:value;
      if(!entry||typeof entry!=='object'||Array.isArray(entry)||Object.keys(entry).some(k=>!['name','args'].includes(k)))throw Error('Invalid procedure alias: '+variant);
      procedures.set(variant,{name:entry.name==null?undefined:take(entry.name,used),args:entry.args});
    }
    for(const [variant,entry] of procedures){
      if(entry.args==null)continue;
      const p=t.procedures.find(x=>x.variant===variant);
      if(!Array.isArray(entry.args)||entry.args.length!==p.args.length)throw Error('Wrong argument aliases: '+variant);
      const local=new Set(used);
      entry.args=entry.args.map(n=>n==null?null:take(n,local));
    }
    out.set(targetName,{variables,procedures});
  }
  return out;
}
export {resolveNames};
