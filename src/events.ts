// Godot signals are the notification transport. Their connected router only
// enqueues Scratch threads in runtime layer order; no user script runs
// synchronously in the signal callback. Clone order and broadcast-and-wait
// collection therefore keep the original scheduler semantics.
function broadcastCatalog(targets) {
  const messages=new Map(),used=new Set();
  function add(label) {
    if(typeof label!=='string')return;
    const key=label.toLowerCase();if(messages.has(key))return;
    const base='message_'+key.trim().replace(/[^\p{L}\p{N}_]+/gu,'_');
    let name=base;for(let i=2;used.has(name);i++)name=base+'_'+i;
    used.add(name);messages.set(key,name);
  }
  function walk(x){
    if(!x||typeof x!=='object')return;
    if(['event.broadcast','event.broadcastAndWait'].includes(x.opcode)){
      let n=x.inputs.broadcast;
      if(n?.opcode==='cast.toString')n=n.inputs.target;
      if(n?.opcode==='constant'&&typeof n.inputs.value==='string')add(n.inputs.value);
    }
    for(const child of Object.values(x))walk(child);
  }
  for(const t of targets) {
    for(const s of t.scripts)if(s.event==='event_whenbroadcastreceived')add(s.broadcast||'');
    for(const s of [...t.scripts,...t.procedures])walk(s.body);
  }
  return messages;
}
function signalBus(messages) {
  const lines=['extends RefCounted','','# Native signals forward static Scratch broadcast names to the thread scheduler.','signal dynamic_message(jobs: Array, message: String)'];
  for(const [msg,name] of messages)lines.push('signal '+name+'(jobs: Array) # '+JSON.stringify(msg));
  lines.push('','func connect_scheduler(scheduler) -> void:',
    '    dynamic_message.connect(Callable(scheduler, "_dispatch_broadcast"))');
  for(const [msg,name] of messages)lines.push('    '+name+'.connect(Callable(scheduler, "_dispatch_broadcast").bind('+JSON.stringify(msg)+'))');
  lines.push('','func send(message: String) -> Array:','    var jobs: Array = []','    var normalized := message.to_lower()');
  if(messages.size){
    lines.push('    match normalized:');
    for(const [msg,name] of messages)lines.push('        '+JSON.stringify(msg)+': '+name+'.emit(jobs)');
    lines.push('        _: dynamic_message.emit(jobs, normalized)');
  }else lines.push('    dynamic_message.emit(jobs, normalized)');
  lines.push('    return jobs','');
  return lines.join('\n');
}
export {broadcastCatalog,signalBus};

// Logical keycodes, not physical scan codes: Scratch follows semantic keys
// (e.g. "z"), so default bindings are keyboard-layout aware.
function inputCatalog(targets) {
  const keys=new Map();
  const special={'up arrow':4194320,'down arrow':4194322,'left arrow':4194319,'right arrow':4194321,space:32,enter:4194309};
  function add(value){
    if(typeof value!=='string')return;
    const key=value.toLowerCase();
    const code=special[key]??(/^[a-z0-9]$/.test(key)?key.toUpperCase().charCodeAt(0):null);
    if(code==null||keys.has(key))return;
    keys.set(key,{action:'scratch_key_'+key.replace(/ /g,'_'),code});
  }
  function walk(x){
    if(!x||typeof x!=='object')return;
    if(x.opcode==='keyboard.pressed'){
      let n=x.inputs.key;
      if(n?.opcode==='cast.toString')n=n.inputs.target;
      if(n?.opcode==='constant')add(n.inputs.value);
    }
    for(const child of Object.values(x))walk(child);
  }
  for(const t of targets){
    for(const s of t.scripts)if(s.event==='event_whenkeypressed')add(s.key);
    for(const s of [...t.scripts,...t.procedures])walk(s.body);
  }
  return keys;
}
function inputSettings(keys){
  if(!keys.size)return '';
  const lines=['','[input]'];
  for(const {action,code} of keys.values())lines.push(action+'={','"deadzone": 0.5,','"events": [Object(InputEventKey,"keycode":'+code+')]','}');
  return lines.join('\n')+'\n';
}
export { inputCatalog };
export { inputSettings };
