extends Node2D
# Persistent stage-sized Pen surface backed by RenderingServer draw lists and a
# dynamic shelf atlas + shared RGBA32F parameter LUT shader.
#
# Strokes, unshaded stamps, and color/brightness/ghost stamps are ALL merged
# into ONE CanvasItem and ONE draw call while preserving strict painter's order.
# Only geometric warp shaders (fisheye/whirl/pixelate/mosaic), oversized
# textures (> 512x512), or atlas/LUT overflow break the batch.
#
# In windowed GPU mode, touching_color() reads directly from the rendered GPU
# surface (flushed mid-frame on demand and cached until the next Pen mutation)
# instead of re-rasterizing stamps on the CPU in GDScript. In headless mode,
# the exact CPU rasterizer remains active for offline reference tests.

var surface: SubViewport
var canvas_root: Node2D
var direct_root: Node2D
var display_sprite: Sprite2D
var _direct_mode := false
var _direct_cmds: Array = []
var _analytic_shared := false
var _single_batch_ci := RID()
var _single_batch_parent := RID()
var _target_parent_ci: RID
var premul_material: ShaderMaterial
var patch_vp: SubViewport
var patch_root: Node2D
var patch_items: Array[RID] = []
var patch_cache_key: Array = []
var patch_cache_data := PackedByteArray()
var patch_cache_origin := Vector2i.ZERO
var pen_rev := 0
const PATCH_SIZE := 64
var pending: Array = []
var active_items: Array[RID] = []
var item_pool: Array[RID] = []
var shader_pool: Array[ShaderMaterial] = []
var shader_pool_last: Array = []
var shader_pool_cursor := 0
var clear_pending := true
var in_flight := false
var trace_enabled := false
var trace_events: Array = []
var headless := false
var has_ink := false
var cpu_enabled := false
var cpu_ink: Image
var gpu_image: Image
var gpu_data: PackedByteArray
var gpu_dirty := true
const CPU_TILE := 32
var cpu_pending: Dictionary = {}
var stage_width := 480
var stage_height := 360
const ANALYTIC_MAX_OPS := 4096
var analytic_enabled := false
var analytic_valid := true
var analytic_flushed: Array = []
const EFFECT_SHADER = preload("res://compat/effects.gdshader")
const BATCH_SHADER = preload("res://compat/pen_batch.gdshader")
const EFFECT_UNIFORMS := ["hue_shift", "fisheye", "whirl", "pixelate", "mosaic", "brightness", "ghost"]
const Collision = preload("res://compat/collision.gd")

const ATLAS_SIZE := 2048
const ATLAS_MAX_DIM := 1024
const ATLAS_PAD := 1
const MAX_PARAM_SLOTS := 256
const STROKE_UV := Vector2(-1.0, -1.0)
const STROKE_SRC_RECT := Rect2(0.0, 0.0, 1.0, 1.0)
const DOT_SRC_RECT := Rect2(4.0, 0.0, 1.0, 1.0)
const STROKE_UNIT_RECT := Rect2(0.0, -1.0, 1.0, 2.0)
const CAP_SEGMENTS := 12
const DOT_SEGMENTS := 16
const DOT8_SEGMENTS := 8

var atlas_image: Image
var atlas_texture: ImageTexture
var atlas_entries: Dictionary = {}
var atlas_x := 0
var atlas_y := 2
var atlas_row_h := 0
var atlas_dirty := false
var atlas_full_this_frame := false

var param_image: Image
var param_texture: ImageTexture
var param_material: ShaderMaterial
var param_map: Dictionary = {}
var param_count := 0
var param_dirty := false
var _param_cache := PackedColorArray()
var _slot_colors := PackedColorArray()
var _last_p_hue := 0.0
var _last_p_bri := 0.0
var _last_p_alpha := 1.0
var _last_p_slot := 0

var b_pts := PackedVector2Array()
var b_uvs := PackedVector2Array()
var b_cols := PackedColorArray()
var b_idxs := PackedInt32Array()
var _b_vlen := 0
var _b_ilen := 0
const EMPTY_PARAMS: Array = []

static var _dot_cos: PackedFloat32Array
static var _dot_sin: PackedFloat32Array
static var _dot8_cos: PackedFloat32Array
static var _dot8_sin: PackedFloat32Array
static var _dot_pts: PackedVector2Array
static var _dot_uvs: PackedVector2Array
static var _dot_idxs: PackedInt32Array
static var _dot8_pts: PackedVector2Array
static var _dot8_uvs: PackedVector2Array
static var _dot8_idxs: PackedInt32Array

static func _ensure_trig() -> void:
	if _dot_cos.size() == DOT_SEGMENTS:
		return
	_dot_cos.resize(DOT_SEGMENTS)
	_dot_sin.resize(DOT_SEGMENTS)
	_dot_pts.resize(DOT_SEGMENTS)
	_dot_uvs.resize(DOT_SEGMENTS)
	for i in DOT_SEGMENTS:
		var a := TAU * float(i) / float(DOT_SEGMENTS)
		var c := cos(a)
		var s := sin(a)
		_dot_cos[i] = c
		_dot_sin[i] = s
		_dot_pts[i] = Vector2(c, s)
		_dot_uvs[i] = STROKE_UV
	_dot_idxs.resize((DOT_SEGMENTS - 2) * 3)
	for i in (DOT_SEGMENTS - 2):
		var k := i * 3
		_dot_idxs[k] = 0
		_dot_idxs[k + 1] = i + 1
		_dot_idxs[k + 2] = i + 2
	_dot8_cos.resize(DOT8_SEGMENTS)
	_dot8_sin.resize(DOT8_SEGMENTS)
	_dot8_pts.resize(DOT8_SEGMENTS)
	_dot8_uvs.resize(DOT8_SEGMENTS)
	for i in DOT8_SEGMENTS:
		var a8 := TAU * float(i) / float(DOT8_SEGMENTS)
		var c8 := cos(a8)
		var s8 := sin(a8)
		_dot8_cos[i] = c8
		_dot8_sin[i] = s8
		_dot8_pts[i] = Vector2(c8, s8)
		_dot8_uvs[i] = STROKE_UV
	_dot8_idxs.resize((DOT8_SEGMENTS - 2) * 3)
	for i in (DOT8_SEGMENTS - 2):
		var k8 := i * 3
		_dot8_idxs[k8] = 0
		_dot8_idxs[k8 + 1] = i + 1
		_dot8_idxs[k8 + 2] = i + 2

class StampSnapshot extends RefCounted:
	var texture: Texture2D
	var effects: Dictionary
	var outfits: Array
	var costume: int
	var size_percent: float
	var heading: float
	var style: String
	var scratch_x: float
	var scratch_y: float
	var outfit_is_svg: bool
	var collision_matrix_cache: PackedFloat32Array
	var collision_inverse_cache: PackedFloat32Array
	var collision_images: Dictionary
	var clock
	func freeze(actor) -> void:
		clock=actor.clock
		texture=actor.texture
		effects=actor.effects.duplicate()
		outfits=actor.outfits
		costume=actor.costume
		size_percent=actor.size_percent
		heading=actor.heading
		style=actor.style
		scratch_x=actor.scratch_x
		scratch_y=actor.scratch_y
		outfit_is_svg=actor.outfit_is_svg
		collision_matrix_cache=actor.collision_matrix_cache
		collision_inverse_cache=actor.collision_inverse_cache
		collision_images=actor.collision_images
	func collision_image() -> Image:
		var key:=texture.get_instance_id()
		if not collision_images.has(key): collision_images[key]=texture.get_image()
		return collision_images[key]

func _ready() -> void:
	stage_width=get_parent().stage_width
	stage_height=get_parent().stage_height
	analytic_enabled = get_parent().get("analytic_collision") == true
	headless = DisplayServer.get_name() == "headless"
	# Only maintain the GDScript CPU rasterizer in headless mode; windowed runs
	# render on the GPU and read back the cached surface on demand.
	if cpu_enabled and headless:
		cpu_ink=Image.create_empty(stage_width,stage_height,false,Image.FORMAT_RGBA8)
		cpu_ink.fill(Color(0,0,0,0))
	trace_enabled = "--trace-visual" in OS.get_cmdline_user_args()
	z_index = -1
	if headless:
		return
	surface = SubViewport.new()
	surface.size = Vector2i(stage_width,stage_height)
	surface.transparent_bg = true
	surface.canvas_item_default_texture_filter = Viewport.DEFAULT_CANVAS_ITEM_TEXTURE_FILTER_NEAREST
	surface.render_target_update_mode = SubViewport.UPDATE_DISABLED
	surface.render_target_clear_mode = SubViewport.CLEAR_MODE_ONCE
	add_child(surface)
	canvas_root = Node2D.new()
	surface.add_child(canvas_root)
	_target_parent_ci = canvas_root.get_canvas_item()
	direct_root = Node2D.new()
	direct_root.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
	add_child(direct_root)
	var dci := direct_root.get_canvas_item()
	RenderingServer.canvas_item_set_custom_rect(dci, true, Rect2(0.0, 0.0, float(stage_width), float(stage_height)))
	RenderingServer.canvas_item_set_clip(dci, true)
	display_sprite = Sprite2D.new()
	display_sprite.centered = false
	display_sprite.texture = surface.get_texture()
	var alpha_shader := Shader.new()
	alpha_shader.code = "shader_type canvas_item; render_mode unshaded, blend_premul_alpha;"
	premul_material = ShaderMaterial.new()
	premul_material.shader = alpha_shader
	display_sprite.material = premul_material
	add_child(display_sprite)
	RenderingServer.frame_post_draw.connect(_complete_batch)

static func has_non_ghost_effect(effects: Dictionary) -> bool:
	return (
		effects.color != 0.0
		or effects.fisheye != 0.0
		or effects.whirl != 0.0
		or effects.pixelate != 0.0
		or effects.mosaic != 0.0
		or effects.brightness != 0.0
	)

static func has_warp_effect(effects: Dictionary) -> bool:
	return (
		effects.fisheye != 0.0
		or effects.whirl != 0.0
		or effects.pixelate != 0.0
		or effects.mosaic != 0.0
	)

func _ensure_batch_resources() -> void:
	_ensure_trig()
	if not atlas_image:
		atlas_image = Image.create_empty(ATLAS_SIZE, ATLAS_SIZE, false, Image.FORMAT_RGBA8)
		atlas_image.fill(Color(0, 0, 0, 0))
		atlas_texture = ImageTexture.create_from_image(atlas_image)
		atlas_dirty = false
	if not param_image:
		param_image = Image.create_empty(MAX_PARAM_SLOTS, 1, false, Image.FORMAT_RGBAF)
		param_image.fill(Color(0, 0, 0, 0))
		# Reserve slot 0 permanently for unshaded opaque stamps (hue=0, bri=0, alpha=1).
		var default_c := Color(0.0, 0.0, 1.0, 1.0)
		param_image.set_pixel(0, 0, default_c)
		param_texture = ImageTexture.create_from_image(param_image)
		param_material = ShaderMaterial.new()
		param_material.shader = BATCH_SHADER
		param_material.set_shader_parameter("param_tex", param_texture)
		_param_cache.resize(MAX_PARAM_SLOTS)
		_param_cache.fill(Color(0, 0, 0, 0))
		_param_cache[0] = default_c
		_slot_colors.resize(MAX_PARAM_SLOTS)
		for s in MAX_PARAM_SLOTS:
			_slot_colors[s] = Color(float(s) / 255.0, 0.0, 0.0, 1.0)
		param_map.clear()
		param_map[Vector3(0.0, 0.0, 1.0)] = 0
		param_count = 1
		param_dirty = false

func _atlas_lookup(tex: Texture2D) -> Variant:
	var cached: Variant = atlas_entries.get(tex)
	if cached != null:
		return cached
	var tex_size := tex.get_size()
	var tw := int(tex_size.x)
	var th := int(tex_size.y)
	if tw <= 0 or th <= 0 or tw > ATLAS_MAX_DIM or th > ATLAS_MAX_DIM or atlas_full_this_frame:
		return null
	if atlas_x + tw + ATLAS_PAD > ATLAS_SIZE:
		atlas_x = 0
		atlas_y += atlas_row_h + ATLAS_PAD
		atlas_row_h = 0
	if atlas_y + th + ATLAS_PAD > ATLAS_SIZE:
		atlas_full_this_frame = true
		return null
	var src_img := tex.get_image()
	if src_img == null or src_img.is_empty():
		return null
	if src_img.get_format() != Image.FORMAT_RGBA8:
		src_img = src_img.duplicate()
		src_img.convert(Image.FORMAT_RGBA8)
	if src_img.has_mipmaps():
		src_img = src_img.duplicate()
		src_img.clear_mipmaps()
	var dst := Vector2i(atlas_x, atlas_y)
	atlas_image.blit_rect(src_img, Rect2i(0, 0, mini(tw, src_img.get_width()), mini(th, src_img.get_height())), dst)
	atlas_dirty = true
	atlas_x += tw + ATLAS_PAD
	if th > atlas_row_h:
		atlas_row_h = th
	var inv_s := 1.0 / float(ATLAS_SIZE)
	var u0 := float(dst.x) * inv_s
	var v0 := float(dst.y) * inv_s
	var u1 := float(dst.x + tw) * inv_s
	var v1 := float(dst.y + th) * inv_s
	var ftw := float(tw)
	var fth := float(th)
	# Packed [u0, v0, u1, v1, tw, th, -tw*0.5, -th*0.5, src_rect] avoids secondary size lookups.
	var entry := [u0, v0, u1, v1, ftw, fth, -ftw * 0.5, -fth * 0.5, Rect2(float(dst.x), float(dst.y), ftw, fth)]
	atlas_entries[tex] = entry
	return entry

func _alloc_param_slot(hue_shift: float, brightness: float, ghost_alpha: float) -> int:
	if hue_shift == _last_p_hue and brightness == _last_p_bri and ghost_alpha == _last_p_alpha:
		return _last_p_slot
	if hue_shift == 0.0 and brightness == 0.0 and ghost_alpha == 1.0:
		_last_p_hue = 0.0
		_last_p_bri = 0.0
		_last_p_alpha = 1.0
		_last_p_slot = 0
		return 0
	var key := Vector3(hue_shift, brightness, ghost_alpha)
	var existing: Variant = param_map.get(key)
	if existing != null:
		var slot_e: int = int(existing)
		_last_p_hue = hue_shift
		_last_p_bri = brightness
		_last_p_alpha = ghost_alpha
		_last_p_slot = slot_e
		return slot_e
	if param_count >= MAX_PARAM_SLOTS:
		return -1
	var slot := param_count
	param_count += 1
	param_map[key] = slot
	var c := Color(hue_shift, brightness, ghost_alpha, 1.0)
	if _param_cache[slot] != c:
		_param_cache[slot] = c
		param_image.set_pixel(slot, 0, c)
		param_dirty = true
	_last_p_hue = hue_shift
	_last_p_bri = brightness
	_last_p_alpha = ghost_alpha
	_last_p_slot = slot
	return slot

func _invalidate_gpu_cache() -> void:
	gpu_dirty = true
	pen_rev += 1
	if not patch_cache_key.is_empty():
		patch_cache_key.clear()

func _acquire_item(draw_order: int) -> RID:
	var ci: RID = item_pool.pop_back() if not item_pool.is_empty() else RenderingServer.canvas_item_create()
	RenderingServer.canvas_item_clear(ci)
	RenderingServer.canvas_item_set_material(ci, RID())
	RenderingServer.canvas_item_set_parent(ci, _target_parent_ci)
	RenderingServer.canvas_item_set_draw_index(ci, draw_order)
	RenderingServer.canvas_item_set_visible(ci, true)
	active_items.append(ci)
	return ci

func _release_active_items() -> void:
	for ci in active_items:
		RenderingServer.canvas_item_clear(ci)
		RenderingServer.canvas_item_set_material(ci, RID())
		RenderingServer.canvas_item_set_visible(ci, false)
		item_pool.append(ci)
	active_items.clear()
	_single_batch_ci = RID()
	_single_batch_parent = RID()
	shader_pool_cursor = 0

func _acquire_shader_material_idx() -> int:
	var idx := shader_pool_cursor
	if idx >= shader_pool.size():
		var mat := ShaderMaterial.new()
		mat.shader = EFFECT_SHADER
		shader_pool.append(mat)
		shader_pool_last.append([NAN, NAN, NAN, NAN, NAN, NAN, NAN, Vector2(-1.0, -1.0)])
	shader_pool_cursor = idx + 1
	return idx

func _acquire_shader_material() -> ShaderMaterial:
	return shader_pool[_acquire_shader_material_idx()]

func clear_ink() -> void:
	has_ink = false
	_invalidate_gpu_cache()
	analytic_flushed = []
	_analytic_shared = false
	analytic_valid = true
	if cpu_ink:
		cpu_ink.fill(Color(0,0,0,0))
	cpu_pending.clear()
	pending.clear()
	_direct_cmds = []
	clear_pending = true
	if trace_enabled:
		trace_events.append(["clear"])

func stroke(start: Vector2, finish: Vector2, diameter: float, ink: Color) -> void:
	has_ink = true
	_invalidate_gpu_cache()
	var offset := 0.5 if diameter == 1.0 or diameter == 3.0 else 0.0
	var origin := Vector2(stage_width / 2.0 + offset, stage_height / 2.0 - offset)
	if cpu_ink:
		var radius:=Vector2.ONE*(diameter*0.5+0.5)
		var low:=(start.min(finish)+origin-radius).floor()
		var high:=(start.max(finish)+origin+radius).ceil()
		queue_cpu([start,finish,diameter,ink],Rect2(low,high-low+Vector2.ONE))
	if trace_enabled:
		trace_events.append(["stroke", start.x, -start.y, finish.x, -finish.y, diameter, ink.r, ink.g, ink.b, ink.a])
	if not headless:
		pending.append([0, start + origin, finish + origin, diameter, ink])
	elif analytic_enabled and analytic_valid:
		if analytic_flushed.size() >= ANALYTIC_MAX_OPS:
			analytic_valid = false
			analytic_flushed.clear()
		else:
			analytic_flushed.append([0, start + origin, finish + origin, diameter, ink])

func draw_segment(start: Vector2, finish: Vector2, diameter: float, ink: Color) -> void:
	stroke(start, finish, diameter, ink)

func draw_segments(segments: PackedVector2Array, diameter: float, ink: Color) -> void:
	var n := segments.size()
	if n < 2:
		return
	has_ink = true
	_invalidate_gpu_cache()
	var offset := 0.5 if diameter == 1.0 or diameter == 3.0 else 0.0
	var origin := Vector2(stage_width / 2.0 + offset, stage_height / 2.0 - offset)
	if cpu_ink or trace_enabled:
		var i := 0
		while i + 1 < n:
			stroke(segments[i], segments[i + 1], diameter, ink)
			i += 2
		return
	if not headless or (analytic_enabled and analytic_valid):
		var shifted := PackedVector2Array()
		shifted.resize(n)
		var x0 := INF
		var y0 := INF
		var x1 := -INF
		var y1 := -INF
		for i in n:
			var pt := segments[i] + origin
			shifted[i] = pt
			if pt.x < x0: x0 = pt.x
			if pt.y < y0: y0 = pt.y
			if pt.x > x1: x1 = pt.x
			if pt.y > y1: y1 = pt.y
		var cmd := [2, shifted, diameter, ink, x0, y0, x1, y1]
		if not headless:
			pending.append(cmd)
		elif analytic_flushed.size() >= ANALYTIC_MAX_OPS:
			analytic_valid = false
			analytic_flushed.clear()
		else:
			analytic_flushed.append(cmd)

func stamp(actor: Node2D) -> void:
	if not actor.texture:
		return
	has_ink = true
	_invalidate_gpu_cache()
	if cpu_ink:
		Collision.prepare_actor(actor)
		var snapshot:=StampSnapshot.new()
		snapshot.freeze(actor)
		queue_cpu(snapshot,Collision.query_bounds(snapshot).grow_individual(0,0,1,1))
	if trace_enabled:
		trace_events.append(["stamp", actor.name, actor.position.x, actor.position.y])
	if not headless or (analytic_enabled and analytic_valid):
		var eff: Dictionary = actor.effects
		var ghost_alpha := 1.0 - clampf(eff.ghost, 0.0, 100.0) / 100.0
		if ghost_alpha <= 0.0:
			return
		var tex: Texture2D = actor.texture
		var need_shader := has_non_ghost_effect(eff)
		var shader_params: Array = []
		if need_shader:
			var logical_size := tex.get_size() / float(actor.outfits[actor.costume][3])
			shader_params = [eff.color, eff.fisheye, eff.whirl, eff.pixelate, eff.mosaic, eff.brightness, eff.ghost, logical_size]
		var cmd := [
			1, tex, actor.transform, actor.offset, actor.centered,
			actor.flip_h, actor.flip_v, ghost_alpha, shader_params
		]
		if not headless:
			pending.append(cmd)
		elif analytic_flushed.size() >= ANALYTIC_MAX_OPS:
			analytic_valid = false
			analytic_flushed.clear()
		else:
			analytic_flushed.append(cmd)

func stamp_direct(tex: Texture2D, xf: Transform2D, off: Vector2, is_centered: bool, is_flip_h: bool, is_flip_v: bool, ghost_alpha: float, shader_params: Array, aabb_r: float = -1.0) -> void:
	has_ink = true
	_invalidate_gpu_cache()
	if not headless or (analytic_enabled and analytic_valid):
		var cmd := [1, tex, xf, off, is_centered, is_flip_h, is_flip_v, ghost_alpha, shader_params, aabb_r]
		if not headless:
			pending.append(cmd)
		elif analytic_flushed.size() >= ANALYTIC_MAX_OPS:
			analytic_valid = false
			analytic_flushed.clear()
		else:
			analytic_flushed.append(cmd)

func _batch_reset() -> void:
	_b_vlen = 0
	_b_ilen = 0

func _batch_ensure(add_v: int, add_i: int) -> void:
	var need_v := _b_vlen + add_v
	if need_v > b_pts.size():
		var cap_v := maxi(need_v, b_pts.size() * 2 + 64)
		b_pts.resize(cap_v)
		b_uvs.resize(cap_v)
		b_cols.resize(cap_v)
	var need_i := _b_ilen + add_i
	if need_i > b_idxs.size():
		b_idxs.resize(maxi(need_i, b_idxs.size() * 2 + 96))

func _batch_stroke(start: Vector2, finish: Vector2, diameter: float, ink: Color) -> void:
	var radius := diameter * 0.5
	var base := _b_vlen
	var dx := finish.x - start.x
	var dy := finish.y - start.y
	if absf(dx) < 1e-5 and absf(dy) < 1e-5:
		var use8 := diameter <= 4.0
		var segs := DOT8_SEGMENTS if use8 else DOT_SEGMENTS
		var c_tab := _dot8_cos if use8 else _dot_cos
		var s_tab := _dot8_sin if use8 else _dot_sin
		var tri_count := segs - 2
		var add_i := tri_count * 3
		if base + segs > b_pts.size() or _b_ilen + add_i > b_idxs.size():
			_batch_ensure(segs, add_i)
		var sx := start.x
		var sy := start.y
		for i in segs:
			b_pts[base + i] = Vector2(sx + c_tab[i] * radius, sy + s_tab[i] * radius)
			b_uvs[base + i] = STROKE_UV
			b_cols[base + i] = ink
		var i_base := _b_ilen
		for i in tri_count:
			var k := i_base + i * 3
			b_idxs[k] = base
			b_idxs[k + 1] = base + i + 1
			b_idxs[k + 2] = base + i + 2
		_b_vlen = base + segs
		_b_ilen = i_base + add_i
		return
	var p0: Vector2
	var p1: Vector2
	var p2: Vector2
	var p3: Vector2
	if start.y == finish.y:
		var x_lo := (start.x if start.x < finish.x else finish.x) - radius
		var x_hi := (finish.x if start.x < finish.x else start.x) + radius
		var y_lo := start.y - radius
		var y_hi := start.y + radius
		p0 = Vector2(x_lo, y_lo); p1 = Vector2(x_hi, y_lo)
		p2 = Vector2(x_hi, y_hi); p3 = Vector2(x_lo, y_hi)
	elif start.x == finish.x:
		var x_lo := start.x - radius
		var x_hi := start.x + radius
		var y_lo := (start.y if start.y < finish.y else finish.y) - radius
		var y_hi := (finish.y if start.y < finish.y else start.y) + radius
		p0 = Vector2(x_lo, y_lo); p1 = Vector2(x_hi, y_lo)
		p2 = Vector2(x_hi, y_hi); p3 = Vector2(x_lo, y_hi)
	else:
		var inv_len := radius / sqrt(dx * dx + dy * dy)
		var nx := -dy * inv_len
		var ny := dx * inv_len
		p0 = Vector2(start.x + nx, start.y + ny)
		p1 = Vector2(finish.x + nx, finish.y + ny)
		p2 = Vector2(finish.x - nx, finish.y - ny)
		p3 = Vector2(start.x - nx, start.y - ny)
	if base + 4 > b_pts.size() or _b_ilen + 6 > b_idxs.size():
		_batch_ensure(4, 6)
	b_pts[base] = p0; b_pts[base + 1] = p1
	b_pts[base + 2] = p2; b_pts[base + 3] = p3
	b_uvs[base] = STROKE_UV; b_uvs[base + 1] = STROKE_UV
	b_uvs[base + 2] = STROKE_UV; b_uvs[base + 3] = STROKE_UV
	b_cols[base] = ink; b_cols[base + 1] = ink
	b_cols[base + 2] = ink; b_cols[base + 3] = ink
	var i_base2 := _b_ilen
	b_idxs[i_base2] = base
	b_idxs[i_base2 + 1] = base + 1
	b_idxs[i_base2 + 2] = base + 2
	b_idxs[i_base2 + 3] = base
	b_idxs[i_base2 + 4] = base + 2
	b_idxs[i_base2 + 5] = base + 3
	_b_vlen = base + 4
	_b_ilen = i_base2 + 6

func _batch_segments(segs: PackedVector2Array, diameter: float, ink: Color) -> void:
	var n := segs.size()
	if n < 2:
		return
	var seg_count := n >> 1
	var radius := diameter * 0.5
	var use8 := diameter <= 4.0
	var dot_segs := DOT8_SEGMENTS if use8 else DOT_SEGMENTS
	var c_tab := _dot8_cos if use8 else _dot_cos
	var s_tab := _dot8_sin if use8 else _dot_sin
	var dot_tris := dot_segs - 2
	var dot_add_i := dot_tris * 3
	# Pre-reserve capacity for the common case (4 verts / 6 idxs per segment).
	if _b_vlen + seg_count * 4 > b_pts.size() or _b_ilen + seg_count * 6 > b_idxs.size():
		_batch_ensure(seg_count * 4, seg_count * 6)
	var i := 0
	while i + 1 < n:
		var start := segs[i]
		var finish := segs[i + 1]
		i += 2
		var dx := finish.x - start.x
		var dy := finish.y - start.y
		var base := _b_vlen
		if absf(dx) < 1e-5 and absf(dy) < 1e-5:
			if base + dot_segs > b_pts.size() or _b_ilen + dot_add_i > b_idxs.size():
				_batch_ensure(dot_segs, dot_add_i)
			for j in dot_segs:
				b_pts[base + j] = Vector2(start.x + c_tab[j] * radius, start.y + s_tab[j] * radius)
				b_uvs[base + j] = STROKE_UV
				b_cols[base + j] = ink
			var i_base := _b_ilen
			for j in dot_tris:
				var k := i_base + j * 3
				b_idxs[k] = base
				b_idxs[k + 1] = base + j + 1
				b_idxs[k + 2] = base + j + 2
			_b_vlen = base + dot_segs
			_b_ilen = i_base + dot_add_i
			continue
		var p0: Vector2
		var p1: Vector2
		var p2: Vector2
		var p3: Vector2
		if start.y == finish.y:
			var x_lo := (start.x if start.x < finish.x else finish.x) - radius
			var x_hi := (finish.x if start.x < finish.x else start.x) + radius
			var y_lo := start.y - radius
			var y_hi := start.y + radius
			p0 = Vector2(x_lo, y_lo); p1 = Vector2(x_hi, y_lo)
			p2 = Vector2(x_hi, y_hi); p3 = Vector2(x_lo, y_hi)
		elif start.x == finish.x:
			var x_lo := start.x - radius
			var x_hi := start.x + radius
			var y_lo := (start.y if start.y < finish.y else finish.y) - radius
			var y_hi := (finish.y if start.y < finish.y else start.y) + radius
			p0 = Vector2(x_lo, y_lo); p1 = Vector2(x_hi, y_lo)
			p2 = Vector2(x_hi, y_hi); p3 = Vector2(x_lo, y_hi)
		else:
			var inv_len := radius / sqrt(dx * dx + dy * dy)
			var nx := -dy * inv_len
			var ny := dx * inv_len
			p0 = Vector2(start.x + nx, start.y + ny)
			p1 = Vector2(finish.x + nx, finish.y + ny)
			p2 = Vector2(finish.x - nx, finish.y - ny)
			p3 = Vector2(start.x - nx, start.y - ny)
		if base + 4 > b_pts.size() or _b_ilen + 6 > b_idxs.size():
			_batch_ensure(4, 6)
		b_pts[base] = p0; b_pts[base + 1] = p1
		b_pts[base + 2] = p2; b_pts[base + 3] = p3
		b_uvs[base] = STROKE_UV; b_uvs[base + 1] = STROKE_UV
		b_uvs[base + 2] = STROKE_UV; b_uvs[base + 3] = STROKE_UV
		b_cols[base] = ink; b_cols[base + 1] = ink
		b_cols[base + 2] = ink; b_cols[base + 3] = ink
		var i_base2 := _b_ilen
		b_idxs[i_base2] = base
		b_idxs[i_base2 + 1] = base + 1
		b_idxs[i_base2 + 2] = base + 2
		b_idxs[i_base2 + 3] = base
		b_idxs[i_base2 + 4] = base + 2
		b_idxs[i_base2 + 5] = base + 3
		_b_vlen = base + 4
		_b_ilen = i_base2 + 6

func _batch_quad(cmd: Array, entry: Array, slot: int) -> void:
	var xf: Transform2D = cmd[2]
	var off: Vector2 = cmd[3]
	var x0: float = (entry[6] + off.x) if cmd[4] else off.x
	var y0: float = (entry[7] + off.y) if cmd[4] else off.y
	var x1: float = x0 + entry[4]
	var y1: float = y0 + entry[5]
	var u0: float = entry[0]
	var v0: float = entry[1]
	var u1: float = entry[2]
	var v1: float = entry[3]
	if cmd[5]:
		var tu := u0; u0 = u1; u1 = tu
	if cmd[6]:
		var tv := v0; v0 = v1; v1 = tv
	var col: Color = _slot_colors[slot]
	var base := _b_vlen
	if base + 4 > b_pts.size() or _b_ilen + 6 > b_idxs.size():
		_batch_ensure(4, 6)
	var xx := xf.x
	var xy := xf.y
	var xo := xf.origin
	var xx0 := xx.x * x0; var xy0 := xx.y * x0
	var xx1 := xx.x * x1; var xy1 := xx.y * x1
	var yx0 := xy.x * y0 + xo.x; var yy0 := xy.y * y0 + xo.y
	var yx1 := xy.x * y1 + xo.x; var yy1 := xy.y * y1 + xo.y
	b_pts[base] = Vector2(xx0 + yx0, xy0 + yy0)
	b_pts[base + 1] = Vector2(xx1 + yx0, xy1 + yy0)
	b_pts[base + 2] = Vector2(xx1 + yx1, xy1 + yy1)
	b_pts[base + 3] = Vector2(xx0 + yx1, xy0 + yy1)
	b_uvs[base] = Vector2(u0, v0)
	b_uvs[base + 1] = Vector2(u1, v0)
	b_uvs[base + 2] = Vector2(u1, v1)
	b_uvs[base + 3] = Vector2(u0, v1)
	b_cols[base] = col
	b_cols[base + 1] = col
	b_cols[base + 2] = col
	b_cols[base + 3] = col
	var i_base := _b_ilen
	b_idxs[i_base] = base
	b_idxs[i_base + 1] = base + 1
	b_idxs[i_base + 2] = base + 2
	b_idxs[i_base + 3] = base
	b_idxs[i_base + 4] = base + 2
	b_idxs[i_base + 5] = base + 3
	_b_vlen = base + 4
	_b_ilen = i_base + 6

func _flush_batch(draw_order: int) -> int:
	if _b_ilen == 0:
		return draw_order
	if _b_vlen != b_pts.size():
		b_pts.resize(_b_vlen)
		b_uvs.resize(_b_vlen)
		b_cols.resize(_b_vlen)
	if _b_ilen != b_idxs.size():
		b_idxs.resize(_b_ilen)
	var ci := _acquire_item(draw_order)
	RenderingServer.canvas_item_set_material(ci, param_material.get_rid())
	RenderingServer.canvas_item_add_triangle_array(
		ci, b_idxs, b_pts, b_cols, b_uvs,
		PackedInt32Array(), PackedFloat32Array(), atlas_texture.get_rid()
	)
	_batch_reset()
	return draw_order + 1

func _emit_standalone_stamp(cmd: Array, draw_order: int) -> int:
	var tex: Texture2D = cmd[1]
	var xf: Transform2D = cmd[2]
	var off: Vector2 = cmd[3]
	var centered: bool = cmd[4]
	var flip_h: bool = cmd[5]
	var flip_v: bool = cmd[6]
	var ghost_alpha: float = cmd[7]
	var params: Array = cmd[8]
	var need_shader: bool = not params.is_empty()
	var sci := _acquire_item(draw_order)
	if need_shader:
		var sidx := _acquire_shader_material_idx()
		var mat: ShaderMaterial = shader_pool[sidx]
		var last: Array = shader_pool_last[sidx]
		for u_idx in 7:
			var pv = params[u_idx]
			if last[u_idx] != pv:
				last[u_idx] = pv
				mat.set_shader_parameter(EFFECT_UNIFORMS[u_idx], pv)
		var lsz = params[7]
		if last[7] != lsz:
			last[7] = lsz
			mat.set_shader_parameter("logical_skin_size", lsz)
		RenderingServer.canvas_item_set_material(sci, mat.get_rid())
	var tex_size := tex.get_size()
	var pos := (-tex_size * 0.5 + off) if centered else off
	var rect := Rect2(pos, tex_size)
	if flip_h:
		rect.size.x = -rect.size.x
	if flip_v:
		rect.size.y = -rect.size.y
	var color := Color.WHITE if need_shader else Color(1.0, 1.0, 1.0, ghost_alpha)
	RenderingServer.canvas_item_add_set_transform(sci, xf)
	RenderingServer.canvas_item_add_texture_rect(sci, rect, tex.get_rid(), false, color)
	return draw_order + 1

static var _EMPTY_INTS := PackedInt32Array()
static var _EMPTY_FLOATS := PackedFloat32Array()
var _dot_col_buf := PackedColorArray([Color.WHITE])

func _build_draw_list(skip_analytic_count: int = 0, clear_direct: bool = false) -> void:
	var cmds: Array = pending
	if clear_direct:
		pending = []
		_direct_cmds = cmds
	var reused := false
	if not cmds.is_empty() and active_items.size() == 1 and _single_batch_ci.is_valid() and active_items[0] == _single_batch_ci and _single_batch_parent == _target_parent_ci:
		RenderingServer.canvas_item_clear(_single_batch_ci)
		reused = true
	else:
		_release_active_items()
	if cmds.is_empty():
		if clear_direct:
			analytic_flushed = []
			_analytic_shared = false
		return
	if not reused:
		_ensure_batch_resources()
	if param_count > MAX_PARAM_SLOTS - 16:
		param_map.clear()
		param_map[Vector3(0.0, 0.0, 1.0)] = 0
		param_count = 1
		_last_p_hue = 0.0
		_last_p_bri = 0.0
		_last_p_alpha = 1.0
		_last_p_slot = 0
	atlas_full_this_frame = false
	var draw_order := 1 if reused else 0
	var batch_ci := _single_batch_ci if reused else RID()
	var xf_is_identity := true
	var atlas_rid: RID = atlas_texture.get_rid()
	var mat_rid: RID = param_material.get_rid()
	var last_tex: Texture2D = null
	var last_entry: Array = []
	for cmd in cmds:
		var kind: int = cmd[0]
		if kind == 0:
			if not batch_ci.is_valid():
				batch_ci = _acquire_item(draw_order)
				draw_order += 1
				RenderingServer.canvas_item_set_material(batch_ci, mat_rid)
				xf_is_identity = true
			var start: Vector2 = cmd[1]
			var finish: Vector2 = cmd[2]
			var diameter: float = cmd[3]
			var ink: Color = cmd[4]
			var radius := diameter * 0.5
			var dx := finish.x - start.x
			var dy := finish.y - start.y
			if absf(dx) < 1e-5 and absf(dy) < 1e-5:
				if not xf_is_identity:
					RenderingServer.canvas_item_add_set_transform(batch_ci, Transform2D.IDENTITY)
					xf_is_identity = true
				RenderingServer.canvas_item_add_texture_rect_region(batch_ci, Rect2(start.x - radius, start.y - radius, diameter, diameter), atlas_rid, DOT_SRC_RECT, ink)
			elif start.y == finish.y:
				if not xf_is_identity:
					RenderingServer.canvas_item_add_set_transform(batch_ci, Transform2D.IDENTITY)
					xf_is_identity = true
				var x_lo := (start.x if start.x < finish.x else finish.x) - radius
				var x_hi := (finish.x if start.x < finish.x else start.x) + radius
				RenderingServer.canvas_item_add_texture_rect_region(batch_ci, Rect2(x_lo, start.y - radius, x_hi - x_lo, diameter), atlas_rid, STROKE_SRC_RECT, ink)
			elif start.x == finish.x:
				if not xf_is_identity:
					RenderingServer.canvas_item_add_set_transform(batch_ci, Transform2D.IDENTITY)
					xf_is_identity = true
				var y_lo := (start.y if start.y < finish.y else finish.y) - radius
				var y_hi := (finish.y if start.y < finish.y else start.y) + radius
				RenderingServer.canvas_item_add_texture_rect_region(batch_ci, Rect2(start.x - radius, y_lo, diameter, y_hi - y_lo), atlas_rid, STROKE_SRC_RECT, ink)
			else:
				var inv_len := radius / sqrt(dx * dx + dy * dy)
				RenderingServer.canvas_item_add_set_transform(batch_ci, Transform2D(Vector2(dx, dy), Vector2(-dy * inv_len, dx * inv_len), start))
				xf_is_identity = false
				RenderingServer.canvas_item_add_texture_rect_region(batch_ci, STROKE_UNIT_RECT, atlas_rid, STROKE_SRC_RECT, ink)
		elif kind == 2:
			var segs: PackedVector2Array = cmd[1]
			var n := segs.size()
			if n < 2:
				continue
			if not batch_ci.is_valid():
				batch_ci = _acquire_item(draw_order)
				draw_order += 1
				RenderingServer.canvas_item_set_material(batch_ci, mat_rid)
				xf_is_identity = true
			var diameter: float = cmd[2]
			var ink: Color = cmd[3]
			var radius := diameter * 0.5
			var i := 0
			while i + 1 < n:
				var start := segs[i]
				var finish := segs[i + 1]
				i += 2
				var dx := finish.x - start.x
				var dy := finish.y - start.y
				if absf(dx) < 1e-5 and absf(dy) < 1e-5:
					if not xf_is_identity:
						RenderingServer.canvas_item_add_set_transform(batch_ci, Transform2D.IDENTITY)
						xf_is_identity = true
					RenderingServer.canvas_item_add_texture_rect_region(batch_ci, Rect2(start.x - radius, start.y - radius, diameter, diameter), atlas_rid, DOT_SRC_RECT, ink)
				elif start.y == finish.y:
					if not xf_is_identity:
						RenderingServer.canvas_item_add_set_transform(batch_ci, Transform2D.IDENTITY)
						xf_is_identity = true
					var x_lo := (start.x if start.x < finish.x else finish.x) - radius
					var x_hi := (finish.x if start.x < finish.x else start.x) + radius
					RenderingServer.canvas_item_add_texture_rect_region(batch_ci, Rect2(x_lo, start.y - radius, x_hi - x_lo, diameter), atlas_rid, STROKE_SRC_RECT, ink)
				elif start.x == finish.x:
					if not xf_is_identity:
						RenderingServer.canvas_item_add_set_transform(batch_ci, Transform2D.IDENTITY)
						xf_is_identity = true
					var y_lo := (start.y if start.y < finish.y else finish.y) - radius
					var y_hi := (finish.y if start.y < finish.y else start.y) + radius
					RenderingServer.canvas_item_add_texture_rect_region(batch_ci, Rect2(start.x - radius, y_lo, diameter, y_hi - y_lo), atlas_rid, STROKE_SRC_RECT, ink)
				else:
					var inv_len := radius / sqrt(dx * dx + dy * dy)
					RenderingServer.canvas_item_add_set_transform(batch_ci, Transform2D(Vector2(dx, dy), Vector2(-dy * inv_len, dx * inv_len), start))
					xf_is_identity = false
					RenderingServer.canvas_item_add_texture_rect_region(batch_ci, STROKE_UNIT_RECT, atlas_rid, STROKE_SRC_RECT, ink)
		else:
			var params: Array = cmd[8]
			var is_warp: bool = not params.is_empty() and (
				params[1] != 0.0 or params[2] != 0.0 or params[3] != 0.0 or params[4] != 0.0
			)
			if is_warp:
				batch_ci = RID()
				draw_order = _emit_standalone_stamp(cmd, draw_order)
				continue
			var tex: Texture2D = cmd[1]
			var entry: Array
			if tex == last_tex:
				entry = last_entry
			else:
				var looked: Variant = _atlas_lookup(tex)
				if looked == null:
					last_tex = tex
					last_entry = []
					batch_ci = RID()
					draw_order = _emit_standalone_stamp(cmd, draw_order)
					continue
				entry = looked
				last_tex = tex
				last_entry = entry
			if entry.is_empty():
				batch_ci = RID()
				draw_order = _emit_standalone_stamp(cmd, draw_order)
				continue
			var slot: int
			if params.is_empty() and cmd[7] == 1.0:
				slot = 0
			else:
				var hue_shift: float = params[0] if not params.is_empty() else 0.0
				var brightness: float = params[5] if not params.is_empty() else 0.0
				var alpha: float = cmd[7]
				if hue_shift == _last_p_hue and brightness == _last_p_bri and alpha == _last_p_alpha:
					slot = _last_p_slot
				else:
					slot = _alloc_param_slot(hue_shift, brightness, alpha)
			if slot < 0:
				batch_ci = RID()
				draw_order = _emit_standalone_stamp(cmd, draw_order)
				continue
			if not batch_ci.is_valid():
				batch_ci = _acquire_item(draw_order)
				draw_order += 1
				RenderingServer.canvas_item_set_material(batch_ci, mat_rid)
				xf_is_identity = true
			var off: Vector2 = cmd[3]
			var x0: float = (entry[6] + off.x) if cmd[4] else off.x
			var y0: float = (entry[7] + off.y) if cmd[4] else off.y
			var w: float = entry[4]
			var h: float = entry[5]
			var xf: Transform2D = cmd[2]
			var rw := -w if cmd[5] else w
			var rh := -h if cmd[6] else h
			var src_rect: Rect2 = entry[8]
			if xf.x.y == 0.0 and xf.y.x == 0.0 and xf.x.x > 0.0 and xf.y.y > 0.0:
				if not xf_is_identity:
					RenderingServer.canvas_item_add_set_transform(batch_ci, Transform2D.IDENTITY)
					xf_is_identity = true
				var sx := xf.x.x
				var sy := xf.y.y
				var rx := xf.origin.x + x0 * sx
				var ry := xf.origin.y + y0 * sy
				var rsw := rw * sx
				var rsh := rh * sy
				if rsw < 0.0:
					rx -= rsw
				if rsh < 0.0:
					ry -= rsh
				RenderingServer.canvas_item_add_texture_rect_region(batch_ci, Rect2(rx, ry, rsw, rsh), atlas_rid, src_rect, _slot_colors[slot])
			else:
				RenderingServer.canvas_item_add_set_transform(batch_ci, xf)
				xf_is_identity = false
				RenderingServer.canvas_item_add_texture_rect_region(batch_ci, Rect2(x0, y0, rw, rh), atlas_rid, src_rect, _slot_colors[slot])
	if active_items.size() == 1 and batch_ci.is_valid():
		_single_batch_ci = batch_ci
		_single_batch_parent = _target_parent_ci
	else:
		_single_batch_ci = RID()
		_single_batch_parent = RID()
	if atlas_dirty:
		atlas_texture.update(atlas_image)
		atlas_dirty = false
	if param_dirty:
		param_texture.update(param_image)
		param_dirty = false
	if analytic_enabled and analytic_valid:
		if clear_direct:
			if cmds.size() > ANALYTIC_MAX_OPS:
				analytic_valid = false
				analytic_flushed = []
				_analytic_shared = false
			else:
				analytic_flushed = cmds
				_analytic_shared = true
		else:
			var new_count := cmds.size() - skip_analytic_count
			if analytic_flushed.size() + new_count > ANALYTIC_MAX_OPS:
				analytic_valid = false
				analytic_flushed = []
				_analytic_shared = false
			else:
				if _analytic_shared:
					analytic_flushed = analytic_flushed.duplicate()
					_analytic_shared = false
				if skip_analytic_count == 0:
					analytic_flushed.append_array(cmds)
				else:
					for ai in range(skip_analytic_count, cmds.size()):
						analytic_flushed.append(cmds[ai])
	if not clear_direct:
		pending.clear()

func _process(_delta: float) -> void:
	if headless or in_flight or (pending.is_empty() and not clear_pending):
		return
	if clear_pending:
		_direct_mode = true
		display_sprite.visible = false
		_target_parent_ci = direct_root.get_canvas_item()
		clear_pending = false
		_build_draw_list(0, true)
		return
	var skip_analytic := 0
	if _direct_mode:
		_direct_mode = false
		display_sprite.visible = true
		if not _direct_cmds.is_empty():
			skip_analytic = _direct_cmds.size()
			var merged := _direct_cmds.duplicate()
			merged.append_array(pending)
			pending = merged
			_direct_cmds = []
		surface.render_target_clear_mode = SubViewport.CLEAR_MODE_ONCE
	else:
		surface.render_target_clear_mode = SubViewport.CLEAR_MODE_NEVER
	_target_parent_ci = canvas_root.get_canvas_item()
	_build_draw_list(skip_analytic, false)
	in_flight = true
	surface.render_target_update_mode = SubViewport.UPDATE_ONCE

func _complete_batch() -> void:
	if not in_flight:
		return
	_release_active_items()
	in_flight = false

func flush_gpu() -> void:
	if headless or not surface:
		return
	var skip_analytic := 0
	if _direct_mode:
		_direct_mode = false
		display_sprite.visible = true
		if not _direct_cmds.is_empty():
			skip_analytic = _direct_cmds.size()
			var merged := _direct_cmds.duplicate()
			merged.append_array(pending)
			pending = merged
			_direct_cmds = []
		clear_pending = true
	if not pending.is_empty() or clear_pending or in_flight:
		var vp_rid := surface.get_viewport_rid()
		var root_rid := get_tree().root.get_viewport_rid()
		RenderingServer.viewport_set_update_mode(root_rid, RenderingServer.VIEWPORT_UPDATE_DISABLED)
		# Finish an already queued frame batch before replacing active_items so
		# multi-tick physics frames never drop earlier strokes or stamps.
		if in_flight and not clear_pending and not pending.is_empty():
			RenderingServer.viewport_set_update_mode(vp_rid, RenderingServer.VIEWPORT_UPDATE_ONCE)
			RenderingServer.force_draw(false)
			_release_active_items()
			in_flight = false
		if not pending.is_empty() or clear_pending:
			surface.render_target_clear_mode = SubViewport.CLEAR_MODE_ONCE if clear_pending else SubViewport.CLEAR_MODE_NEVER
			clear_pending = false
			_target_parent_ci = canvas_root.get_canvas_item()
			_build_draw_list(skip_analytic)
		RenderingServer.viewport_set_update_mode(vp_rid, RenderingServer.VIEWPORT_UPDATE_ONCE)
		RenderingServer.force_draw(false)
		RenderingServer.viewport_set_update_mode(root_rid, RenderingServer.VIEWPORT_UPDATE_WHEN_VISIBLE)
		_release_active_items()
		in_flight = false
		gpu_dirty = true

# Flush any pending Pen commands to the GPU immediately and cache the rendered
# RGBA8 byte buffer for fast mid-frame touching_color() queries.
func ensure_gpu_image() -> PackedByteArray:
	if headless or not surface:
		return PackedByteArray()
	flush_gpu()
	if gpu_dirty:
		gpu_image = surface.get_texture().get_image()
		gpu_data = gpu_image.get_data() if gpu_image and not gpu_image.is_empty() else PackedByteArray()
		gpu_dirty = false
	return gpu_data

func _ensure_patch_vp() -> void:
	if patch_vp:
		return
	patch_vp = SubViewport.new()
	patch_vp.size = Vector2i(PATCH_SIZE, PATCH_SIZE)
	patch_vp.transparent_bg = true
	patch_vp.canvas_item_default_texture_filter = Viewport.DEFAULT_CANVAS_ITEM_TEXTURE_FILTER_NEAREST
	patch_vp.render_target_update_mode = SubViewport.UPDATE_DISABLED
	patch_vp.render_target_clear_mode = SubViewport.CLEAR_MODE_ALWAYS
	add_child(patch_vp)
	patch_root = Node2D.new()
	patch_vp.add_child(patch_root)

func _clear_patch_items() -> void:
	for ci in patch_items:
		RenderingServer.canvas_item_clear(ci)
		RenderingServer.canvas_item_set_material(ci, RID())
		RenderingServer.canvas_item_set_visible(ci, false)
		item_pool.append(ci)
	patch_items.clear()

func _try_emit_patch_pen_direct(ox: int, oy: int, shift: Transform2D, parent_ci: RID, order: int) -> int:
	if not analytic_enabled or not analytic_valid:
		return -1
	var px0 := float(ox) - 1.0
	var py0 := float(oy) - 1.0
	var px1 := float(ox + PATCH_SIZE) + 1.0
	var py1 := float(oy + PATCH_SIZE) + 1.0
	var hits: Array = []
	for op_list in [analytic_flushed, pending]:
		for cmd in op_list:
			var kind: int = cmd[0]
			if kind == 0:
				var p0: Vector2 = cmd[1]
				var p1: Vector2 = cmd[2]
				var pad: float = cmd[3] * 0.5 + 2.0
				if maxf(p0.x, p1.x) + pad < px0 or minf(p0.x, p1.x) - pad > px1 or maxf(p0.y, p1.y) + pad < py0 or minf(p0.y, p1.y) - pad > py1:
					continue
				hits.append(cmd)
			elif kind == 2:
				var pad2: float = cmd[2] * 0.5 + 2.0
				if cmd.size() > 7:
					if cmd[6] + pad2 < px0 or cmd[4] - pad2 > px1 or cmd[7] + pad2 < py0 or cmd[5] - pad2 > py1:
						continue
				hits.append(cmd)
			else:
				if cmd.size() > 9:
					var r_bound: float = cmd[9]
					if r_bound >= 0.0:
						var org: Vector2 = cmd[2].origin
						if org.x + r_bound + 2.0 < px0 or org.x - r_bound - 2.0 > px1 or org.y + r_bound + 2.0 < py0 or org.y - r_bound - 2.0 > py1:
							continue
				var params: Array = cmd[8]
				var is_warp: bool = not params.is_empty() and (
					params[1] != 0.0 or params[2] != 0.0 or params[3] != 0.0 or params[4] != 0.0
				)
				if is_warp:
					return -1
				hits.append(cmd)
	if hits.is_empty():
		return order
	_ensure_batch_resources()
	_batch_reset()
	if param_count > MAX_PARAM_SLOTS - 16:
		param_map.clear()
		param_map[Vector3(0.0, 0.0, 1.0)] = 0
		param_count = 1
	atlas_full_this_frame = false
	for cmd in hits:
		var kind: int = cmd[0]
		if kind == 0:
			_batch_stroke(cmd[1], cmd[2], cmd[3], cmd[4])
		elif kind == 2:
			_batch_segments(cmd[1], cmd[2], cmd[3])
		else:
			var entry = _atlas_lookup(cmd[1])
			if entry == null:
				_batch_reset()
				return -1
			var params: Array = cmd[8]
			var slot: int
			if params.is_empty() and cmd[7] == 1.0:
				slot = 0
			else:
				var hue_shift: float = params[0] if not params.is_empty() else 0.0
				var brightness: float = params[5] if not params.is_empty() else 0.0
				slot = _alloc_param_slot(hue_shift, brightness, cmd[7])
			if slot < 0:
				_batch_reset()
				return -1
			_batch_quad(cmd, entry, slot)
	if atlas_dirty:
		atlas_texture.update(atlas_image)
		atlas_dirty = false
	if param_dirty:
		param_texture.update(param_image)
		param_dirty = false
	if _b_ilen == 0:
		return order
	if _b_vlen != b_pts.size():
		b_pts.resize(_b_vlen)
		b_uvs.resize(_b_vlen)
		b_cols.resize(_b_vlen)
	if _b_ilen != b_idxs.size():
		b_idxs.resize(_b_ilen)
	var ci: RID = item_pool.pop_back() if not item_pool.is_empty() else RenderingServer.canvas_item_create()
	RenderingServer.canvas_item_clear(ci)
	RenderingServer.canvas_item_set_parent(ci, parent_ci)
	RenderingServer.canvas_item_set_draw_index(ci, order)
	RenderingServer.canvas_item_set_visible(ci, true)
	RenderingServer.canvas_item_set_material(ci, param_material.get_rid())
	RenderingServer.canvas_item_add_set_transform(ci, shift)
	RenderingServer.canvas_item_add_triangle_array(
		ci, b_idxs, b_pts, b_cols, b_uvs,
		PackedInt32Array(), PackedFloat32Array(), atlas_texture.get_rid()
	)
	patch_items.append(ci)
	_batch_reset()
	return order + 1

# Composite Pen + overlapping sprites (including giant SVGs and shader effects)
# on the GPU inside a tiny 64x64 patch SubViewport, avoiding CPU downloads of
# full-screen overlay textures like Dusttrust's 3937x2283 effect sprites.
func render_scene_patch(own: Rect2, candidates: Array) -> PackedByteArray:
	if headless or not surface:
		return PackedByteArray()
	var ox := floori(own.position.x)
	var oy := floori(own.position.y)
	var key: Array = [pen_rev, ox, oy, candidates.size()]
	var has_pen_cand := false
	for i in range(candidates.size() - 1, -1, -1):
		var other = candidates[i]
		if other == null:
			has_pen_cand = true
			key.append(0)
		else:
			key.append(other.get_instance_id())
			key.append(other.texture.get_instance_id() if other.texture else 0)
			key.append(other.transform)
			var vnode = other.sprite if ("sprite" in other and other.sprite != null) else other
			key.append(vnode.self_modulate)
			key.append(other.effects.hash())
	if key == patch_cache_key and not patch_cache_data.is_empty():
		return patch_cache_data
	_ensure_patch_vp()
	_clear_patch_items()
	var shift := Transform2D(0.0, Vector2(-ox, -oy))
	var parent_ci := patch_root.get_canvas_item()
	var order := 0
	var bg_ci: RID = item_pool.pop_back() if not item_pool.is_empty() else RenderingServer.canvas_item_create()
	RenderingServer.canvas_item_clear(bg_ci)
	RenderingServer.canvas_item_set_material(bg_ci, RID())
	RenderingServer.canvas_item_set_parent(bg_ci, parent_ci)
	RenderingServer.canvas_item_set_draw_index(bg_ci, order)
	RenderingServer.canvas_item_set_visible(bg_ci, true)
	RenderingServer.canvas_item_add_rect(bg_ci, Rect2(0, 0, PATCH_SIZE, PATCH_SIZE), Color.WHITE)
	patch_items.append(bg_ci)
	order += 1
	var need_full_flush := false
	# candidates is front-to-back; draw back-to-front on top of white backdrop.
	for i in range(candidates.size() - 1, -1, -1):
		var other = candidates[i]
		if other == null:
			var next_order := _try_emit_patch_pen_direct(ox, oy, shift, parent_ci, order)
			if next_order >= 0:
				order = next_order
				continue
			need_full_flush = true
			var pci: RID = item_pool.pop_back() if not item_pool.is_empty() else RenderingServer.canvas_item_create()
			RenderingServer.canvas_item_clear(pci)
			RenderingServer.canvas_item_set_parent(pci, parent_ci)
			RenderingServer.canvas_item_set_draw_index(pci, order)
			RenderingServer.canvas_item_set_visible(pci, true)
			order += 1
			RenderingServer.canvas_item_set_material(pci, premul_material.get_rid())
			RenderingServer.canvas_item_add_set_transform(pci, shift)
			RenderingServer.canvas_item_add_texture_rect(pci, Rect2(0, 0, stage_width, stage_height), surface.get_texture().get_rid(), false, Color.WHITE)
			patch_items.append(pci)
		elif other.texture != null:
			var ci: RID = item_pool.pop_back() if not item_pool.is_empty() else RenderingServer.canvas_item_create()
			RenderingServer.canvas_item_clear(ci)
			RenderingServer.canvas_item_set_parent(ci, parent_ci)
			RenderingServer.canvas_item_set_draw_index(ci, order)
			RenderingServer.canvas_item_set_visible(ci, true)
			order += 1
			var visual_node = other.sprite if ("sprite" in other and other.sprite != null) else other
			var mat_rid: RID = visual_node.material.get_rid() if visual_node.material is ShaderMaterial else RID()
			RenderingServer.canvas_item_set_material(ci, mat_rid)
			var tex: Texture2D = other.texture
			var tex_size := tex.get_size()
			var pos: Vector2 = (-tex_size * 0.5 + other.offset) if other.centered else other.offset
			var rect := Rect2(pos, tex_size)
			if other.flip_h:
				rect.size.x = -rect.size.x
			if other.flip_v:
				rect.size.y = -rect.size.y
			RenderingServer.canvas_item_add_set_transform(ci, shift * other.transform)
			var tint: Color = visual_node.self_modulate if (not mat_rid.is_valid() or visual_node.material == other._shared_brightness_material()) else Color.WHITE
			RenderingServer.canvas_item_add_texture_rect(ci, rect, tex.get_rid(), false, tint)
			patch_items.append(ci)
	if need_full_flush and has_pen_cand:
		flush_gpu()
	var vp_rid := patch_vp.get_viewport_rid()
	var root_rid := get_tree().root.get_viewport_rid()
	RenderingServer.viewport_set_update_mode(root_rid, RenderingServer.VIEWPORT_UPDATE_DISABLED)
	RenderingServer.viewport_set_update_mode(vp_rid, RenderingServer.VIEWPORT_UPDATE_ONCE)
	RenderingServer.force_draw(false)
	RenderingServer.viewport_set_update_mode(root_rid, RenderingServer.VIEWPORT_UPDATE_WHEN_VISIBLE)
	var img := patch_vp.get_texture().get_image()
	if img and not img.is_empty() and img.get_format() != Image.FORMAT_RGBA8:
		img.convert(Image.FORMAT_RGBA8)
	patch_cache_data = img.get_data() if img and not img.is_empty() else PackedByteArray()
	patch_cache_origin = Vector2i(ox, oy)
	patch_cache_key = key
	_clear_patch_items()
	return patch_cache_data

func _exit_tree() -> void:
	pending.clear()
	_direct_cmds.clear()
	_release_active_items()
	_clear_patch_items()
	for ci in item_pool:
		RenderingServer.free_rid(ci)
	item_pool.clear()
	shader_pool.clear()
	atlas_entries.clear()
	param_map.clear()
	param_material = null
	premul_material = null
	atlas_texture = null
	atlas_image = null
	param_texture = null
	param_image = null
	patch_cache_data = PackedByteArray()
	patch_cache_key.clear()

# Maintain a CPU premultiplied silhouette only in headless mode when color
# sensing is active. Windowed runs use ensure_gpu_image() on the real GPU.
func cpu_blend(x: int,y: int,src: Vector4i) -> void:
	if src.w<=0:
		return
	if src.w==255:
		cpu_ink.set_pixel(x,y,Color8(src.x,src.y,src.z,255))
		return
	var dest:=cpu_ink.get_pixel(x,y)
	var left:=1.0-src.w/255.0
	cpu_ink.set_pixel(x,y,Color8(Collision.byte(src.x+dest.r8*left),Collision.byte(src.y+dest.g8*left),Collision.byte(src.z+dest.b8*left),Collision.byte(src.w+dest.a8*left)))

func queue_cpu(command: Variant, area: Rect2) -> void:
	var clipped:=area.intersection(Rect2(Vector2.ZERO,Vector2(stage_width,stage_height)))
	if not clipped.has_area(): return
	for ty in range(floori(clipped.position.y/CPU_TILE),ceili(clipped.end.y/CPU_TILE)):
		for tx in range(floori(clipped.position.x/CPU_TILE),ceili(clipped.end.x/CPU_TILE)):
			var key:=Vector2i(tx,ty)
			if not cpu_pending.has(key): cpu_pending[key]=[]
			cpu_pending[key].append(command)

static func raster_edge(value: float) -> float:
	return roundf(value * 16.0) / 16.0

func cpu_stroke(start: Vector2, finish: Vector2, diameter: float, ink: Color, tile: Rect2i) -> void:
	var offset:=0.5 if diameter==1.0 or diameter==3.0 else 0.0
	var a:=start+Vector2(stage_width/2.0+offset,stage_height/2.0-offset)
	var b:=finish+Vector2(stage_width/2.0+offset,stage_height/2.0-offset)
	var radius:=diameter*0.5+0.5
	var delta:=b-a
	var squared:=delta.length_squared()
	var length:=sqrt(squared)
	var horizontal:=a.y==b.y and a.x!=b.x
	var vertical:=a.x==b.x and a.y!=b.y
	var pixel_centered:=a.x-0.5==roundf(a.x-0.5) and a.y-0.5==roundf(a.y-0.5) and b.x-0.5==roundf(b.x-0.5) and b.y-0.5==roundf(b.y-0.5)
	var expanded:=diameter*0.5+sqrt(2.0)
	var along0:=0.0
	var along1:=0.0
	var across0:=0.0
	var across1:=0.0
	if horizontal or vertical:
		var a_long:=a.x if horizontal else a.y
		var b_long:=b.x if horizontal else b.y
		var cross:=a.y if horizontal else a.x
		along0=raster_edge(minf(a_long,b_long)-expanded)
		along1=raster_edge(maxf(a_long,b_long)+expanded)
		across0=raster_edge(cross-expanded)
		across1=raster_edge(cross+expanded)
	var low:=Vector2(minf(a.x,b.x),minf(a.y,b.y))-Vector2.ONE*radius
	var high:=Vector2(maxf(a.x,b.x),maxf(a.y,b.y))+Vector2.ONE*radius
	for y in range(maxi(tile.position.y,floori(low.y)),mini(tile.end.y,ceili(high.y)+1)):
		for x in range(maxi(tile.position.x,floori(low.x)),mini(tile.end.x,ceili(high.x)+1)):
			var point:=Vector2(x+0.5,y+0.5)
			var distance: float
			if horizontal or vertical:
				var long_pos:=point.x if horizontal else point.y
				var cross_pos:=point.y if horizontal else point.x
				var u:=(long_pos-along0)/(along1-along0)*(length+2.0*expanded)-expanded
				var v:=(cross_pos-across0)/(across1-across0)*2.0*expanded-expanded
				distance=Vector2(u-clampf(u,0.0,length),v).length()
			else:
				var closest:=a+delta*clampf((point-a).dot(delta)/squared,0,1) if squared>0 else a
				distance=point.distance_to(closest)
			var alpha:=clampf(radius-distance,0,1)*ink.a
			if diameter==1.0 and alpha>0 and alpha<1:
				var preserve_tie:=false
				if pixel_centered and distance<0.00001:
					if horizontal and delta.x>0:
						preserve_tie=point.x<(a.x+b.x)*0.5
					elif vertical:
						preserve_tie=delta.y>0 or point.y<(a.y+b.y)*0.5
				if not preserve_tie:
					alpha=maxf(0,alpha-0.0000001)
			if alpha<=0.0:
				continue
			cpu_blend(x,y,Vector4i(Collision.byte(ink.r*alpha*255),Collision.byte(ink.g*alpha*255),Collision.byte(ink.b*alpha*255),Collision.byte(alpha*255)))

func cpu_stamp(actor, tile: Rect2i) -> void:
	var area:=Collision.query_bounds(actor)
	for y in range(maxi(tile.position.y,int(area.position.y)),mini(tile.end.y,int(area.end.y)+1)):
		for x in range(maxi(tile.position.x,int(area.position.x)),mini(tile.end.x,int(area.end.x)+1)):
			cpu_blend(x,y,Collision.sample(actor,Vector2(x+0.5,y+0.5)))

func flush_cpu_tile(key: Vector2i) -> void:
	if not cpu_pending.has(key): return
	var tile:=Rect2i(key*CPU_TILE,Vector2i(CPU_TILE,CPU_TILE)).intersection(Rect2i(0,0,stage_width,stage_height))
	for command in cpu_pending[key]:
		if command is Array:
			cpu_stroke(command[0],command[1],command[2],command[3],tile)
		else:
			cpu_stamp(command,tile)
	cpu_pending.erase(key)

func cpu_sample(point: Vector2) -> Vector4i:
	if not cpu_ink:
		if not headless and surface:
			var data := ensure_gpu_image()
			if data.is_empty() or point.x < 0 or point.x >= stage_width or point.y < 0 or point.y >= stage_height:
				return Vector4i.ZERO
			var px := clampi(floori(point.x * (stage_width - 1) / float(stage_width)), 0, stage_width - 1)
			var py := clampi(floori(point.y * (stage_height - 1) / float(stage_height)), 0, stage_height - 1)
			var idx := (py * stage_width + px) * 4
			return Vector4i(data[idx], data[idx + 1], data[idx + 2], data[idx + 3])
		return Vector4i.ZERO
	if point.x<0 or point.x>stage_width or point.y<0 or point.y>stage_height:
		return Vector4i.ZERO
	var pixel:=Vector2i(clampi(floori(point.x*(stage_width-1)/float(stage_width)),0,stage_width-1),clampi(floori(point.y*(stage_height-1)/float(stage_height)),0,stage_height-1))
	flush_cpu_tile(Vector2i(floori(pixel.x/float(CPU_TILE)),floori(pixel.y/float(CPU_TILE))))
	var c:=cpu_ink.get_pixelv(pixel)
	return Vector4i(c.r8,c.g8,c.b8,c.a8)
