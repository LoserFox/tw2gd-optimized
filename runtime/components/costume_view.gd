extends Sprite2D
# Visual costume & graphic-effect component attached as the "Sprite" child of
# an Actor scene (Node2D root). Keeps texture filtering, offset, flip, shared
# brightness shader and ghost-only fast paths isolated from gameplay logic.

const EFFECT_SHADER = preload("res://compat/effects.gdshader")
const BRIGHTNESS_SHADER = preload("res://compat/brightness.gdshader")
static var _brightness_material: ShaderMaterial

var effects := {"color": 0.0, "fisheye": 0.0, "whirl": 0.0, "pixelate": 0.0, "mosaic": 0.0, "brightness": 0.0, "ghost": 0.0}
var outfit_is_svg := false
var _cached_costume_index := -1
var _cached_texture: Texture2D
var _cached_tex_size := Vector2.ZERO
var _cached_sparse := Vector2i.ZERO
var _cached_trim := Vector4i(0, 0, 0, 0)
var _sparse_size := Vector2i.ZERO
var _trim_rect := Vector4i(0, 0, 0, 0)
var _material_dirty := false
var _effects_zero := true
var _effects_dict_dirty := false
var _ghost_eff := 0.0
var _ghost_alpha := 1.0
var _has_non_ghost := false
var _has_warp := false
var _hue_eff := 0.0
var _bri_eff := 0.0
var _nonwarp_params: Array = []
var _nonwarp_params_dirty := true
static var _axes := {}
static var _nonwarp_cache := {}
const _BRI100_PARAMS: Array = [0.0, 0.0, 0.0, 0.0, 0.0, 100.0, 0.0, Vector2.ZERO]

func sync_effects_dict() -> Dictionary:
	if _effects_dict_dirty:
		effects["brightness"] = _bri_eff
		effects["color"] = _hue_eff
		effects["ghost"] = _ghost_eff
		_effects_dict_dirty = false
	return effects

func nonwarp_stamp_params() -> Array:
	if _nonwarp_params_dirty:
		var g: float = _ghost_eff
		if _hue_eff == 0.0 and _bri_eff == 100.0 and g == 0.0:
			_nonwarp_params = _BRI100_PARAMS
		else:
			var key := Vector3(_hue_eff, _bri_eff, g)
			var cached: Variant = _nonwarp_cache.get(key)
			if cached != null:
				_nonwarp_params = cached
			else:
				_nonwarp_params = [_hue_eff, 0.0, 0.0, 0.0, 0.0, _bri_eff, g, Vector2.ZERO]
				if _nonwarp_cache.size() < 128:
					_nonwarp_cache[key] = _nonwarp_params
		_nonwarp_params_dirty = false
	return _nonwarp_params

static func _axis(length: int, vertical: bool) -> Texture2D:
	var key := -length if vertical else length
	if not _axes.has(key):
		var data := PackedByteArray()
		data.resize(length * 2)
		for i in length:
			data.encode_u16(i * 2, i)
		var axis := Image.create_from_data(1 if vertical else length, length if vertical else 1, false, Image.FORMAT_RG8, data)
		_axes[key] = ImageTexture.create_from_image(axis)
	return _axes[key]

func _set_sheet_parameters() -> void:
	material.set_shader_parameter("sparse_size", _sparse_size)
	material.set_shader_parameter("trim_rect", _trim_rect)
	if _sparse_size != Vector2i.ZERO:
		material.set_shader_parameter("sparse_x", _axis(_sparse_size.x, false))
		material.set_shader_parameter("sparse_y", _axis(_sparse_size.y, true))
		var rows := 0
		if texture != null and texture.has_meta(&"page_rows"):
			rows = int(texture.get_meta(&"page_rows"))
		material.set_shader_parameter("page_rows", rows)

static func shared_brightness_material() -> ShaderMaterial:
	if not _brightness_material:
		_brightness_material = ShaderMaterial.new()
		_brightness_material.shader = BRIGHTNESS_SHADER
	return _brightness_material

static func has_hue_or_warp_effect(eff: Dictionary) -> bool:
	return (
		eff.color != 0.0
		or eff.fisheye != 0.0
		or eff.whirl != 0.0
		or eff.pixelate != 0.0
		or eff.mosaic != 0.0
	)

static func has_non_ghost_effect(eff: Dictionary) -> bool:
	return has_hue_or_warp_effect(eff) or eff.brightness != 0.0

func invalidate_cache() -> void:
	_cached_costume_index = -1
	_cached_texture = null

func apply_costume(actor, outfit: Array, costume_index: int) -> void:
	outfit_is_svg = outfit[5] if outfit.size() > 5 else false
	var changed := _cached_costume_index != costume_index or _cached_texture == null
	if changed:
		_cached_costume_index = costume_index
		_cached_texture = actor.costume_texture(costume_index)
		if _cached_texture != null:
			_cached_tex_size = _cached_texture.get_size()
			_cached_sparse = Vector2i(_cached_tex_size) if _cached_texture.has_meta(&"sparse_sheet") else Vector2i.ZERO
			_cached_trim = _cached_texture.get_meta(&"trim_rect") if _cached_texture.has_meta(&"trim_rect") else Vector4i(0, 0, 0, 0)
		else:
			_cached_tex_size = Vector2.ZERO
			_cached_sparse = Vector2i.ZERO
			_cached_trim = Vector4i(0, 0, 0, 0)
	if texture != _cached_texture:
		texture = _cached_texture
	if texture == null:
		return
	if _cached_sparse != _sparse_size or _cached_trim != _trim_rect:
		_sparse_size = _cached_sparse
		_trim_rect = _cached_trim
		if actor.visible:
			_sync_material(actor, "", false)
			_material_dirty = false
		else:
			_material_dirty = true
	var off := _cached_tex_size * 0.5 - Vector2(outfit[1], outfit[2])
	if flip_h:
		off.x = -off.x
	if offset != off:
		offset = off
	if not _material_dirty and material is ShaderMaterial and material != shared_brightness_material():
		material.set_shader_parameter("logical_skin_size", _cached_tex_size / float(outfit[3]))

func flush_material(actor) -> void:
	if _material_dirty:
		_material_dirty = false
		_sync_material(actor, "", false)

func set_effect(actor, effect: String, value: float, relative := false) -> void:
	if _effects_dict_dirty:
		sync_effects_dict()
	if not effects.has(effect):
		return
	var next_val: float = (effects[effect] if relative else 0.0) + value
	if effect == "ghost":
		next_val = clampf(next_val, 0.0, 100.0)
	elif effect == "brightness":
		next_val = clampf(next_val, -100.0, 100.0)
	if next_val == effects[effect]:
		return
	effects[effect] = next_val
	_effects_zero = false
	if effect == "ghost":
		_ghost_eff = next_val
		_ghost_alpha = 1.0 - next_val / 100.0
		_nonwarp_params_dirty = true
	elif effect == "color":
		_hue_eff = next_val
		_nonwarp_params_dirty = true
		_has_non_ghost = _has_warp or _hue_eff != 0.0 or _bri_eff != 0.0
	elif effect == "brightness":
		_bri_eff = next_val
		_nonwarp_params_dirty = true
		_has_non_ghost = _has_warp or _hue_eff != 0.0 or _bri_eff != 0.0
	else:
		_has_warp = (
			effects.fisheye != 0.0
			or effects.whirl != 0.0
			or effects.pixelate != 0.0
			or effects.mosaic != 0.0
		)
		_has_non_ghost = _has_warp or _hue_eff != 0.0 or _bri_eff != 0.0
	if actor.visible:
		_material_dirty = false
		_sync_material(actor, effect, true)
		if actor.clock:
			actor.clock.mark_redraw()
	else:
		_material_dirty = true

func _sync_material(actor, effect: String, refresh: bool) -> void:
	if _effects_dict_dirty:
		sync_effects_dict()
	var ghost_alpha := 1.0 - clampf(effects.ghost, 0.0, 100.0) / 100.0
	if ghost_alpha <= 0.0 and _sparse_size == Vector2i.ZERO:
		material = null
		self_modulate = Color(1.0, 1.0, 1.0, 0.0)
	elif has_hue_or_warp_effect(effects) or _sparse_size != Vector2i.ZERO:
		self_modulate = Color.WHITE
		var shared := shared_brightness_material()
		if not material or material == shared:
			var shader_material := ShaderMaterial.new()
			shader_material.shader = EFFECT_SHADER
			material = shader_material
			for eff_key in effects:
				material.set_shader_parameter("hue_shift" if eff_key == "color" else eff_key, effects[eff_key])
			_set_sheet_parameters()
			if refresh: actor.refresh()
		elif effect.is_empty():
			_set_sheet_parameters()
			for key in effects:
				material.set_shader_parameter("hue_shift" if key == "color" else key, effects[key])
		else:
			material.set_shader_parameter("hue_shift" if effect == "color" else effect, effects[effect])
	elif effects.brightness == -100.0:
		material = null
		self_modulate = Color(0.0, 0.0, 0.0, ghost_alpha)
	elif effects.brightness != 0.0:
		material = shared_brightness_material()
		self_modulate = Color((effects.brightness + 100.0) / 200.0, 1.0, 1.0, ghost_alpha)
	else:
		material = null
		self_modulate = Color(1.0, 1.0, 1.0, ghost_alpha)

func clear_effects(actor) -> void:
	if _effects_zero:
		return
	if _bri_eff != 0.0:
		effects["brightness"] = 0.0
		_bri_eff = 0.0
	if _hue_eff != 0.0:
		effects["color"] = 0.0
		_hue_eff = 0.0
	if _ghost_alpha != 1.0:
		effects["ghost"] = 0.0
		_ghost_eff = 0.0
		_ghost_alpha = 1.0
	if _has_warp:
		effects["fisheye"] = 0.0
		effects["whirl"] = 0.0
		effects["pixelate"] = 0.0
		effects["mosaic"] = 0.0
		_has_warp = false
	_effects_zero = true
	_effects_dict_dirty = false
	_has_non_ghost = false
	_nonwarp_params_dirty = true
	if actor.visible:
		_material_dirty = false
		_sync_material(actor, "", false)
		if actor.clock:
			actor.clock.mark_redraw()
	else:
		_material_dirty = true
