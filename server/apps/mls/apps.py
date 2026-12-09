from django.apps import AppConfig


class MlsConfig(AppConfig):
    name = "apps.mls"
    label = "mls"

    def ready(self):
        from apps.devices.models import device_revoked

        from .delivery import device_revoked as on_revoked

        device_revoked.connect(on_revoked, dispatch_uid="mls-delivery-device-revoked")
