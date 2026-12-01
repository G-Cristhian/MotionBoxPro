from django.urls import path

from . import views

urlpatterns = [
    path("motions/", views.MotionListCreateView.as_view(), name="motion_list"),
    path("sync-sound/", views.SyncSoundView.as_view(), name="sync_sound"),
    path("motions/<uuid:uuid>/", views.MotionDetailView.as_view(), name="motion_detail"),
    path("motions/<uuid:motion_uuid>/recordings/", views.MotionRecordingsView.as_view(), name="motion_recordings"),
    path("motions/<uuid:motion_uuid>/recordings/move/", views.MotionRecordingsMoveView.as_view(), name="motion_recordings_move"),
    path("motions/<uuid:motion_uuid>/camera-order/", views.MotionCameraOrderView.as_view(), name="motion_camera_order"),
    path("motions/<uuid:motion_uuid>/performer/", views.MotionPerformerView.as_view(), name="motion_performer"),
    path("motions/<uuid:motion_uuid>/calibrations/", views.MotionCalibrationsView.as_view(), name="motion_calibrations"),
    path("motions/<uuid:motion_uuid>/compare/", views.MotionCompareView.as_view(), name="motion_compare"),
    path("motions/<uuid:motion_uuid>/projects/", views.MotionProjectCreateView.as_view(), name="motion_project_add"),
    path(
        "motions/<uuid:motion_uuid>/projects/<uuid:project_uuid>/",
        views.MotionProjectRemoveView.as_view(),
        name="motion_project_remove",
    ),
    path("motions/<uuid:motion_uuid>/versions/", views.StartRenderingView.as_view(), name="motion_version_start"),
    path("motions/<uuid:motion_uuid>/check/", views.MotionCheckVideosView.as_view(), name="motion_check_videos"),
    path(
        "motions/<uuid:motion_uuid>/versions/<int:number>/",
        views.MotionVersionDetailView.as_view(),
        name="motion_version_detail",
    ),
    path(
        "motions/<uuid:motion_uuid>/versions/<int:number>/bvh/",
        views.MotionVersionBvhView.as_view(),
        name="motion_version_bvh",
    ),
    path(
        "motions/<uuid:motion_uuid>/versions/<int:number>/cancel/",
        views.MotionVersionCancelView.as_view(),
        name="motion_version_cancel",
    ),
    path(
        "motions/<uuid:motion_uuid>/versions/<int:number>/log/",
        views.MotionVersionLogView.as_view(),
        name="motion_version_log",
    ),
    path(
        "motions/<uuid:motion_uuid>/versions/<int:number>/results/",
        views.MotionVersionResultsView.as_view(),
        name="motion_version_results",
    ),
    path(
        "motions/<uuid:motion_uuid>/versions/<int:number>/points2d/",
        views.MotionVersionPoints2dView.as_view(),
        name="motion_version_points2d",
    ),
    path(
        "motions/<uuid:motion_uuid>/versions/<int:number>/quality/",
        views.MotionVersionQualityView.as_view(),
        name="motion_version_quality",
    ),
    path(
        "motions/<uuid:motion_uuid>/versions/<int:number>/export/<str:file_format>/",
        views.MotionVersionExportView.as_view(),
        name="motion_version_export",
    ),
]
