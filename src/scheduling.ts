// Existing simple, single-thread lab programs keep their explicit yield-grid
// backend. Switch to the thread scheduler only for semantics that need it.
const threadOpcodes = new Set([
  'event.broadcast','event.broadcastAndWait','control.createClone','control.deleteClone',
  'control.stopAll','control.stopOthers','procedures.return','control.for','looks.switchBackdrop','looks.nextBackdrop','looks.switchBackdropAndWait',
]);
const threadHats = new Set([
  'event_whenbroadcastreceived','control_start_as_clone','event_whenstageclicked',
  'event_whenbackdropswitchesto','event_whengreaterthan',
]);
function needsScheduler(ir){
  let result=ir.targets.reduce((n,t)=>n+t.scripts.filter(s=>s.event==='event_whenflagclicked').length,0)>1;
  function visit(node,proc){
    if(!node?.opcode||!node.inputs)return;
    if(threadOpcodes.has(node.opcode)||(node.opcode==='procedures.call'&&(node.yields||node.type!==undefined))||(proc&&node.opcode==='control.stopScript')||
      (node.opcode==='control.while'&&(!node.yields||node.inputs.warpTimer))||
      (node.opcode==='compat'&&['looks_switchbackdroptoandwait','sensing_askandwait','motion_glidesecstoxy','motion_glideto','looks_sayforsecs','looks_thinkforsecs','sound_setvolumeto','sound_changevolumeby','sound_seteffectto','sound_changeeffectby','sound_playuntildone'].includes(node.inputs.opcode)))result=true;
    function nested(input) {
      if (!input || typeof input !== 'object') return;
      if(input.opcode && input.inputs) return visit(input,proc);
      for (const child of Object.values(input)) nested(child);
    }
    nested(node.inputs);
  }
  for(const t of ir.targets){
    for(const s of t.scripts){if(threadHats.has(s.event))result=true;s.body.forEach(b=>visit(b,false));}
    for(const p of t.procedures){if(p.yields)result=true;p.body.forEach(b=>visit(b,true));}
  }
  return result;
}
export {needsScheduler};
