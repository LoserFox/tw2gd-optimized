extends Resource
# Editor-visible asset resource. Godot's Inspector can edit paths, overrides,
# names and exact double-precision centers without forcing every costume and
# audio stream into RAM/VRAM at frame 0.
@export var costume_names: PackedStringArray
@export var texture_paths: PackedStringArray
@export var textures: Array[Texture2D]
@export_storage var sparse_pages: Dictionary = {}
@export var center_x: PackedFloat64Array
@export var center_y: PackedFloat64Array
@export var bitmap_resolution: PackedFloat64Array
@export var vector_format: PackedByteArray
@export var sound_names: PackedStringArray
@export var stream_paths: PackedStringArray
@export var streams: Array[AudioStream]

# Text .tres parsing can lose one ULP in a decimal even though the field
# is Float64. The mirror is parsed identically to the editable field; when
# it still matches, recover the original IEEE bits. An Inspector edit
# intentionally takes precedence over the original.
@export_storage var original_x_display: PackedFloat64Array
@export_storage var original_y_display: PackedFloat64Array
@export_storage var original_resolution_display: PackedFloat64Array
@export_storage var original_x_bits: PackedByteArray
@export_storage var original_y_bits: PackedByteArray
@export_storage var original_resolution_bits: PackedByteArray

const MAX_TEXTURE_CACHE := 96
const MAX_STREAM_CACHE := 32

var _texture_cache: Dictionary = {}
var _texture_order: Array[int] = []
var _stream_cache: Dictionary = {}
var _stream_order: Array[int] = []

static func exact_unedited(value: float, index: int, mirror: PackedFloat64Array, bits: PackedByteArray) -> float:
	if index<mirror.size() and index*8+8<=bits.size() and is_same(value,mirror[index]):
		if value==0.0 and not is_same(1.0/value,1.0/mirror[index]):
			return value
		return bits.decode_double(index*8)
	return value

func _touch(order: Array[int], cache: Dictionary, index: int, limit: int) -> void:
	if not order.is_empty() and order.back() == index:
		return
	order.erase(index)
	order.append(index)
	while order.size() > limit:
		var oldest: int = order.pop_front()
		cache.erase(oldest)

func _load_pages(index: int) -> Texture2D:
	var entry: Array = sparse_pages[index]
	if entry.size() != 10 or entry[0] != texture_paths[index]:
		return null
	var height := int(entry[3])
	if height <= 0 or height > 1280:
		return null
	var bytes := Marshalls.base64_to_raw(entry[4]).decompress(256 * height * 4, FileAccess.COMPRESSION_DEFLATE)
	if bytes.size() != 256 * height * 4:
		return null
	var sheet := Image.create_from_data(256, height, false, Image.FORMAT_RGBA8, bytes)
	var tex := ImageTexture.create_from_image(sheet)
	tex.set_size_override(Vector2i(entry[1], entry[2]))
	tex.set_meta(&"sparse_sheet", sheet)
	tex.set_meta(&"trim_rect", Vector4i(entry[5], entry[6], entry[7], entry[8]))
	tex.set_meta(&"page_rows", int(entry[9]))
	return tex

func load_texture(index: int) -> Texture2D:
	if index < 0 or index >= costume_names.size():
		return null
	if index < textures.size() and textures[index] != null:
		return textures[index]
	if _texture_cache.has(index):
		_touch(_texture_order, _texture_cache, index, MAX_TEXTURE_CACHE)
		return _texture_cache[index]
	if index < texture_paths.size() and not texture_paths[index].is_empty():
		var loaded: Texture2D = _load_pages(index) if sparse_pages.has(index) else null
		if loaded == null:
			loaded = ResourceLoader.load(texture_paths[index]) as Texture2D
		if loaded != null:
			_texture_cache[index] = loaded
			_touch(_texture_order, _texture_cache, index, MAX_TEXTURE_CACHE)
		return loaded
	return null

func load_sound(index: int) -> AudioStream:
	if index < 0 or index >= sound_names.size():
		return null
	if index < streams.size() and streams[index] != null:
		return streams[index]
	if _stream_cache.has(index):
		_touch(_stream_order, _stream_cache, index, MAX_STREAM_CACHE)
		return _stream_cache[index]
	if index < stream_paths.size() and not stream_paths[index].is_empty():
		var loaded := ResourceLoader.load(stream_paths[index]) as AudioStream
		if loaded != null:
			_stream_cache[index] = loaded
			_touch(_stream_order, _stream_cache, index, MAX_STREAM_CACHE)
		return loaded
	return null

# Lazy metadata entries used by generated actors: keep every costume/sound
# addressable without decoding unused textures or audio streams at startup.
func costume_entries() -> Array:
	var result: Array = []
	for i in costume_names.size():
		var override_tex: Texture2D = textures[i] if i < textures.size() else null
		result.append([override_tex,exact_unedited(center_x[i],i,original_x_display,original_x_bits),exact_unedited(center_y[i],i,original_y_display,original_y_bits),exact_unedited(bitmap_resolution[i],i,original_resolution_display,original_resolution_bits),costume_names[i],bool(vector_format[i])])
	return result

func sound_entries() -> Array:
	var result: Array = []
	for i in sound_names.size():
		var override_stream: AudioStream = streams[i] if i < streams.size() else null
		result.append([sound_names[i], override_stream])
	return result

# Eager compatibility API: resolves every texture/stream as Texture2D/AudioStream.
func costumes() -> Array:
	var result: Array=[]
	for i in costume_names.size():
		result.append([load_texture(i),exact_unedited(center_x[i],i,original_x_display,original_x_bits),exact_unedited(center_y[i],i,original_y_display,original_y_bits),exact_unedited(bitmap_resolution[i],i,original_resolution_display,original_resolution_bits),costume_names[i],bool(vector_format[i])])
	return result

func sounds() -> Array:
	var result: Array=[]
	for i in sound_names.size():
		result.append([sound_names[i],load_sound(i)])
	return result
