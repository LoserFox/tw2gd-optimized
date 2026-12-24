extends Node2D
# Optional speech bubble component mounted as "Speech" on actors that use
# say/think or ask blocks. Uses a top-level Label so bubbles stay upright and
# unscaled regardless of the parent actor's rotation or scale.

const sMath = preload("res://compat/s_math.gd")

var speech_usage := 0
var speech_kind := "say"
var label: Label

func _ensure_label() -> Label:
	if not label:
		label = Label.new()
		label.name = "Bubble"
		label.top_level = true
		label.add_theme_color_override("font_color", Color.WHITE)
		label.add_theme_color_override("font_outline_color", Color.BLACK)
		label.add_theme_constant_override("outline_size", 5)
		add_child(label)
	return label

func sync_position(actor_position: Vector2) -> void:
	if label:
		label.global_position = actor_position + Vector2(15, -40)

func say_message(message: Variant, kind := "say") -> int:
	speech_usage += 1
	speech_kind = kind
	var lbl := _ensure_label()
	lbl.text = sMath.text(message)
	if "--trace-say" in OS.get_cmdline_user_args():
		print("TW2GD_SAY ", JSON.stringify(lbl.text))
	if "--trace-speech" in OS.get_cmdline_user_args():
		print("TW2GD_SPEECH ", JSON.stringify([kind, lbl.text]))
	return speech_usage

func clear_speech(usage: int) -> void:
	if usage == speech_usage:
		speech_usage += 1
		if label:
			label.text = ""
