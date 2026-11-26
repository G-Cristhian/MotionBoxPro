import type { Camera } from '@/types'

export const cameras: Camera[] = [
  { id: 1, label: 'CAM 1', status: 'streaming', resolution: '1920 × 1080', fps: 60 },
  { id: 2, label: 'CAM 2', status: 'streaming', resolution: '1920 × 1080', fps: 60 },
  { id: 3, label: 'CAM 3', status: 'offline', resolution: '1920 × 1080', fps: 60 },
  { id: 4, label: 'CAM 4', status: 'streaming', resolution: '1280 × 720', fps: 30 },
]
