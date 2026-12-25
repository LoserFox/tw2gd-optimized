extends RefCounted
# CPU pixel sensing at the native Scratch stage grid. Do not use Godot physics
# shapes: touching blocks sample costumes, not convex collider geometry.
const STAGE := Rect2(Vector2.ZERO,Vector2(480,360))
const ZERO := Vector4i(0,0,0,0)
const MAX_BITMAP_CACHE := 96
static var _bitmap_cache: Dictionary = {}
static var _bitmap_order: Array[int] = []
static var _used_rect_cache: Dictionary = {}
static var _poly_cache: Dictionary = {}
static var _shape_cache: Dictionary = {}
static var _tex_summary_cache: Dictionary = {}
static var _actor_pts_cache: Dictionary = {}
static var _ana_covered := PackedByteArray()
static var _ana_uncertain := PackedByteArray()
static var _cached_targets_in: Array = []
static var _cached_target_keys_list: Array[int] = []
static var _cached_target_rgbs: Array[Vector3i] = []
static var _cached_target_key_set: Dictionary = {}
const ANALYTIC_MAX_TEX_PIXELS := 262144
const ANALYTIC_MARGIN := 1.25

static func _touch_cache(key: int) -> void:
	_bitmap_order.erase(key)
	_bitmap_order.append(key)
	while _bitmap_order.size() > MAX_BITMAP_CACHE:
		var oldest: int = _bitmap_order.pop_front()
		_bitmap_cache.erase(oldest)
		_used_rect_cache.erase(oldest)
		_poly_cache.erase(oldest)
		_shape_cache.erase(oldest)

static func cached_bitmap(actor) -> BitMap:
	if not actor.texture:
		return null
	var key: int = actor.texture.get_instance_id()
	if _bitmap_cache.has(key):
		_touch_cache(key)
		return _bitmap_cache[key]
	var img: Image = actor.collision_image()
	if not img or img.is_empty():
		return null
	var bm := BitMap.new()
	bm.create_from_image_alpha(img, 0.0)
	_bitmap_cache[key] = bm
	_used_rect_cache[key] = img.get_used_rect()
	_touch_cache(key)
	return bm

static func cached_used_rect(actor) -> Rect2i:
	if not actor.texture:
		return Rect2i()
	var key: int = actor.texture.get_instance_id()
	if _used_rect_cache.has(key):
		_touch_cache(key)
		return _used_rect_cache[key]
	cached_bitmap(actor)
	return _used_rect_cache.get(key, Rect2i())

static func cached_polygons(actor) -> Array[PackedVector2Array]:
	if not actor.texture:
		return []
	var key: int = actor.texture.get_instance_id()
	if _poly_cache.has(key):
		_touch_cache(key)
		return _poly_cache[key]
	var bm := cached_bitmap(actor)
	if not bm:
		return []
	var sz := bm.get_size()
	var polys: Array[PackedVector2Array] = bm.opaque_to_polygons(Rect2i(0, 0, sz.x, sz.y), 1.0)
	_poly_cache[key] = polys
	return polys

static func _actor_tex_to_stage(actor) -> Transform2D:
	var outfit: Array = actor.outfits[actor.costume]
	var tex_size: Vector2 = actor.texture.get_size()
	var pos: Vector2 = (-tex_size * 0.5 + actor.offset) if actor.centered else actor.offset
	var sx := -1.0 if actor.flip_h else 1.0
	var sy := -1.0 if actor.flip_v else 1.0
	var local := Transform2D(
		Vector2(sx, 0.0),
		Vector2(0.0, sy),
		Vector2(pos.x + (tex_size.x if actor.flip_h else 0.0), pos.y + (tex_size.y if actor.flip_v else 0.0))
	)
	return actor.transform * local

static func _has_warp_effects(actor) -> bool:
	var e: Dictionary = actor.effects
	return e.mosaic != 0.0 or e.pixelate != 0.0 or e.whirl != 0.0 or e.fisheye != 0.0

static func fast_edge_bounds(actor) -> Array:
	var ur := cached_used_rect(actor)
	if not ur.has_area():
		return [0.0, 0.0, 0.0, 0.0]
	var xf := _actor_tex_to_stage(actor)
	var half_w: float = actor.clock.stage_width * 0.5
	var half_h: float = actor.clock.stage_height * 0.5
	var corners := [
		xf * Vector2(ur.position.x, ur.position.y),
		xf * Vector2(ur.end.x, ur.position.y),
		xf * Vector2(ur.end.x, ur.end.y),
		xf * Vector2(ur.position.x, ur.end.y),
	]
	var min_x := INF; var min_y := INF; var max_x := -INF; var max_y := -INF
	for c in corners:
		var sx: float = c.x - half_w
		var sy: float = half_h - c.y
		min_x = minf(min_x, sx); min_y = minf(min_y, sy)
		max_x = maxf(max_x, sx); max_y = maxf(max_y, sy)
	return [min_x, min_y, max_x, max_y]

static func _alpha_touch_bitmap(actor, point: Vector2) -> bool:
	var bm := cached_bitmap(actor)
	if not bm:
		return false
	var uv := uv_at(actor, point)
	var sz := bm.get_size()
	var x := floori(uv.x * (sz.x - 1))
	var y := floori(uv.y * (sz.y - 1))
	return x >= 0 and y >= 0 and x < sz.x and y < sz.y and bm.get_bit(x, y)

# Cache Godot native C++ Shape2D primitives per texture for synchronous
# same-frame SAT/GJK collision (RectangleShape2D for solid rects, convex
# decomposed ConvexPolygonShape2D pieces otherwise). Each entry is [Shape2D, Transform2D].
static func cached_shapes(actor) -> Array:
	if not actor.texture:
		return []
	var key: int = actor.texture.get_instance_id()
	if _shape_cache.has(key):
		_touch_cache(key)
		return _shape_cache[key]
	var bm := cached_bitmap(actor)
	if not bm:
		return []
	var ur: Rect2i = _used_rect_cache.get(key, Rect2i())
	var shapes: Array = []
	if ur.has_area() and bm.get_true_bit_count() == ur.size.x * ur.size.y:
		var rect_shape := RectangleShape2D.new()
		rect_shape.size = Vector2(ur.size)
		shapes.append([rect_shape, Transform2D(0.0, Vector2(ur.position) + Vector2(ur.size) * 0.5)])
	else:
		var polys := cached_polygons(actor)
		for poly in polys:
			if poly.size() < 3:
				continue
			var convex_parts := Geometry2D.decompose_polygon_in_convex(poly)
			for part in convex_parts:
				if part.size() < 3:
					continue
				var cs := ConvexPolygonShape2D.new()
				cs.points = part
				shapes.append([cs, Transform2D.IDENTITY])
	_shape_cache[key] = shapes
	return shapes

static func _shapes_collide(a_shapes: Array, a_xf: Transform2D, b_shapes: Array, b_xf: Transform2D) -> bool:
	for sa in a_shapes:
		var xa: Transform2D = a_xf * sa[1]
		var shape_a: Shape2D = sa[0]
		for sb in b_shapes:
			if shape_a.collide(xa, sb[0], b_xf * sb[1]):
				return true
	return false

# Explicit native Godot C++ SAT/GJK collision helper (RectangleShape2D for
# solid rects, ConvexPolygonShape2D decomposition otherwise; approximate:
# opaque_to_polygons can simplify 1px holes/cutouts by ~4.8%).
static func touching_object_poly(actor, object: Variant) -> bool:
	prepare_actor(actor)
	var target_name: String = actor.text_of(object)
	if target_name == "_edge_":
		var rect := fast_edge_bounds(actor) if not _has_warp_effects(actor) else edge_bounds(actor)
		return rect[0] < -actor.clock.stage_width/2.0 or rect[1] < -actor.clock.stage_height/2.0 or rect[2] > actor.clock.stage_width/2.0 or rect[3] > actor.clock.stage_height/2.0
	if target_name == "_mouse_":
		var point := Vector2(actor.clock.stage_width/2.0 + actor.clock.mouse_scratch.x, actor.clock.stage_height/2.0 - actor.clock.mouse_scratch.y).round()
		return _alpha_touch_bitmap(actor, point)
	if not actor.visible or not actor.texture:
		return false
	var own := query_bounds(actor)
	if not own.has_area():
		return false
	var a_shapes := cached_shapes(actor)
	if a_shapes.is_empty():
		return false
	var a_xf := _actor_tex_to_stage(actor)
	for other in actor.clock.actors:
		if other == actor or not other.visible or other.scratch_name != target_name or other == actor.stage or not other.texture:
			continue
		prepare_actor(other)
		if not snapped_bounds(other).intersects(own, true):
			continue
		var b_shapes := cached_shapes(other)
		if not b_shapes.is_empty() and _shapes_collide(a_shapes, a_xf, b_shapes, _actor_tex_to_stage(other)):
			return true
	return false

static func byte(value: float) -> int:
	var clamped := clampf(value,0,255)
	var base := floori(clamped)
	var rest := clamped-base
	return base+1 if rest>0.5 or (rest==0.5 and base%2==1) else base

static var _rgb_str_cache: Dictionary = {}

static func rgb(value: Variant) -> Vector3i:
	if value is Vector3i:
		return value
	if value is String:
		var cached: Variant = _rgb_str_cache.get(value)
		if cached != null:
			return cached
		var out: Vector3i
		if value.begins_with("#"):
			var hex: String = value.substr(1)
			if hex.length()==3:
				hex=hex[0]+hex[0]+hex[1]+hex[1]+hex[2]+hex[2]
			if hex.length()!=6 or not hex.is_valid_hex_number(false):
				out = Vector3i.ZERO
			else:
				var n := hex.hex_to_int()
				out = Vector3i((n>>16)&255,(n>>8)&255,n&255)
		else:
			var fn: float = value.to_float()
			if not is_finite(fn):
				fn = 0.0
			var bits := int(fposmod(floorf(fn) if fn >= 0.0 else ceilf(fn), 4294967296.0))
			out = Vector3i((bits>>16)&255,(bits>>8)&255,bits&255)
		if _rgb_str_cache.size() < 256:
			_rgb_str_cache[value] = out
		return out
	if value is Array and value.size()==3:
		return Vector3i(int(value[0]),int(value[1]),int(value[2]))
	var n: float = float(value) if value is int or value is float or value is bool else str(value).to_float()
	if not is_finite(n):
		n=0
	var bits := int(fposmod(floorf(n) if n>=0 else ceilf(n),4294967296.0))
	return Vector3i((bits>>16)&255,(bits>>8)&255,bits&255)

# Match the renderer's Float32 model/inverse matrices and its double
# precision AABB arithmetic *before* integer snapping. Godot Vector2 would
# lose the sub-ULP expansion at cardinal rotations.
static func prepare_actor(actor) -> void:
	actor.refresh()
	actor.collision_matrix_cache=matrix(actor) if actor.texture and actor.size_percent!=0 else PackedFloat32Array()
	actor.collision_inverse_cache=make_inverse(actor.collision_matrix_cache)

static func make_inverse(m: PackedFloat32Array) -> PackedFloat32Array:
	if m.size()!=6: return PackedFloat32Array()
	var det: float=m[0]*m[3]-m[1]*m[2]
	if det==0: return PackedFloat32Array()
	return PackedFloat32Array([m[3]/det,-m[1]/det,-m[2]/det,m[0]/det,(m[2]*m[5]-m[3]*m[4])/det,(m[1]*m[4]-m[0]*m[5])/det])

static func matrix(actor) -> PackedFloat32Array:
	var outfit: Array=actor.outfits[actor.costume]
	var resolution: float=outfit[3]
	var tex: Texture2D = actor.texture
	var width: float=tex.get_width()/resolution
	var height: float=tex.get_height()/resolution
	var scale_x: float=actor.size_percent
	var scale_y: float=actor.size_percent
	var direction: float=actor.heading if actor._style_mode==0 else 90.0
	if actor._style_mode==1 and actor.heading<0:
		scale_x=-scale_x
	var angle: float=(270.0-direction)*PI/180.0
	var tc := cos(angle)
	var ts := sin(angle)
	var ax: float = (float(outfit[1])/resolution-width*0.5)*scale_x*0.01
	var ay: float = -(float(outfit[2])/resolution-height*0.5)*scale_y*0.01
	var sx := width*scale_x*0.01
	var sy := height*scale_y*0.01
	var ox: float = actor.scratch_x if actor.clock.high_quality else actor.scratch_round(actor.scratch_x)
	var oy: float = actor.scratch_y if actor.clock.high_quality else actor.scratch_round(actor.scratch_y)
	return PackedFloat32Array([sx*tc,sx*ts,-sy*ts,sy*tc,tc*ax-ts*ay+ox,ts*ax+tc*ay+oy])

static func raw_bounds(actor) -> Array:
	if not actor.texture or actor.size_percent==0:
		return [0.0,0.0,0.0,0.0]
	var m: PackedFloat32Array=actor.collision_matrix_cache
	if m.size()!=6: m=matrix(actor)
	var half_x: float=absf(0.5*m[0])+absf(0.5*m[2])
	var half_y: float=absf(0.5*m[1])+absf(0.5*m[3])
	# Keep Scratch coordinates until snapping; adding screen offsets first
	# discards tiny but significant edge errors.
	return [m[4]-half_x,m[5]-half_y,m[4]+half_x,m[5]+half_y]

static func snapped_bounds(actor,clip_stage:=false) -> Rect2:
	var b:=raw_bounds(actor)
	if clip_stage:
		b[0]=clampf(b[0],-actor.clock.stage_width/2.0,actor.clock.stage_width/2.0);b[2]=clampf(b[2],-actor.clock.stage_width/2.0,actor.clock.stage_width/2.0)
		b[1]=clampf(b[1],-actor.clock.stage_height/2.0,actor.clock.stage_height/2.0);b[3]=clampf(b[3],-actor.clock.stage_height/2.0,actor.clock.stage_height/2.0)
	var left:=floori(b[0]);var right:=ceili(b[2])
	var bottom:=floori(b[1]);var top:=ceili(b[3])
	return Rect2(Vector2(actor.clock.stage_width/2.0+left,actor.clock.stage_height/2.0-top),Vector2(right-left,top-bottom))

static func query_bounds(actor) -> Rect2:
	return snapped_bounds(actor,true)

static func inclusive_intersection(a: Rect2,b: Rect2) -> Rect2:
	var start:=Vector2(maxf(a.position.x,b.position.x),maxf(a.position.y,b.position.y))
	var end:=Vector2(minf(a.end.x,b.end.x),minf(a.end.y,b.end.y))
	return Rect2(start,end-start)

static func uv_at(actor, point: Vector2) -> Vector2:
	if not actor.texture or actor.size_percent==0:
		return Vector2(-1000,-1000)
	var inv: PackedFloat32Array=actor.collision_inverse_cache
	if inv.size()!=6:
		inv=make_inverse(matrix(actor))
		if inv.size()!=6:
			return Vector2(-1000,-1000)
	var x: float=point.x-actor.clock.stage_width/2.0
	var y: float=actor.clock.stage_height/2.0-point.y
	var u := 0.5-(x*inv[0]+y*inv[2]+inv[4])
	var v := 0.5+(x*inv[1]+y*inv[3]+inv[5])
	if absf(u)<0.000001: u=0.0
	if absf(v)<0.000001: v=0.0
	if u<0.0 or u>=1.0 or v<0.0 or v>=1.0:
		return Vector2(u,v)
	var e: Dictionary=actor.effects
	if e.mosaic==0.0 and e.pixelate==0.0 and e.whirl==0.0 and e.fisheye==0.0:
		return Vector2(u,v)
	return effect_uv(actor,Vector2(u,v))

static func effect_uv(actor,uv: Vector2) -> Vector2:
	if uv.x>=0 and uv.x<1 and uv.y>=0 and uv.y<1:
		var e: Dictionary=actor.effects
		if e.mosaic!=0.0:
			var tiles:=clampf(floorf((absf(e.mosaic)+10.0)/10.0+0.5),1,512)
			uv=Vector2(fmod(uv.x*tiles,1),fmod(uv.y*tiles,1))
		if e.pixelate!=0.0:
			var skin: Vector2=actor.texture.get_size()/float(actor.outfits[actor.costume][3])
			var grid:=skin/(absf(e.pixelate)/10.0)
			uv=((uv*grid).floor()+Vector2(0.5,0.5))/grid
		if e.whirl!=0.0:
			var offset:=uv-Vector2(0.5,0.5)
			var weight:=maxf(1-2*offset.length(),0)
			uv=offset.rotated(deg_to_rad(e.whirl)*weight*weight)+Vector2(0.5,0.5)
		if e.fisheye!=0.0:
			var v: Vector2=(uv-Vector2(0.5,0.5))*2
			var radius:=v.length()
			if radius>0:
				uv=Vector2(0.5,0.5)+v/radius*pow(minf(radius,1),maxf(0,(e.fisheye+100)/100))*maxf(1,radius)*0.5
	return uv

static func alpha_at(image: Image,x: int,y: int) -> bool:
	return x>=0 and y>=0 and x<image.get_width() and y<image.get_height() and image.get_pixel(x,y).a8>0

static func alpha_touch(actor, point: Vector2) -> bool:
	var image: Image=actor.collision_image()
	if not image or image.is_empty():
		return false
	var uv:=uv_at(actor,point)
	var x:=floori(uv.x*(image.get_width()-1))
	var y:=floori(uv.y*(image.get_height()-1))
	if actor.outfit_is_svg and (not is_equal_approx(actor.size_percent,100.0) or fmod(actor.heading,90.0)!=0 or actor.effects.mosaic!=0 or actor.effects.pixelate!=0 or actor.effects.fisheye!=0 or actor.effects.whirl!=0):
		return alpha_at(image,x,y) or alpha_at(image,x+1,y) or alpha_at(image,x,y+1) or alpha_at(image,x+1,y+1)
	return alpha_at(image,x,y)

static func sample(actor, point: Vector2, ignore_ghost:=false) -> Vector4i:
	var image: Image=actor.collision_image()
	if not image or image.is_empty():
		return ZERO
	var uv:=uv_at(actor,point)
	if uv.x<0 or uv.x>1 or uv.y<0 or uv.y>1:
		return ZERO
	var pixel:=image.get_pixel(clampi(floori(uv.x*(image.get_width()-1)),0,image.get_width()-1),clampi(floori(uv.y*(image.get_height()-1)),0,image.get_height()-1))
	var a:=pixel.a8
	if a==0: return ZERO
	var e: Dictionary=actor.effects
	var r: int
	var g: int
	var b: int
	if a==255:
		r=pixel.r8;g=pixel.g8;b=pixel.b8
	else:
		var scale_a:=a/255.0
		r=byte(pixel.r8*scale_a)
		g=byte(pixel.g8*scale_a)
		b=byte(pixel.b8*scale_a)
	if e.color!=0.0 or e.brightness!=0.0:
		var straight:=Color8(r,g,b) if a==255 else Color8(byte(r*255.0/a),byte(g*255.0/a),byte(b*255.0/a))
		if e.color!=0.0:
			var h:=straight.h
			var s:=straight.s
			var v:=straight.v
			if v<0.055:
				h=0;s=1;v=0.055
			elif s<0.09:
				h=0;s=0.09
			straight=Color.from_hsv(fposmod(h+e.color/200.0,1),s,v)
		var brightness: float=clampf(e.brightness,-100,100)*2.55
		if a==255:
			r=byte(straight.r8+brightness)
			g=byte(straight.g8+brightness)
			b=byte(straight.b8+brightness)
		else:
			var scale_a:=a/255.0
			r=byte(byte(straight.r8+brightness)*scale_a)
			g=byte(byte(straight.g8+brightness)*scale_a)
			b=byte(byte(straight.b8+brightness)*scale_a)
	if not ignore_ghost and e.ghost!=0.0:
		var ghost: float=1.0-clampf(e.ghost,0.0,100.0)/100.0
		r=byte(r*ghost);g=byte(g*ghost);b=byte(b*ghost);a=byte(a*ghost)
	return Vector4i(r,g,b,a)

static func matches(pixel: Vector4i,target: Vector3i, mask:=false) -> bool:
	if mask:
		return pixel.w>0 and (pixel.x&252)==(target.x&252) and (pixel.y&252)==(target.y&252) and (pixel.z&252)==(target.z&252)
	return (pixel.x&248)==(target.x&248) and (pixel.y&248)==(target.y&248) and (pixel.z&240)==(target.z&240)

static func edge_bounds(actor) -> Array:
	if not actor.visible or not actor.texture or actor.size_percent==0:
		return raw_bounds(actor)
	var image: Image=actor.collision_image()
	if not image or image.is_empty(): return raw_bounds(actor)
	var resolution: float=actor.outfits[actor.costume][3]
	var width: float=image.get_width()/resolution
	var height: float=image.get_height()/resolution
	if width<=0 or height<=0: return raw_bounds(actor)
	var m: PackedFloat32Array=actor.collision_matrix_cache
	var result: Array=[INF,INF,-INF,-INF]
	for y in range(ceili(height)):
		var left:=-1
		var right:=-1
		for x in range(ceili(width)):
			var uv:=effect_uv(actor,Vector2(x/width,y/height))
			var u:=floori(uv.x*(image.get_width()-1))
			var v:=floori(uv.y*(image.get_height()-1))
			if alpha_at(image,u,v) or alpha_at(image,u+1,v) or alpha_at(image,u,v+1) or alpha_at(image,u+1,v+1):
				left=x
				break
		if left<0: continue
		for x in range(ceili(width)-1,left-1,-1):
			var uv:=effect_uv(actor,Vector2(x/width,y/height))
			var u:=floori(uv.x*(image.get_width()-1))
			var v:=floori(uv.y*(image.get_height()-1))
			if alpha_at(image,u,v) or alpha_at(image,u+1,v) or alpha_at(image,u,v+1) or alpha_at(image,u+1,v+1):
				right=x
				break
		for x in [left,right]:
			var cx: float=0.5-(x+0.5)/width
			var cy: float=(y+0.5)/height-0.5
			var wx: float=m[0]*cx+m[2]*cy+m[4]
			var wy: float=m[1]*cx+m[3]*cy+m[5]
			result[0]=minf(result[0],wx);result[1]=minf(result[1],wy)
			result[2]=maxf(result[2],wx);result[3]=maxf(result[3],wy)
	return result if is_finite(result[0]) else raw_bounds(actor)

static func touching_object(actor, object: Variant) -> bool:
	prepare_actor(actor)
	var name: String=actor.text_of(object)
	var fast: bool = actor.clock != null and actor.clock.get("fast_collision") == true
	if name=="_edge_":
		var rect := fast_edge_bounds(actor) if (fast and not _has_warp_effects(actor)) else edge_bounds(actor)
		return rect[0]<-actor.clock.stage_width/2.0 or rect[1]<-actor.clock.stage_height/2.0 or rect[2]>actor.clock.stage_width/2.0 or rect[3]>actor.clock.stage_height/2.0
	if name=="_mouse_":
		var point:=Vector2(actor.clock.stage_width/2.0+actor.clock.mouse_scratch.x,actor.clock.stage_height/2.0-actor.clock.mouse_scratch.y).round()
		return _alpha_touch_bitmap(actor, point) if fast else alpha_touch(actor,point)
	if not actor.visible:
		return false
	var own:=query_bounds(actor)
	if not own.has_area():
		return false
	for other in actor.clock.actors:
		if other==actor or not other.visible or other.scratch_name!=name or other==actor.stage:
			continue
		prepare_actor(other)
		var candidate:=inclusive_intersection(snapped_bounds(other),own)
		if candidate.size.x<0 or candidate.size.y<0:
			continue
		if fast and not _has_warp_effects(actor) and not _has_warp_effects(other) and candidate.size.x * candidate.size.y > 4096.0:
			var a_shapes := cached_shapes(actor)
			var b_shapes := cached_shapes(other)
			if not a_shapes.is_empty() and not b_shapes.is_empty():
				if _shapes_collide(a_shapes, _actor_tex_to_stage(actor), b_shapes, _actor_tex_to_stage(other)):
					return true
				continue
		if fast:
			for x in range(int(candidate.position.x),int(candidate.end.x)+1):
				for y in range(int(candidate.position.y),int(candidate.end.y)+1):
					var point:=Vector2(x,y)
					if _alpha_touch_bitmap(actor,point) and _alpha_touch_bitmap(other,point):
						return true
		else:
			for x in range(int(candidate.position.x),int(candidate.end.x)+1):
				for y in range(int(candidate.position.y),int(candidate.end.y)+1):
					var point:=Vector2(x,y)
					if alpha_touch(actor,point) and alpha_touch(other,point):
						return true
	return false

static func _gpu_pen_sample(data: PackedByteArray, w: int, h: int, point: Vector2) -> Vector4i:
	if data.is_empty() or point.x < 0 or point.x >= w or point.y < 0 or point.y >= h:
		return ZERO
	var px := clampi(floori(point.x * (w - 1) / float(w)), 0, w - 1)
	var py := clampi(floori(point.y * (h - 1) / float(h)), 0, h - 1)
	var idx := (py * w + px) * 4
	return Vector4i(data[idx], data[idx + 1], data[idx + 2], data[idx + 3])

static func scene_sample(actor, point: Vector2, candidates: Array, gpu_pen_data := PackedByteArray(), pen_w := 0, pen_h := 0) -> Vector4i:
	var result:=Vector4i(0,0,0,255)
	var remaining:=1.0
	var use_gpu := not gpu_pen_data.is_empty()
	# Sample front-to-back; an opaque foreground makes the hidden Pen and
	# backdrop irrelevant. In particular, do not rasterize covered ink.
	for other in candidates:
		var part: Vector4i
		if other==null:
			part = _gpu_pen_sample(gpu_pen_data, pen_w, pen_h, point) if use_gpu else actor.clock.pen.cpu_sample(point)
		else:
			part = sample(other,point)
		if part.w==0:
			continue
		if remaining==1.0:
			result.x=part.x;result.y=part.y;result.z=part.z
			if part.w==255:
				return result
			remaining=1.0-part.w/255.0
		else:
			result.x=byte(result.x+part.x*remaining)
			result.y=byte(result.y+part.y*remaining)
			result.z=byte(result.z+part.z*remaining)
			if part.w==255:
				return result
			remaining*=1.0-part.w/255.0
			if remaining==0.0:
				return result
	if remaining>0.0:
		var bg:=255.0*remaining
		result.x=byte(result.x+bg)
		result.y=byte(result.y+bg)
		result.z=byte(result.z+bg)
	return result

static func touching_color(actor, target_value: Variant, mask_value: Variant = null) -> bool:
	return touching_colors(actor, [target_value], mask_value)[0]

# Scratch compares the high 5/5/4 bits of the composited RGB channels.
static func color_key(r: int, g: int, b: int) -> int:
	return ((r & 248) << 16) | ((g & 248) << 8) | (b & 240)

static func _tex_color_summary(tex: Texture2D) -> Dictionary:
	if tex == null:
		return { "ok": false }
	var tid: int = tex.get_instance_id()
	if _tex_summary_cache.has(tid):
		return _tex_summary_cache[tid]
	var sz := tex.get_size()
	if sz.x <= 0.0 or sz.y <= 0.0 or int(sz.x) * int(sz.y) > ANALYTIC_MAX_TEX_PIXELS or tex.has_meta(&"sparse_sheet"):
		var large := { "ok": false, "large": true }
		_tex_summary_cache[tid] = large
		return large
	var img := tex.get_image()
	if img == null or img.is_empty():
		var empty_s := { "ok": false }
		_tex_summary_cache[tid] = empty_s
		return empty_s
	if img.is_compressed():
		img.decompress()
	if img.get_format() != Image.FORMAT_RGBA8:
		img.convert(Image.FORMAT_RGBA8)
	var data := img.get_data()
	var n := data.size()
	var exact_keys: Dictionary = {}
	var palette_seen: Dictionary = {}
	var palette: Array[Vector3i] = []
	var small_palette := true
	var all_opaque := true
	var has_semi_alpha := false
	var min_r := 255; var max_r := 0
	var min_g := 255; var max_g := 0
	var min_b := 255; var max_b := 0
	var i := 0
	while i < n:
		var r := data[i]
		var g := data[i + 1]
		var b := data[i + 2]
		var a := data[i + 3]
		i += 4
		if a == 0:
			all_opaque = false
			continue
		if a < 255:
			all_opaque = false
			has_semi_alpha = true
		exact_keys[color_key(r, g, b)] = true
		if r < min_r: min_r = r
		if r > max_r: max_r = r
		if g < min_g: min_g = g
		if g > max_g: max_g = g
		if b < min_b: min_b = b
		if b > max_b: max_b = b
		if small_palette:
			var rgb_id := (r << 16) | (g << 8) | b
			if not palette_seen.has(rgb_id):
				if palette.size() >= 32:
					small_palette = false
					palette.clear()
				else:
					palette_seen[rgb_id] = true
					palette.append(Vector3i(r, g, b))
	var w := img.get_width()
	var h := img.get_height()
	var sw := w + 1
	var sat_nz := PackedInt32Array(); sat_nz.resize(sw * (h + 1))
	var sat_op := PackedInt32Array(); sat_op.resize(sw * (h + 1))
	for yy in h:
		var row_nz := 0
		var row_op := 0
		var prev_row := yy * sw
		var cur_row := (yy + 1) * sw
		var img_row := yy * w
		for xx in w:
			var a := data[(img_row + xx) * 4 + 3]
			if a != 0:
				row_nz += 1
				if a == 255:
					row_op += 1
			sat_nz[cur_row + xx + 1] = sat_nz[prev_row + xx + 1] + row_nz
			sat_op[cur_row + xx + 1] = sat_op[prev_row + xx + 1] + row_op
	var single_color := (min_r == max_r and min_g == max_g and min_b == max_b and min_r <= max_r)
	var summary := {
		"ok": true,
		"data": data,
		"w": w,
		"h": h,
		"sw": sw,
		"sat_nz": sat_nz,
		"sat_op": sat_op,
		"single_color": single_color,
		"exact_keys": exact_keys,
		"palette": palette,
		"small_palette": small_palette,
		"all_opaque": all_opaque,
		"has_semi_alpha": has_semi_alpha,
		"used_rect": Rect2(img.get_used_rect()),
		"min_r": min_r, "max_r": max_r,
		"min_g": min_g, "max_g": max_g,
		"min_b": min_b, "max_b": max_b,
	}
	_tex_summary_cache[tid] = summary
	return summary

static func _color_matches_any_with_tol(r: int, g: int, b: int, target_rgbs: Array[Vector3i], tol: int) -> bool:
	for t in target_rgbs:
		var tr_lo := t.x & 248
		var tr_hi := tr_lo + 7
		var tg_lo := t.y & 248
		var tg_hi := tg_lo + 7
		var tb_lo := t.z & 240
		var tb_hi := tb_lo + 15
		if r + tol >= tr_lo and r - tol <= tr_hi and g + tol >= tg_lo and g - tol <= tg_hi and b + tol >= tb_lo and b - tol <= tb_hi:
			return true
	return false

static func _tex_can_match(summary: Dictionary, color_eff: float, brightness_eff: float, target_keys: Dictionary, target_rgbs: Array[Vector3i]) -> bool:
	if not summary.get("ok", false) or summary.get("has_semi_alpha", true):
		return true
	var exact: Dictionary = summary.exact_keys
	if exact.is_empty():
		return false
	if color_eff == 0.0 and brightness_eff == 0.0:
		for k in target_keys.keys():
			if exact.has(k):
				return true
		return false
	if summary.small_palette:
		var bright := clampf(brightness_eff, -100.0, 100.0) * 2.55
		for c in summary.palette:
			var straight := Color8(c.x, c.y, c.z)
			if color_eff != 0.0:
				var h := straight.h
				var s := straight.s
				var v := straight.v
				if v < 0.055:
					h = 0.0; s = 1.0; v = 0.055
				elif s < 0.09:
					h = 0.0; s = 0.09
				straight = Color.from_hsv(fposmod(h + color_eff / 200.0, 1.0), s, v)
			var rr := byte(straight.r8 + bright)
			var gg := byte(straight.g8 + bright)
			var bb := byte(straight.b8 + bright)
			if _color_matches_any_with_tol(rr, gg, bb, target_rgbs, 2):
				return true
		return false
	if color_eff == 0.0:
		var bright2 := clampf(brightness_eff, -100.0, 100.0) * 2.55
		var lo_r := byte(summary.min_r + bright2) - 2
		var hi_r := byte(summary.max_r + bright2) + 2
		var lo_g := byte(summary.min_g + bright2) - 2
		var hi_g := byte(summary.max_g + bright2) + 2
		var lo_b := byte(summary.min_b + bright2) - 2
		var hi_b := byte(summary.max_b + bright2) + 2
		for t in target_rgbs:
			var tr_lo := t.x & 248; var tr_hi := tr_lo + 7
			var tg_lo := t.y & 248; var tg_hi := tg_lo + 7
			var tb_lo := t.z & 240; var tb_hi := tb_lo + 15
			if hi_r >= tr_lo and lo_r <= tr_hi and hi_g >= tg_lo and lo_g <= tg_hi and hi_b >= tb_lo and lo_b <= tb_hi:
				return true
		return false
	return true

static func _record_analytic_fallback(clock, reason: String) -> void:
	if clock == null:
		return
	clock.analytic_fallbacks += 1
	var reasons: Dictionary = clock.analytic_fallback_reasons
	reasons[reason] = int(reasons.get(reason, 0)) + 1

# Signed distance from pixel center `pt` to a Pen stroke (p0 -> p1, radius r):
# negative = strictly inside, positive = strictly outside.
static func _stroke_signed_distance(p0: Vector2, p1: Vector2, r: float, is_aligned: bool, is_dot: bool, pt: Vector2, use_capsule: bool) -> float:
	if is_dot:
		return pt.distance_to(p0) - r
	if is_aligned:
		var x_lo := minf(p0.x, p1.x) - r
		var x_hi := maxf(p0.x, p1.x) + r
		var y_lo := minf(p0.y, p1.y) - r
		var y_hi := maxf(p0.y, p1.y) + r
		var dx := maxf(x_lo - pt.x, pt.x - x_hi)
		var dy := maxf(y_lo - pt.y, pt.y - y_hi)
		if dx <= 0.0 and dy <= 0.0:
			return maxf(dx, dy)
		return Vector2(maxf(dx, 0.0), maxf(dy, 0.0)).length()
	var delta := p1 - p0
	var len_sq := delta.length_squared()
	if len_sq <= 1e-12:
		return pt.distance_to(p0) - r
	if use_capsule:
		var t := clampf((pt - p0).dot(delta) / len_sq, 0.0, 1.0)
		return pt.distance_to(p0 + delta * t) - r
	# Match GPU _batch_stroke oriented butt-capped quad.
	var seg_len := sqrt(len_sq)
	var inv_len := 1.0 / seg_len
	var ux := delta.x * inv_len
	var uy := delta.y * inv_len
	var rx := pt.x - p0.x
	var ry := pt.y - p0.y
	var along := rx * ux + ry * uy
	var perp := absf(-rx * uy + ry * ux)
	var d_along := maxf(-along, along - seg_len)
	var d_perp := perp - r
	if d_along <= 0.0 and d_perp <= 0.0:
		return maxf(d_along, d_perp)
	return Vector2(maxf(d_along, 0.0), maxf(d_perp, 0.0)).length()

static func _ink_quant_uncertain(ink: Color) -> bool:
	var rf := clampf(ink.r * 255.0, 0.0, 255.0)
	var gf := clampf(ink.g * 255.0, 0.0, 255.0)
	var bf := clampf(ink.b * 255.0, 0.0, 255.0)
	var r8 := roundi(rf)
	var g8 := roundi(gf)
	var b8 := roundi(bf)
	return (
		((r8 & 7) == 0 or (r8 & 7) == 7) and absf(rf - roundf(rf)) > 0.35
	) or (
		((g8 & 7) == 0 or (g8 & 7) == 7) and absf(gf - roundf(gf)) > 0.35
	) or (
		((b8 & 15) == 0 or (b8 & 15) == 15) and absf(bf - roundf(bf)) > 0.35
	)

static func _stamp_aabb_intersects(tex: Texture2D, xf: Transform2D, off: Vector2, centered: bool, flip_h: bool, flip_v: bool, is_warp: bool, summary: Dictionary, own_x0: float, own_y0: float, own_x1: float, own_y1: float) -> bool:
	var has_ok: bool = bool(summary.get("ok", false))
	var tex_size := Vector2(float(summary.w), float(summary.h)) if has_ok else tex.get_size()
	var pos := (-tex_size * 0.5 + off) if centered else off
	var rx0 := pos.x
	var ry0 := pos.y
	var rx1 := pos.x + tex_size.x
	var ry1 := pos.y + tex_size.y
	if not is_warp and not flip_h and not flip_v and has_ok:
		var ur: Rect2 = summary.used_rect
		if not ur.has_area():
			return false
		rx0 = pos.x + ur.position.x
		ry0 = pos.y + ur.position.y
		rx1 = pos.x + ur.end.x
		ry1 = pos.y + ur.end.y
	var xx := xf.x.x; var xy := xf.x.y
	var yx := xf.y.x; var yy := xf.y.y
	var ox := xf.origin.x; var oy := xf.origin.y
	var x00 := rx0 * xx + ry0 * yx + ox
	var x10 := rx1 * xx + ry0 * yx + ox
	var x11 := rx1 * xx + ry1 * yx + ox
	var x01 := rx0 * xx + ry1 * yx + ox
	var min_x := minf(minf(x00, x10), minf(x11, x01)) - 2.0
	var max_x := maxf(maxf(x00, x10), maxf(x11, x01)) + 2.0
	if max_x < own_x0 or min_x > own_x1:
		return false
	var y00 := rx0 * xy + ry0 * yy + oy
	var y10 := rx1 * xy + ry0 * yy + oy
	var y11 := rx1 * xy + ry1 * yy + oy
	var y01 := rx0 * xy + ry1 * yy + oy
	var min_y := minf(minf(y00, y10), minf(y11, y01)) - 2.0
	var max_y := maxf(maxf(y00, y10), maxf(y11, y01)) + 2.0
	return not (max_y < own_y0 or min_y > own_y1)

static func _stage_region_can_match(stage, own: Rect2, pen, target_rgbs: Array[Vector3i]) -> bool:
	var x0 := maxi(0, int(own.position.x) - 1)
	var y0 := maxi(0, int(own.position.y) - 1)
	var x1 := mini(pen.stage_width - 1, int(own.end.x) + 1)
	var y1 := mini(pen.stage_height - 1, int(own.end.y) + 1)
	for y in range(y0, y1 + 1):
		for x in range(x0, x1 + 1):
			var sp := sample(stage, Vector2(x, y))
			var br := sp.x
			var bg := sp.y
			var bb := sp.z
			if sp.w < 255:
				var left := 1.0 - sp.w / 255.0
				br = byte(br + 255.0 * left)
				bg = byte(bg + 255.0 * left)
				bb = byte(bb + 255.0 * left)
			if _color_matches_any_with_tol(br, bg, bb, target_rgbs, 2):
				return true
	return false

static func _merge_occl_rect(occl_rects: Array, sx0: float, sy0: float, sx1: float, sy1: float, own_x0: float, own_y0: float, own_x1: float, own_y1: float) -> Array:
	var target_r: Array = []
	for r in occl_rects:
		# Vertical stack of horizontal opaque strips (e.g. battle-box fill).
		if maxf(r[0], sx0) <= own_x0 - 2.0 and minf(r[2], sx1) >= own_x1 + 2.0:
			if sy0 <= r[3] - 0.5 and sy1 >= r[1] + 0.5:
				r[0] = maxf(r[0], sx0)
				r[2] = minf(r[2], sx1)
				r[1] = minf(r[1], sy0)
				r[3] = maxf(r[3], sy1)
				target_r = r
				break
		# Horizontal stack of vertical opaque strips.
		if maxf(r[1], sy0) <= own_y0 - 2.0 and minf(r[3], sy1) >= own_y1 + 2.0:
			if sx0 <= r[2] - 0.5 and sx1 >= r[0] + 0.5:
				r[1] = maxf(r[1], sy0)
				r[3] = minf(r[3], sy1)
				r[0] = minf(r[0], sx0)
				r[2] = maxf(r[2], sx1)
				target_r = r
				break
	if target_r.is_empty():
		target_r = [sx0, sy0, sx1, sy1]
		occl_rects.append(target_r)
		return target_r
	# Collapse any newly overlapping pair in occl_rects.
	var changed := true
	while changed and occl_rects.size() > 1:
		changed = false
		for i in range(occl_rects.size()):
			var a: Array = occl_rects[i]
			for j in range(i + 1, occl_rects.size()):
				var b: Array = occl_rects[j]
				if maxf(a[0], b[0]) <= own_x0 - 2.0 and minf(a[2], b[2]) >= own_x1 + 2.0 and b[1] <= a[3] - 0.5 and b[3] >= a[1] + 0.5:
					a[0] = maxf(a[0], b[0]); a[2] = minf(a[2], b[2])
					a[1] = minf(a[1], b[1]); a[3] = maxf(a[3], b[3])
					occl_rects.remove_at(j)
					target_r = a
					changed = true
					break
				if maxf(a[1], b[1]) <= own_y0 - 2.0 and minf(a[3], b[3]) >= own_y1 + 2.0 and b[0] <= a[2] - 0.5 and b[2] >= a[0] + 0.5:
					a[1] = maxf(a[1], b[1]); a[3] = minf(a[3], b[3])
					a[0] = minf(a[0], b[0]); a[2] = maxf(a[2], b[2])
					occl_rects.remove_at(j)
					target_r = a
					changed = true
					break
			if changed:
				break
	return target_r

static func _apply_stamp_color_eff(r: int, g: int, b: int, col_eff: float, bri_eff: float) -> Vector3i:
	var rr := r
	var gg := g
	var bb := b
	if col_eff != 0.0:
		var straight := Color8(rr, gg, bb)
		var h := straight.h
		var s := straight.s
		var v := straight.v
		if v < 0.055:
			h = 0.0; s = 1.0; v = 0.055
		elif s < 0.09:
			h = 0.0; s = 0.09
		straight = Color.from_hsv(fposmod(h + col_eff / 200.0, 1.0), s, v)
		rr = straight.r8; gg = straight.g8; bb = straight.b8
	if bri_eff != 0.0:
		var bright := clampf(bri_eff, -100.0, 100.0) * 2.55
		rr = byte(rr + bright); gg = byte(gg + bright); bb = byte(bb + bright)
	return Vector3i(rr, gg, bb)

static func _box_intersects_any_target(r_lo: int, r_hi: int, g_lo: int, g_hi: int, b_lo: int, b_hi: int, remaining_keys: Dictionary, target_rgbs: Array[Vector3i], target_keys_list: Array[int]) -> bool:
	for i in target_rgbs.size():
		if not remaining_keys.has(target_keys_list[i]):
			continue
		var t := target_rgbs[i]
		var tr_lo := t.x & 248; var tr_hi := tr_lo + 7
		var tg_lo := t.y & 248; var tg_hi := tg_lo + 7
		var tb_lo := t.z & 240; var tb_hi := tb_lo + 15
		if r_hi >= tr_lo and r_lo <= tr_hi and g_hi >= tg_lo and g_lo <= tg_hi and b_hi >= tb_lo and b_lo <= tb_hi:
			return true
	return false

static func _slab_clip(blo: float, bhi: float, flo: float, fhi: float, tlo: float, thi: float, t_range: Vector2) -> Vector2:
	var tmin := t_range.x
	var tmax := t_range.y
	var a := flo - blo
	var rhs := thi - blo
	if a > 0.0:
		tmax = minf(tmax, rhs / a)
	elif a < 0.0:
		tmin = maxf(tmin, rhs / a)
	elif rhs < 0.0:
		return Vector2(2.0, -1.0)
	var a2 := fhi - bhi
	var rhs2 := tlo - bhi
	if a2 > 0.0:
		tmin = maxf(tmin, rhs2 / a2)
	elif a2 < 0.0:
		tmax = minf(tmax, rhs2 / a2)
	elif rhs2 > 0.0:
		return Vector2(2.0, -1.0)
	return Vector2(tmin, tmax)

static func _segment_intersects_any_target(
	br_lo: int, br_hi: int, bg_lo: int, bg_hi: int, bb_lo: int, bb_hi: int,
	fr_lo: int, fr_hi: int, fg_lo: int, fg_hi: int, fb_lo: int, fb_hi: int,
	remaining_keys: Dictionary, target_rgbs: Array[Vector3i], target_keys_list: Array[int],
	t_hi: float = 1.0
) -> bool:
	var init_t := Vector2(0.0, t_hi)
	for i in target_keys_list.size():
		if not remaining_keys.has(target_keys_list[i]):
			continue
		var tc: Vector3i = target_rgbs[i]
		var tr := float(tc.x & 248)
		var tg := float(tc.y & 248)
		var tb := float(tc.z & 240)
		var t := _slab_clip(float(br_lo - 2), float(br_hi + 2), float(fr_lo - 2), float(fr_hi + 2), tr, tr + 7.0, init_t)
		if t.x > t.y:
			continue
		t = _slab_clip(float(bg_lo - 2), float(bg_hi + 2), float(fg_lo - 2), float(fg_hi + 2), tg, tg + 7.0, t)
		if t.x > t.y:
			continue
		t = _slab_clip(float(bb_lo - 2), float(bb_hi + 2), float(fb_lo - 2), float(fb_hi + 2), tb, tb + 15.0, t)
		if t.x <= t.y:
			return true
	return false

# Evaluate a non-warp stamp directly against uncovered actor_pts on CPU with conservative
# texel-footprint bounds. For semi-transparent stamp pixels, expands per-pixel RGB hulls
# in `semi_state` instead of immediately failing; opaque occluders behind them can then
# prove non-intersection with all remaining target colors.
static func _analytic_eval_stamp(
	tex: Texture2D, xf: Transform2D, off: Vector2, centered: bool,
	flip_h: bool, flip_v: bool, ghost_alpha: float, col_eff: float, bri_eff: float,
	sp_sum: Dictionary, actor_pts: Array[Vector2], covered: PackedByteArray,
	uncertain_occl: PackedByteArray, remaining_keys: Dictionary, matched_keys: Dictionary,
	target_rgbs: Array[Vector3i], target_keys_list: Array[int],
	has_stamp_in_front: bool, uncovered_ref: Array[int], semi_state: Array,
	own_x0: float = 0.0, own_y0: float = 0.0, own_x1: float = -1.0, own_y1: float = -1.0
) -> String:
	var det := xf.x.x * xf.y.y - xf.x.y * xf.y.x
	if absf(det) <= 1e-9:
		return "translucent_stamp"
	var inv_xf := xf.affine_inverse()
	var rad_x := absf(inv_xf.x.x) * 0.65 + absf(inv_xf.y.x) * 0.65 + 1.1
	var rad_y := absf(inv_xf.x.y) * 0.65 + absf(inv_xf.y.y) * 0.65 + 1.1
	if rad_x > 8.0 or rad_y > 8.0:
		return "translucent_stamp"
	var w: int = sp_sum.w
	var h: int = sp_sum.h
	var sw: int = sp_sum.sw
	var sat_nz: PackedInt32Array = sp_sum.sat_nz
	var sat_op: PackedInt32Array = sp_sum.sat_op
	var single_color: bool = sp_sum.single_color
	var sc_r: int = sp_sum.min_r
	var sc_g: int = sp_sum.min_g
	var sc_b: int = sp_sum.min_b
	var data: PackedByteArray = sp_sum.data
	var tex_size := Vector2(float(w), float(h))
	var pos := (-tex_size * 0.5 + off) if centered else off
	var is_opaque_ghost := ghost_alpha >= 0.9999
	var no_color_eff := col_eff == 0.0 and bri_eff == 0.0
	var pt_count := actor_pts.size()
	# O(1) stamp-level SAT precheck via 4-corner OBB transform when own bounds provided.
	var ixx := inv_xf.x.x; var ixy := inv_xf.x.y
	var iyx := inv_xf.y.x; var iyy := inv_xf.y.y
	var iox := inv_xf.origin.x - pos.x; var ioy := inv_xf.origin.y - pos.y
	var all_tx0: float
	var all_tx1: float
	var all_ty0: float
	var all_ty1: float
	if own_x1 >= own_x0:
		var c0x := own_x0 * ixx + own_y0 * iyx + iox
		var c0y := own_x0 * ixy + own_y0 * iyy + ioy
		var c1x := own_x1 * ixx + own_y0 * iyx + iox
		var c1y := own_x1 * ixy + own_y0 * iyy + ioy
		var c2x := own_x0 * ixx + own_y1 * iyx + iox
		var c2y := own_x0 * ixy + own_y1 * iyy + ioy
		var c3x := own_x1 * ixx + own_y1 * iyx + iox
		var c3y := own_x1 * ixy + own_y1 * iyy + ioy
		all_tx0 = minf(minf(c0x, c1x), minf(c2x, c3x))
		all_tx1 = maxf(maxf(c0x, c1x), maxf(c2x, c3x))
		all_ty0 = minf(minf(c0y, c1y), minf(c2y, c3y))
		all_ty1 = maxf(maxf(c0y, c1y), maxf(c2y, c3y))
		if flip_h:
			var t0 := tex_size.x - all_tx1
			all_tx1 = tex_size.x - all_tx0
			all_tx0 = t0
		if flip_v:
			var t1 := tex_size.y - all_ty1
			all_ty1 = tex_size.y - all_ty0
			all_ty0 = t1
	else:
		all_tx0 = INF; all_tx1 = -INF
		all_ty0 = INF; all_ty1 = -INF
		for p in pt_count:
			if covered[p] != 0:
				continue
			var ap := actor_pts[p]
			var ltx := ap.x * ixx + ap.y * iyx + iox
			var lty := ap.x * ixy + ap.y * iyy + ioy
			if flip_h: ltx = tex_size.x - ltx
			if flip_v: lty = tex_size.y - lty
			if ltx < all_tx0: all_tx0 = ltx
			if ltx > all_tx1: all_tx1 = ltx
			if lty < all_ty0: all_ty0 = lty
			if lty > all_ty1: all_ty1 = lty
		if not is_finite(all_tx0):
			return ""
	var gix0 := floori(all_tx0 - rad_x)
	var gix1 := floori(all_tx1 + rad_x)
	var giy0 := floori(all_ty0 - rad_y)
	var giy1 := floori(all_ty1 + rad_y)
	if gix1 < 0 or gix0 >= w or giy1 < 0 or giy0 >= h:
		return ""
	var gcx0 := maxi(0, gix0); var gcx1 := mini(w - 1, gix1)
	var gcy0 := maxi(0, giy0); var gcy1 := mini(h - 1, giy1)
	var gr0 := gcy0 * sw; var gr1 := (gcy1 + 1) * sw
	var g_nz := sat_nz[gr1 + gcx1 + 1] - sat_nz[gr0 + gcx1 + 1] - sat_nz[gr1 + gcx0] + sat_nz[gr0 + gcx0]
	if g_nz == 0:
		return ""
	var g_in_bounds := (gix0 >= 0 and gix1 < w and giy0 >= 0 and giy1 < h)
	var g_area := (gcx1 - gcx0 + 1) * (gcy1 - gcy0 + 1)
	var g_all_op := g_in_bounds and (sat_op[gr1 + gcx1 + 1] - sat_op[gr0 + gcx1 + 1] - sat_op[gr1 + gcx0] + sat_op[gr0 + gcx0]) == g_area
	if g_all_op and single_color and is_opaque_ghost and semi_state.is_empty():
		var gr_lo: int; var gr_hi: int; var gg_lo: int; var gg_hi: int; var gb_lo: int; var gb_hi: int
		if no_color_eff:
			gr_lo = sc_r; gr_hi = sc_r; gg_lo = sc_g; gg_hi = sc_g; gb_lo = sc_b; gb_hi = sc_b
		else:
			var gec := _apply_stamp_color_eff(sc_r, sc_g, sc_b, col_eff, bri_eff)
			gr_lo = maxi(0, gec.x - 2); gr_hi = mini(255, gec.x + 2)
			gg_lo = maxi(0, gec.y - 2); gg_hi = mini(255, gec.y + 2)
			gb_lo = maxi(0, gec.z - 2); gb_hi = mini(255, gec.z + 2)
		if (gr_lo & 248) == (gr_hi & 248) and (gg_lo & 248) == (gg_hi & 248) and (gb_lo & 240) == (gb_hi & 240):
			var gck := color_key(gr_lo, gg_lo, gb_lo)
			if not remaining_keys.has(gck):
				uncovered_ref[0] = 0
				return ""
		elif not _box_intersects_any_target(gr_lo, gr_hi, gg_lo, gg_hi, gb_lo, gb_hi, remaining_keys, target_rgbs, target_keys_list):
			uncovered_ref[0] = 0
			return ""
	# Precompute uniform-color bounds once if single_color!
	var sc_r_lo := 0; var sc_r_hi := 0; var sc_g_lo := 0; var sc_g_hi := 0; var sc_b_lo := 0; var sc_b_hi := 0
	if single_color:
		if no_color_eff:
			sc_r_lo = maxi(0, sc_r - 2); sc_r_hi = mini(255, sc_r + 2)
			sc_g_lo = maxi(0, sc_g - 2); sc_g_hi = mini(255, sc_g + 2)
			sc_b_lo = maxi(0, sc_b - 2); sc_b_hi = mini(255, sc_b + 2)
		else:
			var sec := _apply_stamp_color_eff(sc_r, sc_g, sc_b, col_eff, bri_eff)
			sc_r_lo = maxi(0, sec.x - 2); sc_r_hi = mini(255, sec.x + 2)
			sc_g_lo = maxi(0, sec.y - 2); sc_g_hi = mini(255, sec.y + 2)
			sc_b_lo = maxi(0, sec.z - 2); sc_b_hi = mini(255, sec.z + 2)
	var skip_color_scan := is_opaque_ghost and semi_state.is_empty() and not _tex_can_match(sp_sum, col_eff, bri_eff, remaining_keys, target_rgbs)
	for p in pt_count:
		if covered[p] != 0:
			continue
		var ap := actor_pts[p]
		var tx := ap.x * ixx + ap.y * iyx + iox
		var ty := ap.x * ixy + ap.y * iyy + ioy
		if flip_h:
			tx = tex_size.x - tx
		if flip_v:
			ty = tex_size.y - ty
		var ix0 := floori(tx - rad_x)
		var ix1 := floori(tx + rad_x)
		var iy0 := floori(ty - rad_y)
		var iy1 := floori(ty + rad_y)
		if ix1 < 0 or ix0 >= w or iy1 < 0 or iy0 >= h:
			continue
		var cx0 := maxi(0, ix0); var cx1 := mini(w - 1, ix1)
		var cy0 := maxi(0, iy0); var cy1 := mini(h - 1, iy1)
		var pr0 := cy0 * sw; var pr1 := (cy1 + 1) * sw
		var p_nz := sat_nz[pr1 + cx1 + 1] - sat_nz[pr0 + cx1 + 1] - sat_nz[pr1 + cx0] + sat_nz[pr0 + cx0]
		if p_nz == 0:
			continue
		var p_in_bounds := (ix0 >= 0 and ix1 < w and iy0 >= 0 and iy1 < h)
		var p_area := (cx1 - cx0 + 1) * (cy1 - cy0 + 1)
		var all_op := p_in_bounds and (sat_op[pr1 + cx1 + 1] - sat_op[pr0 + cx1 + 1] - sat_op[pr1 + cx0] + sat_op[pr0 + cx0]) == p_area
		if skip_color_scan and all_op:
			covered[p] = 1
			uncovered_ref[0] -= 1
			if uncovered_ref[0] <= 0:
				return ""
			continue
		var min_r := 255; var max_r := 0
		var min_g := 255; var max_g := 0
		var min_b := 255; var max_b := 0
		var max_tex_a := 0
		if single_color:
			min_r = sc_r; max_r = sc_r
			min_g = sc_g; max_g = sc_g
			min_b = sc_b; max_b = sc_b
			if all_op:
				max_tex_a = 255
			else:
				for iy in range(cy0, cy1 + 1):
					var row_off_a := iy * w
					for ix in range(cx0, cx1 + 1):
						var aa := data[(row_off_a + ix) * 4 + 3]
						if aa > max_tex_a:
							max_tex_a = aa
							if max_tex_a == 255:
								break
					if max_tex_a == 255:
						break
		else:
			for iy in range(cy0, cy1 + 1):
				var row_off := iy * w
				for ix in range(cx0, cx1 + 1):
					var bi := (row_off + ix) * 4
					var aa := data[bi + 3]
					if aa == 0:
						continue
					if aa > max_tex_a: max_tex_a = aa
					var r := data[bi]
					var g := data[bi + 1]
					var b := data[bi + 2]
					if r < min_r: min_r = r
					if r > max_r: max_r = r
					if g < min_g: min_g = g
					if g > max_g: max_g = g
					if b < min_b: min_b = b
					if b > max_b: max_b = b
		var r_lo: int; var r_hi: int
		var g_lo: int; var g_hi: int
		var b_lo: int; var b_hi: int
		if single_color:
			if no_color_eff and all_op and is_opaque_ghost:
				r_lo = sc_r; r_hi = sc_r; g_lo = sc_g; g_hi = sc_g; b_lo = sc_b; b_hi = sc_b
			else:
				r_lo = sc_r_lo; r_hi = sc_r_hi; g_lo = sc_g_lo; g_hi = sc_g_hi; b_lo = sc_b_lo; b_hi = sc_b_hi
		elif no_color_eff:
			if min_r == max_r and min_g == max_g and min_b == max_b and all_op and is_opaque_ghost:
				r_lo = min_r; r_hi = min_r
				g_lo = min_g; g_hi = min_g
				b_lo = min_b; b_hi = min_b
			else:
				r_lo = maxi(0, min_r - 2); r_hi = mini(255, max_r + 2)
				g_lo = maxi(0, min_g - 2); g_hi = mini(255, max_g + 2)
				b_lo = maxi(0, min_b - 2); b_hi = mini(255, max_b + 2)
		elif min_r == max_r and min_g == max_g and min_b == max_b:
			var eff_c := _apply_stamp_color_eff(min_r, min_g, min_b, col_eff, bri_eff)
			r_lo = maxi(0, eff_c.x - 2); r_hi = mini(255, eff_c.x + 2)
			g_lo = maxi(0, eff_c.y - 2); g_hi = mini(255, eff_c.y + 2)
			b_lo = maxi(0, eff_c.z - 2); b_hi = mini(255, eff_c.z + 2)
		elif col_eff == 0.0:
			var bright := clampf(bri_eff, -100.0, 100.0) * 2.55
			r_lo = maxi(0, byte(min_r + bright) - 2); r_hi = mini(255, byte(max_r + bright) + 2)
			g_lo = maxi(0, byte(min_g + bright) - 2); g_hi = mini(255, byte(max_g + bright) + 2)
			b_lo = maxi(0, byte(min_b + bright) - 2); b_hi = mini(255, byte(max_b + bright) + 2)
		else:
			var er_lo := 255; var er_hi := 0
			var eg_lo := 255; var eg_hi := 0
			var eb_lo := 255; var eb_hi := 0
			for iy in range(maxi(0, iy0), mini(h - 1, iy1) + 1):
				var row_off2 := iy * w
				for ix in range(maxi(0, ix0), mini(w - 1, ix1) + 1):
					var bi2 := (row_off2 + ix) * 4
					if data[bi2 + 3] == 0:
						continue
					var ec := _apply_stamp_color_eff(data[bi2], data[bi2 + 1], data[bi2 + 2], col_eff, bri_eff)
					if ec.x < er_lo: er_lo = ec.x
					if ec.x > er_hi: er_hi = ec.x
					if ec.y < eg_lo: eg_lo = ec.y
					if ec.y > eg_hi: eg_hi = ec.y
					if ec.z < eb_lo: eb_lo = ec.z
					if ec.z > eb_hi: eb_hi = ec.z
			r_lo = maxi(0, er_lo - 2); r_hi = mini(255, er_hi + 2)
			g_lo = maxi(0, eg_lo - 2); g_hi = mini(255, eg_hi + 2)
			b_lo = maxi(0, eb_lo - 2); b_hi = mini(255, eb_hi + 2)
		if not all_op or not is_opaque_ghost:
			# Semi-transparent pixel: record count, conservative RGB hull, and max effective alpha
			# and defer resolution until an opaque occluder behind it either proves impossibility or triggers fallback.
			var eff_a: int = mini(255, ceili(float(max_tex_a) * ghost_alpha) + 5)
			if semi_state.is_empty():
				var hs := PackedByteArray(); hs.resize(pt_count)
				var smin_r := PackedByteArray(); smin_r.resize(pt_count)
				var smax_r := PackedByteArray(); smax_r.resize(pt_count)
				var smin_g := PackedByteArray(); smin_g.resize(pt_count)
				var smax_g := PackedByteArray(); smax_g.resize(pt_count)
				var smin_b := PackedByteArray(); smin_b.resize(pt_count)
				var smax_b := PackedByteArray(); smax_b.resize(pt_count)
				var smax_a := PackedByteArray(); smax_a.resize(pt_count)
				semi_state.append_array([hs, smin_r, smax_r, smin_g, smax_g, smin_b, smax_b, smax_a])
			var hs: PackedByteArray = semi_state[0]
			if hs[p] == 0:
				hs[p] = 1
				semi_state[1][p] = r_lo; semi_state[2][p] = r_hi
				semi_state[3][p] = g_lo; semi_state[4][p] = g_hi
				semi_state[5][p] = b_lo; semi_state[6][p] = b_hi
				semi_state[7][p] = eff_a
			else:
				if hs[p] < 255: hs[p] += 1
				if r_lo < semi_state[1][p]: semi_state[1][p] = r_lo
				if r_hi > semi_state[2][p]: semi_state[2][p] = r_hi
				if g_lo < semi_state[3][p]: semi_state[3][p] = g_lo
				if g_hi > semi_state[4][p]: semi_state[4][p] = g_hi
				if b_lo < semi_state[5][p]: semi_state[5][p] = b_lo
				if b_hi > semi_state[6][p]: semi_state[6][p] = b_hi
				if eff_a > semi_state[7][p]: semi_state[7][p] = eff_a
			uncertain_occl[p] = 1
			continue
		# Opaque stamp pixel covering p. If semi-transparent stamps sit in front of p,
		# use tight 1D blend-segment check for single semi layer, or 3D box hull for >=2 layers.
		if not semi_state.is_empty() and semi_state[0][p] != 0:
			var scnt: int = semi_state[0][p]
			var may_hit: bool
			if scnt == 1:
				may_hit = _segment_intersects_any_target(
					r_lo, r_hi, g_lo, g_hi, b_lo, b_hi,
					semi_state[1][p], semi_state[2][p], semi_state[3][p], semi_state[4][p], semi_state[5][p], semi_state[6][p],
					remaining_keys, target_rgbs, target_keys_list, float(semi_state[7][p]) / 255.0
				)
			else:
				may_hit = _box_intersects_any_target(
					mini(semi_state[1][p], r_lo), maxi(semi_state[2][p], r_hi),
					mini(semi_state[3][p], g_lo), maxi(semi_state[4][p], g_hi),
					mini(semi_state[5][p], b_lo), maxi(semi_state[6][p], b_hi),
					remaining_keys, target_rgbs, target_keys_list
				)
			if may_hit:
				return "translucent_stamp"
			covered[p] = 1
			uncovered_ref[0] -= 1
			if uncovered_ref[0] <= 0:
				return ""
			continue
		# Check if entire conservative RGB box maps to a single Scratch 5-5-4 bucket.
		if (r_lo & 248) == (r_hi & 248) and (g_lo & 248) == (g_hi & 248) and (b_lo & 240) == (b_hi & 240):
			var ck := color_key(r_lo, g_lo, b_lo)
			if remaining_keys.has(ck):
				if has_stamp_in_front or uncertain_occl[p] != 0:
					return "occluded_by_stamp"
				matched_keys[ck] = true
				remaining_keys.erase(ck)
			covered[p] = 1
			uncovered_ref[0] -= 1
			if remaining_keys.is_empty() or uncovered_ref[0] <= 0:
				return ""
		elif not _box_intersects_any_target(r_lo, r_hi, g_lo, g_hi, b_lo, b_hi, remaining_keys, target_rgbs, target_keys_list):
			covered[p] = 1
			uncovered_ref[0] -= 1
			if uncovered_ref[0] <= 0:
				return ""
		else:
			return "stamp_target_color"
	return ""

static func _semi_can_occlude_pixel(p: int, bg_r: int, bg_g: int, bg_b: int, semi_state: Array, remaining_keys: Dictionary, target_rgbs: Array[Vector3i], target_keys_list: Array[int]) -> bool:
	if semi_state.is_empty() or semi_state[0][p] == 0:
		return true
	if semi_state[0][p] == 1:
		return not _segment_intersects_any_target(
			bg_r, bg_r, bg_g, bg_g, bg_b, bg_b,
			semi_state[1][p], semi_state[2][p], semi_state[3][p], semi_state[4][p], semi_state[5][p], semi_state[6][p],
			remaining_keys, target_rgbs, target_keys_list, float(semi_state[7][p]) / 255.0
		)
	var cr_lo := maxi(0, mini(semi_state[1][p], bg_r) - 2)
	var cr_hi := mini(255, maxi(semi_state[2][p], bg_r) + 2)
	var cg_lo := maxi(0, mini(semi_state[3][p], bg_g) - 2)
	var cg_hi := mini(255, maxi(semi_state[4][p], bg_g) + 2)
	var cb_lo := maxi(0, mini(semi_state[5][p], bg_b) - 2)
	var cb_hi := mini(255, maxi(semi_state[6][p], bg_b) + 2)
	return not _box_intersects_any_target(cr_lo, cr_hi, cg_lo, cg_hi, cb_lo, cb_hi, remaining_keys, target_rgbs, target_keys_list)

# Returns Array[bool] on exact analytic resolution, or null to fall back to pixel sensing.
static func _touching_colors_analytic(actor, targets: Array, has_mask: bool, own: Rect2, candidates: Array, pen, has_pen_ink: bool) -> Variant:
	var clock = actor.clock
	if has_mask:
		_record_analytic_fallback(clock, "color_mask")
		return null
	if _has_warp_effects(actor):
		_record_analytic_fallback(clock, "actor_warp")
		return null
	if pen == null or not pen.analytic_enabled or not pen.analytic_valid:
		_record_analytic_fallback(clock, "pen_invalid")
		return null
	if own.position.x < 0.0 or own.position.y < 0.0 or own.end.x >= float(pen.stage_width) or own.end.y >= float(pen.stage_height):
		_record_analytic_fallback(clock, "out_of_stage")
		return null
	if own.size.x > 64.0 or own.size.y > 64.0:
		_record_analytic_fallback(clock, "large_actor")
		return null
	# Reject any non-stage visible sprite candidate overlapping own.
	var stage_actor = null
	for other in candidates:
		if other == null:
			continue
		if other == actor.stage:
			stage_actor = other
		else:
			_record_analytic_fallback(clock, "sprite_candidate")
			return null
	# Parse target colors once (1-slot cache for repeated identical target lists).
	var target_keys_list: Array[int]
	var target_rgbs: Array[Vector3i]
	var target_key_set: Dictionary
	if targets == _cached_targets_in and not _cached_target_keys_list.is_empty():
		target_keys_list = _cached_target_keys_list
		target_rgbs = _cached_target_rgbs
		target_key_set = _cached_target_key_set
	else:
		target_keys_list = []
		target_rgbs = []
		target_key_set = {}
		for value in targets:
			var c := rgb(value)
			var k := color_key(c.x, c.y, c.z)
			target_keys_list.append(k)
			target_rgbs.append(c)
			target_key_set[k] = true
		if targets.size() <= 8:
			_cached_targets_in = targets.duplicate(true)
			_cached_target_keys_list = target_keys_list
			_cached_target_rgbs = target_rgbs
			_cached_target_key_set = target_key_set
	var white_key := color_key(255, 255, 255)
	var results: Array[bool] = []
	results.resize(targets.size())
	results.fill(false)
	# Collect the actor's opaque pixel centers inside `own` directly from cached RGBA8 bytes (with translation-aware cache).
	var actor_pts: Array[Vector2] = []
	var act_tex_id: int = actor.texture.get_instance_id() if actor.texture != null else 0
	var ax_i := floori(actor.scratch_x)
	var ay_i := floori(actor.scratch_y)
	var ax_f: float = actor.scratch_x - float(ax_i)
	var ay_f: float = actor.scratch_y - float(ay_i)
	var act_id: int = actor.get_instance_id()
	var cached_entry: Variant = _actor_pts_cache.get(act_id)
	if cached_entry != null and int(cached_entry[0]) == act_tex_id and float(cached_entry[1]) == actor.heading and float(cached_entry[2]) == actor.size_percent and cached_entry[3] == actor.style and float(cached_entry[4]) == ax_f and float(cached_entry[5]) == ay_f and cached_entry[6] == own.size:
		var dx := ax_i - int(cached_entry[7])
		var dy := ay_i - int(cached_entry[8])
		if dx == int(cached_entry[10]) and dy == int(cached_entry[11]):
			actor_pts = cached_entry[12]
		else:
			var base_pts: Array[Vector2] = cached_entry[9]
			var shift := Vector2(float(dx), float(-dy))
			actor_pts.resize(base_pts.size())
			for bp_i in base_pts.size():
				actor_pts[bp_i] = base_pts[bp_i] + shift
			cached_entry[10] = dx
			cached_entry[11] = dy
			cached_entry[12] = actor_pts
	else:
		var act_sum := _tex_color_summary(actor.texture)
		var act_inv := make_inverse(matrix(actor))
		if bool(act_sum.get("ok", false)) and act_inv.size() == 6:
			var aw: int = act_sum.w
			var ah: int = act_sum.h
			var adata: PackedByteArray = act_sum.data
			var hw: float = clock.stage_width * 0.5
			var hh: float = clock.stage_height * 0.5
			var i0 := act_inv[0]; var i1 := act_inv[1]
			var i2 := act_inv[2]; var i3 := act_inv[3]
			var i4 := act_inv[4]; var i5 := act_inv[5]
			var wm1 := float(aw - 1)
			var hm1 := float(ah - 1)
			var svg_2x2: bool = actor.outfit_is_svg and (not is_equal_approx(actor.size_percent, 100.0) or fmod(actor.heading, 90.0) != 0.0)
			var x0_i := int(own.position.x); var x1_i := int(own.end.x)
			var y0_i := int(own.position.y); var y1_i := int(own.end.y)
			for y in range(y0_i, y1_i + 1):
				var sy := hh - float(y)
				var u_row := 0.5 - (sy * i2 + i4)
				var v_row := 0.5 + (sy * i3 + i5)
				for x in range(x0_i, x1_i + 1):
					var sx := float(x) - hw
					var u := u_row - sx * i0
					var v := v_row + sx * i1
					if absf(u) < 0.000001: u = 0.0
					if absf(v) < 0.000001: v = 0.0
					if u < 0.0 or u >= 1.0 or v < 0.0 or v >= 1.0:
						continue
					var px := floori(u * wm1)
					var py := floori(v * hm1)
					var hit := adata[(py * aw + px) * 4 + 3] > 0
					if not hit and svg_2x2:
						if px + 1 < aw and adata[(py * aw + px + 1) * 4 + 3] > 0: hit = true
						elif py + 1 < ah and adata[((py + 1) * aw + px) * 4 + 3] > 0: hit = true
						elif px + 1 < aw and py + 1 < ah and adata[((py + 1) * aw + px + 1) * 4 + 3] > 0: hit = true
					if hit:
						actor_pts.append(Vector2(float(x) + 0.5, float(y) + 0.5))
		else:
			for y in range(int(own.position.y), int(own.end.y) + 1):
				for x in range(int(own.position.x), int(own.end.x) + 1):
					if alpha_touch(actor, Vector2(x, y)):
						actor_pts.append(Vector2(x + 0.5, y + 0.5))
		if _actor_pts_cache.size() > 64:
			_actor_pts_cache.clear()
		_actor_pts_cache[act_id] = [act_tex_id, actor.heading, actor.size_percent, actor.style, ax_f, ay_f, own.size, ax_i, ay_i, actor_pts, 0, 0, actor_pts]
	if actor_pts.is_empty():
		clock.analytic_hits += 1
		return results
	var pt_count := actor_pts.size()
	if _ana_covered.size() < pt_count:
		_ana_covered.resize(pt_count)
		_ana_uncertain.resize(pt_count)
	var covered := _ana_covered
	var uncertain_occl := _ana_uncertain
	for _zi in pt_count:
		covered[_zi] = 0
		uncertain_occl[_zi] = 0
	var semi_state: Array = []
	var uncovered_count := pt_count
	var remaining_keys := target_key_set.duplicate()
	var matched_keys: Dictionary = {}
	var ambiguous_keys: Dictionary = {}
	# Single-pass front-to-back Pen scan directly over pending + flushed lists (zero recording overhead).
	if has_pen_ink:
		var own_x0 := own.position.x
		var own_y0 := own.position.y
		var own_x1 := own.end.x + 1.0
		var own_y1 := own.end.y + 1.0
		var use_capsule: bool = pen.headless
		var has_stamp_in_front := false
		var occl_rects: Array = []
		var lists: Array = [pen.pending, pen.analytic_flushed]
		for list_ops in lists:
			if remaining_keys.is_empty() or uncovered_count <= 0:
				break
			var ops: Array = list_ops
			for idx in range(ops.size() - 1, -1, -1):
				if remaining_keys.is_empty() or uncovered_count <= 0:
					break
				var cmd: Array = ops[idx]
				var kind: int = cmd[0]
				if kind == 1:
					var xf: Transform2D = cmd[2]
					if cmd.size() > 9:
						var r_bound: float = cmd[9]
						if r_bound >= 0.0:
							var org := xf.origin
							if org.x + r_bound < own_x0 or org.x - r_bound > own_x1 or org.y + r_bound < own_y0 or org.y - r_bound > own_y1:
								continue
					var tex: Texture2D = cmd[1]
					var off: Vector2 = cmd[3]
					var centered: bool = cmd[4]
					var flip_h: bool = cmd[5]
					var flip_v: bool = cmd[6]
					var ghost_alpha: float = cmd[7]
					var params: Array = cmd[8]
					var is_warp: bool = not params.is_empty() and (
						params[1] != 0.0 or params[2] != 0.0 or params[3] != 0.0 or params[4] != 0.0
					)
					var sp_sum := _tex_color_summary(tex)
					if not _stamp_aabb_intersects(tex, xf, off, centered, flip_h, flip_v, is_warp, sp_sum, own_x0, own_y0, own_x1, own_y1):
						continue
					if is_warp:
						_record_analytic_fallback(clock, "stamp_warp")
						return null
					if not bool(sp_sum.get("ok", false)):
						_record_analytic_fallback(clock, "translucent_stamp")
						return null
					var col_eff: float = float(params[0]) if not params.is_empty() else 0.0
					var bri_eff: float = float(params[5]) if not params.is_empty() else 0.0
					var unc_ref: Array[int] = [uncovered_count]
					var stamp_err := _analytic_eval_stamp(
						tex, xf, off, centered, flip_h, flip_v, ghost_alpha, col_eff, bri_eff,
						sp_sum, actor_pts, covered, uncertain_occl, remaining_keys, matched_keys,
						target_rgbs, target_keys_list, has_stamp_in_front, unc_ref, semi_state,
						own_x0, own_y0, own_x1, own_y1
					)
					uncovered_count = unc_ref[0]
					if stamp_err != "":
						if semi_state.is_empty() and ghost_alpha >= 0.9999 and not bool(sp_sum.get("has_semi_alpha", true)) and not _tex_can_match(sp_sum, col_eff, bri_eff, remaining_keys, target_rgbs):
							has_stamp_in_front = true
							continue
						_record_analytic_fallback(clock, stamp_err)
						return null
					continue
				# Stroke (kind == 0) or batched segments (kind == 2).
				var diam: float
				var ink: Color
				var op_radius: float
				var pad: float
				var seg_count := 1
				var segs: PackedVector2Array
				if kind == 0:
					diam = cmd[3]
					op_radius = diam * 0.5
					pad = op_radius + 2.0
					var sp0: Vector2 = cmd[1]
					var sp1: Vector2 = cmd[2]
					if maxf(sp0.x, sp1.x) + pad < own_x0 or minf(sp0.x, sp1.x) - pad > own_x1 or maxf(sp0.y, sp1.y) + pad < own_y0 or minf(sp0.y, sp1.y) - pad > own_y1:
						continue
					ink = cmd[4]
				else:
					diam = cmd[2]
					op_radius = diam * 0.5
					pad = op_radius + 2.0
					if cmd.size() > 7:
						if cmd[6] + pad < own_x0 or cmd[4] - pad > own_x1 or cmd[7] + pad < own_y0 or cmd[5] - pad > own_y1:
							continue
					ink = cmd[3]
					segs = cmd[1]
					seg_count = segs.size() >> 1
				var color_parsed := false
				var k := 0
				var sr8 := 0; var sg8 := 0; var sb8 := 0
				var is_target := false
				var own_x0_pad := own_x0 - pad
				var own_x1_pad := own_x1 + pad
				var own_y0_pad := own_y0 - pad
				var own_y1_pad := own_y1 + pad
				for s_idx in range(seg_count - 1, -1, -1):
					if remaining_keys.is_empty() or uncovered_count <= 0:
						break
					var p0: Vector2 = cmd[1] if kind == 0 else segs[s_idx * 2]
					var p1: Vector2 = cmd[2] if kind == 0 else segs[s_idx * 2 + 1]
					if (p0.y < own_y0_pad and p1.y < own_y0_pad) or (p0.y > own_y1_pad and p1.y > own_y1_pad) or (p0.x < own_x0_pad and p1.x < own_x0_pad) or (p0.x > own_x1_pad and p1.x > own_x1_pad):
						continue
					if not color_parsed:
						color_parsed = true
						if roundi(clampf(ink.a * 255.0, 0.0, 255.0)) != 255:
							_record_analytic_fallback(clock, "translucent_stroke")
							return null
						if _ink_quant_uncertain(ink):
							_record_analytic_fallback(clock, "color_quant")
							return null
						sr8 = roundi(clampf(ink.r * 255.0, 0.0, 255.0))
						sg8 = roundi(clampf(ink.g * 255.0, 0.0, 255.0))
						sb8 = roundi(clampf(ink.b * 255.0, 0.0, 255.0))
						k = color_key(sr8, sg8, sb8)
						is_target = remaining_keys.has(k)
					else:
						is_target = remaining_keys.has(k)
					var is_dot_op := absf(p0.x - p1.x) < 1e-5 and absf(p0.y - p1.y) < 1e-5
					var is_aligned_op := (not is_dot_op) and (p0.y == p1.y or p0.x == p1.x)
					var margin: float = maxf(ANALYTIC_MARGIN, op_radius * 0.02 + 1.0) if is_dot_op else ANALYTIC_MARGIN
					if is_target:
						var hit_target := false
						for p in pt_count:
							if covered[p] != 0:
								continue
							var sd := _stroke_signed_distance(p0, p1, op_radius, is_aligned_op, is_dot_op, actor_pts[p], use_capsule)
							if sd < -margin:
								if has_stamp_in_front:
									_record_analytic_fallback(clock, "occluded_by_stamp")
									return null
								if uncertain_occl[p] != 0:
									_record_analytic_fallback(clock, "occluded_by_stroke")
									return null
								if not hit_target:
									hit_target = true
									matched_keys[k] = true
									remaining_keys.erase(k)
								covered[p] = 1
								uncovered_count -= 1
							elif sd <= margin:
								if not hit_target:
									if has_stamp_in_front:
										_record_analytic_fallback(clock, "occluded_by_stamp")
										return null
									ambiguous_keys[k] = true
								uncertain_occl[p] = 1
						if is_aligned_op and not remaining_keys.is_empty() and uncovered_count > 0:
							var sx0_t := minf(p0.x, p1.x) - op_radius
							var sx1_t := maxf(p0.x, p1.x) + op_radius
							var sy0_t := minf(p0.y, p1.y) - op_radius
							var sy1_t := maxf(p0.y, p1.y) + op_radius
							_merge_occl_rect(occl_rects, sx0_t, sy0_t, sx1_t, sy1_t, own_x0, own_y0, own_x1, own_y1)
							for p in pt_count:
								if covered[p] != 0:
									continue
								var pt_t := actor_pts[p]
								for r in occl_rects:
									if pt_t.x >= r[0] + margin and pt_t.x <= r[2] - margin and pt_t.y >= r[1] + margin and pt_t.y <= r[3] - margin:
										covered[p] = 1
										uncovered_count -= 1
										break
					elif is_aligned_op:
						var sx0 := minf(p0.x, p1.x) - op_radius
						var sx1 := maxf(p0.x, p1.x) + op_radius
						var sy0 := minf(p0.y, p1.y) - op_radius
						var sy1 := maxf(p0.y, p1.y) + op_radius
						var mr: Array = _merge_occl_rect(occl_rects, sx0, sy0, sx1, sy1, own_x0, own_y0, own_x1, own_y1)
						var mx0: float = float(mr[0]) + margin
						var my0: float = float(mr[1]) + margin
						var mx1: float = float(mr[2]) - margin
						var my1: float = float(mr[3]) - margin
						if own_x0 >= mx0 and own_x1 <= mx1 and own_y0 >= my0 and own_y1 <= my1:
							if semi_state.is_empty():
								uncovered_count = 0
								break
							for p in pt_count:
								if covered[p] != 0:
									continue
								if not _semi_can_occlude_pixel(p, sr8, sg8, sb8, semi_state, remaining_keys, target_rgbs, target_keys_list):
									_record_analytic_fallback(clock, "translucent_stamp")
									return null
								covered[p] = 1
								uncovered_count -= 1
							break
						var ex0 := sx0 - margin
						var ey0 := sy0 - margin
						var ex1 := sx1 + margin
						var ey1 := sy1 + margin
						for p in pt_count:
							if covered[p] != 0:
								continue
							var pt := actor_pts[p]
							if pt.x >= mx0 and pt.x <= mx1 and pt.y >= my0 and pt.y <= my1:
								if not _semi_can_occlude_pixel(p, sr8, sg8, sb8, semi_state, remaining_keys, target_rgbs, target_keys_list):
									_record_analytic_fallback(clock, "translucent_stamp")
									return null
								covered[p] = 1
								uncovered_count -= 1
							elif pt.x >= ex0 and pt.x <= ex1 and pt.y >= ey0 and pt.y <= ey1:
								var sd := _stroke_signed_distance(p0, p1, op_radius, true, false, pt, use_capsule)
								if sd < -margin:
									if not _semi_can_occlude_pixel(p, sr8, sg8, sb8, semi_state, remaining_keys, target_rgbs, target_keys_list):
										_record_analytic_fallback(clock, "translucent_stamp")
										return null
									covered[p] = 1
									uncovered_count -= 1
								elif sd <= margin:
									uncertain_occl[p] = 1
					else:
						for p in pt_count:
							if covered[p] != 0:
								continue
							var sd := _stroke_signed_distance(p0, p1, op_radius, false, is_dot_op, actor_pts[p], use_capsule)
							if sd < -margin:
								if not _semi_can_occlude_pixel(p, sr8, sg8, sb8, semi_state, remaining_keys, target_rgbs, target_keys_list):
									_record_analytic_fallback(clock, "translucent_stamp")
									return null
								covered[p] = 1
								uncovered_count -= 1
							elif sd <= margin:
								uncertain_occl[p] = 1
	for k in remaining_keys.keys():
		if ambiguous_keys.has(k):
			_record_analytic_fallback(clock, "boundary_margin")
			return null
	if not remaining_keys.is_empty() and uncovered_count > 0 and not semi_state.is_empty():
		var hs_end: PackedByteArray = semi_state[0]
		for p in pt_count:
			if covered[p] == 0 and hs_end[p] != 0:
				_record_analytic_fallback(clock, "translucent_stamp")
				return null
	# Only check stage / white backdrop if at least one actor pixel is NOT occluded by Pen.
	if not remaining_keys.is_empty() and uncovered_count > 0:
		var rem_wants_white := remaining_keys.has(white_key)
		if stage_actor != null:
			if _has_warp_effects(stage_actor):
				_record_analytic_fallback(clock, "stage_warp")
				return null
			var st_sum := _tex_color_summary(stage_actor.texture)
			var st_safe: bool = (
				stage_actor.effects.ghost == 0.0
				and bool(st_sum.get("ok", false))
				and not bool(st_sum.get("has_semi_alpha", true))
				and (not rem_wants_white or bool(st_sum.get("all_opaque", false)))
				and not _tex_can_match(st_sum, float(stage_actor.effects.color), float(stage_actor.effects.brightness), remaining_keys, target_rgbs)
			)
			if not st_safe:
				if _stage_region_can_match(stage_actor, own, pen, target_rgbs):
					_record_analytic_fallback(clock, "stage_match")
					return null
		elif rem_wants_white:
			_record_analytic_fallback(clock, "white_backdrop")
			return null
	for i in target_keys_list.size():
		results[i] = matched_keys.has(target_keys_list[i])
	clock.analytic_hits += 1
	return results

static func touching_colors(actor, targets: Array, mask_value: Variant = null) -> Array[bool]:
	var results: Array[bool] = []
	results.resize(targets.size())
	results.fill(false)
	if targets.is_empty():
		return results
	var clock = actor.clock
	if clock.get("_layers_dirty") == true:
		clock.flush_layers()
	var is_analytic: bool = clock.get("analytic_collision") == true
	if is_analytic:
		actor.refresh()
		actor.collision_matrix_cache = matrix(actor) if actor.texture and actor.size_percent != 0 else PackedFloat32Array()
		actor.collision_inverse_cache = PackedFloat32Array()
	else:
		prepare_actor(actor)
	var has_mask := not is_same(mask_value, null)
	var mask := rgb(mask_value) if has_mask else Vector3i.ZERO
	var own := query_bounds(actor)
	if not own.has_area():
		return results
	var candidates:= []
	var hw_st: float = clock.stage_width * 0.5
	var hh_st: float = clock.stage_height * 0.5
	var own_x0 := own.position.x
	var own_y0 := own.position.y
	var own_x1 := own.end.x
	var own_y1 := own.end.y
	var stage_ref = actor.stage
	var stage_lazy := false
	for other in clock.actors:
		if other == actor or not other.visible:
			continue
		var osp = other.sprite
		if osp != null:
			if osp._ghost_alpha <= 0.0:
				continue
			if other != stage_ref and not osp._has_warp:
				var max_r: float = other._cached_max_r if other._cached_max_r_costume == other.costume else other.costume_max_radius()
				var other_r: float = max_r * absf(other.size_percent) * 0.01 + 3.0
				var ox: float = hw_st + other.scratch_x
				var oy: float = hh_st - other.scratch_y
				if ox + other_r < own_x0 or ox - other_r > own_x1 or oy + other_r < own_y0 or oy - other_r > own_y1:
					continue
		else:
			if other.effects.ghost >= 100.0:
				continue
			if other != stage_ref:
				var max_r2: float = other._cached_max_r if other._cached_max_r_costume == other.costume else other.costume_max_radius()
				var other_r: float = max_r2 * absf(other.size_percent) * 0.01 + 3.0
				var ox: float = hw_st + other.scratch_x
				var oy: float = hh_st - other.scratch_y
				if ox + other_r < own_x0 or ox - other_r > own_x1 or oy + other_r < own_y0 or oy - other_r > own_y1:
					continue
		if is_analytic and other == stage_ref and other.texture != null and other.scratch_x == 0.0 and other.scratch_y == 0.0 and other.size_percent == 100.0 and other.heading == 90.0:
			stage_lazy = true
			candidates.append(other)
			continue
		prepare_actor(other)
		if snapped_bounds(other).intersects(own,true):
			candidates.append(other)
	if candidates.size() > 1:
		candidates.sort_custom(func(a,b): return a.z_index>b.z_index)
	var pen = clock.pen
	var has_pen_ink: bool = pen != null and pen.has_ink
	var use_windowed_gpu: bool = pen != null and not pen.headless and pen.surface != null
	if has_pen_ink:
		var stage_index := candidates.find(stage_ref)
		candidates.insert(stage_index if stage_index >= 0 else candidates.size(), null)
	if is_analytic:
		var analytic = _touching_colors_analytic(actor, targets, has_mask, own, candidates, pen, has_pen_ink)
		if analytic != null:
			return analytic
		# Fallback needs full inverse matrices on actor and lazy stage.
		actor.collision_inverse_cache = make_inverse(actor.collision_matrix_cache)
		if stage_lazy and stage_ref != null:
			prepare_actor(stage_ref)
	# Share the composed pixels only within this query. A new query may see
	# different ink, costumes, effects, layer order or actor transforms.
	if use_windowed_gpu and own.size.x < pen.PATCH_SIZE - 1 and own.size.y < pen.PATCH_SIZE - 1:
		var data: PackedByteArray = pen.render_scene_patch(own, candidates)
		if not data.is_empty():
			var keys: Array[int] = []
			var missing := {}
			for value in targets:
				var color := rgb(value)
				var key := color_key(color.x, color.y, color.z)
				keys.append(key)
				missing[key] = true
			var origin: Vector2i = pen.patch_cache_origin
			var size: int = pen.PATCH_SIZE
			for y in range(int(own.position.y), int(own.end.y) + 1):
				var ly := y - origin.y
				if ly < 0 or ly >= size:
					continue
				for x in range(int(own.position.x), int(own.end.x) + 1):
					var lx := x - origin.x
					if lx < 0 or lx >= size:
						continue
					var offset := (ly * size + lx) * 4
					var key := color_key(data[offset], data[offset + 1], data[offset + 2])
					if not missing.has(key):
						continue
					var point := Vector2(x, y)
					var hit := matches(sample(actor, point, true), mask, true) if has_mask else alpha_touch(actor, point)
					if hit:
						missing.erase(key)
						if missing.is_empty():
							break
				if missing.is_empty():
					break
			for i in keys.size():
				results[i] = not missing.has(keys[i])
			return results
	# Keep the reference path for headless runs, large bounds and unavailable patches.
	for i in targets.size():
		results[i] = _scan_scene(actor, rgb(targets[i]), mask, has_mask, own, candidates, pen, has_pen_ink and use_windowed_gpu)
	return results

static func _scan_scene(actor, target: Vector3i, mask: Vector3i, has_mask: bool, own: Rect2, candidates: Array, pen, read_pen: bool) -> bool:
	var pen_data := PackedByteArray()
	var pen_w := 0
	var pen_h := 0
	var tr := target.x & 248
	var tg := target.y & 248
	var tb := target.z & 240
	var no_stage_behind := candidates.size() == 1
	var gpu_direct := false
	if read_pen:
		pen_data = pen.ensure_gpu_image()
		pen_w = pen.stage_width
		pen_h = pen.stage_height
		gpu_direct = not pen_data.is_empty() and (
			(candidates.size() == 1 and candidates[0] == null)
			or (candidates.size() == 2 and candidates[0] == null and candidates[1] == actor.stage)
		)

	for x in range(int(own.position.x),int(own.end.x)+1):
		for y in range(int(own.position.y),int(own.end.y)+1):
			var point:=Vector2(x,y)
			var hit:=matches(sample(actor,point,true),mask,true) if has_mask else alpha_touch(actor,point)
			if not hit:
				continue
			if gpu_direct and x >= 0 and x < pen_w and y >= 0 and y < pen_h:
				var px := clampi(floori(x * (pen_w - 1) / float(pen_w)), 0, pen_w - 1)
				var py := clampi(floori(y * (pen_h - 1) / float(pen_h)), 0, pen_h - 1)
				var idx := (py * pen_w + px) * 4
				var pa := pen_data[idx + 3]
				if pa == 255:
					if (pen_data[idx] & 248) == tr and (pen_data[idx + 1] & 248) == tg and (pen_data[idx + 2] & 240) == tb:
						return true
					continue
				if pa == 0 and no_stage_behind:
					if 248 == tr and 248 == tg and 240 == tb:
						return true
					continue
			if matches(scene_sample(actor,point,candidates,pen_data,pen_w,pen_h),target):
				return true
	return false
