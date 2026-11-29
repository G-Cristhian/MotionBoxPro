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


class ProjectDetailView(generics.DestroyAPIView):
    """DELETE one of the logged-in user's projects. Its motions stay; they are only taken out of it."""

    permission_classes = [IsAuthenticated]
    lookup_field = "uuid"

    def get_queryset(self):
        return Project.objects.filter(owner=self.request.user)
