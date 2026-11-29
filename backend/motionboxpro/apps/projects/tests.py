from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient

from .models import Project


class ProjectDescriptionTests(TestCase):
    """Gianni, 2026-11-29: "chop the category for the project ... Instead, we can include a short description box." """

    def setUp(self):
        self.user = get_user_model().objects.create_user(email="owner@example.com", password="unused")
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def test_a_project_is_made_with_a_short_description_and_no_category(self):
        res = self.client.post(reverse("project_list"), {"name": "Competition demo", "description": "Takes for 1 December"}, format="json")

        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(res.data["description"], "Takes for 1 December")
        self.assertEqual(Project.objects.get(uuid=res.data["uuid"]).description, "Takes for 1 December")

    def test_the_description_is_optional(self):
        res = self.client.post(reverse("project_list"), {"name": "No words"}, format="json")

        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(res.data["description"], "")

    def test_a_description_over_200_characters_is_refused(self):
        res = self.client.post(reverse("project_list"), {"name": "Long", "description": "x" * 201}, format="json")

        self.assertEqual(res.status_code, 400)
        self.assertIn("description", res.data)

    def test_the_owner_can_change_the_name_and_description(self):
        project = Project.objects.create(owner=self.user, name="Old")
        res = self.client.patch(
            reverse("project_detail", args=[project.uuid]), {"name": "New", "description": "Better words"}, format="json"
        )

        self.assertEqual(res.status_code, 200, res.data)
        project.refresh_from_db()
        self.assertEqual((project.name, project.description), ("New", "Better words"))

    def test_someone_else_cannot_change_a_project(self):
        project = Project.objects.create(owner=self.user, name="Mine")
        stranger = APIClient()
        stranger.force_authenticate(get_user_model().objects.create_user(email="stranger@example.com", password="unused"))

        res = stranger.patch(reverse("project_detail", args=[project.uuid]), {"description": "Not yours"}, format="json")

        self.assertEqual(res.status_code, 404)
        project.refresh_from_db()
        self.assertEqual(project.description, "")
