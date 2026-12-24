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

static func rgb(value: Variant) -> Vector3i:
	if value is Vector3i:
		return value
	if value is Array and value.size()==3:
		return Vector3i(int(value[0]),int(value[1]),int(value[2]))
	if value is String and value.begins_with("#"):
		var hex: String = value.substr(1)
		if hex.length()==3:
			hex=hex[0]+hex[0]+hex[1]+hex[1]+hex[2]+hex[2]
		if hex.length()!=6 or not hex.is_valid_hex_number(false):
			return Vector3i.ZERO
		var n := hex.hex_to_int()
		return Vector3i((n>>16)&255,(n>>8)&255,n&255)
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
	var width: float=actor.texture.get_width()/resolution
	var height: float=actor.texture.get_height()/resolution
	var scale_x: float=actor.size_percent
	var scale_y: float=actor.size_percent
	var direction: float=actor.heading if actor.style=="all around" else 90.0
	if actor.style=="left-right" and actor.heading<0:
		scale_x=-scale_x
	var angle: float=(270.0-direction)*PI/180.0
	var trig:=PackedFloat32Array([cos(angle),sin(angle)])
	var adjusted:=PackedFloat32Array([(outfit[1]/resolution-width/2)*scale_x/100.0,-(outfit[2]/resolution-height/2)*scale_y/100.0])
	var scaled:=PackedFloat32Array([width*scale_x/100.0,height*scale_y/100.0])
	return PackedFloat32Array([scaled[0]*trig[0],scaled[0]*trig[1],-scaled[1]*trig[1],scaled[1]*trig[0],trig[0]*adjusted[0]-trig[1]*adjusted[1]+(actor.scratch_x if actor.clock.high_quality else actor.scratch_round(actor.scratch_x)),trig[1]*adjusted[0]+trig[0]*adjusted[1]+(actor.scratch_y if actor.clock.high_quality else actor.scratch_round(actor.scratch_y))])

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

static func touching_colors(actor, targets: Array, mask_value: Variant = null) -> Array[bool]:
	var results: Array[bool] = []
	results.resize(targets.size())
	results.fill(false)
	if targets.is_empty():
		return results
	prepare_actor(actor)
	var mask := rgb(mask_value)
	var has_mask := not is_same(mask_value, null)
	var own := query_bounds(actor)
	if not own.has_area():
		return results
	var candidates:= []
	for other in actor.clock.actors:
		if other==actor or not other.visible or other.effects.ghost >= 100.0:
			continue
		prepare_actor(other)
		if snapped_bounds(other).intersects(own,true):
			candidates.append(other)
	candidates.sort_custom(func(a,b): return a.z_index>b.z_index)
	var pen = actor.clock.pen
	var has_pen_ink: bool = pen != null and pen.has_ink
	var use_windowed_gpu: bool = pen != null and not pen.headless and pen.surface != null
	if has_pen_ink:
		var stage_index := candidates.find(actor.stage)
		candidates.insert(stage_index if stage_index >= 0 else candidates.size(), null)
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
