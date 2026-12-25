extends Node
# Optional Pen drawing component mounted as "Pen" on actors that use pen.* blocks.
# Owns pen state and HSV double-precision color arithmetic, forwarding strokes
# and stamps to the stage's batched PenCanvas.

const sMath = preload("res://compat/s_math.gd")

var pen_is_down := false
var pen_diameter := 1.0
var pen_params := {"color": 66.66, "saturation": 100.0, "brightness": 100.0, "transparency": 0.0}
var pen_shade := 50.0
var pen_ink := Color.BLUE
var _hex_palette := {}
var _last_hex_color := ""
var _num_palette := {}
var _last_num_color: int = -1
var _hsv_dirty := false
var _hsv_rgb := Vector3i.ZERO

func _sync_hsv() -> void:
	if not _hsv_dirty:
		return
	_hsv_dirty = false
	pen_params.transparency = 0.0
	set_hsv_from_bytes([_hsv_rgb.x, _hsv_rgb.y, _hsv_rgb.z])
	pen_shade = float(pen_params.brightness) / 2.0

# Keep color arithmetic in scalar doubles until quantization. Godot Color's
# float32 channels otherwise accumulate hue drift across legacy changes.
static func hsv_bytes(hue: float, saturation: float, value: float) -> Array:
	var h := hue
	if h < 0.0 or h >= 360.0:
		h = fposmod(h, 360.0)
	var sector := floori(h / 60.0)
	var f := h / 60.0 - sector
	var p := value * (1.0 - saturation)
	var q := value * (1.0 - saturation * f)
	var t := value * (1.0 - saturation * (1.0 - f))
	var combinations := [[value, t, p], [q, value, p], [p, value, t], [p, q, value], [t, p, value], [value, p, q]]
	var rgb: Array = combinations[posmod(sector, 6)]
	return [floori(rgb[0] * 255.0), floori(rgb[1] * 255.0), floori(rgb[2] * 255.0)]

func set_hsv_from_bytes(rgb: Array) -> void:
	var r: float = rgb[0] / 255.0
	var g: float = rgb[1] / 255.0
	var b: float = rgb[2] / 255.0
	var lo := minf(minf(r, g), b)
	var hi := maxf(maxf(r, g), b)
	var hue := 0.0
	var saturation := 0.0
	if lo != hi:
		var offset := 3.0 if r == lo else (5.0 if g == lo else 1.0)
		var difference := g - b if r == lo else (b - r if g == lo else r - g)
		hue = (offset - difference / (hi - lo)) * 60.0
		if hue == 360.0:
			hue = 0.0
		saturation = (hi - lo) / hi
	pen_params.color = 100.0 * hue / 360.0
	pen_params.saturation = 100.0 * saturation
	pen_params.brightness = 100.0 * hi

func update_pen_color() -> void:
	var rgb := hsv_bytes(
		float(pen_params.color) * 360.0 / 100.0,
		float(pen_params.saturation) / 100.0,
		float(pen_params.brightness) / 100.0
	)
	pen_ink = Color(
		rgb[0] / 255.0,
		rgb[1] / 255.0,
		rgb[2] / 255.0,
		1.0 - float(pen_params.transparency) / 100.0
	)

func move(actor, previous: Vector2) -> void:
	if actor.clock and actor.visible:
		actor.clock.mark_redraw()
	if pen_is_down:
		actor.clock.mark_redraw(true)
		actor.clock.get_pen().stroke(previous * Vector2(1, -1), Vector2(actor.scratch_x, -actor.scratch_y), pen_diameter, pen_ink)

func down(actor) -> void:
	pen_is_down = true
	move(actor, Vector2(actor.scratch_x, actor.scratch_y))

func up() -> void:
	pen_is_down = false

func draw_segment(actor, start: Vector2, finish: Vector2) -> void:
	pen_is_down = false
	var pen = actor.clock.get_pen()
	actor.clock.mark_redraw(true)
	var p0 := Vector2(start.x, -start.y)
	var p1 := Vector2(finish.x, -finish.y)
	# Preserve exact pixel equivalence with pen_down() + move + pen_up():
	# opaque axis-aligned strokes already cover the starting cap circle,
	# while diagonal, translucent, CPU-oracle or traced strokes emit both.
	if pen_ink.a >= 1.0 and (start.x == finish.x or start.y == finish.y) and not pen.trace_enabled and pen.cpu_ink == null:
		pen.draw_segment(p0, p1, pen_diameter, pen_ink)
	else:
		pen.stroke(p0, p0, pen_diameter, pen_ink)
		pen.stroke(p0, p1, pen_diameter, pen_ink)

func draw_segments(actor, segments: PackedVector2Array) -> void:
	var n := segments.size()
	if n < 2:
		return
	pen_is_down = false
	var pen = actor.clock.get_pen()
	actor.clock.mark_redraw(true)
	var opaque_fast: bool = pen_ink.a >= 1.0 and not pen.trace_enabled and pen.cpu_ink == null
	if opaque_fast:
		var all_aligned := true
		var i := 0
		while i + 1 < n:
			var a := segments[i]
			var b := segments[i + 1]
			if a.x != b.x and a.y != b.y:
				all_aligned = false
				break
			i += 2
		var stage_pts := PackedVector2Array()
		if all_aligned:
			stage_pts.resize(n)
			for k in n:
				stage_pts[k] = Vector2(segments[k].x, -segments[k].y)
		else:
			var k := 0
			while k + 1 < n:
				var a := segments[k]
				var b := segments[k + 1]
				var p0 := Vector2(a.x, -a.y)
				var p1 := Vector2(b.x, -b.y)
				if a.x != b.x and a.y != b.y:
					stage_pts.append(p0)
					stage_pts.append(p0)
				stage_pts.append(p0)
				stage_pts.append(p1)
				k += 2
		pen.draw_segments(stage_pts, pen_diameter, pen_ink)
		return
	var j := 0
	while j + 1 < n:
		var p0 := Vector2(segments[j].x, -segments[j].y)
		var p1 := Vector2(segments[j + 1].x, -segments[j + 1].y)
		if opaque_fast and (segments[j].x == segments[j + 1].x or segments[j].y == segments[j + 1].y):
			pen.draw_segment(p0, p1, pen_diameter, pen_ink)
		else:
			pen.stroke(p0, p0, pen_diameter, pen_ink)
			pen.stroke(p0, p1, pen_diameter, pen_ink)
		j += 2

func clear(actor) -> void:
	actor.clock.get_pen().clear_ink()
	actor.clock.mark_redraw(true)

func set_diameter(value: float, relative := false) -> void:
	pen_diameter = clampf(value + (pen_diameter if relative else 0.0), 1.0, 1200.0)

func set_param(param: String, value: float, relative := false) -> void:
	if not pen_params.has(param):
		return
	if _hsv_dirty:
		_sync_hsv()
	_last_hex_color = ""
	_last_num_color = -1
	var amount: float = value + (float(pen_params[param]) if relative else 0.0)
	pen_params[param] = fposmod(amount, 101.0) if param == "color" else clampf(amount, 0.0, 100.0)
	update_pen_color()

func set_color_const(ink: Color, hex: String, r8: int, g8: int, b8: int) -> void:
	if hex == _last_hex_color:
		return
	pen_ink = ink
	_last_hex_color = hex
	_last_num_color = -1
	_hsv_rgb = Vector3i(r8, g8, b8)
	_hsv_dirty = true

func set_color(value: Variant) -> void:
	var rgb: Array
	var num_bits: int = -1
	if value is String and value.begins_with("#"):
		if value == _last_hex_color:
			return
		_hsv_dirty = false
		_last_num_color = -1
		if _hex_palette.has(value):
			var cached: Array = _hex_palette[value]
			pen_params.color = cached[0]
			pen_params.saturation = cached[1]
			pen_params.brightness = cached[2]
			pen_params.transparency = 0.0
			pen_shade = cached[3]
			pen_ink = cached[4]
			_last_hex_color = value
			return
		var color := Color.from_string(value, Color.BLACK)
		rgb = [roundi(color.r * 255.0), roundi(color.g * 255.0), roundi(color.b * 255.0)]
		pen_params.transparency = 0.0
	else:
		_hsv_dirty = false
		_last_hex_color = ""
		var bits := int(sMath.number(value)) & 0xffffffff
		if bits == _last_num_color:
			return
		if _num_palette.has(bits):
			var cached_n: Array = _num_palette[bits]
			pen_params.color = cached_n[0]
			pen_params.saturation = cached_n[1]
			pen_params.brightness = cached_n[2]
			pen_params.transparency = cached_n[3]
			pen_shade = cached_n[4]
			pen_ink = cached_n[5]
			_last_num_color = bits
			return
		num_bits = bits
		var alpha := (bits >> 24) & 255
		rgb = [(bits >> 16) & 255, (bits >> 8) & 255, bits & 255]
		pen_params.transparency = 100.0 * (1.0 - float(alpha if alpha > 0 else 255) / 255.0)
	set_hsv_from_bytes(rgb)
	pen_shade = float(pen_params.brightness) / 2.0
	update_pen_color()
	# Cache the exact HSV round trip, including quantization and legacy shade.
	if num_bits >= 0:
		_last_num_color = num_bits
		if _num_palette.size() < 32:
			_num_palette[num_bits] = [pen_params.color, pen_params.saturation, pen_params.brightness, pen_params.transparency, pen_shade, pen_ink]
	elif value is String and value.begins_with("#"):
		_last_hex_color = value
		if _hex_palette.size() < 32:
			_hex_palette[value] = [pen_params.color, pen_params.saturation, pen_params.brightness, pen_shade, pen_ink]

func set_legacy(value: float, hue: bool, relative: bool) -> void:
	if _hsv_dirty:
		_sync_hsv()
	_last_hex_color = ""
	_last_num_color = -1
	if hue:
		set_param("color", value / 2.0, relative)
		if not relative:
			pen_params.transparency = 0.0
	else:
		pen_shade = fposmod(value + (pen_shade if relative else 0.0), 200.0)
	var shade := pen_shade if pen_shade <= 100.0 else 200.0 - pen_shade
	var rgb := hsv_bytes(float(pen_params.color) * 360.0 / 100.0, 1.0, 1.0)
	for i in range(3):
		if shade < 50.0:
			rgb[i] = rgb[i] * ((10.0 + shade) / 60.0)
		else:
			var fraction := (shade - 50.0) / 60.0
			rgb[i] = (1.0 - fraction) * rgb[i] + fraction * 255.0
	set_hsv_from_bytes(rgb)
	update_pen_color()

func stamp(actor) -> void:
	actor.refresh()
	actor.clock.get_pen().stamp(actor)
	actor.clock.mark_redraw(true)

func copy_from(other) -> void:
	if other._hsv_dirty:
		other._sync_hsv()
	pen_params = other.pen_params.duplicate(true)
	pen_ink = other.pen_ink
	pen_diameter = other.pen_diameter
	pen_shade = other.pen_shade
	pen_is_down = other.pen_is_down
	_last_hex_color = other._last_hex_color
	_last_num_color = other._last_num_color
