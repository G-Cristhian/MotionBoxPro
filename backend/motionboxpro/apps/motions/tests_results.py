"""
The results endpoint the website's take results view reads (docs/specs/take-results/SPEC.md done checks 2, 3 and 10):
GET /api/v1/motions/<uuid>/versions/<n>/results/; and the per-frame quality file kept beside
each version (done checks 13, 15 and 16): GET .../versions/<n>/quality/.

Run from backend/: python manage.py test motionboxpro.apps.motions (kept apart from tests.py, which main grew separately)
"""
import io
import json
import tempfile
from pathlib import Path

from django.test import TestCase
from rest_framework.test import APIClient

from mocap_pipeline.io import save_rig
from mocap_pipeline.schemas import CameraRig
from mocap_pipeline.stage2_reconstruct.calibrate import initial_intrinsics
from motionboxpro.apps.accounts.models import User
from motionboxpro.apps.recordings.models import Recording
from tests.synthetic_scene import look_at_camera

from .models import Motion, MotionRecording, MotionVersion


def calibration(errors, is_metric=True):
    """A calibration.json for three cameras around the origin, as the pipeline saves it."""
    K = initial_intrinsics(1920, 1080, 65.0)
    cams = [look_at_camera(f"cam{i}", position, (0, 0.9, 0), K)
            for i, position in enumerate([(0, 1.4, 3), (3, 1.4, 0), (-3, 1.4, 0)])]
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "calibration.json"
        save_rig(CameraRig(cameras=cams, reprojection_error_px=errors, is_metric=is_metric), str(path))
        return json.loads(path.read_text())


class ResultsEndpointTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(email="owner@example.com", password="pw")
        self.other = User.objects.create_user(email="other@example.com", password="pw")
        self.motion = Motion.objects.create(owner=self.user, name="Walk")
        for slot, name in enumerate(["Front phone", "Left phone", "Right phone"]):
            recording = Recording.objects.create(owner=self.user, name=name, video=f"v{slot}.mp4",
                                                 width=1920, height=1080, fps=30.0)
            MotionRecording.objects.create(motion=self.motion, recording=recording, camera_slot=slot)
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def version(self, number=1, **fields):
        return MotionVersion.objects.create(motion=self.motion, number=number, **fields)

    def results(self, number=1, client=None):
        return (client or self.client).get(f"/api/v1/motions/{self.motion.uuid}/versions/{number}/results/")

    def test_a_done_version_lists_its_cameras_with_names_positions_and_calibration(self):
        self.version(status="done", fps=30.0, frame_count=301, duration_s=10.0,
                     calibration=calibration({"cam0": 1.2, "cam1": 4.8, "cam2": 0.9}))
        body = self.results().json()
        self.assertEqual(body["status"], "done")
        self.assertEqual(body["frame_count"], 301)
        self.assertIsNone(body["cameras_problem"])
        self.assertEqual([c["label"] for c in body["cameras"]],
                         ["Camera 1 · Front phone", "Camera 2 · Left phone", "Camera 3 · Right phone"])
        self.assertAlmostEqual(body["cameras"][1]["position"][0], 3.0, places=6)
        self.assertEqual([c["calibration_ok"] for c in body["cameras"]], [True, False, True])
        self.assertEqual(body["calibration_good_px"], 3.0)

    def test_the_table_of_skeleton_joints_to_measured_joints_comes_with_it(self):
        self.version(status="done", calibration=calibration({}))
        sources = self.results().json()["rig_sources"]
        self.assertEqual(sources["LeftKnee"], ["LEFT_KNEE"])
        # since the rotations change (PR #225) the head is its own joint, made from the ears
        self.assertEqual(sorted(sources["Head"]), ["LEFT_EAR", "RIGHT_EAR"])

    def test_queued_running_and_failed_versions_answer_with_their_status(self):
        self.version(1, status="queued")
        self.version(2, status="running", stage="triangulating")
        self.version(3, status="failed", error="Too few cameras.")
        self.assertEqual(self.results(1).json()["status"], "queued")
        running = self.results(2).json()
        self.assertEqual((running["status"], running["stage"], running["stage_label"]),
                         ("running", "triangulating", "Triangulating"))
        failed = self.results(3)
        self.assertEqual(failed.status_code, 200)
        self.assertEqual(failed.json()["error"], "Too few cameras.")
        self.assertIsNone(failed.json()["cameras"])

    def test_a_calibration_not_in_metres_or_missing_gives_no_cameras_and_a_reason(self):
        self.version(1, status="done", calibration=calibration({"cam0": 1.0}, is_metric=False))
        self.version(2, status="done", calibration=None)
        for number in (1, 2):
            body = self.results(number).json()
            self.assertIsNone(body["cameras"])
            self.assertTrue(body["cameras_problem"])

    def test_when_the_cameras_changed_since_the_render_labels_fall_back_to_numbers(self):
        self.version(status="done", calibration=calibration({}))
        MotionRecording.objects.filter(motion=self.motion, camera_slot=2).delete()
        labels = [c["label"] for c in self.results().json()["cameras"]]
        self.assertEqual(labels, ["Camera 1", "Camera 2", "Camera 3"])

    def test_a_manual_edit_shows_the_cameras_of_the_version_it_was_edited_from(self):
        parent = self.version(1, status="done", calibration=calibration({"cam0": 1.0}))
        self.version(2, status="done", source="manual", parent=parent, calibration=None)
        body = self.results(2).json()
        self.assertIsNone(body["cameras_problem"])
        self.assertEqual(len(body["cameras"]), 3)

    def test_the_field_of_view_comes_from_the_calibration_not_the_stored_video_size(self):
        """
        Calibration never refines the lens (calibrate.py, only_extrinsics=True), so its principal
        point gives the decoded frame size. The recordings' stored sizes can disagree (a deleted
        recording shifts them; rotated phone video may report the unrotated size), so they are not used.
        """
        self.version(status="done", calibration=calibration({}))
        Recording.objects.filter(owner=self.user).update(width=1080, height=1920)
        for camera in self.results().json()["cameras"]:
            self.assertAlmostEqual(camera["hfov_deg"], 65.0, places=3)
            self.assertAlmostEqual(camera["aspect"], 16 / 9, places=6)

    def test_a_version_without_a_quality_file_says_so_with_a_reason(self):
        self.version(status="done", calibration=calibration({}))
        body = self.results().json()
        self.assertIs(body["has_quality"], False)
        self.assertIn("before", body["quality_reason"])
        self.assertIsNone(body["quality_summary"])

    def test_the_at_a_glance_numbers_come_from_metrics_without_the_rest(self):
        metrics = {
            "calibrate": {"reprojection_error_px": {"IMG_1": 7.3, "IMG_2": 10.3}},
            "triangulate": {"mean_reprojection_px": 5.07},
            "rig": {"bone_lengths": {"mean_std_m": 0.0359}},
            "pose_final": {"missing_fraction": 0.0647},
            "scale": {"upright_frames": 177},
            "timing": {"total_s": 380.9},
            "run": {"video_paths": ["/srv/media/recordings/secret/IMG_1.mov"]},
        }
        self.version(status="done", calibration=calibration({}), metrics=metrics)
        body = self.results().json()
        glance = body["glance"]
        self.assertEqual(glance["calibration_worst_px"], 10.3)
        self.assertEqual(glance["triangulation_mean_px"], 5.07)
        self.assertAlmostEqual(glance["bone_spread_mm"], 35.9)
        self.assertAlmostEqual(glance["missing_percent"], 6.47)
        self.assertEqual(glance["upright_frames"], 177)
        self.assertEqual(glance["total_s"], 380.9)
        # only the numbers reach the page: nothing else from the metrics, so no server folder names
        self.assertNotIn("/srv/", json.dumps(body))

    def test_at_a_glance_is_empty_where_the_run_recorded_nothing(self):
        self.version(status="done", calibration=calibration({}), metrics={"triangulate": {"mean_reprojection_px": "x"}})
        self.version(number=2, status="done", calibration=calibration({}))
        self.version(number=3, status="running")
        self.assertEqual(set(self.results().json()["glance"].values()), {None})
        self.assertIsNone(self.results(2).json()["glance"])
        self.assertIsNone(self.results(3).json()["glance"])

    # issue #191: since #188 a render whose calibration is over the limit is kept, not failed, and the page must say so
    def warning(self, number=1):
        return self.results(number).json()["calibration_warning"]

    def test_a_render_with_a_calibration_over_the_limit_tells_the_user_its_animation_may_be_inaccurate(self):
        self.version(status="done", calibration=calibration({}),
                     metrics={"calibrate": {"over_max_error": True, "max_error_px": 10.0,
                                            "reprojection_error_px": {"cam0": 11.0, "cam1": 15.5, "cam2": 13.0},
                                            "camera_types": {"cam0": "iphone", "cam1": "iphone", "cam2": "iphone"}}})
        warning = self.warning()
        self.assertEqual(warning["kind"], "mean")
        self.assertAlmostEqual(warning["mean_px"], 13.1667, places=3)
        self.assertEqual((warning["worst_px"], warning["worst_camera"]), (15.5, "Camera 2 · Left phone"))
        self.assertEqual((warning["limit_px"], warning["reused"], warning["fov_used"]), (10.0, False, False))

    def test_one_camera_over_the_limit_warns_though_the_average_is_within_it(self):
        # Gianni, 2026-11-29 ("3 a"): cameras at 1, 1 and 27 px average 9.7, under the pipeline's limit
        self.version(status="done", calibration=calibration({}),
                     metrics={"calibrate": {"over_max_error": False,
                                            "reprojection_error_px": {"cam0": 1.0, "cam1": 1.0, "cam2": 27.0}}})
        warning = self.warning()
        self.assertEqual((warning["kind"], warning["worst_camera"], warning["worst_px"]),
                         ("camera", "Camera 3 · Right phone", 27.0))

    def test_the_worst_camera_is_named_by_its_slot_whatever_order_the_errors_are_stored_in(self):
        # PostgreSQL's jsonb sorts an object's keys (by length, then bytes); the calibration lists cameras by slot
        self.version(status="done", calibration=calibration({}),
                     metrics={"calibrate": {"over_max_error": False,
                                            "reprojection_error_px": {"cam2": 1.0, "cam0": 1.0, "cam1": 27.0}}})
        self.assertEqual(self.warning()["worst_camera"], "Camera 2 · Left phone")

    def test_a_normal_render_or_one_whose_calibration_quality_is_unknown_has_no_warning(self):
        self.version(1, status="done", calibration=calibration({}),
                     metrics={"calibrate": {"over_max_error": False, "reprojection_error_px": {"cam0": 2.0}}})
        # a reused calibration file without saved errors: the pipeline records null, unknown
        self.version(2, status="done", calibration=calibration({}),
                     metrics={"calibrate": {"over_max_error": None, "reprojection_error_px": {}}})
        self.version(3, status="done", calibration=calibration({}))
        self.version(4, status="failed", metrics={"calibrate": {"over_max_error": True}})
        for number in (1, 2, 3, 4):
            self.assertIsNone(self.warning(number), number)

    def test_an_over_limit_flag_without_usable_numbers_still_warns_and_a_manual_edit_keeps_its_parents_warning(self):
        # the pipeline writes null for a camera error that was not a number (metrics._clean)
        parent = self.version(1, status="done", calibration=calibration({"cam0": 1.0}),
                              metrics={"calibrate": {"over_max_error": True,
                                                     "reprojection_error_px": {"cam0": 3.0, "cam1": None}}})
        self.version(2, status="done", source="manual", parent=parent, calibration=None)
        self.version(3, status="done", calibration=calibration({}),
                     metrics={"calibrate": {"over_max_error": True, "reprojection_error_px": {}}})
        for number in (1, 2, 3):
            warning = self.warning(number)
            self.assertEqual((warning["kind"], warning["mean_px"], warning["worst_px"]), ("mean", None, None), number)

    def test_a_reused_calibration_and_a_camera_without_lens_data_are_said(self):
        self.version(status="done", calibration=calibration({}),
                     settings={"calibration_from": "abc", "calibration_from_label": '"Walk" version 2'},
                     metrics={"calibrate": {"over_max_error": True, "reprojection_error_px": {"cam0": 12.0},
                                            "camera_types": {"cam0": "webcam"}}})
        warning = self.warning()
        self.assertEqual((warning["reused"], warning["fov_used"]), (True, True))

    def test_the_limit_the_render_was_judged_by_is_shown_and_older_renders_show_todays(self):
        self.version(1, status="done", calibration=calibration({}),
                     metrics={"calibrate": {"over_max_error": True, "max_error_px": 15.0,
                                            "reprojection_error_px": {"cam0": 16.0}}})
        self.version(2, status="done", calibration=calibration({}),
                     metrics={"calibrate": {"over_max_error": True, "reprojection_error_px": {"cam0": 12.0}}})
        self.assertEqual(self.warning(1)["limit_px"], 15.0)
        self.assertEqual(self.warning(2)["limit_px"], 10.0)

    def test_without_readable_run_metrics_the_calibrations_own_errors_still_warn(self):
        # a metrics file that could not be read leaves metrics empty (rendering._keep_metrics)
        self.version(status="done", calibration=calibration({"cam0": 14.0, "cam1": 12.0, "cam2": 13.0}))
        warning = self.warning()
        self.assertEqual((warning["kind"], warning["mean_px"]), ("mean", 13.0))

    def test_the_colour_cut_offs_come_from_the_pipeline_config(self):
        self.version(status="done", calibration=calibration({}))
        self.assertEqual(self.results().json()["thresholds_px"], {"good": 3.0, "bad": 10.0})

    def test_someone_elses_motion_or_an_unknown_version_is_not_found(self):
        self.version(status="done", calibration=calibration({}))
        stranger = APIClient()
        stranger.force_authenticate(self.other)
        self.assertEqual(self.results(client=stranger).status_code, 404)
        self.assertEqual(self.results(9).status_code, 404)

    def test_logged_out_is_refused(self):
        self.version(status="done", calibration=calibration({}))
        self.assertIn(self.results(client=APIClient()).status_code, (401, 403))


# ---- the per-frame quality file (docs/specs/take-results/PLAN.md 1.1 to 1.5) -------------------------------

import gzip
import shutil
from unittest import mock

from django.core.files.storage import default_storage
from django.test import override_settings

from . import quality_files, rendering

QUALITY_SMALL = Path(__file__).resolve().parents[3] / "tests" / "data" / "quality_small.json"


def render_folder(folder: Path, frames: int = 8, quality: dict | None | str = "small", metrics: dict | None = None):
    """What the pipeline leaves in its temporary folder, as _keep_outputs reads it."""
    (folder / "out3d.json").write_text(json.dumps([{"t": i / 30, "landmarks": {}} for i in range(frames)]))
    (folder / "out3d.bvh").write_text("HIERARCHY\n")
    (folder / "calibration.json").write_text(json.dumps(calibration({})))
    if metrics is not None:
        (folder / "out3d.metrics.json").write_text(json.dumps(metrics))
    if quality == "small":
        shutil.copy(QUALITY_SMALL, folder / "out3d.quality.json")
    elif isinstance(quality, str):
        (folder / "out3d.quality.json").write_text(quality)
    elif quality is not None:
        (folder / "out3d.quality.json").write_text(json.dumps(quality))


class QualityFileTests(TestCase):
    def setUp(self):
        media = tempfile.mkdtemp(prefix="media-")
        self.addCleanup(shutil.rmtree, media, ignore_errors=True)
        settings_override = override_settings(MEDIA_ROOT=media)
        settings_override.enable()
        self.addCleanup(settings_override.disable)
        self.user = User.objects.create_user(email="owner@example.com", password="pw")
        self.other = User.objects.create_user(email="other@example.com", password="pw")
        self.motion = Motion.objects.create(owner=self.user, name="Walk")
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def rendered(self, number=1, **folder_args):
        """A version saved from a pipeline folder by the real _keep_metrics then _keep_outputs, as render_version does."""
        version = MotionVersion.objects.create(motion=self.motion, number=number, status="running")
        with tempfile.TemporaryDirectory() as folder:
            render_folder(Path(folder), **folder_args)
            rendering._keep_metrics(version, Path(folder), io.StringIO())
            rendering._keep_outputs(version, Path(folder))
        version.status = "done"
        version.save()
        return version

    def get(self, number, what, client=None):
        return (client or self.client).get(f"/api/v1/motions/{self.motion.uuid}/versions/{number}/{what}/")

    # done check 13: stored at render, served gzip-encoded
    def test_a_rendered_version_keeps_its_quality_file_and_results_say_so(self):
        version = self.rendered()
        self.assertTrue(default_storage.exists(f"motionversion/{version.uuid}/out3d.quality.json.gz"))
        body = self.get(1, "results").json()
        self.assertIs(body["has_quality"], True)
        self.assertIsNone(body["quality_reason"])
        self.assertIs(version.metrics["quality"]["stored"], True)

    def test_the_quality_endpoint_answers_the_trimmed_file_gzip_encoded(self):
        self.rendered()
        response = self.get(1, "quality")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Content-Encoding"], "gzip")
        self.assertTrue(response["Content-Type"].startswith("application/json"))
        data = json.loads(gzip.decompress(response.content))
        self.assertEqual(data["frames"], 8)
        self.assertEqual(data["format"], 2)
        # trimmed to the joints the skeleton is made from: all five of the small file's are
        self.assertEqual(sorted(data["joints"]), sorted(json.loads(QUALITY_SMALL.read_text())["joints"]))

    def test_the_stored_file_is_trimmed_to_the_skeletons_joints(self):
        full = json.loads(QUALITY_SMALL.read_text())
        full["joints"].append("NOSE_TIP_NOT_IN_SKELETON")
        full["state"]["NOSE_TIP_NOT_IN_SKELETON"] = "g" * 8
        full["error_cpx"]["NOSE_TIP_NOT_IN_SKELETON"] = [100] * 8
        for cam in full["cameras"]:
            full["per_camera_cpx"][cam]["NOSE_TIP_NOT_IN_SKELETON"] = [None] * 8
            full["used"][cam]["NOSE_TIP_NOT_IN_SKELETON"] = "-" * 8
        self.rendered(quality=full)
        data = json.loads(gzip.decompress(self.get(1, "quality").content))
        self.assertNotIn("NOSE_TIP_NOT_IN_SKELETON", data["joints"])
        self.assertNotIn("NOSE_TIP_NOT_IN_SKELETON", data["state"])

    def test_the_whole_take_summary_comes_from_metrics(self):
        summary = {"format": 1, "frames": 8, "joints": {"LeftKnee": {"good": 1.0}}, "cameras": {}}
        self.rendered(metrics={"quality": {"skipped": None, "summary": summary}})
        self.assertEqual(self.get(1, "results").json()["quality_summary"], summary)

    # done check 15: no file, a reason, and the summary still there when it exists
    def test_a_version_rendered_before_this_change_has_no_file_and_a_reason(self):
        MotionVersion.objects.create(motion=self.motion, number=1, status="done", calibration=calibration({}))
        body = self.get(1, "results").json()
        self.assertIs(body["has_quality"], False)
        self.assertIn("before", body["quality_reason"])
        self.assertEqual(self.get(1, "quality").status_code, 404)

    def test_a_missing_quality_file_still_saves_the_version_with_the_pipelines_reason(self):
        version = self.rendered(quality=None, metrics={"quality": {"skipped": "the arrays could not be rebuilt"}})
        self.assertEqual(version.out3d[0]["t"], 0)
        self.assertIs(version.metrics["quality"]["stored"], False)
        body = self.get(1, "results").json()
        self.assertIs(body["has_quality"], False)
        self.assertIn("the arrays could not be rebuilt", body["quality_reason"])
        self.assertEqual(self.get(1, "quality").status_code, 404)

    def test_a_failed_pipeline_write_shows_words_and_keeps_the_error_in_metrics(self):
        skipped = "the quality file could not be written (PermissionError: [Errno 13] Permission denied: '/tmp/x')"
        version = self.rendered(quality=None, metrics={"quality": {"skipped": skipped}})
        reason = self.get(1, "results").json()["quality_reason"]
        self.assertIn("could not write the file", reason)
        self.assertNotIn("/tmp/x", reason)
        self.assertEqual(version.metrics["quality"]["skipped"], skipped)

    def test_a_corrupt_quality_file_still_saves_the_version_with_a_reason(self):
        with self.assertLogs("motionboxpro.apps.motions.quality_files", level="WARNING"):
            version = self.rendered(quality="{not json")
        self.assertIs(version.metrics["quality"]["stored"], False)
        self.assertTrue(version.metrics["quality"]["stored_reason"])
        self.assertFalse(self.get(1, "results").json()["has_quality"])

    def test_a_quality_file_for_another_frame_count_is_not_stored(self):
        version = self.rendered(frames=9)
        self.assertIs(version.metrics["quality"]["stored"], False)
        self.assertIn("frame", version.metrics["quality"]["stored_reason"])
        self.assertFalse(self.get(1, "results").json()["has_quality"])

    def test_a_storage_error_while_saving_never_fails_the_render_and_shows_plain_words(self):
        with mock.patch.object(default_storage, "save", side_effect=OSError("/srv/media: disk full")), \
                self.assertLogs("motionboxpro.apps.motions.quality_files", level="ERROR") as logged:
            version = self.rendered()
        self.assertIs(version.metrics["quality"]["stored"], False)
        self.assertEqual(version.frame_count, 8)
        # the page gets words; the error itself, with its path, goes to the log only
        reason = self.get(1, "results").json()["quality_reason"]
        self.assertIn("could not save", reason)
        self.assertNotIn("/srv/media", reason)
        self.assertNotIn("OSError", reason)
        self.assertIn("disk full", "\n".join(logged.output))

    def test_saving_again_replaces_the_file_under_the_same_name(self):
        version = self.rendered()
        changed = json.loads(QUALITY_SMALL.read_text())
        changed["state"]["LEFT_KNEE"] = "bbbbbbbb"
        with tempfile.TemporaryDirectory() as folder:
            render_folder(Path(folder), quality=changed)
            self.assertIsNone(quality_files.save(version, Path(folder) / "out3d.quality.json", frames=8))
        names = default_storage.listdir(f"motionversion/{version.uuid}")[1]
        self.assertEqual(names, ["out3d.quality.json.gz"])
        served = json.loads(gzip.decompress(self.get(1, "quality").content))
        self.assertEqual(served["state"]["LEFT_KNEE"], "bbbbbbbb")

    def test_a_second_render_without_a_valid_file_removes_the_earlier_one(self):
        """Check round 1, finding 1: the first run's colours must never show on a later skeleton."""
        for second in ({"quality": None}, {"frames": 9}, {"quality": "{not json"}):
            with self.subTest(**{k: str(v) for k, v in second.items()}):
                MotionVersion.objects.filter(motion=self.motion).delete()
                version = self.rendered()
                self.assertTrue(quality_files.exists(version))
                with tempfile.TemporaryDirectory() as folder, self.assertNoLogs(level="ERROR"):
                    render_folder(Path(folder), **second)
                    with mock.patch.object(quality_files.logger, "warning"):
                        rendering._keep_metrics(version, Path(folder), io.StringIO())
                        rendering._keep_outputs(version, Path(folder))
                version.save()
                self.assertFalse(quality_files.exists(version))
                body = self.get(1, "results").json()
                self.assertIs(body["has_quality"], False)
                self.assertTrue(body["quality_reason"])
                self.assertEqual(self.get(1, "quality").status_code, 404)

    def test_a_render_that_recorded_not_stored_never_serves_a_file(self):
        version = self.rendered()
        version.metrics["quality"].update({"stored": False, "stored_reason": "the server could not save the quality file"})
        version.save()
        self.assertTrue(quality_files.exists(version))  # left behind, say by a failed delete
        self.assertIs(self.get(1, "results").json()["has_quality"], False)
        self.assertEqual(self.get(1, "quality").status_code, 404)

    def test_a_manual_edit_has_no_file_and_says_why(self):
        parent = self.rendered()
        MotionVersion.objects.create(motion=self.motion, number=2, status="done", source="manual", parent=parent)
        body = self.get(2, "results").json()
        self.assertIs(body["has_quality"], False)
        self.assertIn("manual edit", body["quality_reason"])

    def test_a_version_not_finished_has_no_quality(self):
        MotionVersion.objects.create(motion=self.motion, number=1, status="running")
        self.assertIs(self.get(1, "results").json()["has_quality"], False)
        self.assertEqual(self.get(1, "quality").status_code, 404)

    # privacy, like results/
    def test_someone_elses_quality_file_is_not_found_and_logged_out_is_refused(self):
        self.rendered()
        stranger = APIClient()
        stranger.force_authenticate(self.other)
        self.assertEqual(self.get(1, "quality", client=stranger).status_code, 404)
        self.assertIn(self.get(1, "quality", client=APIClient()).status_code, (401, 403))
        self.assertEqual(self.get(9, "quality").status_code, 404)

    # done check 16: deleting removes the file
    def test_deleting_a_version_removes_its_file(self):
        version = self.rendered()
        path = quality_files.path_for(version)
        with self.captureOnCommitCallbacks(execute=True):
            version.delete()
        self.assertFalse(default_storage.exists(path))

    def test_deleting_a_motion_removes_every_versions_file(self):
        paths = [quality_files.path_for(self.rendered(n)) for n in (1, 2)]
        with self.captureOnCommitCallbacks(execute=True):
            self.motion.delete()
        self.assertFalse(any(default_storage.exists(p) for p in paths))

    def test_a_delete_that_is_rolled_back_keeps_the_file(self):
        from django.db import transaction

        version = self.rendered()
        path = quality_files.path_for(version)
        with self.captureOnCommitCallbacks(execute=True) as callbacks:
            try:
                with transaction.atomic():
                    version.delete()
                    raise RuntimeError("roll back")
            except RuntimeError:
                pass
        self.assertEqual(callbacks, [])
        self.assertTrue(default_storage.exists(path))
        self.assertTrue(MotionVersion.objects.filter(uuid=version.uuid).exists())

    def test_a_storage_error_on_delete_does_not_stop_the_delete(self):
        version = self.rendered()
        pk = version.pk
        with mock.patch.object(default_storage, "delete", side_effect=OSError("storage down")), \
                self.assertLogs("motionboxpro.apps.motions.quality_files", level="WARNING"), \
                self.captureOnCommitCallbacks(execute=True):
            version.delete()
        self.assertFalse(MotionVersion.objects.filter(pk=pk).exists())
