"""
Moving the performer from the recordings to the motion (Gianni, 2026-11-29: "The performer height is only
marked for one camera and not all ... It should be a performer per motion"). Used once, by migration
0007_motion_performer; kept as a plain function so a test can run it on real rows.
"""


def copy_performer_from_cameras(Motion, MotionRecording):
    """
    Gives every motion without a performer or height the one its renders used until now: from the first
    camera, by slot, whose recording has a height (its performer's, or its own). As before (D-084), a
    recording with a performer counts with the performer's height only, so a performer without a height hides
    the recording's own height and that camera is passed over. Motions where no camera has one are left empty.
    Returns how many changed.
    """
    changed = 0
    for motion in Motion.objects.filter(performer__isnull=True, performer_height__isnull=True):
        links = MotionRecording.objects.filter(motion=motion).select_related("recording__performer").order_by("camera_slot")
        for link in links:
            recording = link.recording
            if recording.performer is not None:
                if recording.performer.height_m is None:
                    continue
                motion.performer = recording.performer
            elif recording.performer_height is not None:
                motion.performer_height = recording.performer_height
            else:
                continue
            motion.save(update_fields=["performer", "performer_height"])
            changed += 1
            break

    return changed
