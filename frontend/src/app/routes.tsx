import { createBrowserRouter, Navigate } from 'react-router-dom'
import { AppShell } from './AppShell'
import { CrashScreen } from './CrashScreen'
import { RequireAuth } from '@/app/RequireAuth'
import { LandingPage } from '@/features/landing/LandingPage'
import { ForgotPasswordPage, LoginPage, RegisterPage, ResetPasswordPage } from '@/features/auth/AuthPages'
import { MotionPage } from '@/features/motions/MotionPage'
import { MotionsPage } from '@/features/motions/MotionsPage'
import { TakeResultsPage } from '@/features/results/TakeResultsPage'
import { RecordingsPage } from '@/features/library/RecordingsPage'
import { RecordingPage } from '@/features/recordings/RecordingPage'
import { StreamingPage } from '@/features/streaming/StreamingPage'
import { SettingsPage } from '@/features/settings/SettingsPage'
import { ProfilePage } from '@/features/profile/ProfilePage'
import { MobileCameraPage } from '@/features/streaming/MobileCameraPage'
import { SyncSoundPage } from '@/features/motions/SyncSoundPage'
import { NotFoundPage } from '@/features/home/NotFoundPage'
import { HomePage } from '@/features/home/HomePage'

const standaloneCrash = <CrashScreen standalone />

export const router = createBrowserRouter([
  // Public
  { path: '/', element: <LandingPage />, errorElement: standaloneCrash },
  { path: '/login', element: <LoginPage />, errorElement: standaloneCrash },
  { path: '/register', element: <RegisterPage />, errorElement: standaloneCrash },
  { path: '/forgot-password', element: <ForgotPasswordPage />, errorElement: standaloneCrash },
  { path: '/reset-password/:uid/:token', element: <ResetPasswordPage />, errorElement: standaloneCrash },
  { path: '/stream/cam', element: <MobileCameraPage />, errorElement: standaloneCrash },
  // the sync sound for a phone that is not signed in (issue #259)
  { path: '/sync-sound', element: <SyncSoundPage />, errorElement: standaloneCrash },
  {
    // Everything below needs a logged-in user
    element: (
      <RequireAuth>
        <AppShell />
      </RequireAuth>
    ),
    // The shell itself crashed, so there's no top nav to keep
    errorElement: standaloneCrash,
    children: [
      {
        // A page crash stays inside the shell and keeps the top nav
        errorElement: <CrashScreen />,
        children: [
          // the overview: quick actions, renders in progress, recent motions, projects and recordings
          { path: 'home', element: <HomePage /> },
          // projects live inside Motions (MotionsPage): the list is the Motions page, a project is it with one picked
          { path: 'projects', element: <Navigate to="/motions" replace /> },
          { path: 'projects/:projectId', element: <MotionsPage /> },
          { path: 'motions', element: <MotionsPage /> },
          { path: 'motions/:motionId', element: <MotionPage /> },
          // one take's results view: skeleton, cameras and per-joint quality (docs/specs/take-results/SPEC.md)
          { path: 'motions/:motionId/versions/:number/results', element: <TakeResultsPage /> },
          { path: 'recordings', element: <RecordingsPage /> },
          // recording from the browser isn't built yet: the old timer-only page sends people to the list,
          // where recordings are uploaded
          { path: 'recordings/new', element: <Navigate to="/recordings" replace /> },
          { path: 'recordings/:recordingId', element: <RecordingPage /> },
          { path: 'streaming', element: <StreamingPage /> },
          // drop a character and watch a take move it (docs/specs/rig-playground/SPEC.md); loaded on demand,
          // since its 3D loaders are only needed here
          {
            path: 'playground',
            hydrateFallbackElement: <p className="page-sub" role="status">Loading the playground…</p>,
            lazy: async () => ({ Component: (await import('@/features/playground/PlaygroundPage')).PlaygroundPage }),
          },
          { path: 'record', element: <Navigate to="/recordings" replace /> },
          { path: 'settings', element: <SettingsPage /> },
          { path: 'settings/:section', element: <SettingsPage /> },
          { path: 'profile', element: <ProfilePage /> },
        ],
      },
    ],
  },
  { path: '*', element: <NotFoundPage />, errorElement: standaloneCrash },
])
