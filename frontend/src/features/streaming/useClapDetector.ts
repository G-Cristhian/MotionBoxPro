import { useEffect, useRef, useState } from 'react'

interface ClapDetectorOptions {
  enabled: boolean
  onClap: () => void
  landmarks2D?: Array<{ x: number; y: number; z?: number; visibility?: number }> | null
  audioSensitivity?: number // 0.1 to 1.0 (default 0.6)
}

export function useClapDetector({
  enabled,
  onClap,
  landmarks2D,
  audioSensitivity = 0.6,
}: ClapDetectorOptions) {
  const [audioArmed, setAudioArmed] = useState(false)
  const [audioLevel, setAudioLevel] = useState(0)
  const [lastClapTime, setLastClapTime] = useState<number | null>(null)

  const audioCtxRef = useRef<AudioContext | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const animFrameRef = useRef<number | null>(null)

  const lastAudioSpikeTimeRef = useRef<number>(0)
  const lastVisualClapTimeRef = useRef<number>(0)
  const lastWristDistRef = useRef<number | null>(null)
  const lastTriggerTimeRef = useRef<number>(0)
  const audioArmedRef = useRef<boolean>(false)
  const landmarks2DRef = useRef(landmarks2D)
  const onClapRef = useRef(onClap)

  landmarks2DRef.current = landmarks2D
  onClapRef.current = onClap

  // 1. Audio Transient Clap Detection (Web Audio API)
  useEffect(() => {
    if (!enabled) {
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {})
        audioCtxRef.current = null
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
        streamRef.current = null
      }
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current)
        animFrameRef.current = null
      }
      audioArmedRef.current = false
      setAudioArmed(false)
      setAudioLevel(0)
      return
    }

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      audioArmedRef.current = false
      setAudioArmed(false)
      setAudioLevel(0)
      return
    }

    let isMounted = true

    navigator.mediaDevices
      .getUserMedia({ audio: true, video: false })
      .then((stream) => {
        if (!isMounted) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }

        streamRef.current = stream
        const AudioContextClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
        const ctx = new AudioContextClass()
        audioCtxRef.current = ctx

        const source = ctx.createMediaStreamSource(stream)
        const filter = ctx.createBiquadFilter()
        filter.type = 'bandpass'
        filter.frequency.value = 2400 // Clap resonance center
        filter.Q.value = 1.6

        const analyser = ctx.createAnalyser()
        analyser.fftSize = 256
        analyser.smoothingTimeConstant = 0.1

        source.connect(filter)
        filter.connect(analyser)

        audioArmedRef.current = true
        setAudioArmed(true)

        const buffer = new Uint8Array(analyser.frequencyBinCount)
        let prevEnergy = 0

        const analyzeAudio = () => {
          if (!isMounted) return
          analyser.getByteFrequencyData(buffer)

          let sum = 0
          for (let i = 0; i < buffer.length; i++) {
            sum += buffer[i]
          }
          const energy = sum / buffer.length
          setAudioLevel(Math.min(100, Math.round((energy / 128) * 100)))

          // Transient detection: steep rise in band energy
          const delta = energy - prevEnergy
          const threshold = 35 * (1.1 - audioSensitivity)

          if (delta > threshold && energy > 40) {
            const now = performance.now()
            lastAudioSpikeTimeRef.current = now
            checkHybridTrigger(now)
          }

          prevEnergy = energy * 0.8
          animFrameRef.current = requestAnimationFrame(analyzeAudio)
        }

        animFrameRef.current = requestAnimationFrame(analyzeAudio)
      })
      .catch(() => {
        audioArmedRef.current = false
        setAudioArmed(false)
      })

    return () => {
      isMounted = false
      audioArmedRef.current = false
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current)
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
        streamRef.current = null
      }
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {})
        audioCtxRef.current = null
      }
    }
  }, [enabled, audioSensitivity])

  // 2. Visual Wrist Collision Detection
  useEffect(() => {
    if (!enabled || !landmarks2D || landmarks2D.length < 17) return

    // MediaPipe landmark indices: 15 = LEFT_WRIST, 16 = RIGHT_WRIST
    const lw = landmarks2D[15]
    const rw = landmarks2D[16]

    if (
      !lw ||
      !rw ||
      (lw.visibility !== undefined && lw.visibility < 0.5) ||
      (rw.visibility !== undefined && rw.visibility < 0.5)
    ) {
      lastWristDistRef.current = null
      return
    }

    const dx = lw.x - rw.x
    const dy = lw.y - rw.y
    const dist = Math.sqrt(dx * dx + dy * dy)
    const now = performance.now()

    if (lastWristDistRef.current !== null) {
      const approachSpeed = lastWristDistRef.current - dist
      // Rapid inward motion culminating in wrists very close together
      if (dist < 0.09 && approachSpeed > 0.04) {
        lastVisualClapTimeRef.current = now
        checkHybridTrigger(now)
      }
    }

    lastWristDistRef.current = dist
  }, [enabled, landmarks2D])

  // 3. Hybrid Verification
  const checkHybridTrigger = (now: number) => {
    if (now - lastTriggerTimeRef.current < 2500) {
      return // Cooldown to avoid duplicate triggers
    }

    const audioSpikeAge = now - lastAudioSpikeTimeRef.current
    const visualClapAge = now - lastVisualClapTimeRef.current

    // Trigger if both audio transient and visual wrist collision occur within 200ms
    const isHybridMatch = audioSpikeAge < 200 && visualClapAge < 200

    // Or fallback to audio-only if no visual landmarks present, or visual-only if no mic permission
    const isAudioArmed = audioArmedRef.current
    const hasVisual = Boolean(landmarks2DRef.current && landmarks2DRef.current.length > 0)
    const isAudioOnlyValid = isAudioArmed && audioSpikeAge < 100 && !hasVisual
    const isVisualOnlyValid = !isAudioArmed && visualClapAge < 100

    if (isHybridMatch || isAudioOnlyValid || isVisualOnlyValid) {
      lastTriggerTimeRef.current = now
      setLastClapTime(now)
      onClapRef.current()
    }
  }

  return {
    audioArmed,
    audioLevel,
    lastClapTime,
  }
}
