from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("imports", "0002_data_upgrade"),
    ]

    operations = [
        migrations.AddField(
            model_name="uploadbatch",
            name="cleanup",
            field=models.JSONField(blank=True, default=dict),
        ),
    ]
