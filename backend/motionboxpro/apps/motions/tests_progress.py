"""
A website render's progress read from what the pipeline prints (desktop port SPEC done checks 3 and 4):
progress.ProgressReader and LiveLog. The lines are the real ones from a two-phone render on 2026-11-28,
with the folders shortened.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_progress
"""
import threading

from django.test import SimpleTestCase

from .progress import LiveLog, ProgressReader

VIDEOS = ["/srv/media/recording/a1/IMG_5624.MOV", "/srv/media/recording/b2/IMG_3511.mov"]

START = [
    "Detecting joints in /srv/media/recording/a1/IMG_5624.MOV (mediapipe)",
    "Detecting joints in /srv/media/recording/b2/IMG_3511.mov (mediapipe)",
    "Detecting 2 videos at once, 2 processes",
]
AFTER_DETECTION = [
    "Clap at IMG_5624 4.736 s, IMG_3511 1.490 s",
    "Calibration started from IMG_5624 and IMG_3511",
    "Calibration from the performer: IMG_5624 6.35 px, IMG_3511 7.31 px",
    "Scale: 2.7100 m per unit, floor found, Y up",
    "Saved calibration to /tmp/motion-version-x/calibration.json",
    "Saved 669 frames of 3D joints to /tmp/motion-version-x/out3d.json",
    "Saved skeleton animation to /tmp/motion-version-x/out3d.bvh",
]


def read(lines, videos=VIDEOS):
    reader = ProgressReader(videos)
    for line in lines:
        reader.feed(line)
    return reader


class ProgressReaderTests(SimpleTestCase):
    def test_each_camera_shows_frame_x_of_y_while_detecting(self):
        reader = read(START + [
            "progress: detect /srv/media/recording/a1/IMG_5624.MOV 300/2676",
            "progress: detect /srv/media/recording/b2/IMG_3511.mov 120/2650",
        ])
        snap = reader.snapshot()
        self.assertEqual(snap["stage"], "detecting")
        self.assertEqual([(c["name"], c["state"], c["frame"], c["total"]) for c in snap["cameras"]], [
            ("IMG_5624.MOV", "detecting", 300, 2676),
            ("IMG_3511.mov", "detecting", 120, 2650),
        ])

    def test_the_stages_follow_the_pipeline_in_order(self):
        seen = []
        reader = ProgressReader(VIDEOS)
        for line in START + [
            "Detected joints in /srv/media/recording/b2/IMG_3511.mov (182 s)",
            "Detected joints in /srv/media/recording/a1/IMG_5624.MOV (193 s)",
        ] + AFTER_DETECTION:
            reader.feed(line)
            if not seen or seen[-1] != reader.stage:
                seen.append(reader.stage)
        self.assertEqual(seen, ["detecting", "syncing", "calibrating", "triangulating", "writing"])

    def test_a_finished_camera_reads_done_with_its_whole_count(self):
        reader = read(START + [
            "progress: detect /srv/media/recording/b2/IMG_3511.mov 2640/2650",
            "Detected joints in /srv/media/recording/b2/IMG_3511.mov (182 s)",
            # a progress line from the worker can arrive after its "Detected" line; it must not undo it
            "progress: detect /srv/media/recording/b2/IMG_3511.mov 2645/2650",
        ])
        cam = reader.snapshot()["cameras"][1]
        self.assertEqual((cam["state"], cam["frame"], cam["total"]), ("done", 2650, 2650))
        self.assertEqual(reader.stage, "detecting")  # the other camera is still going

    def test_a_camera_that_fails_is_named_with_its_reason_while_the_other_carries_on(self):
        reader = read(START + [
            "progress: detect /srv/media/recording/a1/IMG_5624.MOV 600/2676",
            "Detection failed for /srv/media/recording/b2/IMG_3511.mov: ValueError: could not read frame 12",
            "progress: detect /srv/media/recording/a1/IMG_5624.MOV 630/2676",
        ])
        a, b = reader.snapshot(clean=lambda t: t.replace("/srv/media/", ""))["cameras"]
        self.assertEqual((b["state"], b["detail"]), ("failed", "ValueError: could not read frame 12"))
        self.assertEqual((a["state"], a["frame"]), ("detecting", 630))

    def test_with_a_camera_failed_the_render_stops_at_detection_not_syncing(self):
        # the order of a real run on 2026-11-28: the bad file fails at once, the good one finishes later
        reader = read(START + [
            "Detection failed for /srv/media/recording/b2/IMG_3511.mov: FileNotFoundError: Could not open video",
            "Detected joints in /srv/media/recording/a1/IMG_5624.MOV (187 s)",
        ])
        self.assertEqual(reader.stage, "detecting")

    def test_two_videos_with_the_same_file_name_each_count_their_own_frames(self):
        # scan A-F1: uploads keep their own name, each in its own folder
        same = ["/srv/media/recording/a1/video.mp4", "/srv/media/recording/b2/video.mp4"]
        reader = read([f"Detecting joints in {v} (mediapipe)" for v in same] + [
            "Detecting 2 videos at once, 2 processes",
            "progress: detect /srv/media/recording/a1/video.mp4 300/900",
            "progress: detect /srv/media/recording/b2/video.mp4 120/800",
        ], same)
        self.assertEqual([(c["frame"], c["total"]) for c in reader.snapshot()["cameras"]], [(300, 900), (120, 800)])

    def test_a_late_line_never_takes_the_stage_back(self):
        reader = read(START + AFTER_DETECTION[:2] + ["progress: detect /srv/media/recording/a1/IMG_5624.MOV 10/20"])
        self.assertEqual(reader.stage, "calibrating")

    def test_videos_beyond_the_number_detected_at_once_wait_their_turn(self):
        videos = VIDEOS + ["/srv/media/recording/c3/IMG_0001.mov"]
        reader = read([f"Detecting joints in {v} (mediapipe)" for v in videos] + ["Detecting 3 videos at once, 2 processes"],
                      videos)
        self.assertEqual([c["state"] for c in reader.snapshot()["cameras"]], ["detecting", "detecting", "waiting"])

    def test_a_folder_name_in_a_detail_is_taken_out_by_the_cleaner(self):
        reader = read(START + ["Detection failed for IMG_3511.mov: OSError: /srv/media/recording/b2/IMG_3511.mov unreadable"])
        detail = reader.snapshot(clean=lambda t: t.replace("/srv/media/recording/b2/", ""))["cameras"][1]["detail"]
        self.assertNotIn("/srv/", detail)

    def test_saved_joints_on_a_resume_count_as_reused(self):
        reader = read(["Using saved joints for /srv/media/recording/a1/IMG_5624.MOV (IMG_5624.keypoints.npz)"])
        self.assertEqual(reader.snapshot()["cameras"][0]["state"], "reused")


class LiveLogTests(SimpleTestCase):
    def test_it_keeps_the_whole_text_and_feeds_whole_lines(self):
        reader = ProgressReader(VIDEOS)
        log = LiveLog(reader)
        log.write("Detecting joints in /srv/media/recording/a1/IMG_5624.MOV (media")
        self.assertIsNone(reader.stage)  # half a line is not read yet
        log.write("pipe)\nprogress: detect /srv/media/recording/a1/IMG_5624.MOV 30/90\n")
        self.assertEqual(reader.snapshot()["cameras"][0]["frame"], 30)
        self.assertEqual(log.getvalue().count("\n"), 2)

    def test_two_threads_writing_lose_nothing(self):
        log = LiveLog(ProgressReader(VIDEOS))

        def write(tag):
            for i in range(500):
                log.write(f"{tag} {i}\n")

        threads = [threading.Thread(target=write, args=(t,)) for t in ("a", "b")]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(log.getvalue().splitlines()), 1000)
