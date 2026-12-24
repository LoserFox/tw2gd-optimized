extends Node
# Optional collision sensor component mounted as "Collision" on actors that use
# sensing.touching* blocks. Routes same-frame queries through Godot's native
# Shape2D.collide() (C++ SAT/GJK), RectangleShape2D, BitMap and GPU patch paths.

const Collision = preload("res://compat/collision.gd")

func touching_object(target: Variant) -> bool:
	return Collision.touching_object(get_parent(), target)

func touching_object_poly(target: Variant) -> bool:
	return Collision.touching_object_poly(get_parent(), target)

func touching_color(target_color: Variant, mask_color: Variant = null) -> bool:
	return Collision.touching_color(get_parent(), target_color, mask_color)
