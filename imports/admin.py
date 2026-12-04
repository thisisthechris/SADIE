from django.contrib import admin

from .models import UploadBatch


@admin.register(UploadBatch)
class UploadBatchAdmin(admin.ModelAdmin):
    """Browser uploads and what each file needed tidying, to spot troublesome exports."""

    list_display = [
        "created_at",
        "organisation",
        "source_format",
        "status",
        "row_count",
        "skipped_count",
        "date_order",
        "fixes",
        "warnings",
    ]
    list_filter = ["organisation", "source_format", "status"]
    readonly_fields = [f.name for f in UploadBatch._meta.fields]
    date_hierarchy = "created_at"

    def has_add_permission(self, request):
        return False

    @admin.display(description="Dates")
    def date_order(self, obj):
        order = (obj.cleanup or {}).get("date_order")
        return {"dmy": "day/month", "mdy": "month/day"}.get(order, "—")

    @staticmethod
    def _summary(counts) -> str:
        return ", ".join(f"{kind} ×{n}" for kind, n in sorted((counts or {}).items())) or "—"

    @admin.display(description="Tidied up")
    def fixes(self, obj):
        return self._summary((obj.cleanup or {}).get("corrections"))

    @admin.display(description="Warnings")
    def warnings(self, obj):
        return self._summary((obj.cleanup or {}).get("warnings"))
