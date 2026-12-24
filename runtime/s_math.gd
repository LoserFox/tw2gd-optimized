extends RefCounted
# sMath: pure, independently testable Scratch arithmetic/coercion semantics.
# Original definitions follow the pinned TurboWarp Cast/JS primitives.
# Native GDS operators are preferred in emitted code when proved equivalent.
# No actor, scene, renderer, clock or RNG state belongs in this class.
# Use round_value and *_deg to make the unusual Scratch rounding and angle
# domains visible. Native Godot math is used where its semantics agree.

const WHITESPACE := [0x00a0,0x1680,0x2000,0x2001,0x2002,0x2003,0x2004,0x2005,
	0x2006,0x2007,0x2008,0x2009,0x200a,0x2028,0x2029,0x202f,0x205f,0x3000,0xfeff]

static func raw_number(value: Variant) -> float:
	if value is float:
		return value
	if value is int:
		return float(value)
	if not value is String:
		return NAN if is_same(value,null) else float(value)
	# Menu inputs and flags are frequently one ASCII digit. Do not trim,
	# allocate or run the general parser for this exact case.
	if value.length() == 1:
		var code: int = value.unicode_at(0)
		if code >= 48 and code <= 57:
			return float(code - 48)
	var text: String = value.strip_edges()
	# JS trim includes the non-ASCII whitespace used by comparison fixtures.
	while not text.is_empty() and WHITESPACE.has(text.unicode_at(0)):
		text = text.substr(1).strip_edges()
	while not text.is_empty() and WHITESPACE.has(text.unicode_at(text.length()-1)):
		text = text.substr(0,text.length()-1).strip_edges()
	if text.is_empty():
		return 0.0
	if text == "Infinity" or text == "+Infinity":
		return INF
	if text == "-Infinity":
		return -INF
	if text.length() > 2 and text[0] == "0":
		var base := {"x":16,"b":2,"o":8}.get(text[1].to_lower(),0) as int
		if base > 0:
			var result := 0.0
			for i in range(2,text.length()):
				var digit := "0123456789abcdef".find(text[i].to_lower())
				if digit < 0 or digit >= base:
					return NAN
				result = result*base + digit
			return result
	return text.to_float() if text.is_valid_float() else NAN

static func number(value: Variant) -> float:
	if value is float:
		return 0.0 if is_nan(value) else value
	if value is int:
		return float(value)
	var converted := raw_number(value)
	return 0.0 if is_nan(converted) else converted

static func truth(value: Variant) -> bool:
	if value is String:
		return value != "" and value != "0" and value.to_lower() != "false"
	if value is float and is_nan(value):
		return false
	return bool(value)

static func text(value: Variant) -> String:
	if value is String:
		return value
	if is_same(value,null):
		return "undefined"
	if value is float:
		if is_nan(value):
			return "NaN"
		if is_inf(value):
			return "Infinity" if value > 0.0 else "-Infinity"
		if absf(value) < 9.0e18 and value == floorf(value):
			return str(int(value))
	return str(value)

static func not_actually_zero(value: Variant) -> bool:
	if not value is String:
		return false
	for c in value:
		if c == "\t" or c in "0123456789":
			return false
	return true

static func compare(a: Variant, b: Variant) -> int:
	var left := raw_number(a)
	var right := raw_number(b)
	if left == 0.0 and not_actually_zero(a):
		left = NAN
	elif right == 0.0 and not_actually_zero(b):
		right = NAN
	if is_nan(left) or is_nan(right):
		var x := text(a).to_lower()
		var y := text(b).to_lower()
		return 0 if x == y else (-1 if x < y else 1)
	return 0 if left == right else (-1 if left < right else 1)

static func round_value(value: float) -> float:
	if value >= -0.5 and value < 0.0:
		return -0.0
	var base := floorf(value)
	return base + 1.0 if value - base >= 0.5 else base

static func is_integer(value: Variant) -> bool:
	if value is String:
		return not value.contains(".")
	if value is bool:
		return true
	var n := number(value)
	return n == floorf(n)

static func mod(left: float, right: float) -> float:
	if right == 0.0 or is_inf(left) or is_nan(left) or is_nan(right):
		return NAN
	var remainder := fmod(left,right)
	return remainder + right if remainder/right < 0.0 else remainder

static func exact_float(bits: String) -> float:
	return bits.hex_decode().decode_double(0)

static func tan_deg(angle: float) -> float:
	var wrapped := fmod(angle, 360.0)
	if wrapped == 90.0 or wrapped == -270.0:
		return INF
	if wrapped == -90.0 or wrapped == 270.0:
		return -INF
	return round_value(tan(PI * wrapped / 180.0) * 1.0e10) / 1.0e10

static func int32(value: Variant) -> float:
	var n := raw_number(value)
	if not is_finite(n) or n == 0.0:
		return 0.0
	var integral := floorf(n) if n > 0.0 else ceilf(n)
	var wrapped := fposmod(integral,4294967296.0)
	return wrapped - 4294967296.0 if wrapped >= 2147483648.0 else wrapped

static func asin_deg(value: float) -> float:
	return NAN if absf(value)>1 else asin(value)*180.0/PI

static func acos_deg(value: float) -> float:
	return NAN if absf(value)>1 else acos(value)*180.0/PI

static func limit_precision(value: float) -> float:
	var rounded:=round_value(value)
	return rounded if absf(value-rounded)<1e-9 else value

static var _sin_a0: float = NAN
static var _sin_v0: float = 0.0
static var _sin_a1: float = NAN
static var _sin_v1: float = 0.0
static var _cos_a0: float = NAN
static var _cos_v0: float = 1.0
static var _cos_a1: float = NAN
static var _cos_v1: float = 1.0

static func sin_deg(value: float) -> float:
	if value != 0.0:
		if value == _sin_a0:
			return _sin_v0
		if value == _sin_a1:
			return _sin_v1
	var v := sin(PI * value / 180.0) * 1.0e10
	var res: float
	if v >= -0.5 and v < 0.0:
		res = -0.0
	else:
		var base := floorf(v)
		res = (base + 1.0 if v - base >= 0.5 else base) / 1.0e10
	if value != 0.0 and is_finite(value):
		_sin_a1 = _sin_a0
		_sin_v1 = _sin_v0
		_sin_a0 = value
		_sin_v0 = res
	return res

static func cos_deg(value: float) -> float:
	if value != 0.0:
		if value == _cos_a0:
			return _cos_v0
		if value == _cos_a1:
			return _cos_v1
	var v := cos(PI * value / 180.0) * 1.0e10
	var res: float
	if v >= -0.5 and v < 0.0:
		res = -0.0
	else:
		var base := floorf(v)
		res = (base + 1.0 if v - base >= 0.5 else base) / 1.0e10
	if value != 0.0 and is_finite(value):
		_cos_a1 = _cos_a0
		_cos_v1 = _cos_v0
		_cos_a0 = value
		_cos_v0 = res
	return res

static func add(a: Variant, b: Variant) -> float:
	if a is float and b is float and not is_nan(a) and not is_nan(b):
		return a + b
	return number(a) + number(b)

static func subtract(a: Variant, b: Variant) -> float:
	if a is float and b is float and not is_nan(a) and not is_nan(b):
		return a - b
	return number(a) - number(b)

static func multiply(a: Variant, b: Variant) -> float:
	if a is float and b is float and not is_nan(a) and not is_nan(b):
		return a * b
	return number(a) * number(b)

static func divide(a: Variant, b: Variant) -> float:
	if a is float and b is float and not is_nan(a) and not is_nan(b):
		return a / b
	return number(a) / number(b)

static func equal(a: Variant, b: Variant) -> bool:
	if a is float and b is float and not is_nan(a) and not is_nan(b):
		return a == b
	if a is String and b is String and a == b:
		return true
	if a is String and a == "" and b is float and is_finite(b):
		return false
	if b is String and b == "" and a is float and is_finite(a):
		return false
	return compare(a, b) == 0

static func less(a: Variant, b: Variant) -> bool:
	if a is float and b is float and not is_nan(a) and not is_nan(b):
		return a < b
	return compare(a, b) < 0

static func greater(a: Variant, b: Variant) -> bool:
	if a is float and b is float and not is_nan(a) and not is_nan(b):
		return a > b
	return compare(a, b) > 0

static func compatible_operator(op: String, a: Variant, b: Variant) -> Variant:
	match op:
		"add": return add(a,b)
		"subtract": return subtract(a,b)
		"multiply": return multiply(a,b)
		"divide": return divide(a,b)
		"equal": return equal(a,b)
		"less": return less(a,b)
		"greater": return greater(a,b)
	return null

static func native_candidate(op: String,a: Variant,b: Variant) -> Array:
	# Avoid attempting invalid operand combinations or integer zero division
	# in GDScript. These are rejected candidates, not exceptions in the game.
	var arithmetic:=op in ["add","subtract","multiply","divide"]
	var numeric: bool=(a is float or a is int) and (b is float or b is int)
	var strings: bool=a is String and b is String
	var booleans: bool=a is bool and b is bool and op=="equal"
	if not numeric and not (strings and (not arithmetic or op=="add")) and not booleans:
		return [false,null]
	if op=="divide" and a is int and b is int and b==0:
		return [false,null]
	match op:
		"add": return [true,a+b]
		"subtract": return [true,a-b]
		"multiply": return [true,a*b]
		"divide": return [true,a/b]
		"equal": return [true,a==b]
		"less": return [true,a<b]
		"greater": return [true,a>b]
	return [false,null]

static func equivalent_result(expected: Variant, candidate: Variant) -> bool:
	if typeof(expected)!=typeof(candidate):return false
	if expected is float:
		if is_nan(expected):return is_nan(candidate)
		if expected==0.0 and candidate==0.0:return is_same(1.0/expected,1.0/candidate)
	return is_same(expected,candidate)

static func native_operator(op: String,a: Variant,b: Variant) -> Variant:
	if a is float and b is float and not is_nan(a) and not is_nan(b):
		match op:
			"add": return a+b
			"subtract": return a-b
			"multiply": return a*b
			"divide": return a/b
			"equal": return a==b
			"less": return a<b
			"greater": return a>b
	return compatible_operator(op,a,b)
