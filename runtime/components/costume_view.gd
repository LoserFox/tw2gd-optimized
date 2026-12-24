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
var _sparse_size := Vector2i.ZERO
var _trim_rect := Vector4i(0, 0, 0, 0)
var _material_dirty := false
var _effects_zero := true
static var _axes := {}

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
	if _cached_costume_index != costume_index or _cached_texture == null:
		_cached_costume_index = costume_index
		_cached_texture = actor.costume_texture(costume_index)
	texture = _cached_texture
	if texture == null:
		return
	var sparse := Vector2i(texture.get_size()) if texture.has_meta(&"sparse_sheet") else Vector2i.ZERO
	var trim: Vector4i = texture.get_meta(&"trim_rect") if texture.has_meta(&"trim_rect") else Vector4i(0, 0, 0, 0)
	if sparse != _sparse_size or trim != _trim_rect:
		_sparse_size = sparse
		_trim_rect = trim
		if actor.visible:
			_sync_material(actor, "", false)
			_material_dirty = false
		else:
			_material_dirty = true
	offset = texture.get_size() * 0.5 - Vector2(outfit[1], outfit[2])
	if flip_h:
		offset.x *= -1
	if not _material_dirty and material is ShaderMaterial and material != shared_brightness_material():
		material.set_shader_parameter("logical_skin_size", texture.get_size() / float(outfit[3]))

func flush_material(actor) -> void:
	if _material_dirty:
		_material_dirty = false
		_sync_material(actor, "", false)

func set_effect(actor, effect: String, value: float, relative := false) -> void:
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
	if actor.visible:
		_material_dirty = false
		_sync_material(actor, effect, true)
		if actor.clock:
			actor.clock.mark_redraw()
	else:
		_material_dirty = true

func _sync_material(actor, effect: String, refresh: bool) -> void:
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
	for effect in effects:
		effects[effect] = 0.0
	_effects_zero = true
	if actor.visible:
		_material_dirty = false
		_sync_material(actor, "", false)
		if actor.clock:
			actor.clock.mark_redraw()
	else:
		_material_dirty = true
