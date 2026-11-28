from django.apps import AppConfig


class MotionsConfig(AppConfig):
    default_auto_field = 'django.db.models.BigAutoField'
    name = 'motionboxpro.apps.motions'
    label = 'motions'

    def ready(self):
        from . import signals  # noqa: F401 - connects the receivers
