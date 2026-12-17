import type { AudioLevels } from "@voicelog/core";

/**
 * Zero-re-render pub/sub store for 10Hz microphone & system audio levels.
 * WaveformCanvas reads directly inside its animation frame so App.tsx NEVER re-renders 10x/sec.
 */
let currentLevels: AudioLevels = { me: 0, others: 0 };

export function publishAudioLevels(levels: AudioLevels): void {
  currentLevels = levels;
}

export function getAudioLevels(): AudioLevels {
  return currentLevels;
}
