shader_type canvas_item;
render_mode unshaded;

// Single-draw-call Pen batch shader:
// - Strokes use UV.x < 0.0 and output vertex COLOR directly.
// - Stamps sample the dynamic shelf atlas (TEXTURE) and fetch per-stamp
//   (hue_shift, brightness, ghost_alpha) from the 256x1 RGBA32F param_tex.
uniform sampler2D param_tex : filter_nearest, repeat_disable;

varying vec4 v_color;
varying vec2 v_uv;

vec3 to_hsv(vec3 color) {
	float maximum = max(color.r, max(color.g, color.b));
	float minimum = min(color.r, min(color.g, color.b));
	float delta = maximum - minimum;
	float hue = 0.0;
	if (delta > 0.000001) {
		if (maximum == color.r) {
			hue = (color.g - color.b) / delta;
		} else if (maximum == color.g) {
			hue = (color.b - color.r) / delta + 2.0;
		} else {
			hue = (color.r - color.g) / delta + 4.0;
		}
	}
	return vec3(fract(hue / 6.0), maximum > 0.0 ? delta / maximum : 0.0, maximum);
}

vec3 from_hsv(vec3 hsv) {
	vec3 ramps = clamp(abs(fract(hsv.x + vec3(0.0, 2.0/3.0, 1.0/3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0);
	return hsv.z * mix(vec3(1.0), ramps, hsv.y);
}

void vertex() {
	v_color = COLOR;
	v_uv = UV;
}

void fragment() {
	if (v_uv.x < 0.0 || v_uv.y < 0.000732421875) {
		if (v_uv.x > 0.00146484375) {
			vec2 d = (v_uv - vec2(4.5 / 2048.0, 0.5 / 2048.0)) * 4096.0;
			if (dot(d, d) > 1.0) {
				discard;
			}
		}
		COLOR = v_color;
	} else {
		vec4 texel = texture(TEXTURE, v_uv);
		float slot = floor(v_color.r * 255.0 + 0.5);
		vec4 p = texture(param_tex, vec2((slot + 0.5) / 256.0, 0.5));
		if (p.x != 0.0) {
			vec3 hsv = to_hsv(texel.rgb);
			if (hsv.z < 0.055) {
				hsv = vec3(0.0, 1.0, 0.055);
			} else if (hsv.y < 0.09) {
				hsv.xy = vec2(0.0, 0.09);
			}
			hsv.x = fract(hsv.x + p.x / 200.0);
			texel.rgb = from_hsv(hsv);
		}
		texel.rgb = clamp(texel.rgb + clamp(p.y, -100.0, 100.0) / 100.0, 0.0, 1.0);
		texel.a *= p.z;
		COLOR = texel;
	}
}
