extends "res://compat/main.gd"

# Scratch threads are scheduled explicitly. A pending script is not a Godot
# signal subscriber on every physics frame; only the scheduler may resume it.
class ScriptThread extends RefCounted:
	signal wake
	var actor: Node
	var site: String
	var callback: Callable
	var state := 0 # NEW 0, RUNNING 1, READY 2, TIME 3, JOIN 4, DONE 5, ASK 6
	var stopped := false
	var restarted := false
	var is_sync := false
	var is_stepper := false
	var pc := 0
	var deadline := 0
	var waiting: Array = []
	var fuel := 2000000
	var by_site: Dictionary

var events = null
var threads: Array = []
var _dead_hint := 2147483647
var executable_actors: Array = []
var _reversed_actors: Array = []
var _reversed_dirty := true
var _bcast_dirty := true
var _bcast_dirty_keys: Dictionary = {}
var _bcast_order_dirty_keys: Dictionary = {}
var _bcast_order_dirty_scripts: Dictionary = {}
var _layer_idx_dirty := true
var _bcast_by_msg: Dictionary = {}
var _bcast_multi: Dictionary = {}
var _discard_jobs: Array = []
var _poll_dirty := true
var _poll_actors: Array = []
var _scene_cache: Dictionary = {}
var _thread_pool: Array[ScriptThread] = []
var current_thread: ScriptThread
var clone_count := 0
var work_started := 0
var edge_polling := false

func timer_value() -> float:
	var timer_frame := maxi(0,frame-1) if edge_polling else frame
	return (roundf(timer_frame*1000.0/Engine.physics_ticks_per_second)-roundf(timer_start*1000.0/Engine.physics_ticks_per_second))/1000.0

func _reindex_layers(from_idx: int = 0) -> void:
	var n := executable_actors.size()
	for i in range(from_idx, n):
		executable_actors[i]._layer_idx = i

func _ready() -> void:
	initialize_rng()
	initialize_input()
	actors = get_children()
	executable_actors = actors.duplicate()
	executable_actors.sort_custom(func(a,b): return a.z_index<b.z_index)
	_reindex_layers(0)
	_reversed_dirty = true
	for actor in actors:
		actor.initialize()
	if events: events.connect_scheduler(self)
	initialize_monitors()
	apply_replay_input()
	for actor in _reverse_actors():
		actor.green_flag()
	run_frame()
	_observe()

func _physics_process(_delta: float) -> void:
	frame += 1
	apply_replay_input()
	tick.emit() # compatibility-only native engine callbacks (e.g. audio)
	run_frame()
	_observe()

func _reverse_actors() -> Array:
	if _reversed_dirty:
		_reversed_actors = executable_actors.duplicate()
		_reversed_actors.reverse()
		_reversed_dirty = false
	return _reversed_actors

func mark_redraw(force := false) -> void:
	if force or renderer_semantics:
		redraw_requested = true

func _acquire_thread(actor: Node, site: String, callback: Callable, is_sync: bool, is_stepper: bool) -> ScriptThread:
	var job: ScriptThread
	if (is_sync or is_stepper) and not _thread_pool.is_empty():
		job = _thread_pool.pop_back()
		job.state = 0
		job.stopped = false
		job.restarted = false
		job.pc = 0
		job.deadline = 0
		job.fuel = 2000000
	else:
		job = ScriptThread.new()
	job.actor = actor
	job.site = site
	job.callback = callback
	job.is_sync = is_sync
	job.is_stepper = is_stepper
	return job

func enqueue(actor: Node, site: String, callback: Callable, restart: bool, is_sync := false, is_stepper := false):
	var by_site: Dictionary = actor._active_threads
	var idx: int = by_site.get(site, -1)
	if idx >= 0 and idx < threads.size():
		var previous: ScriptThread = threads[idx]
		if previous.actor == actor and previous.site == site:
			if not restart:
				if previous.state != 5:
					return null
			else:
				var job := _acquire_thread(actor, site, callback, is_sync, is_stepper)
				job.by_site = by_site
				previous.restarted = true
				if previous != current_thread:
					cancel_thread(previous, true)
				threads[idx] = job
				return job
	var job := _acquire_thread(actor, site, callback, is_sync, is_stepper)
	var new_idx := threads.size()
	threads.append(job)
	job.by_site = by_site
	by_site[site] = new_idx
	return job

func _run_thread(job: ScriptThread) -> void:
	await job.callback.call(job)
	job.state = 5
	_dead_hint = 0
	job.waiting.clear()

func active(job: ScriptThread) -> bool:
	return job != null and job.state != 5 and not job.restarted and not job.stopped

func _joined(job: ScriptThread) -> bool:
	for other in job.waiting:
		if active(other):
			return false
	return true

func _step(job: ScriptThread) -> bool:
	if job == null or job.state == 5 or job.restarted or job.stopped:
		return false
	var old_state := job.state
	if old_state == 3 and frame < job.deadline:
		return false
	if old_state == 4 and not _joined(job):
		return false
	if old_state == 1 or old_state == 6:
		return false
	current_thread = job
	job.state = 1
	job.fuel = 2000000
	if job.is_stepper:
		if job.callback.call(job):
			if job.state == 1 and not job.restarted and not job.stopped:
				job.state = 2
		else:
			job.state = 5
			job.waiting.clear()
	elif old_state == 0:
		if job.is_sync:
			job.callback.call(job)
			job.state = 5
			job.waiting.clear()
		else:
			_run_thread(job)
	else:
		job.wake.emit()
	current_thread = null
	return true

func _rebuild_bcast() -> void:
	_bcast_by_msg.clear()
	_bcast_multi.clear()
	_bcast_dirty_keys.clear()
	_bcast_order_dirty_keys.clear()
	_bcast_order_dirty_scripts.clear()
	var actor_counts: Dictionary = {}
	for i in range(executable_actors.size() - 1, -1, -1):
		var actor = executable_actors[i]
		var handlers: Dictionary = actor.get_broadcast_handlers()
		if not handlers.is_empty():
			var by_site: Dictionary = actor._active_threads
			for k in handlers:
				var arr = _bcast_by_msg.get(k)
				if arr == null:
					arr = []
					_bcast_by_msg[k] = arr
				var list: Array = handlers[k]
				for h in list:
					arr.append([actor, h[0], h[1], h[2], h[3], by_site])
				var c: int = actor_counts.get(k, 0) + 1
				actor_counts[k] = c
				if c > 1:
					_bcast_multi[k] = true
		else:
			var keys: Array = actor.get_broadcast_keys()
			for k in keys:
				var arr = _bcast_by_msg.get(k)
				if arr == null:
					arr = []
					_bcast_by_msg[k] = arr
				arr.append([actor])
				var c: int = actor_counts.get(k, 0) + 1
				actor_counts[k] = c
				if c > 1:
					_bcast_multi[k] = true
	_bcast_dirty = false

func _rebuild_bcast_key(message: String) -> void:
	var arr: Array = []
	var count := 0
	for i in range(executable_actors.size() - 1, -1, -1):
		var actor = executable_actors[i]
		var handlers: Dictionary = actor.get_broadcast_handlers()
		if not handlers.is_empty():
			var list: Variant = handlers.get(message)
			if list != null:
				count += 1
				var by_site: Dictionary = actor._active_threads
				for h in list:
					arr.append([actor, h[0], h[1], h[2], h[3], by_site])
		elif actor.get_broadcast_keys().has(message):
			count += 1
			arr.append([actor])
	if arr.is_empty():
		_bcast_by_msg.erase(message)
		_bcast_multi.erase(message)
	else:
		_bcast_by_msg[message] = arr
		if count > 1:
			_bcast_multi[message] = true
		else:
			_bcast_multi.erase(message)
	_bcast_dirty_keys.erase(message)
	_bcast_order_dirty_keys.erase(message)
	_bcast_order_dirty_scripts.clear()

func _sort_bcast_key(message: String) -> void:
	_bcast_order_dirty_keys.erase(message)
	_bcast_order_dirty_scripts.clear()
	var arr: Variant = _bcast_by_msg.get(message)
	if arr == null:
		return
	if _layer_idx_dirty:
		var en := executable_actors.size()
		for i in en:
			executable_actors[i]._layer_idx = i
		_layer_idx_dirty = false
	var n: int = arr.size()
	for i in range(1, n):
		var item: Array = arr[i]
		var key_layer: int = item[0]._layer_idx
		var j := i - 1
		if arr[j][0]._layer_idx >= key_layer:
			continue
		while j >= 0 and arr[j][0]._layer_idx < key_layer:
			arr[j + 1] = arr[j]
			j -= 1
		arr[j + 1] = item

func _rebuild_poll() -> void:
	_poll_actors.clear()
	for i in range(executable_actors.size() - 1, -1, -1):
		var actor = executable_actors[i]
		if actor.has_poll_hats():
			_poll_actors.append(actor)
	_poll_dirty = false

func run_frame() -> void:
	process_test_answers()
	redraw_requested = false
	if _poll_dirty:
		_rebuild_poll()
	if not _poll_actors.is_empty():
		edge_polling = true
		for actor in _poll_actors:
			actor.poll_hats()
		edge_polling = false
	var started := Time.get_ticks_usec()
	work_started = started
	var rounds := 0
	# Fixed logical tick, ordered sweeps. Real TW stops stepping once a
	# redraw is requested or its 75%-of-frame work budget expires.
	while not threads.is_empty():
		var stepped := false
		var sweep := threads
		var i := 0
		while i < sweep.size():
			var job: ScriptThread = sweep[i]
			if job != null:
				var old_state := job.state
				if (old_state == 2 or old_state == 0) and not job.restarted and not job.stopped:
					current_thread = job
					job.state = 1
					job.fuel = 2000000
					if job.is_stepper:
						if job.callback.call(job):
							if job.state == 1 and not job.restarted and not job.stopped:
								job.state = 2
						else:
							job.state = 5
							if i < _dead_hint:
								_dead_hint = i
							if not job.waiting.is_empty():
								job.waiting.clear()
					elif old_state == 0:
						if job.is_sync:
							job.callback.call(job)
							job.state = 5
							if i < _dead_hint:
								_dead_hint = i
							if not job.waiting.is_empty():
								job.waiting.clear()
						else:
							_run_thread(job)
					else:
						job.wake.emit()
					current_thread = null
					stepped = true
				elif old_state == 5 or job.restarted or job.stopped:
					if i < _dead_hint:
						_dead_hint = i
				elif (old_state == 3 and frame >= job.deadline) or (old_state == 4 and _joined(job)):
					stepped = _step(job) or stepped
					if job.state == 5 or job.restarted or job.stopped:
						if i < _dead_hint:
							_dead_hint = i
			else:
				if i < _dead_hint:
					_dead_hint = i
			i += 1
		# stop-all replaces the VM thread array. The old iteration still
		# finishes this sweep, and may enqueue new threads in the replacement.
		if not is_same(sweep, threads):
			for orphan in sweep:
				if active(orphan):
					cancel_thread(orphan)
			_dead_hint = 0
		var n_threads := threads.size()
		if _dead_hint < n_threads:
			var write := _dead_hint
			for read_idx in range(_dead_hint, n_threads):
				var job: ScriptThread = threads[read_idx]
				if job != null and job.state != 5 and not job.restarted and not job.stopped:
					if write != read_idx:
						threads[write] = job
						var by_site: Dictionary = job.by_site
						if by_site.get(job.site, -1) == read_idx:
							by_site[job.site] = write
					write += 1
				else:
					if job != null:
						var by_site: Dictionary = job.by_site
						if by_site.get(job.site, -1) == read_idx:
							by_site.erase(job.site)
						threads[read_idx] = null
						if (job.is_sync or job.is_stepper) and _thread_pool.size() < 64 and job.get_reference_count() == 1:
							job.actor = null
							job.callback = Callable()
							job.by_site = {}
							if not job.waiting.is_empty():
								job.waiting.clear()
							_thread_pool.append(job)
			if write != n_threads:
				threads.resize(write)
		_dead_hint = 2147483647
		rounds += 1
		if not stepped or redraw_requested or Time.get_ticks_usec() - started >= 750000.0 / Engine.physics_ticks_per_second or rounds >= 10000:
			break

func yield_thread(job: ScriptThread) -> void:
	if not active(job):
		job.stopped = true
		_dead_hint = 0
		return
	job.state = 2
	await job.wake
	if job.restarted:
		job.stopped = true
		_dead_hint = 0

func sleep_thread(job: ScriptThread, seconds: float) -> void:
	job.deadline = frame + maxi(1, ceili(seconds * Engine.physics_ticks_per_second))
	job.state = 3
	mark_redraw(true)

func wait_thread_seconds(job: ScriptThread, seconds: float, warp := false) -> void:
	if not active(job):
		job.stopped = true
		_dead_hint = 0
		return
	if warp and seconds <= 0.0:
		mark_redraw(true)
		return
	job.deadline = frame + maxi(1, ceili(seconds * Engine.physics_ticks_per_second))
	job.state = 3
	mark_redraw(true)
	await job.wake
	if job.restarted:
		job.stopped = true
		_dead_hint = 0

func wait_threads(job: ScriptThread, others: Array) -> void:
	job.waiting = others
	if not active(job):
		job.stopped = true
		_dead_hint = 0
		return
	if _joined(job):
		return
	job.state = 4
	await job.wake
	job.waiting.clear()
	if job.restarted:
		job.stopped = true
		_dead_hint = 0

func consume_fuel(job: ScriptThread) -> bool:
	job.fuel -= 1
	if job.fuel >= 0:
		return true
	exhaust_fuel(job)
	return false

func exhaust_fuel(job: ScriptThread) -> void:
	push_error("Synchronous Warp loop exceeded the safety instruction budget")
	job.stopped = true
	_dead_hint = 0

func cancel_thread(job: ScriptThread, in_place := false) -> void:
	var previous := job.state
	job.stopped = true
	job.state = 5
	if not in_place:
		_dead_hint = 0
	# Unwind suspended GDScript continuations; generated code checks the
	# cancellation immediately after every scheduler await.
	if previous == 6:
		drop_question(job)
	if previous in [2,3,4,6] and job != current_thread:
		job.wake.emit()
	job.waiting.clear()

func stop_others(actor: Node, except: ScriptThread = null) -> void:
	for job in threads:
		if job.actor == actor and job != except:
			cancel_thread(job)

func stop_all(job: ScriptThread) -> void:
	clear_questions()
	job.stopped = true
	cancel_thread(job)
	threads = []
	for actor in actors.duplicate():
		actor._active_threads.clear()
		if actor.is_clone:
			remove_clone(actor, null)
		else:
			actor.clear_effects()
			actor.stop_audio()
			actor.clear_sound_effects()

func broadcast_message(message: String) -> Array:
	if events:
		return events.send(message)
	var jobs: Array = []
	_dispatch_broadcast(jobs,message.to_lower())
	return jobs

func _dispatch_broadcast(jobs: Array, message: String) -> void:
	# Signal callbacks never execute the user handlers immediately. Ordered
	# enqueuing preserves front/back layer order, clone and restart behavior.
	if _bcast_dirty:
		_rebuild_bcast()
	elif not _bcast_dirty_keys.is_empty() and _bcast_dirty_keys.has(message):
		_rebuild_bcast_key(message)
	elif not _bcast_order_dirty_keys.is_empty() and _bcast_order_dirty_keys.has(message):
		_sort_bcast_key(message)
	var targets: Variant = _bcast_by_msg.get(message)
	if targets == null:
		return
	var collect := not is_same(jobs, _discard_jobs)
	var pool := _thread_pool
	var cur := current_thread
	for entry in targets:
		if entry.size() == 6:
			var actor: Node = entry[0]
			var site: String = entry[1]
			var is_sync: bool = entry[3]
			var is_stepper: bool = entry[4]
			var by_site: Dictionary = entry[5]
			var job: ScriptThread
			if (is_sync or is_stepper) and not pool.is_empty():
				job = pool.pop_back()
				job.state = 0
				job.stopped = false
				job.restarted = false
				job.pc = 0
				job.deadline = 0
				job.fuel = 2000000
			else:
				job = ScriptThread.new()
			job.actor = actor
			job.site = site
			job.callback = entry[2]
			job.is_sync = is_sync
			job.is_stepper = is_stepper
			job.by_site = by_site
			var idx: int = by_site.get(site, -1)
			if idx >= 0 and idx < threads.size():
				var previous: ScriptThread = threads[idx]
				if previous.actor == actor and previous.site == site:
					previous.restarted = true
					if previous != cur:
						cancel_thread(previous, true)
					threads[idx] = job
					if collect:
						jobs.append(job)
					continue
			var new_idx := threads.size()
			threads.append(job)
			by_site[site] = new_idx
			if collect:
				jobs.append(job)
		else:
			entry[0].enqueue_broadcast(message, jobs)

func trigger_key(key: String) -> void:
	for actor in _reverse_actors():
		actor.key_hat(key)

func backdrop_changed(name: String) -> Array:
	var jobs: Array = []
	for actor in _reverse_actors():
		jobs.append_array(actor.backdrop_hat(name.to_lower()))
	return jobs

func create_clone(requester: Node, target_name: String) -> void:
	if clone_count >= 300:
		return
	var source = requester if target_name == "_myself_" else null
	if source == null:
		for actor in actors:
			if not actor.is_clone and actor.scratch_name == target_name:
				source = actor
				break
	if source == null or source == actors[0]:
		return
	var copy: Node
	if not source.scene_file_path.is_empty():
		var packed: PackedScene = _scene_cache.get(source.scene_file_path)
		if packed == null:
			packed = load(source.scene_file_path) as PackedScene
			_scene_cache[source.scene_file_path] = packed
		copy = packed.instantiate()
	else:
		copy = source.get_script().new()
		copy.scratch_assets = source.scratch_assets
	add_child(copy)
	actors.append(copy)
	executable_actors.insert(executable_actors.find(source), copy)
	clone_count += 1
	copy.initialize()
	copy.clone_from(source)
	copy.is_clone = true
	_sync_layers(copy)
	copy.clone_hat()
	mark_redraw()

func remove_clone(actor: Node, job) -> void:
	if not actor.is_clone:
		return
	if job:
		job.stopped = true
	stop_others(actor)
	actor._active_threads.clear()
	actors.erase(actor)
	executable_actors.erase(actor)
	clone_count -= 1
	actor.hide()
	actor.stop_audio()
	actor.queue_free()
	_sync_layers(actor)
	mark_redraw()

func _sync_layers(changed_actor = null, membership_changed := true) -> void:
	_layers_dirty = true
	_layer_idx_dirty = true
	_reversed_dirty = true
	if changed_actor == null:
		_bcast_dirty = true
		_poll_dirty = true
		return
	if not _bcast_dirty and (membership_changed or not _bcast_multi.is_empty()):
		if membership_changed:
			var keys: Array = changed_actor.get_broadcast_keys()
			if not keys.is_empty():
				for k in keys:
					_bcast_dirty_keys[k] = true
		else:
			var sname: String = changed_actor.scratch_name
			if not _bcast_order_dirty_scripts.has(sname):
				_bcast_order_dirty_scripts[sname] = true
				var keys: Array = changed_actor.get_broadcast_keys()
				if not keys.is_empty():
					for k in keys:
						if _bcast_multi.has(k) and not _bcast_dirty_keys.has(k):
							_bcast_order_dirty_keys[k] = true
	if not _poll_dirty and (membership_changed or _poll_actors.size() > 1) and changed_actor.has_poll_hats():
		_poll_dirty = true

func flush_layers() -> void:
	if not _layers_dirty:
		return
	var stage_node = actors[0] if not actors.is_empty() else null
	var level := 0
	for actor in executable_actors:
		if actor != stage_node:
			if actor.z_index != level:
				actor.z_index = level
			level += 1
	_layers_dirty = false

func move_layer(actor, front: bool) -> void:
	if actor == actors[0]:
		return
	var n := executable_actors.size()
	if n <= 2:
		mark_redraw()
		return
	if front:
		if executable_actors[n - 1] == actor:
			mark_redraw()
			return
		if executable_actors[n - 2] == actor:
			executable_actors[n - 2] = executable_actors[n - 1]
			executable_actors[n - 1] = actor
		else:
			var idx := executable_actors.find(actor)
			if idx >= 0:
				executable_actors.remove_at(idx)
			executable_actors.append(actor)
	else:
		if executable_actors[1] == actor:
			mark_redraw()
			return
		if executable_actors[2] == actor:
			executable_actors[2] = executable_actors[1]
			executable_actors[1] = actor
		else:
			var idx := executable_actors.find(actor)
			if idx >= 0:
				executable_actors.remove_at(idx)
			executable_actors.insert(1, actor)
	_sync_layers(actor, false)
	mark_redraw()

func move_layers(actor, count: float) -> void:
	if actor == actors[0]:
		return
	var previous := executable_actors.find(actor)
	executable_actors.erase(actor)
	executable_actors.insert(clampi(previous + int(count), 1, executable_actors.size()), actor)
	_sync_layers(actor, false)
	mark_redraw()

func warp_stuck() -> bool:
	return Time.get_ticks_usec()-work_started > 500000

func switch_backdrop(value: Variant) -> Array:
	var stage = actors[0]
	if value is String:
		var found := false
		for i in stage.outfits.size():
			if value == stage.outfits[i][4]:
				stage.costume = i
				found = true
				break
		if not found:
			if value == "next backdrop":
				stage.costume = posmod(stage.costume+1,stage.outfits.size())
			elif value == "previous backdrop":
				stage.costume = posmod(stage.costume-1,stage.outfits.size())
			elif value == "random backdrop":
				if stage.outfits.size() > 1:
					var random_index := floori(random_unit()*(stage.outfits.size()-1))
					stage.costume = random_index if random_index < stage.costume else random_index+1
			else:
				stage.switch_costume(value)
	else:
		stage.switch_costume(value)
	stage.refresh()
	mark_redraw()
	return backdrop_changed(stage.outfits[stage.costume][4])

func is_site_active(actor: Node, site: String) -> bool:
	var idx: int = actor._active_threads.get(site, -1)
	return idx >= 0 and idx < threads.size() and active(threads[idx])

# Shared Scratch answer reporter and ordered ASK queue; UI and deterministic
# test answers enter through the same submit function.
var questions: Array = []
var question_panel: PanelContainer
var question_label: Label
var question_input: LineEdit
var test_answers: Array = []
var ask_started := 0

func init_question_ui() -> void:
	if question_panel:
		return
	question_panel = PanelContainer.new()
	question_panel.position = Vector2(12,290)
	question_panel.size = Vector2(456,58)
	var column := VBoxContainer.new()
	question_label = Label.new()
	question_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	question_input = LineEdit.new()
	question_input.custom_minimum_size = Vector2(430,28)
	question_input.text_submitted.connect(submit_answer)
	column.add_child(question_label)
	column.add_child(question_input)
	question_panel.add_child(column)
	monitor_overlay.add_child(question_panel)
	question_panel.hide()
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--answer="):
			test_answers.append(arg.substr(9))

func ask_thread(job: ScriptThread, question: String) -> void:
	if not active(job):
		job.stopped = true
		return
	init_question_ui()
	var bubble: bool = job.actor != actors[0] and job.actor.visible
	questions.append({"job":job,"question":question,"bubble":bubble})
	job.state = 6
	if questions.size() == 1:
		display_question()
	await job.wake

func display_question() -> void:
	if questions.is_empty():
		if question_panel:
			question_panel.hide()
		return
	var item: Dictionary = questions[0]
	ask_started = frame
	if item.bubble:
		item.job.actor.say_message(item.question)
	question_label.text = "" if item.bubble else item.question
	question_input.clear()
	question_panel.show()
	if DisplayServer.get_name() != "headless":
		question_input.grab_focus()
	if "--trace-questions" in OS.get_cmdline_user_args():
		print("TW2GD_QUESTION ", JSON.stringify(item.question))

func submit_answer(value: String) -> void:
	if questions.is_empty():
		return
	answer = value
	var item: Dictionary = questions.pop_front()
	if item.bubble:
		item.job.actor.say_message("")
	if active(item.job):
		item.job.state = 2
	display_question()

func drop_question(job: ScriptThread) -> void:
	if questions.is_empty():
		return
	var current: bool = questions[0].job == job
	if current and questions[0].bubble:
		job.actor.say_message("")
	questions = questions.filter(func(q): return q.job != job)
	if current:
		display_question()

func clear_questions() -> void:
	if not questions.is_empty() and questions[0].bubble:
		questions[0].job.actor.say_message("")
	for item in questions:
		item.job.stopped = true
		item.job.state = 5
		item.job.wake.emit()
	questions.clear()
	if question_panel:
		question_panel.hide()

func process_test_answers() -> void:
	if not questions.is_empty() and not test_answers.is_empty() and frame > ask_started:
		submit_answer(test_answers.pop_front())

func glide_thread(job: ScriptThread, seconds: float, destination: Variant) -> void:
	if not destination is Vector2 or not active(job):
		return
	var actor = job.actor
	if actor == actors[0]:
		return
	if seconds <= 0.0:
		actor.set_xy(destination.x,destination.y)
		return
	var start := Vector2(actor.scratch_x, actor.scratch_y)
	var start_ms := roundf(frame * 1000.0 / Engine.physics_ticks_per_second)
	while active(job):
		await wait_thread_seconds(job,1.0 / Engine.physics_ticks_per_second,false)
		if not active(job):
			return
		var elapsed := roundf(frame * 1000.0 / Engine.physics_ticks_per_second) - start_ms
		var factor := clampf(elapsed / (seconds * 1000.0),0,1)
		var pos: Vector2 = start.lerp(destination,factor)
		actor.set_xy(pos.x,pos.y)
		if factor >= 1.0:
			return
