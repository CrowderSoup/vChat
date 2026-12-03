from django.urls import path

from . import views

urlpatterns = [
    path("api/devices/current/push", views.set_token, name="push-token"),
    path("api/push/test", views.test_push, name="push-test"),
    path("api/notices/claim", views.claim, name="notices-claim"),
]
