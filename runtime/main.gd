extends Node

signal tick
var frame := 0
var stage_width := 480
var stage_height := 360
var high_quality := false
var renderer_fencing := true
var misc_limits := true
var renderer_semantics := false
var mouse_scratch := Vector2.ZERO
var mouse_down_state := false
var replay_enabled := false
var replay_keys := {}
var input_events := []
var input_cursor := 0
var counter := 0
var answer := ""
var actors: Array = []
var pen
var collision_pen_pixels := false
var fast_collision := false
var analytic_collision := false
var analytic_hits := 0
var analytic_fallbacks := 0
var analytic_fallback_reasons: Dictionary = {}
var _layers_dirty := false
var _trace_mode := false
var _trace_behavior := false
var _trace_visual := false
var _trace_flags_ready := false

func flush_layers() -> void:
	_layers_dirty = false

# Avoid replaying a backlog of expensive Pen draws before presenting one frame.
# Leave headless tools and other projects embedding the scene alone.
var _previous_step_limit := 0
var _live_step_limit := 0

func _enter_tree() -> void:
	if get_parent() != get_tree().root or DisplayServer.get_name() == "headless":
		return
	if "--catch-up" in OS.get_cmdline_user_args():
		return
	if not ProjectSettings.get_setting("tw2gd/limit_catch_up", false):
		return
	_previous_step_limit = Engine.max_physics_steps_per_frame
	_live_step_limit = mini(_previous_step_limit, ceili(Engine.physics_ticks_per_second / 60.0))
	Engine.max_physics_steps_per_frame = _live_step_limit

func _ready() -> void:
	initialize_rng()
	initialize_input()
	actors = get_children()
	for actor in actors:
		actor.initialize()
	initialize_monitors()
	apply_replay_input()
	for actor in actors:
		actor.green_flag()
	_observe()

func _physics_process(_delta: float) -> void:
	frame += 1
	apply_replay_input()
	tick.emit()
	_observe()

func _observe() -> void:
	if _layers_dirty:
		flush_layers()
	refresh_monitors()
	for actor in actors:
		if actor.visible or actor.speech_comp != null:
			actor.refresh()
	if not _trace_flags_ready:
		var uargs := OS.get_cmdline_user_args()
		_trace_mode = "--trace" in uargs
		_trace_behavior = "--trace-behavior" in uargs
		_trace_visual = "--trace-visual" in uargs
		_trace_flags_ready = true
	if _trace_mode:
		var states := []
		for actor in actors:
			states.append(actor.snapshot())
		print("TW2GD ", JSON.stringify([frame, states], "", true, true))

	if _trace_behavior:
		var behavior := []
		for actor in actors:
			behavior.append({"name":actor.scratch_name, "state":actor.snapshot(),
				"direction":actor.heading, "size":actor.size_percent, "visible":actor.visible,
				"costume":actor.costume, "effects":actor.effects})
		print("TW2GD_BEHAVIOR ", JSON.stringify([frame, behavior], "", true, true))

	if _trace_visual:
		var visual := []
		for actor in actors:
			visual.append([actor.effects, actor.pen_is_down, actor.pen_diameter])
		print("TW2GD_VIS ", JSON.stringify([frame, visual, (pen.trace_events if pen else [])], "", true, true))
		if pen:
			pen.trace_events.clear()

var redraw_requested := false

func mark_redraw(_force := false) -> void:
	redraw_requested = true

func get_pen():
	if not pen:
		pen = preload("res://compat/pen_canvas.gd").new()
		pen.cpu_enabled = collision_pen_pixels
		add_child(pen)
	return pen

func move_layer(actor, front: bool) -> void:
	if actor == actors[0]:
		return
	var sprites := actors.slice(1)
	sprites.sort_custom(func(a,b): return a.z_index < b.z_index)
	sprites.erase(actor)
	if front:
		sprites.push_back(actor)
	else:
		sprites.push_front(actor)
	for i in sprites.size():
		sprites[i].z_index = i

func trigger_key(key: String) -> void:
	for actor in actors:
		actor.key_hat(key)

func wait_seconds(seconds: float) -> void:
	var until := frame + maxi(1, ceili(seconds * Engine.physics_ticks_per_second))
	while frame < until:
		await tick

const INPUT_ACTIONS := {}
var keys_down := {}

func action_pressed(action: String, scratch_key: String) -> bool:
	return replay_keys.has(scratch_key) if replay_enabled else Input.is_action_pressed(action)
var timer_start := 0
func timer_value() -> float:
	return (roundf(frame * 1000.0 / Engine.physics_ticks_per_second)-roundf(timer_start * 1000.0 / Engine.physics_ticks_per_second))/1000.0
var loudness := -1.0

func _input(event: InputEvent) -> void:
	if replay_enabled: return
	if event is InputEventMouseMotion or event is InputEventMouseButton:
		mouse_scratch=Vector2(event.position.x-stage_width/2.0,stage_height/2.0-event.position.y)
	if event is InputEventMouseButton and event.button_index==MOUSE_BUTTON_LEFT:
		mouse_down_state=event.pressed
	if event is InputEventKey:
		if event.pressed:
			keys_down[event.keycode] = true
		else:
			keys_down.erase(event.keycode)

	if event is InputEventKey and event.pressed:
		var keys := {KEY_UP: "up arrow", KEY_DOWN: "down arrow", KEY_LEFT: "left arrow",
			KEY_RIGHT: "right arrow", KEY_SPACE: "space", KEY_ENTER: "enter"}
		var raw_name: String=keys.get(event.keycode, OS.get_keycode_string(event.keycode).to_lower())
		var routed:=false
		for scratch_key in INPUT_ACTIONS:
			if event.is_action_pressed(INPUT_ACTIONS[scratch_key],true):
				trigger_key(scratch_key)
				routed=true
		if not routed and not INPUT_ACTIONS.has(raw_name):
			trigger_key(raw_name)
	if event is InputEventMouseButton and event.pressed and event.button_index == MOUSE_BUTTON_LEFT:
		var clicked = null
		for actor in actors.slice(1):
			if actor.visible and actor.get_rect().has_point(actor.to_local(event.position)):
				if clicked == null or actor.z_index >= clicked.z_index:
					clicked = actor
		if clicked:
			clicked.click_hat()
		else:
			actors[0].click_hat()

func move_layers(actor, count: float) -> void:
	if actor == actors[0]:
		return
	var sprites := actors.slice(1)
	sprites.sort_custom(func(a,b): return a.z_index < b.z_index)
	var previous := sprites.find(actor)
	sprites.erase(actor)
	sprites.insert(clampi(previous+int(count),0,sprites.size()),actor)
	for i in sprites.size():
		sprites[i].z_index = i


const MONITOR_DEFS := "[]"
var monitors := {}
var monitor_defs := {}
var shown_monitors := {}
var _trace_monitors := false
var monitor_overlay: CanvasLayer

func initialize_monitors() -> void:
	monitor_overlay = CanvasLayer.new()
	monitor_overlay.layer = 10
	add_child(monitor_overlay)
	_trace_monitors = "--trace-monitors" in OS.get_cmdline_user_args()
	var definitions = JSON.parse_string(MONITOR_DEFS)
	if not definitions is Array:
		return
	for definition in definitions:
		if definition.opcode in ["data_variable", "data_listcontents"]:
			var id: String = definition.id
			monitor_defs[id] = definition
			var vis: bool = definition.get("visible", false)
			if vis or _trace_monitors:
				ensure_monitor(id, definition)
				set_monitor_visibility(id, vis)

func ensure_monitor(id: String, definition := {}) -> void:
	if monitors.has(id):
		return
	var def: Dictionary = definition if not definition.is_empty() else monitor_defs.get(id, {})
	for actor in actors:
		if actor.is_clone or is_same(actor.monitor_value(id), null):
			continue
		var panel := PanelContainer.new()
		panel.position = Vector2(def.get("x", 5), def.get("y", 5 + monitors.size() * 28))
		panel.mouse_filter = Control.MOUSE_FILTER_IGNORE
		var label := Label.new()
		label.mouse_filter = Control.MOUSE_FILTER_IGNORE
		panel.add_child(label)
		monitor_overlay.add_child(panel)
		panel.hide()
		monitors[id] = {"actor": actor, "panel": panel, "label": label, "shown": false, "value": null}
		return

func set_monitor_visibility(id: String, shown: bool) -> void:
	if not shown and not monitors.has(id) and not _trace_monitors:
		return
	ensure_monitor(id)
	if monitors.has(id):
		var m = monitors[id]
		m.shown = shown
		m.panel.visible = shown
		if shown:
			shown_monitors[id] = m
		else:
			shown_monitors.erase(id)

func refresh_monitors() -> void:
	if not shown_monitors.is_empty():
		var is_headless := DisplayServer.get_name() == "headless"
		for id in shown_monitors:
			var m = shown_monitors[id]
			var val = m.actor.monitor_value(id)
			if typeof(val) == typeof(m.value) and val == m.value:
				continue
			m.value = val.duplicate(true) if val is Array else val
			if not is_headless:
				var caption: String = m.actor.monitor_name(id)
				if m.actor != actors[0]:
					caption = m.actor.scratch_name + ": " + caption
				if val is Array:
					var rows := PackedStringArray()
					for index in val.size():
						rows.append(str(index + 1) + "  " + m.actor.text_of(val[index]))
					m.label.text = caption + "\n" + "\n".join(rows)
				else:
					m.label.text = caption + "  " + m.actor.text_of(val)
	if _trace_monitors:
		var state := {}
		for id in monitors:
			state[id] = [monitors[id].shown, monitors[id].actor.monitor_value(id)]
		print("TW2GD_MONITORS ", JSON.stringify([frame, state]))

func stop_all_audio() -> void:
	for actor in actors:
		actor.stop_audio()

# Optional deterministic random input for replay. Ordinary runs keep Godot's
# independent random source; the oracle replaces only Scratch RNG primitives.
var replay_epoch_ms: float = NAN
var rng_replay := false
var rng_seed := 0
var rng_draws := 0
func initialize_rng() -> void:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--rng-seed="):
			rng_replay=true
			rng_seed=int(arg.substr(11))&0xffffffff
		elif arg.begins_with("--clock-epoch-ms="):
			replay_epoch_ms=float(arg.substr(17))

func unix_msec() -> float:
	if is_finite(replay_epoch_ms):
		return replay_epoch_ms + roundf(frame*1000.0/Engine.physics_ticks_per_second)
	return floorf(Time.get_unix_time_from_system()*1000.0)

func days_since_2000() -> float:
	return (unix_msec()-946684800000.0)/86400000.0

func random_unit() -> float:
	var value: float
	if rng_replay:
		rng_seed=(rng_seed*1664525+1013904223)&0xffffffff
		value=float(rng_seed)/4294967296.0
	else:
		value=randf()
	if "--trace-rng" in OS.get_cmdline_user_args():
		print("TW2GD_RNG ",JSON.stringify([frame,rng_draws,value],"",true,true))
	rng_draws+=1
	return value

func initialize_input() -> void:
	renderer_semantics=DisplayServer.get_name()!="headless" or "--render-semantics" in OS.get_cmdline_user_args()
	fast_collision = DisplayServer.get_name() != "headless" and not ("--exact-collision" in OS.get_cmdline_user_args())
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--replay-input="):
			replay_enabled=true
			var events=JSON.parse_string(FileAccess.get_file_as_string(arg.substr(15)))
			if not events is Array:
				push_error("Invalid input replay")
				return
			input_events=events
func apply_replay_input() -> void:
	if not replay_enabled: return
	while input_cursor<input_events.size() and input_events[input_cursor][0]<=frame:
		var e:Array=input_events[input_cursor]
		input_cursor+=1
		if e[1]=="key":
			var key:String=e[2]
			if e[3]:
				replay_keys[key]=true
				trigger_key(key)
			else:
				replay_keys.erase(key)
		elif e[1]=="mouse":
			mouse_scratch=Vector2(e[2],e[3])
			mouse_down_state=e[4]

var operator_observations: Dictionary = {}
# Capture only the first counterexample per site. Preserve exact types and
# signed zero/NaN/infinity, and bound large arrays/strings in review reports.
static func operator_case_value(value: Variant) -> Dictionary:
	var kind:=type_string(typeof(value))
	if value is float:
		var repr: Variant=value
		if is_nan(value):repr="NaN"
		elif is_inf(value):repr="Infinity" if value>0 else "-Infinity"
		elif value==0.0 and 1.0/value<0.0:repr="-0"
		return {"type":kind,"value":repr}
	if value is Array:
		var sample: Array=[]
		for i in mini(value.size(),16):sample.append(operator_case_value(value[i]))
		return {"type":kind,"length":value.size(),"sample":sample,"truncated":value.size()>16}
	if value is String and value.length()>256:
		return {"type":kind,"value":value.substr(0,256),"length":value.length(),"truncated":true}
	return {"type":kind,"value":value if value==null or value is String or value is bool or value is int else str(value)}

func record_operator(site: String,result: String, operation: String, args: Array, expected: Variant, native: Array) -> void:
	if not operator_observations.has(site):
		operator_observations[site]={"match":0,"diff":0,"invalid":0}
	var stats: Dictionary=operator_observations[site]
	stats[result]+=1
	if result!="match" and not stats.has("example"):
		var values: Array=[]
		for arg in args:values.append(operator_case_value(arg))
		stats.example={"frame":frame,"operation":operation,"input":values,"expected":operator_case_value(expected),"actual":operator_case_value(native[1]) if native[0] else null,"reason":native[2] if native.size()>2 else ("native operand types have no valid operator" if not native[0] else "native result or result type differs")}

func _exit_tree() -> void:
	if _previous_step_limit > 0 and Engine.max_physics_steps_per_frame == _live_step_limit:
		Engine.max_physics_steps_per_frame = _previous_step_limit
	_previous_step_limit = 0
	if not operator_observations.is_empty():
		print("TW2GD_OPERATOR_REPORT ",JSON.stringify(operator_observations))
