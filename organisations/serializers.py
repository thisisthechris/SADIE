from django.contrib.auth import get_user_model
from rest_framework import serializers

try:
    from rest_framework_gis.serializers import GeoFeatureModelSerializer as _GeoBase

    _HAS_GIS = True
except Exception:
    _GeoBase = serializers.ModelSerializer
    _HAS_GIS = False

from .models import Location, Organisation, OrgGoal
from .permissions import is_org_editor


class LocationSerializer(_GeoBase):
    parent_id = serializers.IntegerField(read_only=True, allow_null=True)
    parent_name = serializers.CharField(read_only=True, source="parent.name", allow_null=True)
    sub_venues = serializers.SerializerMethodField()

    class Meta:
        model = Location
        fields = ["id", "name", "address", "postcode", "point", "parent_id", "parent_name", "sub_venues", "created_at"]

    def get_sub_venues(self, obj):
        """Return nested sub-venues (children only, not recursive)."""
        children = obj.sub_venues.all()
        return [{"id": child.id, "name": child.name} for child in children]


if _HAS_GIS:
    LocationSerializer.Meta.geo_field = "point"


class LocationWriteSerializer(serializers.ModelSerializer):
    """For writable operations (PATCH/PUT). Includes parent validation."""

    parent = serializers.PrimaryKeyRelatedField(queryset=Location.objects.all(), allow_null=True, required=False)

    class Meta:
        model = Location
        fields = ["name", "address", "postcode", "point", "parent"]

    def validate_parent(self, parent):
        """Validate parent is in same org and follows hierarchy rules."""
        instance = self.instance
        if parent is None:
            return parent

        # Parent must be in same organisation
        if parent.organisation_id != (instance.organisation_id if instance else None):
            raise serializers.ValidationError("Parent location must be in the same organisation.")

        # Prevent self-reference
        if instance and parent.pk == instance.pk:
            raise serializers.ValidationError("A location cannot be its own parent.")

        # Parent must itself have no parent (flat 1-level hierarchy)
        if parent.parent_id is not None:
            raise serializers.ValidationError("Sub-locations cannot themselves have a parent (1-level hierarchy).")

        # If instance already has children, it cannot become a sub-location
        if instance and Location.objects.filter(parent_id=instance.pk).exists():
            raise serializers.ValidationError(
                "This location already has sub-locations and cannot be made a sub-location."
            )

        return parent


class OrgRefSerializer(serializers.ModelSerializer):
    class Meta:
        model = Organisation
        fields = ["id", "slug", "name", "is_partner"]


def _can_edit(obj, user) -> bool:
    if not (user and user.is_authenticated):
        return False
    if user.is_staff:
        return True
    if obj.members.filter(pk=user.pk).exists():
        return True
    if obj.parent_id and obj.parent.members.filter(pk=user.pk).exists():
        return True
    return False


class OrganisationSerializer(serializers.ModelSerializer):
    locations = LocationSerializer(many=True, read_only=True)
    event_count = serializers.IntegerField(read_only=True)
    member_count = serializers.IntegerField(read_only=True)
    parent = OrgRefSerializer(read_only=True)
    children = OrgRefSerializer(many=True, read_only=True)
    members = serializers.SerializerMethodField()
    can_edit = serializers.SerializerMethodField()

    class Meta:
        model = Organisation
        fields = [
            "id",
            "slug",
            "name",
            "website",
            "description",
            "is_partner",
            "parent",
            "children",
            "members",
            "member_count",
            "event_count",
            "locations",
            "can_edit",
            "created_at",
            "updated_at",
        ]

    def get_members(self, obj):
        # Member names and emails are only for people who can manage the organisation.
        request = self.context.get("request")
        if not (request and is_org_editor(request.user, obj)):
            return []
        users = obj.members.all().only("id", "username", "email", "first_name", "last_name")
        return [
            {
                "id": u.id,
                "username": u.username,
                "email": u.email,
                "first_name": u.first_name,
                "last_name": u.last_name,
            }
            for u in users
        ]

    def get_can_edit(self, obj):
        request = self.context.get("request")
        return _can_edit(obj, getattr(request, "user", None))


class OrganisationListSerializer(serializers.ModelSerializer):
    location_count = serializers.IntegerField(read_only=True)
    event_count = serializers.IntegerField(read_only=True)
    member_count = serializers.IntegerField(read_only=True)
    parent_id = serializers.IntegerField(read_only=True, allow_null=True)
    parent_name = serializers.CharField(read_only=True, source="parent.name", allow_null=True)

    class Meta:
        model = Organisation
        fields = [
            "id",
            "slug",
            "name",
            "website",
            "description",
            "is_partner",
            "parent_id",
            "parent_name",
            "location_count",
            "event_count",
            "member_count",
            "created_at",
        ]


class OrganisationWriteSerializer(serializers.ModelSerializer):
    """For PATCH/PUT. ``is_partner``/``parent``/``members`` are staff-only."""

    members = serializers.PrimaryKeyRelatedField(many=True, queryset=get_user_model().objects.all(), required=False)

    class Meta:
        model = Organisation
        fields = [
            "name",
            "website",
            "description",
            "is_partner",
            "parent",
            "members",
        ]

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        # Parent must itself be top-level. Exclude self when known.
        qs = Organisation.objects.filter(parent__isnull=True)
        if self.instance is not None:
            qs = qs.exclude(pk=self.instance.pk)
        self.fields["parent"].queryset = qs

    def validate(self, attrs):
        request = self.context.get("request")
        user = getattr(request, "user", None)
        is_staff = bool(user and user.is_authenticated and user.is_staff)
        instance = self.instance
        staff_only = {"is_partner", "parent", "members"}
        for f in staff_only:
            if f in attrs:
                if f == "members":
                    cur_ids = set(instance.members.values_list("id", flat=True)) if instance else set()
                    new_ids = {u.pk for u in attrs[f]}
                    changed = cur_ids != new_ids
                else:
                    current = getattr(instance, f, None) if instance else None
                    changed = current != attrs[f]
                if changed and not is_staff:
                    raise serializers.ValidationError({f: "Only staff can change this field."})
        if "parent" in attrs and attrs["parent"] and instance and attrs["parent"].pk == instance.pk:
            raise serializers.ValidationError({"parent": "An organisation cannot be its own parent."})
        if "parent" in attrs and attrs["parent"] and attrs["parent"].parent_id is not None:
            raise serializers.ValidationError({"parent": "Parent must itself be top-level (1-level hierarchy)."})
        # If this org already has children, it cannot become a sub-org.
        if (
            "parent" in attrs
            and attrs["parent"]
            and instance
            and Organisation.objects.filter(parent_id=instance.pk).exists()
        ):
            raise serializers.ValidationError(
                {"parent": "This organisation has sub-organisations and cannot itself be a sub-org."}
            )
        return attrs


class OrgGoalSerializer(serializers.ModelSerializer):
    organisation_name = serializers.CharField(source="organisation.name", read_only=True)
    created_by_username = serializers.CharField(source="created_by.username", read_only=True, allow_null=True)

    class Meta:
        model = OrgGoal
        fields = [
            "id",
            "organisation",
            "organisation_name",
            "metric",
            "target_value",
            "period_start",
            "period_end",
            "created_by",
            "created_by_username",
            "created_at",
            "updated_at",
        ]
        read_only_fields = ["created_by"]

    def validate(self, attrs):
        period_start = attrs.get("period_start", getattr(self.instance, "period_start", None))
        period_end = attrs.get("period_end", getattr(self.instance, "period_end", None))
        if period_start and period_end and period_end < period_start:
            raise serializers.ValidationError({"period_end": "period_end must be on or after period_start."})
        return attrs
