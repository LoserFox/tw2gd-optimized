// Same arithmetic recurrence as the Godot probe, microseconds per 1M iterations.
function iterate(n) {
  let value = 0.123;
  for (let i = 0; i < n; i++) value = value * 0.999999 + 0.000001;
  return value;
}
iterate(1e6);
for (let i = 0; i < 5; i++) {
  const start = performance.now();
  const value = iterate(1e6);
  console.log((performance.now() - start) * 1000, value);
}
