// Native Godot Resource export. Keep rotation centers as scalar Float64
// arrays, not Vector2 (which would silently quantize to Float32). Store
// texture/audio paths instead of eager ExtResource references so large
// projects do not decode thousands of unused assets into RAM/VRAM at frame 0.
const quote=JSON.stringify;
function assetResource(target) {
 const lines=['[gd_resource type="Resource" format=3]','','[ext_resource type="Script" path="res://compat/costume_library.gd" id="script"]'];
 function packed(type,values){return type+'('+values.join(', ')+')';}
 const xs=target.costumes.map(c=>c.rotationCenterX??0),ys=target.costumes.map(c=>c.rotationCenterY??0),resolutions=target.costumes.map(c=>c.bitmapResolution||1);
 const decimal=n=>Object.is(n,-0)?'-0.0':String(n);
 const bits=values=>{const b=Buffer.alloc(values.length*8);values.forEach((n,i)=>b.writeDoubleLE(n,i*8));return packed('PackedByteArray',[...b]);};
 const xText=packed('PackedFloat64Array',xs.map(decimal)),yText=packed('PackedFloat64Array',ys.map(decimal)),resolutionText=packed('PackedFloat64Array',resolutions.map(decimal));
 const texturePaths=target.costumes.map(c=>quote('res://'+c.file));
 const streamPaths=target.sounds.map(s=>quote('res://'+s.file));
 // Trimmed pages also store the packed alpha box and the page-table rows so
 // the shader can map logical pixels back to tiles.
 const pages=target.costumes.flatMap((c,i)=>c.sparse?
   [i+': '+quote(['res://'+c.file,c.sparse.width,c.sparse.height,c.sparse.packedHeight,c.sparse.encoded,
     c.sparse.rect.x,c.sparse.rect.y,c.sparse.rect.width,c.sparse.rect.height,c.sparse.pageRows])]:[]);

 lines.push('','[resource]','script = ExtResource("script")',
   'costume_names = '+packed('PackedStringArray',target.costumes.map(c=>quote(c.name))),
   'texture_paths = '+packed('PackedStringArray',texturePaths),
   ...(pages.length ? ['sparse_pages = {'+pages.join(', ')+'}'] : []),
   'textures = Array[Texture2D]([])',
   'center_x = '+xText,
   'center_y = '+yText,
   'bitmap_resolution = '+resolutionText,
   'original_x_display = '+xText,
   'original_y_display = '+yText,
   'original_resolution_display = '+resolutionText,
   'original_x_bits = '+bits(xs),
   'original_y_bits = '+bits(ys),
   'original_resolution_bits = '+bits(resolutions),
   'vector_format = '+packed('PackedByteArray',target.costumes.map(c=>c.dataFormat.toLowerCase()==='svg'?1:0)),
   'sound_names = '+packed('PackedStringArray',target.sounds.map(s=>quote(s.name))),
   'stream_paths = '+packed('PackedStringArray',streamPaths),
   'streams = Array[AudioStream]([])','');
 return lines.join('\n');
}
export {assetResource};
