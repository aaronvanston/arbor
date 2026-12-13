import type { ProxmoxPeriod, ProxmoxSample } from '../native/types';
import { periods } from './proxmoxCapacity';

const median = (numbers: number[]) => {
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return ((sorted[mid] ?? 0) + (sorted[Math.floor((sorted.length - 1) / 2)] ?? 0)) / 2;
};

// One period ahead using the median pairwise slope of successive blocks' peaks.
// A single build spike must not extrapolate to an indefinitely growing workload.
function nextPeak(blocks: number[][], expected: number) {
  if (blocks.some((b) => b.length < expected * 0.8)) return null;
  const peaks = blocks.map((block) => Math.max(...block));
  const slopes = peaks.flatMap((value, i) => peaks.slice(i + 1).map((later, j) => (later - value) / (j + 1)));
  const slope = median(slopes);
  return Math.max(0, median(peaks.map((value, i) => value + slope * (blocks.length - i))));
}

export function forecast(samples: ProxmoxSample[], period: ProxmoxPeriod, now: number) {
  const count = period === 'week' ? 7 : 6;
  const horizon = periods[period] / count;
  const end = samples[samples.length - 1]?.atMs;
  if (!end || samples.length < count * 5) return null;
  const step = median(samples.slice(1).map((point, i) => point.atMs - (samples[i]?.atMs ?? point.atMs)));
  if (step <= 0 || Math.abs(now - end) > step * 2 + 60_000 || horizon / step < 5) return null;
  const blocks = () => Array.from({ length: count }, (): number[] => []);
  const cpu = blocks();
  const memory = blocks();
  let previous = -Infinity;
  for (const { atMs, usedRam, cpu: load } of samples) {
    if (atMs <= previous) return null;
    previous = atMs;
    const index = count - 1 - Math.floor((end - atMs) / horizon);
    if (load !== null && load >= 0 && load <= 1) cpu[index]?.push(load);
    if (usedRam !== null && usedRam >= 0 && Number.isFinite(usedRam)) memory[index]?.push(usedRam);
  }
  const cpuPeak = nextPeak(cpu, horizon / step);
  const ramPeak = nextPeak(memory, horizon / step);
  if (cpuPeak === null || ramPeak === null) return null;
  return { horizon, cpuPeak: Math.min(1, cpuPeak), ramPeak };
}
