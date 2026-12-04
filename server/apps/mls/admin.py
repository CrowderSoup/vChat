from django.contrib import admin

from .models import Group


@admin.register(Group)
class GroupAdmin(admin.ModelAdmin):
    """Only routing metadata: the server can't see what a group is."""

    list_display = ("id", "epoch", "created_by", "created_at")
    readonly_fields = ("id", "epoch", "created_by", "created_at")
