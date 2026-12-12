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
export function inspectWaveform(
  reference: Float32Array,
  probe: Float32Array,
  near: number,
  sampleRate: number,
):
  | { match?: { at: number; quality: number }; mismatch?: true; silent?: true }
  | undefined {
  if (!probe.length) return;
  let mean = 0,
    power = 0;
  for (const value of probe) mean += value;
  mean /= probe.length;
  const centered = Float32Array.from(probe, (value) => value - mean);
  for (const value of centered) power += value * value;
  if (power < 0.00002) return { silent: true };
  const begin = Math.max(0, Math.floor((near - 0.9) * sampleRate));
  const end = Math.min(
    reference.length - probe.length,
    Math.ceil((near + 0.9) * sampleRate),
  );
  if (end < begin) return;
  const scores = new Float32Array(end - begin + 1);
  let sum = 0,
    squared = 0,
    best = -1,
    at = -1;
  for (let j = 0; j < centered.length; j++) {
    const value = reference[begin + j];
    sum += value;
    squared += value * value;
  }
  // Search every phase. Rolling normalization avoids recalculating reference
  // energy/mean for each window, keeping this bounded search inexpensive.
  for (let index = begin; index <= end; index++) {
    if (index > begin) {
      const old = reference[index - 1],
        next = reference[index + centered.length - 1];
      sum += next - old;
      const nextPower = next * next,
        oldPower = old * old;
      squared += nextPower - oldPower;
    }
    let dot = 0;
    for (let j = 0; j < centered.length; j++)
      dot += centered[j] * reference[index + j];
    const meanPower = (sum * sum) / probe.length;
    const quality =
      dot / Math.sqrt(power * Math.max(1e-12, squared - meanPower));
    scores[index - begin] = quality;
    if (quality > best) {
      best = quality;
      at = index;
    }
  }
  if (best < 0.82) return { mismatch: true };
  const neighborhood = Math.max(2, Math.ceil(sampleRate * 0.0015));
  for (let i = 0; i < scores.length; i++) {
    if (Math.abs(begin + i - at) <= neighborhood) continue;
    const quality = scores[i];
    if (
      quality >= best - 0.02 &&
      quality >= 0.82 &&
      quality >= (scores[i - 1] ?? -Infinity) &&
      quality >= (scores[i + 1] ?? -Infinity)
    )
      return;
  }
  return { match: { at, quality: Math.min(1, best) } };
}

export function matchWaveform(
  reference: Float32Array,
  probe: Float32Array,
  near: number,
  sampleRate: number,
) {
  return inspectWaveform(reference, probe, near, sampleRate)?.match;
}
