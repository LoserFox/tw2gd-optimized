// Each switch has an independent baseline. Only reviewed transformations enter the search.
const baseline = Object.freeze({ numericParameters: false, literalRepeat: false });
const optimized = Object.freeze({ numericParameters: true, literalRepeat: true });

function resolveProfile({ simplify = true, profile }: { simplify?: boolean; profile?: Record<string, boolean> } = {}) {
  if (!profile) return simplify ? optimized : baseline;
  for (const [key, value] of Object.entries(profile)) {
    if (!Object.hasOwn(baseline, key) || typeof value !== 'boolean')
      throw Error('Invalid optimization: ' + key);
  }
  return { ...baseline, ...profile };
}

function candidates() {
  let entries = [{ name: 'baseline', profile: baseline }];
  for (const key of Object.keys(baseline)) {
    entries = entries.concat(
      entries.map(({ name, profile }) => ({
        name: name === 'baseline' ? key : name + '-' + key,
        profile: { ...profile, [key]: true },
      })),
    );
  }
  return entries;
}
export { resolveProfile, candidates };
