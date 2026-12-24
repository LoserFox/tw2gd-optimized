shader_type canvas_item;
render_mode unshaded;

// Shared brightness + ghost shader for all sprites without hue or warp effects.
// Per-sprite brightness is packed in self_modulate.r as (brightness + 100) / 200
// and ghost opacity in self_modulate.a, eliminating per-actor ShaderMaterials.
varying vec4 v_mod;

void vertex() {
	v_mod = COLOR;
}

void fragment() {
	vec4 texel = texture(TEXTURE, UV);
	float brightness_offset = v_mod.r * 2.0 - 1.0;
	texel.rgb = clamp(texel.rgb + brightness_offset, 0.0, 1.0);
	texel.a *= v_mod.a;
	COLOR = texel;
}
