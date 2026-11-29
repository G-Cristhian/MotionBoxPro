from rest_framework import generics
from rest_framework.permissions import IsAuthenticated

from .models import Project
from .serializers import ProjectSerializer


class ProjectListCreateView(generics.ListCreateAPIView):
    """The logged-in user's projects, most recently changed first. POST creates one."""

    permission_classes = [IsAuthenticated]
    serializer_class = ProjectSerializer

    def get_queryset(self):
        return Project.objects.filter(owner=self.request.user)


class ProjectDetailView(generics.RetrieveUpdateDestroyAPIView):
    """
    One of the logged-in user's projects. PATCH changes its name or description; DELETE removes it, and its
    motions stay (they are only taken out of it).
    """

    permission_classes = [IsAuthenticated]
    serializer_class = ProjectSerializer
    lookup_field = "uuid"
    http_method_names = ["get", "patch", "delete", "head", "options"]

    def get_queryset(self):
        return Project.objects.filter(owner=self.request.user)
