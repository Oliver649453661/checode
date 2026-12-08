import { AudioPlayer, type AudioPlayerStatus } from "app-cheuikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}
