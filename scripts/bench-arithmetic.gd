extends SceneTree

func iterate(n: int) -> float:
	var value: float = 0.123
	for i in n:
		value = value * 0.999999 + 0.000001
	return value

func _initialize() -> void:
	iterate(1000000)
	for i in 5:
		var start := Time.get_ticks_usec()
		var value := iterate(1000000)
		print(Time.get_ticks_usec()-start, " ", value)
	quit()
