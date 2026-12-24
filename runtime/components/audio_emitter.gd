extends Node
# Optional audio component mounted as "Audio" on actors with sounds or sound.* blocks.
# Owns per-actor AudioServer bus, panner, volume/pitch/pan and active players.

const sMath = preload("res://compat/s_math.gd")

var audio_library: Array = []
var sound_volume := 100.0
var sound_pitch := 0.0
var sound_pan := 0.0
var audio_generation := 0
var audio_tokens := {}
var audio_players := {}
var audio_bus_name := ""
var audio_panner: AudioEffectPanner

func audio_bus() -> String:
	if audio_bus_name.is_empty():
		audio_bus_name = "tw2gd_" + str(get_instance_id())
		AudioServer.add_bus()
		var index := AudioServer.bus_count - 1
		AudioServer.set_bus_name(index, audio_bus_name)
		audio_panner = AudioEffectPanner.new()
		audio_panner.pan = sound_pan / 100.0
		AudioServer.add_bus_effect(index, audio_panner)
	return audio_bus_name

func set_sound_effect(effect: String, value: float, relative: bool) -> void:
	if effect == "pitch":
		sound_pitch = clampf(value + (sound_pitch if relative else 0.0), -360.0, 360.0)
	elif effect == "pan":
		sound_pan = clampf(value + (sound_pan if relative else 0.0), -100.0, 100.0)
	else:
		return
	if audio_panner:
		audio_panner.pan = sound_pan / 100.0
	for player in audio_players.values():
		if is_instance_valid(player):
			player.pitch_scale = pow(2.0, sound_pitch / 120.0)

func clear_sound_effects() -> void:
	set_sound_effect("pitch", 0.0, false)
	set_sound_effect("pan", 0.0, false)

func set_volume(value: float, relative: bool) -> void:
	sound_volume = clampf(value + (sound_volume if relative else 0.0), 0.0, 100.0)
	for child in get_children():
		if child is AudioStreamPlayer:
			child.volume_db = linear_to_db(maxf(sound_volume / 100.0, 0.00001))

func finish_sound(index: int, token: int) -> void:
	if audio_tokens.get(index, -1) != token:
		return
	audio_tokens.erase(index)
	var player = audio_players.get(index)
	audio_players.erase(index)
	if is_instance_valid(player):
		player.stop()
		player.queue_free()

func play(actor, value: Variant, wait: bool, context = null) -> void:
	if audio_library.is_empty():
		return
	var index := -1
	for i in audio_library.size():
		if value is String and audio_library[i][0] == value:
			index = i
			break
	if index < 0:
		index = posmod(int(sMath.round_value(sMath.number(value))) - 1, audio_library.size())
	if audio_tokens.has(index):
		finish_sound(index, audio_tokens[index])
	audio_generation += 1
	var token := audio_generation
	audio_tokens[index] = token
	var stream: AudioStream = actor.sound_stream(index)
	if stream == null:
		return
	var is_headless := DisplayServer.get_name() == "headless"
	if not is_headless:
		var player := AudioStreamPlayer.new()
		player.stream = stream
		player.bus = audio_bus()
		player.pitch_scale = pow(2.0, sound_pitch / 120.0)
		player.volume_db = linear_to_db(maxf(sound_volume / 100.0, 0.00001))
		add_child(player)
		audio_players[index] = player
		player.finished.connect(func(): finish_sound(index, token), CONNECT_ONE_SHOT)
		player.play()
	if not wait:
		return
	var remaining := stream.get_length()
	while audio_tokens.get(index, -1) == token:
		if context:
			await actor.clock.wait_thread_seconds(context, 0.0, false)
			if context.stopped:
				finish_sound(index, token)
				return
		else:
			await actor.clock.tick
		if is_headless:
			remaining -= pow(2.0, sound_pitch / 120.0) / Engine.physics_ticks_per_second
			if remaining <= 0.0:
				finish_sound(index, token)

func stop_all() -> void:
	audio_tokens.clear()
	audio_players.clear()
	for child in get_children():
		if child is AudioStreamPlayer:
			child.stop()
			child.queue_free()

func _exit_tree() -> void:
	if not audio_bus_name.is_empty():
		var index := AudioServer.get_bus_index(audio_bus_name)
		if index > 0:
			AudioServer.remove_bus(index)
