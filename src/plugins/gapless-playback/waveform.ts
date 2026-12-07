export function downsample(data: Float32Array, stride: number) {
  const result = new Float32Array(Math.floor(data.length / stride));
  for (let i = 0; i < result.length; i++) {
    let sum = 0;
    const start = i * stride;
    for (let j = 0; j < stride; j++) sum += data[start + j];
    result[i] = sum / stride;
  }
  return result;
}

// Correlate actual audio rather than assuming two media clocks agree after a
// seek. A low-energy or ambiguous window cannot authorize a handoff.
export function matchWaveform(
  reference: Float32Array,
  probe: Float32Array,
  near: number,
  sampleRate: number,
) {
  if (!probe.length) return;
  let mean = 0,
    power = 0;
  for (const value of probe) mean += value;
  mean /= probe.length;
  const centered = Float32Array.from(probe, (value) => value - mean);
  for (const value of centered) power += value * value;
  if (power < 0.00002) return;
  const begin = Math.max(0, Math.floor((near - 0.9) * sampleRate));
  const end = Math.min(
    reference.length - probe.length,
    Math.ceil((near + 0.9) * sampleRate),
  );
  let best = -1,
    at = -1;
  const score = (index: number) => {
    let sum = 0,
      squared = 0,
      dot = 0;
    for (let j = 0; j < centered.length; j++) {
      const value = reference[index + j];
      sum += value;
      squared += value * value;
      dot += centered[j] * value;
    }
    const meanPower = (sum * sum) / probe.length;
    const quality =
      dot / Math.sqrt(power * Math.max(1e-12, squared - meanPower));
    if (quality > best) {
      best = quality;
      at = index;
    }
  };
  for (let index = begin; index <= end; index += 3) score(index);
  if (at < 0) return;
  const coarse = at;
  for (
    let index = Math.max(begin, coarse - 2);
    index <= Math.min(end, coarse + 2);
    index++
  )
    score(index);
  if (best >= 0.82) return { at, quality: best };
  return undefined;
}
