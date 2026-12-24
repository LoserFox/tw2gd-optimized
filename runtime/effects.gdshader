shader_type canvas_item;
render_mode unshaded;

// Scratch effect parameters use stage units, not Godot's screen UV.
uniform float hue_shift = 0.0;
uniform float fisheye = 0.0;
uniform float whirl = 0.0;
uniform float pixelate = 0.0;
uniform float mosaic = 0.0;
uniform float brightness = 0.0;
uniform float ghost = 0.0;
uniform vec2 logical_skin_size = vec2(1.0);
uniform ivec2 sparse_size = ivec2(0);
uniform ivec4 trim_rect = ivec4(0, 0, 0, 0);
uniform int page_rows = 0;
uniform sampler2D sparse_x : filter_nearest, repeat_disable;
uniform sampler2D sparse_y : filter_nearest, repeat_disable;

// Use the device's own nearest sampler at the original resolution. At texel
// edges, truncating uv * size in GLSL can select the neighboring pixel.
int unpack_axis(vec2 rg) {
	ivec2 bytes = ivec2(rg * 255.0 + 0.5);
	return bytes.x + bytes.y * 256;
}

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

void fragment() {
	vec2 uv = UV;
	if (mosaic != 0.0) {
		float tiles = clamp(floor((abs(mosaic) + 10.0) / 10.0 + 0.5), 1.0, 512.0);
		uv = fract(uv * tiles);
	}
	if (pixelate != 0.0) {
		vec2 grid = max(logical_skin_size, vec2(0.001)) / (abs(pixelate) / 10.0);
		uv = (floor(uv * grid) + 0.5) / grid;
	}
	if (whirl != 0.0) {
		vec2 relative = uv - 0.5;
		float influence = max(1.0 - 2.0 * length(relative), 0.0);
		float angle = radians(whirl) * influence * influence;
		uv = vec2(cos(angle) * relative.x - sin(angle) * relative.y,
			sin(angle) * relative.x + cos(angle) * relative.y) + 0.5;
	}
	if (fisheye != 0.0) {
		vec2 centered = uv * 2.0 - 1.0;
		float radius = length(centered);
		if (radius > 0.000001) {
			float displaced = pow(min(radius, 1.0), max(0.0, (fisheye + 100.0) / 100.0)) * max(radius, 1.0);
			uv = 0.5 + centered / radius * displaced * 0.5;
		}
	}
	// Godot's ordinary Sprite2D textures use straight alpha.
	uv = clamp(uv, vec2(0.0), vec2(1.0));
	vec4 texel;
	if (sparse_size.x > 0) {
		// UV warps operate on the original canvas. Map into the packed alpha box
		// first, then look up the tile: everything outside the box is transparent.
		ivec2 pixel = ivec2(unpack_axis(texture(sparse_x, vec2(uv.x, 0.5)).rg),
			unpack_axis(texture(sparse_y, vec2(0.5, uv.y)).rg)) - trim_rect.xy;
		if (pixel.x < 0 || pixel.y < 0 || pixel.x >= trim_rect.z || pixel.y >= trim_rect.w) { discard; }
		int slot = int(texelFetch(TEXTURE, pixel / 32, 0).a * 255.0 + 0.5) - 1;
		if (slot < 0) { discard; }
		ivec2 origin = ivec2(slot % 8, slot / 8) * 32;
		origin.y += page_rows;
		texel = texelFetch(TEXTURE, origin + pixel % 32, 0);
	} else {
		texel = texture(TEXTURE, uv);
	}
	if (hue_shift != 0.0) {
		vec3 hsv = to_hsv(texel.rgb);
		if (hsv.z < 0.055) {
			hsv = vec3(0.0, 1.0, 0.055);
		} else if (hsv.y < 0.09) {
			hsv.xy = vec2(0.0, 0.09);
		}
		hsv.x = fract(hsv.x + hue_shift / 200.0);
		texel.rgb = from_hsv(hsv);
	}
	texel.rgb = clamp(texel.rgb + clamp(brightness, -100.0, 100.0) / 100.0, 0.0, 1.0);
	texel.a *= 1.0 - clamp(ghost, 0.0, 100.0) / 100.0;
	COLOR = texel;
}
