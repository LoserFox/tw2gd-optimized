// High-level functions whose Godot counterpart may differ from Scratch.
// Functions already emitted natively (absf, floorf, ceilf, sqrt, exp, log,
// pow, ordinary string concatenation) don't need compatibility candidates.
const specs={
 'op.round':{name:'round',arity:1,native:'roundf(x)',compat:'sMath.round_value(x): JavaScript rounding ties toward +infinity'},
 'op.sin':{name:'sin',arity:1,native:'sin(deg_to_rad(x))',compat:'sMath.sin_deg(x): degrees, followed by rounding to 10 decimal places'},
 'op.cos':{name:'cos',arity:1,native:'cos(deg_to_rad(x))',compat:'sMath.cos_deg(x): degrees, followed by rounding to 10 decimal places'},
 'op.tan':{name:'tan',arity:1,native:'tan(deg_to_rad(x))',compat:'sMath.tan_deg(x): wrapped degrees, exact singularities, 10-decimal rounding'},
 'op.asin':{name:'asin',arity:1,native:'rad_to_deg(asin(x))',compat:'sMath.asin_deg(x): degrees, NaN outside [-1,1]'},
 'op.acos':{name:'acos',arity:1,native:'rad_to_deg(acos(x))',compat:'sMath.acos_deg(x): degrees, NaN outside [-1,1]'},
 'op.atan':{name:'atan',arity:1,native:'rad_to_deg(atan(x))',compat:'atan(x) * 180.0 / PI'},
 'op.mod':{name:'mod',arity:2,native:'fmod(a,b)',compat:'sMath.mod(a,b): remainder with divisor sign; NaN for invalid domains'},
 'op.length':{name:'length',arity:1,native:'float(text.length())',compat:'float(utf16_length(text)): Scratch/JS UTF-16 code units'},
 'op.letterOf':{name:'letter',arity:2,native:'text.substr(int(number(index))-1,1)',compat:'letter_of(index,text): 1-based UTF-16 indexing; empty string outside domain'},
 'list.get':{name:'list_get',arity:2,native:'items[floori(number(index))-1]',compat:'list_get(items,index): 1-based indexing, last/random/any, empty outside domain'},
 'list.indexOf':{name:'list_index',arity:2,native:'float(items.find(item)+1)',compat:'float(list_find(items,item)): Scratch mixed string/number comparison'},
 'list.contains':{name:'list_has',arity:2,native:'items.has(item)',compat:'list_find(items,item)>0: Scratch mixed string/number comparison'}
};
// These positive constants were bit-compared with Godot deg_to_rad.
// The negative symmetric cases preserve the sign (including negative zero).
const degreeFractions=new Map([[0,'0.0'],[30,'PI / 6.0'],[45,'PI / 4.0'],[60,'PI / 3.0'],[90,'PI / 2.0'],[120,'PI * 2.0 / 3.0'],[135,'PI * 3.0 / 4.0'],[150,'PI * 5.0 / 6.0'],[180,'PI'],[225,'PI * 5.0 / 4.0'],[270,'PI * 3.0 / 2.0'],[315,'PI * 7.0 / 4.0'],[360,'PI * 2.0']]);
function foldDegrees(node){
 if(node?.opcode==='cast.toNumber')node=node.inputs.target;
 if(node?.opcode!=='constant'||typeof node.inputs.value!=='number')return null;
 const n=node.inputs.value,formula=degreeFractions.get(Math.abs(n));
 if(formula==null)return null;
 if(Object.is(n,-0))return '-0.0';
 if(n>=0)return formula;
 return formula.includes(' ')?'-('+formula+')':'-'+formula;
}
export {specs,degreeFractions,foldDegrees};
