"""
Renaming a motion (PATCH /motions/<uuid>/) and taking it out of a project
(DELETE /motions/<uuid>/projects/<project uuid>/), for the Motions page's card menu.

Run from backend/: python manage.py test motionboxpro.apps.motions.tests_rename
"""
from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient

from motionboxpro.apps.projects.models import Project, ProjectMotion

from .models import Motion


class MotionMenuTestCase(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")
        self.client = APIClient()
        self.client.force_authenticate(self.user)
        self.motion = Motion.objects.create(owner=self.user, name="Warm-up")

    def stranger(self):
        other = get_user_model().objects.create_user(email="stranger@example.com", password="unused")
        client = APIClient()
        client.force_authenticate(other)
        return client


class RenameTests(MotionMenuTestCase):
    def rename(self, data, client=None):
        url = reverse("motion_detail", kwargs={"uuid": self.motion.uuid})
        return (client or self.client).patch(url, data, format="json")

    def test_renames_and_answers_with_the_motion(self):
        response = self.rename({"name": "  Jump and land  "})
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["name"], "Jump and land")
        self.assertIn("projects", response.json())
        self.motion.refresh_from_db()
        self.assertEqual(self.motion.name, "Jump and land")

    def test_refuses_a_blank_or_missing_name(self):
        for data in ({"name": "   "}, {"name": ""}, {}):
            with self.subTest(data=data):
                response = self.rename(data)
                self.assertEqual(response.status_code, 400, response.content)
        self.motion.refresh_from_db()
        self.assertEqual(self.motion.name, "Warm-up")

    def test_refuses_a_name_over_100_characters(self):
        self.assertEqual(self.rename({"name": "x" * 101}).status_code, 400)

    def test_only_the_name_changes(self):
        other = get_user_model().objects.create_user(email="x@example.com", password="unused")
        self.rename({"name": "New", "owner": other.pk, "uuid": "00000000-0000-0000-0000-000000000000"})
        self.motion.refresh_from_db()
        self.assertEqual(self.motion.owner, self.user)
        self.assertNotEqual(str(self.motion.uuid), "00000000-0000-0000-0000-000000000000")

    def test_another_user_cannot_rename_it(self):
        self.assertEqual(self.rename({"name": "Mine now"}, self.stranger()).status_code, 404)
        self.motion.refresh_from_db()
        self.assertEqual(self.motion.name, "Warm-up")


class RemoveFromProjectTests(MotionMenuTestCase):
    def setUp(self):
        super().setUp()
        self.project = Project.objects.create(owner=self.user, name="Pixel Knight")
        self.other_project = Project.objects.create(owner=self.user, name="Parkour Shorts")
        ProjectMotion.objects.create(project=self.project, motion=self.motion)
        ProjectMotion.objects.create(project=self.other_project, motion=self.motion)

    def remove(self, project_uuid, client=None):
        url = reverse("motion_project_remove", kwargs={"motion_uuid": self.motion.uuid, "project_uuid": project_uuid})
        return (client or self.client).delete(url)

    def test_takes_the_motion_out_of_that_project_only(self):
        response = self.remove(self.project.uuid)
        self.assertEqual(response.status_code, 204, response.content)
        self.assertTrue(Motion.objects.filter(pk=self.motion.pk).exists())
        self.assertFalse(ProjectMotion.objects.filter(project=self.project, motion=self.motion).exists())
        self.assertTrue(ProjectMotion.objects.filter(project=self.other_project, motion=self.motion).exists())

    def test_a_project_the_motion_is_not_in_is_not_found(self):
        self.remove(self.project.uuid)
        self.assertEqual(self.remove(self.project.uuid).status_code, 404)

    def test_another_user_cannot_take_it_out(self):
        self.assertEqual(self.remove(self.project.uuid, self.stranger()).status_code, 404)
        self.assertTrue(ProjectMotion.objects.filter(project=self.project, motion=self.motion).exists())
