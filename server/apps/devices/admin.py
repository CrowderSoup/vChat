from django.contrib import admin

from .models import Device, DeviceLogin


@admin.register(Device)
class DeviceAdmin(admin.ModelAdmin):
    list_display = ("user", "name", "platform", "created_at", "last_seen_at", "revoked_at")
    list_filter = ("platform",)
    readonly_fields = ("id", "token_hash", "created_at", "last_seen_at")
    actions = ["revoke"]

    @admin.action(description="Revoke (sign these devices out)")
    def revoke(self, request, queryset):
        for device in queryset:
            device.revoke()


@admin.register(DeviceLogin)
class DeviceLoginAdmin(admin.ModelAdmin):
    list_display = ("user_code", "name", "platform", "status", "created_at", "expires_at", "approved_by")
    readonly_fields = ("device_code_hash",)
