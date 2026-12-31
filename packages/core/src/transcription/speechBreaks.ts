/**
 * The live service drops the connection after about 15 seconds of speech without a clear pause. This
 * finds a quiet moment every few seconds, where the stream can be marked as finished and continued.
 */
export class SpeechBreaks {
  private seconds = 0;
  private quietRun = 0;
  private average = 0;

  /**
   * Takes the next piece of 16-bit sound. Says whether to mark a break right after it: in a real `pause`,
   * or, when there was none for too long, in a `gap` between two words.
   */
  push(pcm16: Uint8Array): "pause" | "gap" | null {
    const samples = new Int16Array(pcm16.buffer.slice(pcm16.byteOffset, pcm16.byteOffset + (pcm16.byteLength & ~1)));
    let sum = 0;
    for (const s of samples) sum += s * s;
    const level = Math.sqrt(sum / Math.max(1, samples.length));
    const length = samples.length / 16_000;
    this.seconds += length;
    this.average = this.average ? this.average * 0.96 + level * 0.04 : level;
    this.quietRun = level < Math.max(60, this.average * 0.3) ? this.quietRun + length : 0;

    const pause = this.seconds >= 6 && this.quietRun >= 0.19;
    const gapBetweenWords = this.seconds >= 9 && level < this.average * 0.45;
    if (pause || gapBetweenWords || this.seconds >= 12.5) {
      this.seconds = 0;
      this.quietRun = 0;
      return pause ? "pause" : "gap";
    }
    return null;
  }
}
