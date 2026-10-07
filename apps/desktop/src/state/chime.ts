let audio: AudioContext | null = null

function note(ctx: AudioContext, at: number, seconds: number, hz: number): void {
  const oscillator = ctx.createOscillator()
  const gain = ctx.createGain()
  oscillator.type = 'sine'
  oscillator.frequency.value = hz
  gain.gain.setValueAtTime(0, at)
  gain.gain.linearRampToValueAtTime(0.2, at + 0.015)
  gain.gain.linearRampToValueAtTime(0, at + seconds)
  oscillator.connect(gain)
  gain.connect(ctx.destination)
  oscillator.start(at)
  oscillator.stop(at + seconds)
}

/** A short two-note rising tone, synthesised so there's no audio file to bundle. Never throws. */
export function playNeedsInputChime(): void {
  try {
    audio ??= new AudioContext()
    const ctx = audio
    const play = () => {
      const now = ctx.currentTime
      note(ctx, now, 0.09, 523.25)
      note(ctx, now + 0.11, 0.09, 659.25)
    }
    if (ctx.state === 'suspended') ctx.resume().then(play).catch(() => {})
    else play()
  } catch {
    // No sound is better than a broken sidebar.
  }
}
