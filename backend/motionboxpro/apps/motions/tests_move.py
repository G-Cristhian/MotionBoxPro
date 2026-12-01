"""Atomic recording moves: real requests against Django's throwaway test database."""
from unittest import mock
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.db import DatabaseError, connection
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient

from motionboxpro.apps.recordings.models import Performer, Recording

from .models import Motion, MotionRecording, MotionVersion


class MoveRecordingsTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")
        self.other = get_user_model().objects.create_user(email="other@example.com", password="unused")
        self.client = APIClient()
        self.client.force_authenticate(self.user)
        self.source = Motion.objects.create(owner=self.user, name="Original")
        self.destination = Motion.objects.create(owner=self.user, name="Destination")
        self.front = self.camera(self.source, "Front", 0)
        self.side = self.camera(self.source, "Side", 2)
        self.existing = self.camera(self.destination, "Existing", 1)

    def camera(self, motion, name, slot):
        recording = Recording.objects.create(owner=motion.owner, name=name)
        MotionRecording.objects.create(motion=motion, recording=recording, camera_slot=slot)
        return recording

    def item(self, recording=None, source=None):
        return {"recording": str((recording or self.front).uuid), "source": str((source or self.source).uuid)}

    def move(self, items=None, destination=None, client=None):
        url = reverse("motion_recordings_move", args=[destination or self.destination.uuid])
        return (client or self.client).post(url, {"items": items if items is not None else [self.item()]}, format="json")

    def snapshot(self):
        # Include row ids, UUIDs, slots and processing metadata, not just membership counts.
        return list(MotionRecording.objects.order_by("pk").values())

    def refused(self, message, status=400, **kwargs):
        before = self.snapshot()
        response = self.move(**kwargs)
        self.assertEqual(response.status_code, status, response.content)
        self.assertIn(message, str(response.json()))
        self.assertEqual(self.snapshot(), before)
        return response

    def test_move_preserves_remaining_slots_and_fills_the_first_free_slot(self):
        response = self.move()
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["uuid"], str(self.destination.uuid))
        self.assertEqual(list(self.source.motion_recordings.values_list("recording_id", "camera_slot")), [(self.side.pk, 2)])
        self.assertEqual(list(self.destination.motion_recordings.values_list("recording_id", "camera_slot")),
                         [(self.front.pk, 0), (self.existing.pk, 1)])
        self.assertEqual([(r["recording"], r["camera_slot"]) for r in response.json()["recordings"]],
                         [(str(self.front.uuid), 0), (str(self.existing.uuid), 1)])

    def test_mixed_batch_from_multiple_sources_and_a_loose_recording(self):
        another = Motion.objects.create(owner=self.user, name="Another")
        back = self.camera(another, "Back", 3)
        loose = Recording.objects.create(owner=self.user, name="Loose")
        response = self.move([self.item(), self.item(back, another), {"recording": str(loose.uuid), "source": None}])
        self.assertEqual(response.status_code, 200, response.content)
        self.assertFalse(another.motion_recordings.exists())
        self.assertEqual(list(self.source.motion_recordings.values_list("recording_id", flat=True)), [self.side.pk])
        self.assertEqual(list(self.destination.motion_recordings.values_list("recording_id", "camera_slot")),
                         [(self.front.pk, 0), (self.existing.pk, 1), (back.pk, 2), (loose.pk, 3)])

    def test_multiple_recordings_leave_the_same_source(self):
        response = self.move([self.item(), self.item(self.side)])
        self.assertEqual(response.status_code, 200, response.content)
        self.assertFalse(self.source.motion_recordings.exists())
        self.assertEqual(list(self.destination.motion_recordings.values_list("camera_slot", flat=True)), [0, 1, 2])

    def test_loose_recording_can_omit_source(self):
        loose = Recording.objects.create(owner=self.user, name="Loose")
        response = self.move([self.item(), {"recording": str(loose.uuid)}])
        self.assertEqual(response.status_code, 200, response.content)
        self.assertTrue(self.destination.motion_recordings.filter(recording=loose).exists())

    def test_already_in_destination_keeps_its_link_and_does_not_count_twice(self):
        before = self.destination.motion_recordings.get(recording=self.existing)
        response = self.move([self.item(), {"recording": str(self.existing.uuid), "source": None}])
        self.assertEqual(response.status_code, 200, response.content)
        after = self.destination.motion_recordings.get(recording=self.existing)
        self.assertEqual((after.pk, after.uuid, after.camera_slot), (before.pk, before.uuid, before.camera_slot))
        self.assertEqual(self.destination.motion_recordings.count(), 2)

    def test_source_missing(self):
        missing = uuid4()
        self.refused(f"Source motion {missing} was not found or is not yours.", status=404,
                     items=[{**self.item(), "source": str(missing)}])

    def test_source_not_owned(self):
        source = Motion.objects.create(owner=self.other, name="Private source")
        self.refused(f"Source motion {source.uuid} was not found or is not yours.", status=404,
                     items=[self.item(source=source)])

    def test_source_does_not_contain_recording(self):
        self.refused(f'Source motion "Original" does not contain recording {self.existing.uuid}.',
                     items=[self.item(self.existing)])

    def test_destination_missing(self):
        missing = uuid4()
        self.refused(f"Destination motion {missing} was not found or is not yours.", status=404, destination=missing)

    def test_destination_not_owned(self):
        destination = Motion.objects.create(owner=self.other, name="Private destination")
        self.refused(f"Destination motion {destination.uuid} was not found or is not yours.", status=404,
                     destination=destination.uuid)

    def test_destination_with_any_render_is_locked(self):
        for status in MotionVersion.Status.values:
            with self.subTest(status=status):
                version = MotionVersion.objects.create(motion=self.destination, number=1, status=status, height_m=1.75)
                self.refused('Destination motion "Destination": This motion already has versions, so its recordings are locked.')
                version.delete()

    def test_source_with_any_render_is_locked(self):
        for status in MotionVersion.Status.values:
            with self.subTest(status=status):
                version = MotionVersion.objects.create(motion=self.source, number=1, status=status, height_m=1.75)
                self.refused('Source motion "Original": This motion already has versions, so its recordings are locked.')
                version.delete()

    def test_destination_over_four_cameras(self):
        for slot in (0, 2, 3):
            self.camera(self.destination, f"Existing {slot}", slot)
        self.refused('Destination motion "Destination": A motion can use at most four cameras.')

    def test_batch_limit_counts_all_incoming_recordings(self):
        self.camera(self.destination, "Third", 3)
        loose = Recording.objects.create(owner=self.user, name="Loose")
        self.refused('Destination motion "Destination": A motion can use at most four cameras.',
                     items=[self.item(), self.item(self.side), {"recording": str(loose.uuid)}])

    def test_batch_with_invalid_source_does_not_move_anything(self):
        self.refused(f'Source motion "Original" does not contain recording {self.existing.uuid}.',
                     items=[self.item(), self.item(self.existing)])

    def test_batch_with_locked_second_source_rolls_back_first_removal(self):
        another = Motion.objects.create(owner=self.user, name="Another")
        back = self.camera(another, "Back", 0)
        MotionVersion.objects.create(motion=another, number=1, height_m=1.75)
        self.refused('Source motion "Another": This motion already has versions, so its recordings are locked.',
                     items=[self.item(), self.item(back, another)])

    def test_recording_missing(self):
        missing = uuid4()
        self.refused(f"Recording {missing} was not found or is not yours.",
                     items=[self.item(), {"recording": str(missing)}])

    def test_recording_not_owned(self):
        recording = Recording.objects.create(owner=self.other, name="Private")
        self.refused(f"Recording {recording.uuid} was not found or is not yours.",
                     items=[self.item(), {"recording": str(recording.uuid)}])

    def test_no_source_cannot_take_a_recording_from_another_motion(self):
        self.refused('A recording can be in only one motion: "Front" is in "Original". Take it out of that motion first.',
                     items=[{"recording": str(self.front.uuid), "source": None}])

    def test_legacy_membership_in_a_third_motion_is_not_silently_removed(self):
        another = Motion.objects.create(owner=self.user, name="Another")
        MotionRecording.objects.create(motion=another, recording=self.front, camera_slot=0)
        self.refused('"Front" is in "Another"')

    def test_same_source_and_destination(self):
        self.refused("Source and destination motions must be different.", destination=self.source.uuid)

    def test_duplicate_recording_in_batch(self):
        self.refused(f"Recording {self.front.uuid} is listed more than once.", items=[self.item(), self.item()])

    def test_empty_and_malformed_batches(self):
        for items, message in [([], "This list may not be empty."), ([{}], "This field is required."),
                               ([{"recording": "invalid"}], "Must be a valid UUID."),
                               ([{**self.item(), "source": "invalid"}], "Must be a valid UUID.")]:
            with self.subTest(items=items):
                self.refused(message, items=items)

    def test_failure_after_source_removals_and_first_addition_rolls_everything_back(self):
        create = MotionRecording.objects.create
        calls = []

        def fail_second_add(**kwargs):
            self.assertTrue(connection.in_atomic_block)
            self.assertFalse(self.source.motion_recordings.exists())
            calls.append(kwargs["recording"].pk)
            if len(calls) == 2:
                raise DatabaseError("simulated destination write failure")
            return create(**kwargs)

        with mock.patch.object(MotionRecording.objects, "create", side_effect=fail_second_add):
            self.refused("Could not save the move. No recordings were moved. Try again.", status=500,
                         items=[self.item(), self.item(self.side)])
        self.assertEqual(calls, [self.front.pk, self.side.pk])

    def test_motion_locks_are_ordered_and_inside_the_user_lock(self):
        from django.db.models.query import QuerySet
        from .views import lock_user
        select_for_update = QuerySet.select_for_update
        locked_models = []

        def record_locks(queryset, *args, **kwargs):
            self.assertTrue(connection.in_atomic_block)
            locked_models.append(queryset.model)
            if queryset.model is Motion:
                self.assertEqual(queryset.query.order_by, ("pk",))
                self.assertEqual(locked_models[0], get_user_model())
                self.assertEqual(set(queryset.values_list("pk", flat=True)), {self.source.pk, self.destination.pk})
            return select_for_update(queryset, *args, **kwargs)

        with mock.patch.object(QuerySet, "select_for_update", record_locks), \
                mock.patch("motionboxpro.apps.motions.views.lock_user", wraps=lock_user) as user_lock:
            response = self.move()
        self.assertEqual(response.status_code, 200, response.content)
        user_lock.assert_called_once()
        self.assertEqual(locked_models, [get_user_model(), Motion])

    def test_move_keeps_motion_performers_and_uses_fresh_camera_processing_defaults(self):
        performer = Performer.objects.create(owner=self.user, full_name="Alex", height_m=1.8)
        self.source.performer = performer
        self.source.save()
        self.destination.performer_height = 1.72
        self.destination.save()
        link = self.source.motion_recordings.get(recording=self.front)
        link.clap_time_s = 1.2
        link.reprojection_error_px = 2.5
        link.save()
        response = self.move()
        self.assertEqual(response.status_code, 200, response.content)
        self.source.refresh_from_db()
        self.destination.refresh_from_db()
        self.assertEqual(self.source.performer_id, performer.pk)
        self.assertIsNone(self.destination.performer_id)
        self.assertEqual(self.destination.performer_height, 1.72)
        moved = self.destination.motion_recordings.get(recording=self.front)
        self.assertIsNone(moved.clap_time_s)
        self.assertIsNone(moved.reprojection_error_px)
        self.assertFalse(moved.keypoints_npz)

    def test_authentication_and_session_csrf_are_still_required(self):
        self.refused("Authentication credentials were not provided.", status=403, client=APIClient())
        session = APIClient(enforce_csrf_checks=True)
        session.force_login(self.user)
        self.refused("CSRF Failed: CSRF cookie not set.", status=403, client=session)
