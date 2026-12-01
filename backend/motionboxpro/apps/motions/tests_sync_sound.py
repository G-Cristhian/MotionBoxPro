"""
The sync sound (SPEC-wave2.md item 6, done check 9): the website serves the chirp the pipeline listens for, so a
take filmed while it plays syncs on it.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_sync_sound
"""
import io
import wave

import numpy as np
from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient


class SyncSoundTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def test_the_served_sound_is_the_chirp_the_pipeline_finds(self):
        from mocap_pipeline.stage2_reconstruct.chirp import find_chirp_in_audio

        response = self.client.get(reverse("sync_sound"))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Content-Type"], "audio/wav")
        with wave.open(io.BytesIO(response.content)) as w:
            rate = w.getframerate()
            pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32767
        # as a camera hears it: quieter, with room noise, a second into the recording
        rng = np.random.default_rng(0)
        recorded = np.r_[np.zeros(rate), pcm * 0.3] + rng.normal(0, 0.003, rate + len(pcm)).astype(np.float32)
        start = find_chirp_in_audio(recorded, rate, "test")
        # the file has half a second of silence before the sweep
        self.assertAlmostEqual(start, 1.5, delta=0.01)

    def test_a_helpers_phone_without_an_account_can_play_the_sync_sound(self):
        # issue #259: a spare phone used as the speaker is not signed in, and the sound is the same for everyone
        response = APIClient().get(reverse("sync_sound"))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Content-Type"], "audio/wav")
        with wave.open(io.BytesIO(response.content)) as w:
            self.assertGreater(w.getnframes(), 0)
