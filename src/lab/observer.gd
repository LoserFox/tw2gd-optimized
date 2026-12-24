# Appended to main.gd for validation builds only.
func capture(kind: String, site: String, arguments: Array) -> void:
	var states := []
	for actor in actors:
		states.append(actor.snapshot())
	print("TW2GD_EVENT ", JSON.stringify([frame, kind, site, arguments, states], "", true, true))

# Only available in a probed temporary project. No green flag, no scheduler.
func replay_closures() -> void:
	set_physics_process(false)
	var cases = JSON.parse_string(FileAccess.get_file_as_string("res://closure-input.json"))
	if not cases is Array:
		push_error("Invalid closure input")
		get_tree().quit(1)
		return
	for row in cases:
		frame = int(row["frame"])
		for i in actors.size():
			actors[i].restore_snapshot(row["before"][i])
		print("TW2GD_CASE ", int(row["id"]))
		actors[int(row["target"])].invoke_procedure(row["variant"], row["args"])
		print("TW2GD_CASE_END ", int(row["id"]))
	get_tree().quit()
