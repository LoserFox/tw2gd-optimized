extends Node2D
# Composed Scratch actor root (Node2D). Visuals, pen drawing, audio, speech
# bubbles and collision live in modular child component nodes under
# res://compat/components/. When constructed programmatically via Actor.new() (e.g.
# headless tests without a .tscn), missing components are created lazily.

const Collision = preload("res://compat/collision.gd")
const sMath = preload("res://compat/s_math.gd")
const CostumeView = preload("res://compat/components/costume_view.gd")
const PenEmitter = preload("res://compat/components/pen_emitter.gd")
const AudioEmitter = preload("res://compat/components/audio_emitter.gd")
const SpeechBubble = preload("res://compat/components/speech_bubble.gd")
const CollisionSensor = preload("res://compat/components/collision_sensor.gd")

@export var scratch_assets: Resource

var sprite: CostumeView
var pen_comp: PenEmitter
var audio_comp: Node
var speech_comp: Node2D
var collision_comp: Node

const MAX_COLLISION_IMAGES := 32
var collision_images := {}
var collision_image_order: Array[int] = []
var collision_matrix_cache := PackedFloat32Array()
var collision_inverse_cache := PackedFloat32Array()

static var _zero_effects := {"color": 0.0, "fisheye": 0.0, "whirl": 0.0, "pixelate": 0.0, "mosaic": 0.0, "brightness": 0.0, "ghost": 0.0}
static var _default_pen_params := {"color": 66.66, "saturation": 100.0, "brightness": 100.0, "transparency": 0.0}
const _EMPTY_PARAMS: Array = []
var _last_xf_ang: float = NAN
var _last_xf_sc: float = NAN
var _last_xf_x: Vector2 = Vector2.RIGHT
var _last_xf_y: Vector2 = Vector2.DOWN
var _last_xf_ang2: float = NAN
var _last_xf_sc2: float = NAN
var _last_xf_x2: Vector2 = Vector2.RIGHT
var _last_xf_y2: Vector2 = Vector2.DOWN
var _half_w: float = 240.0
var _half_h: float = 180.0

func _ready() -> void:
	_bind_components()

func _bind_components() -> void:
	if sprite == null:
		sprite = get_node_or_null("Sprite") as CostumeView
	if pen_comp == null:
		pen_comp = get_node_or_null("Pen") as PenEmitter
	if audio_comp == null:
		audio_comp = get_node_or_null("Audio")
	if speech_comp == null:
		speech_comp = get_node_or_null("Speech") as Node2D
	if collision_comp == null:
		collision_comp = get_node_or_null("Collision")

func _ensure_sprite() -> CostumeView:
	if sprite == null:
		sprite = get_node_or_null("Sprite") as CostumeView
	if sprite == null:
		sprite = CostumeView.new()
		sprite.name = "Sprite"
		add_child(sprite)
	return sprite

func _ensure_pen() -> PenEmitter:
	if pen_comp == null:
		pen_comp = get_node_or_null("Pen") as PenEmitter
	if pen_comp == null:
		pen_comp = PenEmitter.new()
		pen_comp.name = "Pen"
		add_child(pen_comp)
	return pen_comp

func _ensure_audio() -> Node:
	if audio_comp == null:
		audio_comp = get_node_or_null("Audio")
	if audio_comp == null:
		audio_comp = AudioEmitter.new()
		audio_comp.name = "Audio"
		add_child(audio_comp)
	return audio_comp

func _ensure_speech() -> Node2D:
	if speech_comp == null:
		speech_comp = get_node_or_null("Speech") as Node2D
	if speech_comp == null:
		speech_comp = SpeechBubble.new()
		speech_comp.name = "Speech"
		add_child(speech_comp)
	return speech_comp

func _ensure_collision() -> Node:
	if collision_comp == null:
		collision_comp = get_node_or_null("Collision")
	if collision_comp == null:
		collision_comp = CollisionSensor.new()
		collision_comp.name = "Collision"
		add_child(collision_comp)
	return collision_comp

# Forwarded Sprite2D properties so Collision, PenCanvas, Main and existing
# scripts access visuals uniformly without requiring Sprite2D as the root.
var texture: Texture2D:
	get: return sprite.texture if sprite else null
	set(v): _ensure_sprite().texture = v
var offset: Vector2:
	get: return sprite.offset if sprite else Vector2.ZERO
	set(v): _ensure_sprite().offset = v
var centered: bool:
	get: return sprite.centered if sprite else true
	set(v): _ensure_sprite().centered = v
var flip_h: bool:
	get: return sprite.flip_h if sprite else false
	set(v): _ensure_sprite().flip_h = v
var flip_v: bool:
	get: return sprite.flip_v if sprite else false
	set(v): _ensure_sprite().flip_v = v
var effects: Dictionary:
	get: return sprite.sync_effects_dict() if sprite else _zero_effects
var outfit_is_svg: bool:
	get: return sprite.outfit_is_svg if sprite else false
	set(v): _ensure_sprite().outfit_is_svg = v
var _cached_costume_index: int:
	get: return sprite._cached_costume_index if sprite else -1
	set(v): _ensure_sprite()._cached_costume_index = v

func get_rect() -> Rect2:
	return sprite.get_rect() if sprite else Rect2()

# Forwarded optional Pen properties.
var pen_is_down: bool:
	get: return pen_comp.pen_is_down if pen_comp else false
	set(v): _ensure_pen().pen_is_down = v
var pen_diameter: float:
	get: return pen_comp.pen_diameter if pen_comp else 1.0
	set(v): _ensure_pen().pen_diameter = v
var pen_params: Dictionary:
	get: return pen_comp.pen_params if pen_comp else _default_pen_params
	set(v): _ensure_pen().pen_params = v
var pen_shade: float:
	get: return pen_comp.pen_shade if pen_comp else 50.0
	set(v): _ensure_pen().pen_shade = v
var pen_ink: Color:
	get: return pen_comp.pen_ink if pen_comp else Color.BLUE
	set(v): _ensure_pen().pen_ink = v

# Forwarded optional Audio properties.
var audio_library: Array:
	get: return audio_comp.audio_library if audio_comp else []
	set(v):
		if audio_comp != null or not v.is_empty():
			_ensure_audio().audio_library = v
var sound_volume: float:
	get: return audio_comp.sound_volume if audio_comp else 100.0
	set(v): _ensure_audio().sound_volume = v
var sound_pitch: float:
	get: return audio_comp.sound_pitch if audio_comp else 0.0
	set(v): _ensure_audio().sound_pitch = v
var sound_pan: float:
	get: return audio_comp.sound_pan if audio_comp else 0.0
	set(v): _ensure_audio().sound_pan = v

# Forwarded optional Speech properties.
var speech_usage: int:
	get: return speech_comp.speech_usage if speech_comp else 0
var speech_kind: String:
	get: return speech_comp.speech_kind if speech_comp else "say"

static func _shared_brightness_material() -> ShaderMaterial:
	return CostumeView.shared_brightness_material()

func collision_image() -> Image:
	var tex := texture
	if not tex:
		return null
	var key := tex.get_instance_id()
	if collision_images.has(key):
		collision_image_order.erase(key)
		collision_image_order.append(key)
		return collision_images[key]
	var img := _expand_sheet(tex) if tex.has_meta(&"sparse_sheet") else tex.get_image()
	collision_images[key] = img
	collision_image_order.append(key)
	while collision_image_order.size() > MAX_COLLISION_IMAGES:
		collision_images.erase(collision_image_order.pop_front())
	return img

# The bitmap oracle expects logical pixel coordinates, even at alpha 1/255.
# Expand only if a CPU query actually needs this costume.
static func _expand_sheet(tex: Texture2D) -> Image:
	var sheet: Image = tex.get_meta(&"sparse_sheet")
	var size := Vector2i(tex.get_size())
	var box: Vector4i = tex.get_meta(&"trim_rect") if tex.has_meta(&"trim_rect") else Vector4i(0, 0, size.x, size.y)
	var rows := int(tex.get_meta(&"page_rows")) if tex.has_meta(&"page_rows") else (size.y + 31) >> 5
	var full := Image.create_empty(size.x, size.y, false, Image.FORMAT_RGBA8)
	full.fill(Color.TRANSPARENT)
	for y in ((box.w + 31) >> 5):
		for x in ((box.z + 31) >> 5):
			var slot := sheet.get_pixel(x, y).a8 - 1
			if slot < 0: continue
			var dst := Vector2i(box.x, box.y) + Vector2i(x, y) * 32
			var src := Vector2i((slot & 7) * 32, rows + (slot >> 3) * 32)
			var extent := Vector2i(mini(32, box.z - x * 32), mini(32, box.w - y * 32))
			full.blit_rect(sheet, Rect2i(src, extent), dst)
	return full

func costume_texture(index: int) -> Texture2D:
	if index < 0 or index >= outfits.size():
		return null
	var tex: Texture2D = outfits[index][0]
	if tex != null:
		return tex
	if scratch_assets and scratch_assets.has_method("load_texture"):
		return scratch_assets.load_texture(index)
	return null

func sound_stream(index: int) -> AudioStream:
	var lib := audio_library
	if index < 0 or index >= lib.size():
		return null
	var stream: AudioStream = lib[index][1]
	if stream != null:
		return stream
	if scratch_assets and scratch_assets.has_method("load_sound"):
		return scratch_assets.load_sound(index)
	return null

var stage
var clock
var is_clone := false
var edge_states := {}
var _setup_complete := false
var scratch_name := ""
var scratch_x: float = 0.0
var scratch_y: float = 0.0
var heading: float = 90.0
var size_percent: float = 100.0
var _style_mode: int = 0
var style: String = "all around":
	set(value):
		style = value
		_style_mode = 0 if value == "all around" else (1 if value == "left-right" else 2)
var _costume_indices := {}
var _stamp_meta_list: Array = []
var _last_stamp_idx := -1
var _last_stamp_meta: Array = []
var _size_cache_costume := -1
var _size_cache_input := NAN
var _size_cache_output := NAN
var _size_cache_fencing := false
var _ref_valid := false
var _ref_x := NAN
var _ref_y := NAN
var _ref_heading := NAN
var _ref_size := NAN
var _ref_style := ""
var _ref_costume := -1
var outfits: Array = []:
	set(value):
		outfits = value
		_costume_indices.clear()
		_stamp_meta_list.clear()
		_last_stamp_idx = -1
		_last_stamp_meta = []
		_size_cache_costume = -1
		_cached_max_r_costume = -1
		_ref_valid = false
		if sprite:
			sprite.invalidate_cache()

# Costume metadata is shared by clones. Never load a texture just to find its name.
func _costume_index(label: String) -> int:
	if _costume_indices.is_empty():
		for i in outfits.size():
			var key: String = outfits[i][4]
			if not _costume_indices.has(key):
				_costume_indices[key] = i
	return _costume_indices.get(label, -1)

var costume: int = 0

func set_x(value: float) -> void:
	if _setup_complete and self == stage: return
	if _setup_complete and clock.renderer_semantics and clock.renderer_fencing:
		value = fenced_position(value, scratch_y)[0]
	if pen_comp and pen_comp.pen_is_down:
		var previous := Vector2(scratch_x, scratch_y)
		scratch_x = value
		pen_comp.move(self, previous)
	else:
		scratch_x = value
		if visible and clock:
			clock.mark_redraw()

func set_y(value: float) -> void:
	if _setup_complete and self == stage: return
	if _setup_complete and clock.renderer_semantics and clock.renderer_fencing:
		value = fenced_position(scratch_x, value)[1]
	if pen_comp and pen_comp.pen_is_down:
		var previous := Vector2(scratch_x, scratch_y)
		scratch_y = value
		pen_comp.move(self, previous)
	else:
		scratch_y = value
		if visible and clock:
			clock.mark_redraw()

func set_heading(value: float) -> void:
	heading = value
	if visible and _setup_complete: clock.mark_redraw()

func set_style(value: String) -> void:
	style = value
	if visible and _setup_complete: clock.mark_redraw()

func next_costume() -> void:
	if outfits.is_empty(): return
	costume = (costume + 1) % outfits.size()
	if _setup_complete and visible: clock.mark_redraw()

func setup(x: float, y: float, direction: float, percent: float, mode: String, shown: bool, images: Array, current: int) -> void:
	_bind_components()
	_ensure_sprite()
	clock = get_parent()
	stage = clock.get_child(0)
	_half_w = clock.stage_width * 0.5
	_half_h = clock.stage_height * 0.5
	scratch_x = x
	scratch_y = y
	heading = direction
	size_percent = percent
	style = mode
	visible = shown
	outfits = images
	costume = current
	refresh()
	_setup_complete = true

func refresh() -> void:
	if clock == null:
		return
	if _ref_valid and costume == _ref_costume and style == _ref_style and size_percent == _ref_size and (sprite == null or (not sprite._material_dirty and sprite.texture != null)) and speech_comp == null:
		if scratch_x == _ref_x and scratch_y == _ref_y and heading == _ref_heading:
			return
		if _style_mode == 0:
			if scratch_x != _ref_x or scratch_y != _ref_y:
				position = Vector2(_half_w + scratch_x, _half_h - scratch_y)
				_ref_x = scratch_x
				_ref_y = scratch_y
			if heading != _ref_heading:
				rotation_degrees = heading - 90.0
				_ref_heading = heading
			return
	if not _ref_valid or scratch_x != _ref_x or scratch_y != _ref_y:
		position = Vector2(_half_w + scratch_x, _half_h - scratch_y)
		_ref_x = scratch_x
		_ref_y = scratch_y
	if speech_comp:
		speech_comp.sync_position(position)
	var rot_changed := not _ref_valid or heading != _ref_heading or style != _ref_style
	if rot_changed:
		rotation_degrees = heading - 90.0 if _style_mode == 0 else 0.0
	if sprite == null:
		_ref_heading = heading
		_ref_style = style
		_ref_size = size_percent
		_ref_costume = costume
		_ref_valid = true
		return
	var flip_changed := false
	if rot_changed:
		var want_flip: bool = _style_mode == 1 and heading < 0.0
		if sprite.flip_h != want_flip:
			sprite.flip_h = want_flip
			flip_changed = true
		_ref_heading = heading
		_ref_style = style
	if outfits.is_empty():
		_ref_size = size_percent
		_ref_costume = costume
		_ref_valid = true
		return
	var outfit: Array = outfits[costume]
	var cos_changed := not _ref_valid or costume != _ref_costume or flip_changed or sprite._material_dirty or sprite.texture == null
	if cos_changed:
		sprite.apply_costume(self, outfit, costume)
		if visible and sprite._material_dirty:
			sprite.flush_material(self)
	if sprite.texture == null:
		_ref_valid = false
		return
	if not _ref_valid or size_percent != _ref_size or costume != _ref_costume:
		scale = Vector2.ONE * (size_percent / (100.0 * float(outfit[3])))
		_ref_size = size_percent
	_ref_costume = costume
	_ref_valid = true

func move_steps(distance: float) -> void:
	var radians := deg_to_rad(90.0 - heading)
	set_xy(scratch_x + cos(radians) * distance, scratch_y + sin(radians) * distance)

func turn_to(angle: float) -> void:
	if is_finite(angle):
		if angle > -180.0 and angle <= 180.0:
			if angle == heading:
				return
			heading = angle
		else:
			heading = fposmod(angle + 179.0, 360.0) - 179.0
		if visible and _setup_complete: clock.mark_redraw()

func switch_costume(value: Variant, known_index := -1) -> void:
	if outfits.is_empty():
		return
	if value is String and costume >= 0 and costume < outfits.size() and outfits[costume][4] == value:
		return
	if not (value is int or value is float):
		var label: String = value if value is String else text_of(value)
		# The editor may have reordered the generated costume library.
		if known_index >= 0 and known_index < outfits.size() and outfits[known_index][4] == label:
			if costume != known_index:
				costume = known_index
				if _setup_complete and visible: clock.mark_redraw()
			return
		var named := _costume_index(label)
		if named >= 0:
			if costume != named:
				costume = named
				if _setup_complete and visible: clock.mark_redraw()
			return
		if value == "next costume" or value == "previous costume":
			costume = posmod(costume + (1 if value == "next costume" else -1), outfits.size())
			if _setup_complete and visible: clock.mark_redraw()
			return
		if (value is String and value.strip_edges().is_empty()) or is_nan(raw_number(value)):
			return
	var index := scratch_round(raw_number(value) - 1)
	if not is_finite(index):
		index = 0
	costume = int(fposmod(index, float(outfits.size())))
	if _setup_complete and visible: clock.mark_redraw()

func set_xy(x: float, y: float) -> void:
	if _setup_complete:
		if self == stage: return
		if clock.renderer_semantics and clock.renderer_fencing:
			var position_values := fenced_position(x, y)
			x = position_values[0]; y = position_values[1]
	if pen_comp != null and pen_comp.pen_is_down:
		var previous := Vector2(scratch_x, scratch_y)
		scratch_x = x
		scratch_y = y
		pen_comp.move(self, previous)
	else:
		scratch_x = x
		scratch_y = y
		if visible and clock != null:
			clock.mark_redraw()

func set_pose(x: float, y: float, angle: float, percent: float, costume_val: Variant, known_index: int = -1, do_stamp: bool = false, post_size: bool = false) -> void:
	if _setup_complete:
		if self == stage:
			switch_costume(costume_val, known_index)
			if do_stamp:
				pen_stamp()
			return
		if clock.renderer_semantics and clock.renderer_fencing:
			set_xy(x, y)
			turn_to(angle)
			if post_size:
				switch_costume(costume_val, known_index)
				set_sprite_size(percent)
			else:
				set_sprite_size(percent)
				switch_costume(costume_val, known_index)
			if do_stamp:
				pen_stamp()
			return
	if pen_comp != null and pen_comp.pen_is_down:
		var previous := Vector2(scratch_x, scratch_y)
		scratch_x = x
		scratch_y = y
		pen_comp.move(self, previous)
	else:
		scratch_x = x
		scratch_y = y
	if is_finite(angle):
		if angle > -180.0 and angle <= 180.0:
			heading = angle
		else:
			heading = fposmod(angle + 179.0, 360.0) - 179.0
	if clock.renderer_semantics and percent < 0.0 and not outfits.is_empty():
		set_sprite_size(percent)
	else:
		size_percent = percent
	if known_index >= 0 and costume == known_index:
		pass
	elif not outfits.is_empty():
		if costume_val is String:
			if known_index >= 0 and known_index < outfits.size() and outfits[known_index][4] == costume_val:
				costume = known_index
			elif costume < 0 or costume >= outfits.size() or outfits[costume][4] != costume_val:
				var named: int = _costume_index(costume_val)
				if named >= 0:
					costume = named
				else:
					switch_costume(costume_val, known_index)
		else:
			switch_costume(costume_val, known_index)
	if visible and clock != null:
		clock.mark_redraw()
	if do_stamp:
		var pen = clock.pen
		if pen != null and not pen.headless and pen.cpu_ink == null and not pen.trace_enabled and sprite != null and not outfits.is_empty():
			var meta: Array = _last_stamp_meta if costume == _last_stamp_idx else _get_stamp_meta(costume)
			if not meta.is_empty():
				var ghost_alpha: float = sprite._ghost_alpha
				pen.has_ink = true
				pen.gpu_dirty = true
				pen.pen_rev += 1
				if not pen.patch_cache_key.is_empty():
					pen.patch_cache_key.clear()
				if ghost_alpha > 0.0:
					var pos := Vector2(_half_w + scratch_x, _half_h - scratch_y)
					var sc: float = size_percent * 0.01 * float(meta[3])
					var xf: Transform2D
					if _style_mode == 0 and heading != 90.0:
						if heading == _last_xf_ang and sc == _last_xf_sc:
							xf = Transform2D(_last_xf_x, _last_xf_y, pos)
						elif heading == _last_xf_ang2 and sc == _last_xf_sc2:
							var ta := _last_xf_ang; var ts := _last_xf_sc; var tx := _last_xf_x; var ty := _last_xf_y
							_last_xf_ang = _last_xf_ang2; _last_xf_sc = _last_xf_sc2; _last_xf_x = _last_xf_x2; _last_xf_y = _last_xf_y2
							_last_xf_ang2 = ta; _last_xf_sc2 = ts; _last_xf_x2 = tx; _last_xf_y2 = ty
							xf = Transform2D(_last_xf_x, _last_xf_y, pos)
						else:
							_last_xf_ang2 = _last_xf_ang; _last_xf_sc2 = _last_xf_sc; _last_xf_x2 = _last_xf_x; _last_xf_y2 = _last_xf_y
							var rad := deg_to_rad(heading - 90.0)
							var c := cos(rad) * sc
							var s := sin(rad) * sc
							_last_xf_x = Vector2(c, s)
							_last_xf_y = Vector2(-s, c)
							_last_xf_ang = heading
							_last_xf_sc = sc
							xf = Transform2D(_last_xf_x, _last_xf_y, pos)
					else:
						xf = Transform2D(Vector2(sc, 0.0), Vector2(0.0, sc), pos)
					var flip_h_val: bool = _style_mode == 1 and heading < 0.0
					var off: Vector2 = meta[2]
					if flip_h_val:
						off = Vector2(-off.x, off.y)
					var shader_params: Array
					if sprite._has_non_ghost:
						if not sprite._has_warp:
							if sprite._bri_eff == 100.0 and sprite._hue_eff == 0.0 and ghost_alpha == 1.0:
								shader_params = sprite._BRI100_PARAMS
							else:
								shader_params = sprite.nonwarp_stamp_params()
						else:
							var eff: Dictionary = sprite.sync_effects_dict()
							shader_params = [sprite._hue_eff, eff.fisheye, eff.whirl, eff.pixelate, eff.mosaic, sprite._bri_eff, sprite._ghost_eff, meta[1] * float(meta[3])]
					else:
						shader_params = _EMPTY_PARAMS
					var aabb_r: float = float(meta[4]) * absf(sc) + 2.0
					pen.pending.append([1, meta[0], xf, off, sprite.centered, flip_h_val, sprite.flip_v, ghost_alpha, shader_params, aabb_r])
				clock.redraw_requested = true
			return
		pen_stamp()

func fenced_position(x: float, y: float) -> Array:
	if not texture or size_percent == 0: return [x, y]
	refresh()
	collision_matrix_cache = Collision.matrix(self)
	var aabb := Collision.raw_bounds(self)
	var inset := floorf(minf(aabb[2] - aabb[0], aabb[3] - aabb[1]) / 2)
	var sx: float = clock.stage_width / 2.0 - minf(15, inset)
	var sy: float = clock.stage_height / 2.0 - minf(15, inset)
	var old_x := scratch_x if clock.high_quality else scratch_round(scratch_x)
	var old_y := scratch_y if clock.high_quality else scratch_round(scratch_y)
	var dx := x - old_x
	var dy := y - old_y
	if aabb[2] + dx < -sx: x = ceilf(old_x - (sx + aabb[2]))
	elif aabb[0] + dx > sx: x = floorf(old_x + (sx - aabb[0]))
	if aabb[3] + dy < -sy: y = ceilf(old_y - (sy + aabb[3]))
	elif aabb[1] + dy > sy: y = floorf(old_y + (sy - aabb[1]))
	return [x, y]

func set_sprite_size(value: float) -> void:
	if self == stage: return
	if clock.renderer_semantics and not outfits.is_empty():
		if not clock.renderer_fencing and value >= 0.0:
			if size_percent != value:
				size_percent = value
				if visible and _setup_complete: clock.mark_redraw()
			return
		if _size_cache_costume == costume and _size_cache_input == value and _size_cache_fencing == clock.renderer_fencing and size_percent == _size_cache_output:
			return
		var raw_input := value
		var outfit: Array = outfits[costume]
		# Use the same resolved texture as apply_costume while this costume
		# is active. Unrendered costume changes must resolve the new size.
		var tex: Texture2D = sprite._cached_texture if sprite and sprite._cached_costume_index == costume else null
		if tex == null:
			tex = costume_texture(costume)
		if tex == null:
			size_percent = value
			if visible and _setup_complete: clock.mark_redraw()
			return
		var width: float = tex.get_width() / float(outfit[3])
		var height: float = tex.get_height() / float(outfit[3])
		if width > 0 and height > 0:
			var minimum := minf(1, maxf(5 / width, 5 / height)) if clock.renderer_fencing else 0.0
			var maximum := minf(1.5 * clock.stage_width / width, 1.5 * clock.stage_height / height) if clock.renderer_fencing else INF
			value = clampf(value / 100, minimum, maximum) * 100
		_size_cache_costume = costume
		_size_cache_input = raw_input
		_size_cache_output = value
		_size_cache_fencing = clock.renderer_fencing
	if size_percent != value:
		size_percent = value
		if visible and _setup_complete: clock.mark_redraw()

func set_sprite_visible(value: bool) -> void:
	if self == stage: return
	if visible == value:
		return
	visible = value
	if value:
		if sprite and sprite._material_dirty:
			sprite.flush_material(self)
		clock.mark_redraw()

func key_pressed(key: Variant) -> bool:
	var key_name := text_of(key).to_lower()
	if clock.replay_enabled:
		return not clock.replay_keys.is_empty() if key_name == "any" else clock.replay_keys.has(key_name)
	var special := {"up arrow": KEY_UP, "down arrow": KEY_DOWN, "left arrow": KEY_LEFT, "right arrow": KEY_RIGHT, "space": KEY_SPACE, "enter": KEY_ENTER}
	if key_name == "any":
		return not clock.keys_down.is_empty()
	if clock.INPUT_ACTIONS.has(key_name):
		return clock.action_pressed(clock.INPUT_ACTIONS[key_name], key_name)
	if special.has(key_name):
		return Input.is_key_pressed(special[key_name])
	return key_name.length() == 1 and Input.is_key_pressed(key_name.to_upper().unicode_at(0))

# Component delegations.
func say_message(message: Variant, kind := "say") -> int:
	return _ensure_speech().say_message(message, kind)

func clear_speech(usage: int) -> void:
	if speech_comp:
		speech_comp.clear_speech(usage)

func set_brightness(value: float) -> void:
	if sprite != null:
		var clamped := clampf(value, -100.0, 100.0)
		if sprite._bri_eff == clamped:
			return
		if not visible:
			sprite._bri_eff = clamped
			sprite._effects_dict_dirty = true
			sprite._nonwarp_params_dirty = true
			sprite._effects_zero = false
			sprite._has_non_ghost = sprite._has_warp or sprite._hue_eff != 0.0 or clamped != 0.0
			sprite._material_dirty = true
			return
	_ensure_sprite().set_effect(self, "brightness", value, false)

func set_color_effect(value: float) -> void:
	if sprite != null:
		if sprite._hue_eff == value:
			return
		if not visible:
			sprite._hue_eff = value
			sprite._effects_dict_dirty = true
			sprite._nonwarp_params_dirty = true
			sprite._effects_zero = false
			sprite._has_non_ghost = sprite._has_warp or value != 0.0 or sprite._bri_eff != 0.0
			sprite._material_dirty = true
			return
	_ensure_sprite().set_effect(self, "color", value, false)

func set_ghost(value: float) -> void:
	if sprite != null:
		var clamped := clampf(value, 0.0, 100.0)
		if sprite._ghost_eff == clamped:
			return
		if not visible:
			sprite._ghost_eff = clamped
			sprite._ghost_alpha = 1.0 - clamped / 100.0
			sprite._effects_dict_dirty = true
			sprite._nonwarp_params_dirty = true
			sprite._effects_zero = false
			sprite._material_dirty = true
			return
	_ensure_sprite().set_effect(self, "ghost", value, false)

func set_effect(effect: String, value: float, relative := false) -> void:
	if sprite != null and not relative:
		if effect == "brightness":
			var clamped := clampf(value, -100.0, 100.0)
			if sprite._bri_eff == clamped:
				return
			if not visible:
				sprite._bri_eff = clamped
				sprite._effects_dict_dirty = true
				sprite._nonwarp_params_dirty = true
				sprite._effects_zero = false
				sprite._has_non_ghost = sprite._has_warp or sprite._hue_eff != 0.0 or clamped != 0.0
				sprite._material_dirty = true
				return
		elif effect == "color":
			if sprite._hue_eff == value:
				return
			if not visible:
				sprite._hue_eff = value
				sprite._effects_dict_dirty = true
				sprite._nonwarp_params_dirty = true
				sprite._effects_zero = false
				sprite._has_non_ghost = sprite._has_warp or value != 0.0 or sprite._bri_eff != 0.0
				sprite._material_dirty = true
				return
		elif effect == "ghost":
			var clamped := clampf(value, 0.0, 100.0)
			if sprite._ghost_eff == clamped:
				return
			if not visible:
				sprite._ghost_eff = clamped
				sprite._ghost_alpha = 1.0 - clamped / 100.0
				sprite._effects_dict_dirty = true
				sprite._nonwarp_params_dirty = true
				sprite._effects_zero = false
				sprite._material_dirty = true
				return
		elif effect == "whirl" or effect == "fisheye":
			var eff_d: Dictionary = sprite.sync_effects_dict()
			if eff_d[effect] == value:
				return
			if not visible:
				eff_d[effect] = value
				sprite._effects_zero = false
				var hw: bool = eff_d.fisheye != 0.0 or eff_d.whirl != 0.0 or eff_d.pixelate != 0.0 or eff_d.mosaic != 0.0
				sprite._has_warp = hw
				sprite._has_non_ghost = hw or sprite._hue_eff != 0.0 or sprite._bri_eff != 0.0
				sprite._material_dirty = true
				return
	_ensure_sprite().set_effect(self, effect, value, relative)

func clear_effects() -> void:
	if sprite == null or sprite._effects_zero:
		return
	if not visible and not sprite._has_warp:
		sprite._bri_eff = 0.0
		sprite._hue_eff = 0.0
		sprite._ghost_eff = 0.0
		sprite._ghost_alpha = 1.0
		sprite._effects_dict_dirty = true
		sprite._effects_zero = true
		sprite._has_non_ghost = false
		sprite._nonwarp_params_dirty = true
		sprite._material_dirty = true
		return
	sprite.clear_effects(self)

func pen_move(previous: Vector2) -> void:
	if pen_comp:
		pen_comp.move(self, previous)
	elif clock and visible:
		clock.mark_redraw()

func pen_down() -> void:
	_ensure_pen().down(self)

func pen_up() -> void:
	if pen_comp:
		pen_comp.pen_is_down = false

func pen_clear() -> void:
	_ensure_pen().clear(self)

func pen_size(value: float, relative := false) -> void:
	if pen_comp != null:
		if not relative:
			var d := clampf(value, 1.0, 1200.0)
			pen_comp.pen_diameter = d
			return
		pen_comp.set_diameter(value, true)
		return
	_ensure_pen().set_diameter(value, relative)

func pen_param(param: String, value: float, relative := false) -> void:
	_ensure_pen().set_param(param, value, relative)

func pen_color_const(ink: Color, hex: String, r8: int, g8: int, b8: int) -> void:
	var pc := pen_comp
	if pc != null:
		if pc._last_hex_color == hex:
			return
		pc.pen_ink = ink
		pc._last_hex_color = hex
		pc._last_num_color = -1
		pc._hsv_rgb = Vector3i(r8, g8, b8)
		pc._hsv_dirty = true
		return
	_ensure_pen().set_color_const(ink, hex, r8, g8, b8)

func pen_color(value: Variant) -> void:
	if pen_comp != null:
		if value is String:
			if value == pen_comp._last_hex_color:
				return
		elif value is float:
			if is_finite(value) and (int(value) & 0xffffffff) == pen_comp._last_num_color:
				return
		elif value is int:
			if (value & 0xffffffff) == pen_comp._last_num_color:
				return
	_ensure_pen().set_color(value)

func pen_legacy(value: float, hue: bool, relative: bool) -> void:
	_ensure_pen().set_legacy(value, hue, relative)

func _get_stamp_meta(idx: int) -> Array:
	if idx == _last_stamp_idx:
		return _last_stamp_meta
	if idx >= 0 and idx < _stamp_meta_list.size():
		var cached: Variant = _stamp_meta_list[idx]
		if cached != null:
			_last_stamp_idx = idx
			_last_stamp_meta = cached
			return cached
	var tex: Texture2D = costume_texture(idx)
	if tex == null:
		return []
	var outfit: Array = outfits[idx]
	var tex_size := tex.get_size()
	var base_off := tex_size * 0.5 - Vector2(outfit[1], outfit[2])
	var inv_res := 1.0 / float(outfit[3])
	var max_r := Vector2(absf(base_off.x) + tex_size.x * 0.5, absf(base_off.y) + tex_size.y * 0.5).length()
	var entry := [tex, tex_size, base_off, inv_res, max_r]
	if _stamp_meta_list.size() <= idx:
		_stamp_meta_list.resize(outfits.size())
	_stamp_meta_list[idx] = entry
	_last_stamp_idx = idx
	_last_stamp_meta = entry
	return entry

var _cached_max_r_costume: int = -1
var _cached_max_r: float = 0.0

func costume_max_radius() -> float:
	if _cached_max_r_costume == costume:
		return _cached_max_r
	if outfits.is_empty():
		return 0.0
	var meta := _get_stamp_meta(costume)
	if meta.is_empty():
		return 0.0
	_cached_max_r_costume = costume
	_cached_max_r = float(meta[4]) * float(meta[3])
	return _cached_max_r

func pen_stamp() -> void:
	var pen = clock.pen
	if pen == null:
		pen = clock.get_pen()
	if pen.cpu_ink == null and not pen.trace_enabled and sprite != null and not outfits.is_empty():
		var meta: Array = _last_stamp_meta if costume == _last_stamp_idx else _get_stamp_meta(costume)
		if meta.is_empty():
			return
		var ghost_alpha: float = sprite._ghost_alpha
		if ghost_alpha <= 0.0:
			pen.has_ink = true
			pen.gpu_dirty = true
			pen.pen_rev += 1
			if not pen.patch_cache_key.is_empty():
				pen.patch_cache_key.clear()
			clock.redraw_requested = true
			return
		var pos := Vector2(_half_w + scratch_x, _half_h - scratch_y)
		var sc: float = size_percent * 0.01 * float(meta[3])
		var xf: Transform2D
		if _style_mode == 0 and heading != 90.0:
			xf = Transform2D(deg_to_rad(heading - 90.0), Vector2(sc, sc), 0.0, pos)
		else:
			xf = Transform2D(Vector2(sc, 0.0), Vector2(0.0, sc), pos)
		var flip_h_val: bool = _style_mode == 1 and heading < 0.0
		var off: Vector2 = meta[2]
		if flip_h_val:
			off = Vector2(-off.x, off.y)
		var shader_params: Array
		if sprite._has_non_ghost:
			if not sprite._has_warp:
				if sprite._bri_eff == 100.0 and sprite._hue_eff == 0.0 and ghost_alpha == 1.0:
					shader_params = sprite._BRI100_PARAMS
				else:
					shader_params = sprite.nonwarp_stamp_params()
			else:
				var eff: Dictionary = sprite.sync_effects_dict()
				shader_params = [sprite._hue_eff, eff.fisheye, eff.whirl, eff.pixelate, eff.mosaic, sprite._bri_eff, sprite._ghost_eff, meta[1] * float(meta[3])]
		else:
			shader_params = _EMPTY_PARAMS
		var aabb_r: float = float(meta[4]) * absf(sc) + 2.0
		pen.has_ink = true
		pen.gpu_dirty = true
		pen.pen_rev += 1
		if not pen.patch_cache_key.is_empty():
			pen.patch_cache_key.clear()
		if not pen.headless:
			pen.pending.append([1, meta[0], xf, off, sprite.centered, flip_h_val, sprite.flip_v, ghost_alpha, shader_params, aabb_r])
		elif pen.analytic_enabled and pen.analytic_valid:
			if pen.analytic_flushed.size() >= pen.ANALYTIC_MAX_OPS:
				pen.analytic_valid = false
				pen.analytic_flushed.clear()
			else:
				pen.analytic_flushed.append([1, meta[0], xf, off, sprite.centered, flip_h_val, sprite.flip_v, ghost_alpha, shader_params, aabb_r])
		clock.redraw_requested = true
		return
	_ensure_pen().stamp(self)

func set_xy_fast(x: float, y: float) -> void:
	if _setup_complete and self == stage: return
	if _setup_complete and clock.renderer_semantics and clock.renderer_fencing:
		set_xy(x, y)
		return
	if pen_comp and pen_comp.pen_is_down:
		var previous := Vector2(scratch_x, scratch_y)
		scratch_x = x
		scratch_y = y
		pen_comp.move(self, previous)
	else:
		scratch_x = x
		scratch_y = y
		if clock and visible:
			clock.mark_redraw()

func pen_draw_segment(x0: float, y0: float, x1: float, y1: float) -> void:
	if _setup_complete and self == stage: return
	if _setup_complete and clock.renderer_semantics and clock.renderer_fencing:
		set_xy(x0, y0)
		pen_down()
		set_xy(x1, y1)
		pen_up()
		return
	scratch_x = x1
	scratch_y = y1
	var pc := pen_comp
	if pc != null:
		pc.pen_is_down = false
		var pen = clock.pen
		if pen != null and not pen.headless and pen.cpu_ink == null and not pen.trace_enabled and pc.pen_ink.a >= 1.0:
			var diam: float = pc.pen_diameter
			var ink: Color = pc.pen_ink
			var off := 0.5 if diam == 1.0 or diam == 3.0 else 0.0
			var ox: float = pen.stage_width * 0.5 + off
			var oy: float = pen.stage_height * 0.5 - off
			var p0 := Vector2(x0 + ox, oy - y0)
			var p1 := Vector2(x1 + ox, oy - y1)
			pen.has_ink = true
			pen.gpu_dirty = true
			pen.pen_rev += 1
			if not pen.patch_cache_key.is_empty():
				pen.patch_cache_key.clear()
			if x0 != x1 and y0 != y1:
				pen.pending.append([0, p0, p0, diam, ink])
			pen.pending.append([0, p0, p1, diam, ink])
			clock.redraw_requested = true
			return
	_ensure_pen().draw_segment(self, Vector2(x0, y0), Vector2(x1, y1))

func pen_draw_segment_from_current(x1: float, y1: float) -> void:
	if _setup_complete and self == stage: return
	if _setup_complete and clock.renderer_semantics and clock.renderer_fencing:
		pen_draw_segment(scratch_x, scratch_y, x1, y1)
		return
	var x0 := scratch_x
	var y0 := scratch_y
	scratch_x = x1
	scratch_y = y1
	var pc := pen_comp
	if pc != null:
		pc.pen_is_down = false
		var pen = clock.pen
		if pen != null and not pen.headless and pen.cpu_ink == null and not pen.trace_enabled and pc.pen_ink.a >= 1.0:
			var diam: float = pc.pen_diameter
			var ink: Color = pc.pen_ink
			var off := 0.5 if diam == 1.0 or diam == 3.0 else 0.0
			var ox: float = pen.stage_width * 0.5 + off
			var oy: float = pen.stage_height * 0.5 - off
			var p0 := Vector2(x0 + ox, oy - y0)
			var p1 := Vector2(x1 + ox, oy - y1)
			pen.has_ink = true
			pen.gpu_dirty = true
			pen.pen_rev += 1
			if not pen.patch_cache_key.is_empty():
				pen.patch_cache_key.clear()
			if x0 != x1 and y0 != y1:
				pen.pending.append([0, p0, p0, diam, ink])
			pen.pending.append([0, p0, p1, diam, ink])
			clock.redraw_requested = true
			return
	_ensure_pen().draw_segment(self, Vector2(x0, y0), Vector2(x1, y1))

func pen_draw_segments(segments: PackedVector2Array) -> void:
	var n := segments.size()
	if n < 2 or (_setup_complete and self == stage):
		return
	if _setup_complete and clock.renderer_semantics and clock.renderer_fencing:
		var i := 0
		while i + 1 < n:
			set_xy(segments[i].x, segments[i].y)
			pen_down()
			set_xy(segments[i + 1].x, segments[i + 1].y)
			pen_up()
			i += 2
		return
	var last := segments[n - 1]
	scratch_x = last.x
	scratch_y = last.y
	var pc := pen_comp
	if pc != null:
		pc.pen_is_down = false
		var pen = clock.pen
		if pen != null and not pen.headless and pen.cpu_ink == null and not pen.trace_enabled and pc.pen_ink.a >= 1.0:
			var diam: float = pc.pen_diameter
			var ink: Color = pc.pen_ink
			var off := 0.5 if diam == 1.0 or diam == 3.0 else 0.0
			var ox: float = pen.stage_width * 0.5 + off
			var oy: float = pen.stage_height * 0.5 - off
			var all_aligned := true
			var k := 0
			while k + 1 < n:
				var a := segments[k]
				var b := segments[k + 1]
				if a.x != b.x and a.y != b.y:
					all_aligned = false
					break
				k += 2
			var shifted := PackedVector2Array()
			var x0 := INF
			var y0 := INF
			var x1 := -INF
			var y1 := -INF
			if all_aligned:
				shifted.resize(n)
				for idx in n:
					var s := segments[idx]
					var pt := Vector2(s.x + ox, oy - s.y)
					shifted[idx] = pt
					if pt.x < x0: x0 = pt.x
					if pt.y < y0: y0 = pt.y
					if pt.x > x1: x1 = pt.x
					if pt.y > y1: y1 = pt.y
			else:
				var j := 0
				while j + 1 < n:
					var a := segments[j]
					var b := segments[j + 1]
					var p0 := Vector2(a.x + ox, oy - a.y)
					var p1 := Vector2(b.x + ox, oy - b.y)
					if a.x != b.x and a.y != b.y:
						shifted.append(p0)
						shifted.append(p0)
					shifted.append(p0)
					shifted.append(p1)
					if p0.x < x0: x0 = p0.x
					if p0.y < y0: y0 = p0.y
					if p0.x > x1: x1 = p0.x
					if p0.y > y1: y1 = p0.y
					if p1.x < x0: x0 = p1.x
					if p1.y < y0: y0 = p1.y
					if p1.x > x1: x1 = p1.x
					if p1.y > y1: y1 = p1.y
					j += 2
			pen.has_ink = true
			pen.gpu_dirty = true
			pen.pen_rev += 1
			if not pen.patch_cache_key.is_empty():
				pen.patch_cache_key.clear()
			pen.pending.append([2, shifted, diam, ink, x0, y0, x1, y1])
			clock.redraw_requested = true
			return
	_ensure_pen().draw_segments(self, segments)

func set_sound_effect(effect: String, value: float, relative: bool) -> void:
	_ensure_audio().set_sound_effect(effect, value, relative)

func clear_sound_effects() -> void:
	if audio_comp:
		audio_comp.clear_sound_effects()

func play_sound(value: Variant, wait: bool, context = null) -> void:
	if audio_comp == null:
		return
	await audio_comp.play(self, value, wait, context)

func stop_audio() -> void:
	if audio_comp:
		audio_comp.stop_all()

func set_sound_volume(value: float, relative: bool) -> void:
	_ensure_audio().set_volume(value, relative)

func get_broadcast_keys() -> Array:
	return []

func get_broadcast_handlers() -> Dictionary:
	return {}

func has_poll_hats() -> bool:
	return false

func enqueue_broadcast(message: String, jobs: Array) -> void:
	var added: Array = call("broadcast_hat", message)
	if not added.is_empty():
		jobs.append_array(added)

# Scratch math, list, string and sensing utilities.
static func raw_number(value: Variant) -> float: return sMath.raw_number(value)
static func number(value: Variant) -> float: return sMath.number(value)
static func truth(value: Variant) -> bool: return sMath.truth(value)
static func text_of(value: Variant) -> String: return sMath.text(value)
static func not_actually_zero(value: Variant) -> bool: return sMath.not_actually_zero(value)
static func compare(a: Variant, b: Variant) -> int: return sMath.compare(a, b)
static func scratch_round(value: float) -> float: return sMath.round_value(value)
static func scratch_integer(value: Variant) -> bool: return sMath.is_integer(value)
static func scratch_mod(left: float, right: float) -> float: return sMath.mod(left, right)
static func exact_float(bits: String) -> float: return sMath.exact_float(bits)
static func scratch_tan(angle: float) -> float: return sMath.tan_deg(angle)
static func scratch_asin(value: float) -> float: return sMath.asin_deg(value)
static func scratch_acos(value: float) -> float: return sMath.acos_deg(value)
static func limit_precision(value: float) -> float: return sMath.limit_precision(value)
static func scratch_sin(value: float) -> float: return sMath.sin_deg(value)
static func scratch_cos(value: float) -> float: return sMath.cos_deg(value)
static func scratch_int32(value: Variant) -> float: return sMath.int32(value)
static func scratch_add(a: Variant, b: Variant) -> float: return sMath.add(a, b)
static func scratch_subtract(a: Variant, b: Variant) -> float: return sMath.subtract(a, b)
static func scratch_multiply(a: Variant, b: Variant) -> float: return sMath.multiply(a, b)
static func scratch_divide(a: Variant, b: Variant) -> float: return sMath.divide(a, b)
static func scratch_equal(a: Variant, b: Variant) -> bool: return sMath.equal(a, b)
static func scratch_less(a: Variant, b: Variant) -> bool: return sMath.less(a, b)
static func scratch_greater(a: Variant, b: Variant) -> bool: return sMath.greater(a, b)
static func compatible_operator(op: String, a: Variant, b: Variant) -> Variant: return sMath.compatible_operator(op, a, b)
static func native_candidate(op: String, a: Variant, b: Variant) -> Array: return sMath.native_candidate(op, a, b)
static func equivalent_operator_result(expected: Variant, candidate: Variant) -> bool: return sMath.equivalent_result(expected, candidate)
static func native_operator(op: String, a: Variant, b: Variant) -> Variant: return sMath.native_operator(op, a, b)

func list_index(items: Array, index: Variant) -> int:
	return list_position(items.size(), index)

func list_get(items: Array, index: Variant) -> Variant:
	if index is float and not is_nan(index) and index >= 1.0 and index < float(items.size()) + 1.0:
		return items[floori(index) - 1]
	var i := list_index(items, index)
	return items[i] if i >= 0 else ""

func list_get_num(items: Array, index: float) -> float:
	if index >= 1.0 and index < float(items.size()) + 1.0:
		var v: Variant = items[floori(index) - 1]
		if v is float:
			return 0.0 if is_nan(v) else v
		return sMath.number(v)
	return 0.0

func list_delete(items: Array, index: Variant) -> void:
	if index is String and index == "all":
		items.clear()
		return
	var i := list_index(items, index)
	if i >= 0:
		items.remove_at(i)

func list_replace(items: Array, index: Variant, value: Variant) -> void:
	if index is float and index >= 1.0 and index < float(items.size()) + 1.0:
		items[floori(index) - 1] = value
		return
	var i := list_index(items, index)
	if i >= 0:
		items[i] = value

static func list_find(items: Array, value: Variant) -> int:
	for i in items.size():
		if compare(items[i], value) == 0:
			return i + 1
	return 0

func list_insert(items: Array, index: Variant, value: Variant) -> void:
	var i := list_position(items.size() + 1, index)
	if i >= 0:
		items.insert(i, value)

func list_position(length: int, index: Variant) -> int:
	if index is String:
		if index == "last":
			return length - 1
		if index == "random" or index == "any":
			return floori(clock.random_unit() * length) if length > 0 else -1
	var n := number(index)
	if not is_finite(n) or n < 1.0 or n >= float(length) + 1.0:
		return -1
	return floori(n) - 1

func scratch_random(a: Variant, b: Variant, ints: bool, floats: bool) -> float:
	var na: float
	var nb: float
	if a is float and b is float:
		na = 0.0 if is_nan(a) else a
		nb = 0.0 if is_nan(b) else b
	else:
		na = number(a)
		nb = number(b)
	if na == nb:
		return na
	var low := minf(na, nb)
	var high := maxf(na, nb)
	if ints or (not floats and scratch_integer(a) and scratch_integer(b)):
		return floorf(clock.random_unit() * ((high + 1.0) - low)) + low
	return clock.random_unit() * (high - low) + low

func target_position(value: Variant) -> Variant:
	var target_name := text_of(value)
	if target_name == "_mouse_":
		return clock.mouse_scratch
	if target_name == "_random_":
		return Vector2(scratch_round(float(clock.stage_width) * (clock.random_unit() - 0.5)), scratch_round(float(clock.stage_height) * (clock.random_unit() - 0.5)))
	for actor in clock.actors:
		if actor.scratch_name == target_name:
			return Vector2(actor.scratch_x, actor.scratch_y)
	return null

func go_to_target(value: Variant) -> void:
	var destination = target_position(value)
	if destination is Vector2:
		set_xy(destination.x, destination.y)

func point_towards(value: Variant) -> void:
	if value == "_random_":
		turn_to(scratch_round(clock.random_unit() * 360.0) - 180.0)
		return
	var destination = target_position(value)
	if destination is Vector2:
		var delta: Vector2 = destination - Vector2(scratch_x, scratch_y)
		turn_to(90.0 - rad_to_deg(atan2(delta.y, delta.x)))

func costume_bounds() -> Rect2:
	refresh()
	return transform * get_rect()

func bounce_at_edge() -> void:
	var bounds := costume_bounds()
	var distance := [maxf(0.0, bounds.position.x), maxf(0.0, bounds.position.y),
		maxf(0.0, clock.stage_width - bounds.end.x), maxf(0.0, clock.stage_height - bounds.end.y)]
	var edge := distance.find(distance.min())
	if distance[edge] > 0.0:
		return
	var velocity := Vector2.from_angle(deg_to_rad(heading - 90.0))
	if edge == 0:
		velocity.x = maxf(0.2, absf(velocity.x))
	elif edge == 1:
		velocity.y = maxf(0.2, absf(velocity.y))
	elif edge == 2:
		velocity.x = -maxf(0.2, absf(velocity.x))
	else:
		velocity.y = -maxf(0.2, absf(velocity.y))
	turn_to(rad_to_deg(velocity.angle()) + 90.0)
	bounds = costume_bounds()
	var dx := maxf(0.0, -bounds.position.x) - maxf(0.0, bounds.end.x - clock.stage_width)
	var dy := maxf(0.0, -bounds.position.y) - maxf(0.0, bounds.end.y - clock.stage_height)
	set_xy(scratch_x + dx, scratch_y - dy)

func copy_actor_state(other) -> void:
	_bind_components()
	_ensure_sprite()
	_setup_complete = false
	_ref_valid = false
	sprite.invalidate_cache()
	if pen_comp:
		pen_comp.pen_is_down = false
	set_xy(other.scratch_x, other.scratch_y)
	heading = other.heading
	size_percent = other.size_percent
	style = other.style
	visible = other.visible
	costume = other.costume
	if other.audio_comp:
		var ae := _ensure_audio()
		ae.sound_volume = other.audio_comp.sound_volume
		ae.sound_pitch = other.audio_comp.sound_pitch
		ae.sound_pan = other.audio_comp.sound_pan
	clear_effects()
	for effect in other.effects:
		if other.effects[effect] != 0.0:
			set_effect(effect, other.effects[effect])
	if other.pen_comp:
		_ensure_pen().copy_from(other.pen_comp)
	edge_states = other.edge_states.duplicate()
	refresh()
	_setup_complete = true

static func utf16_length(text: String) -> int:
	if text.is_empty():
		return 0
	return text.to_utf16_buffer().size() / 2

static var _last_bmp_text: String = ""

static func letter_of(index: Variant, text: String) -> String:
	var numeric: float = index if index is float else raw_number(index)
	if not is_finite(numeric) or numeric < 1.0 or numeric > 9007199254740991.0:
		return ""
	var i := int(numeric) - 1
	var n := text.length()
	if i < 0 or n == 0:
		return ""
	# Fast path for index 0 (first UTF-16 unit never depends on prior chars).
	if i == 0:
		if text.unicode_at(0) <= 0xffff:
			return text[0]
		push_error("Scratch UTF-16 lone surrogate cannot be represented by a Godot String")
		return ""
	# Fast path for index 1 on 1-char BMP strings (common in Scratch type-tag checks).
	if i == 1 and n == 1:
		if text.unicode_at(0) <= 0xffff:
			return ""
		push_error("Scratch UTF-16 lone surrogate cannot be represented by a Godot String")
		return ""
	# Fast path for BMP strings (no UTF-16 surrogate pairs): O(1) direct index with cached BMP check.
	if i < n:
		if text == _last_bmp_text:
			return text[i]
		if text.to_utf16_buffer().size() == n * 2:
			_last_bmp_text = text
			return text[i]
	for c in text:
		if c.unicode_at(0) > 0xffff:
			if i < 2:
				push_error("Scratch UTF-16 lone surrogate cannot be represented by a Godot String")
				return ""
			i -= 2
		else:
			if i == 0:
				return c
			i -= 1
	return ""

static func list_contents(items: Array) -> String:
	var texts := PackedStringArray()
	var one_character := true
	for item in items:
		var text := "" if is_same(item, null) else text_of(item)
		texts.append(text)
		one_character = one_character and utf16_length(text) == 1
	return ("" if one_character else " ").join(texts)

func find_original_actor(name_value: String):
	if name_value == "_stage_":
		return stage
	for actor in clock.actors:
		if actor != stage and not actor.is_clone and actor.scratch_name == name_value:
			return actor
	return null

func read_of(object_name: String, property: String) -> Variant:
	var actor = find_original_actor(object_name)
	if actor == null:
		return 0.0
	if property == "volume":
		return actor.sound_volume
	if actor == stage:
		match property:
			"background #", "backdrop #":
				return float(actor.costume + 1)
			"backdrop name":
				return actor.outfits[actor.costume][4]
	else:
		match property:
			"x position": return actor.scratch_x
			"y position": return actor.scratch_y
			"direction": return actor.heading
			"size": return actor.size_percent
			"costume #": return float(actor.costume + 1)
			"costume name": return actor.outfits[actor.costume][4]
	return actor.scalar_by_name(property)

func distance_to_target(target_name: String) -> float:
	if self == stage:
		return 10000.0
	var destination = target_position(target_name)
	if destination is Vector2:
		return Vector2(scratch_x, scratch_y).distance_to(destination)
	return 10000.0

func calendar_value(field: String) -> float:
	var now := Time.get_datetime_dict_from_unix_time(int(clock.unix_msec() / 1000.0)) if is_finite(clock.replay_epoch_ms) else Time.get_datetime_dict_from_system()
	if field == "dayofweek":
		return float(now.weekday + 1)
	if field == "date":
		return float(now.day)
	return float(now.get(field, 0))

func probe_operator(site: String, op: String, a: Variant, b: Variant) -> Variant:
	var expected = compatible_operator(op, a, b)
	var trial := native_candidate(op, a, b)
	var result: String = "invalid" if not trial[0] else ("match" if equivalent_operator_result(expected, trial[1]) else "diff")
	clock.record_operator(site, result, op, [a, b], expected, trial)
	return expected

func compatible_function(op: String, args: Array) -> Variant:
	var a: Variant = args[0]
	match op:
		"round": return scratch_round(a)
		"sin": return scratch_sin(a)
		"cos": return scratch_cos(a)
		"tan": return scratch_tan(a)
		"asin": return scratch_asin(a)
		"acos": return scratch_acos(a)
		"atan": return atan(a) * 180.0 / PI
		"mod": return scratch_mod(a, args[1])
		"length": return float(utf16_length(a))
		"letter": return letter_of(a, args[1])
		"list_get": return list_get(a, args[1])
		"list_index": return float(list_find(a, args[1]))
		"list_has": return list_find(a, args[1]) > 0
	return null

static func native_function_candidate(op: String, args: Array) -> Array:
	var a: Variant = args[0]
	if op in ["round", "sin", "cos", "tan", "asin", "acos", "atan", "mod"]:
		if not (a is float or a is int) or not is_finite(float(a)):
			return [false, null, "native math domain requires finite number"]
		if op in ["asin", "acos"] and absf(a) > 1.0:
			return [false, null, "inverse trigonometric argument outside [-1,1]"]
		match op:
			"round": return [true, roundf(a)]
			"sin": return [true, sin(deg_to_rad(a))]
			"cos": return [true, cos(deg_to_rad(a))]
			"tan": return [true, tan(deg_to_rad(a))]
			"asin": return [true, rad_to_deg(asin(a))]
			"acos": return [true, rad_to_deg(acos(a))]
			"atan": return [true, rad_to_deg(atan(a))]
			"mod":
				var b: Variant = args[1]
				if not (b is float or b is int) or not is_finite(float(b)) or b == 0.0:
					return [false, null, "native remainder divisor zero/non-finite"]
				return [true, fmod(a, b)]
	if op == "length": return [true, float(a.length())]
	if op == "letter":
		var text: String = args[1]
		var n := raw_number(a)
		if not is_finite(n) or n < 1 or n >= text.length() + 1.0:
			return [false, null, "native String.substr index outside code-point range"]
		return [true, text.substr(int(n) - 1, 1)]
	if op == "list_get":
		var index: Variant = args[1]
		var n := raw_number(index)
		if not is_finite(n) or n < 1 or n >= a.size() + 1.0:
			return [false, null, "native Array index outside range or special Scratch index"]
		return [true, a[floori(n) - 1]]
	if op == "list_index": return [true, float(a.find(args[1]) + 1)]
	if op == "list_has": return [true, a.has(args[1])]
	return [false, null, "unsupported native function candidate"]

func probe_native_function(site: String, op: String, args: Array) -> Variant:
	var expected = compatible_function(op, args)
	var trial := native_function_candidate(op, args)
	var result: String = "invalid" if not trial[0] else ("match" if equivalent_operator_result(expected, trial[1]) else "diff")
	clock.record_operator(site, result, op, args, expected, trial)
	return expected

func native_function(op: String, args: Array) -> Variant:
	var a: Variant = args[0]
	# Use the Godot built-in only in domains where equivalence is proven
	# for all possible inputs; trial profiles explore beyond this proof.
	match op:
		"round":
			if a >= 0 and is_finite(a): return roundf(a)
		"mod":
			var b: Variant = args[1]
			if is_finite(a) and is_finite(b) and b != 0.0:
				var remainder := fmod(a, b)
				if remainder / b >= 0.0: return remainder
		"length":
			if a.to_utf16_buffer().size() == a.length() * 2: return float(a.length())
		"letter":
			var text: String = args[1]
			if text.to_utf16_buffer().size() == text.length() * 2:
				var n := raw_number(a)
				if is_finite(n) and n >= 1 and n < text.length() + 1.0: return text.substr(int(n) - 1, 1)
		"list_get":
			var n := raw_number(args[1])
			if is_finite(n) and n >= 1 and n < a.size() + 1.0: return a[floori(n) - 1]
	return compatible_function(op, args)
