import type { Camera, Recording } from '@/types'

export const recordings: Recording[] = [
  { id: 'mario-walking-cam1', name: 'Camera 1', motionId: 'mario-walking', duration: '0:12', camera: 'CAM 1', origin: 'upload' },
  { id: 'mario-walking-cam2', name: 'Camera 2', motionId: 'mario-walking', duration: '0:12', camera: 'CAM 2', origin: 'upload' },
  { id: 'mario-jumping-cam1', name: 'Camera 1', motionId: 'mario-jumping', duration: '0:08', camera: 'CAM 1', origin: 'upload' },
  { id: 'mario-jumping-cam2', name: 'Camera 2', motionId: 'mario-jumping', duration: '0:08', camera: 'CAM 2', origin: 'upload' },
  { id: 'sprint-cycle-cam1', name: 'Camera 1', motionId: 'sprint-cycle', duration: '0:24', camera: 'CAM 1', origin: 'stream' },
  { id: 'sprint-cycle-cam2', name: 'Camera 2', motionId: 'sprint-cycle', duration: '0:24', camera: 'CAM 2', origin: 'stream' },
  { id: 'serve-cam1', name: 'Camera 1', motionId: 'table-tennis-serve', duration: '0:06', camera: 'CAM 1', origin: 'upload' },
  { id: 'serve-cam2', name: 'Camera 2', motionId: 'table-tennis-serve', duration: '0:06', camera: 'CAM 2', origin: 'upload' },
  { id: 'pocket-drop-cam1', name: 'Camera 1', motionId: 'quarterback-reads', duration: '0:12', camera: 'CAM 1', origin: 'upload' },
  { id: 'pocket-drop-cam2', name: 'Camera 2', motionId: 'quarterback-reads', duration: '0:12', camera: 'CAM 2', origin: 'upload' },
  { id: 'lunge-cam1', name: 'Camera 1', motionId: 'fencing-lunges', duration: '0:08', camera: 'CAM 1', origin: 'upload' },
  { id: 'lunge-cam2', name: 'Camera 2', motionId: 'fencing-lunges', duration: '0:08', camera: 'CAM 2', origin: 'upload' },
  { id: 'shoulder-cam1', name: 'Camera 1', motionId: 'range-of-motion', duration: '0:44', camera: 'CAM 1', origin: 'upload' },
  { id: 'shoulder-cam2', name: 'Camera 2', motionId: 'range-of-motion', duration: '0:44', camera: 'CAM 2', origin: 'upload' },
  { id: 'step-up-cam1', name: 'Camera 1', motionId: 'elevation-tracking', duration: '0:19', camera: 'CAM 1', origin: 'upload' },
  { id: 'step-up-cam2', name: 'Camera 2', motionId: 'elevation-tracking', duration: '0:19', camera: 'CAM 2', origin: 'upload' },
  { id: 'upload-01', name: 'Upload 01', motionId: null, duration: '0:31', camera: 'Upload', origin: 'upload' },
]

export const cameras: Camera[] = [
  { id: 1, label: 'CAM 1', status: 'streaming', resolution: '1920 × 1080', fps: 60 },
  { id: 2, label: 'CAM 2', status: 'streaming', resolution: '1920 × 1080', fps: 60 },
  { id: 3, label: 'CAM 3', status: 'offline', resolution: '1920 × 1080', fps: 60 },
  { id: 4, label: 'CAM 4', status: 'streaming', resolution: '1280 × 720', fps: 30 },
]
