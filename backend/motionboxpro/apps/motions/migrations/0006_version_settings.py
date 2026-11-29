# Desktop port second wave (SPEC-wave2.md): each render's settings, and version numbers that are never reused.

from django.db import migrations, models
from django.db.models import Max


def remember_highest_numbers(apps, schema_editor):
    Motion = apps.get_model("motions", "Motion")
    for motion in Motion.objects.annotate(highest=Max("versions__number")).exclude(highest=None):
        Motion.objects.filter(pk=motion.pk).update(last_version_number=motion.highest)


class Migration(migrations.Migration):

    dependencies = [
        ('motions', '0005_version_progress_and_cancel'),
    ]

    operations = [
        migrations.AddField(
            model_name='motionversion',
            name='settings',
            field=models.JSONField(blank=True, default=dict),
        ),
        migrations.AddField(
            model_name='motion',
            name='last_version_number',
            field=models.PositiveIntegerField(default=0),
        ),
        migrations.RunPython(remember_highest_numbers, migrations.RunPython.noop),
    ]
